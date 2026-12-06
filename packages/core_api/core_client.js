// SPDX-License-Identifier: MIT
'use strict';
// UI-side client for core.sock (docs/CORE_API.md §2). Thin layer over packages/ipc/ipc_client.js
// that validates arguments before sending, replies and events before the UI sees them, and adds
// cancellation and the streaming sources.find helper. Never throws into the UI's event loop: every
// failure is a rejected promise or an 'error' event (the UI process must stay up, CLAUDE.md).
//
//   const { connectCore } = require('../core_api/core_client');
//   const core = await connectCore({ path, version: '0.1.0' });     // hello, proto check
//   const page = await core.call('catalog.row', { rowId: 'popular_movie', page: 1 });
//   const r = core.call('catalog.search', { query }, { signal });   // signal abort -> cancel {target}
//   const s = core.findSources({ tmdbType: 'movie', tmdbId: 101 }, {
//       onPartial: ev => ..., onDone: ev => ... });                  // s.searchId (after s.started), s.cancel(), s.done
//   core.on('event', (name, body) => ...); core.on('settings.changed', body => ...);
//   core.on('close', info => ...)  -> reconnect with backoff and re-read state
//   core.close()
// Error codes on rejections: the server's `err` (schemas.ERRORS), or local: bad_args (refused
// before sending), bad_reply (reply failed the contract), ETIMEDOUT, ECLOSED, canceled.

const EventEmitter = require('events');
const { connectIpc } = require('../ipc/ipc_client');
const api = require('./schemas');
const { onAbort } = require('../networking/cancel_token');

function err(code, message, detail) {
    const e = new Error(message || code);
    e.code = code;
    if (detail) e.detail = detail;
    return e;
}

class CoreClient extends EventEmitter {
    constructor(ipc, opts) {
        super();
        this.ipc = ipc;
        this.hello = ipc.hello;
        this.strict = !!(opts && opts.strict);
        this.searches = new Map();
        this.closed = false;
        ipc.on('event', (name, msg) => this._onEvent(name, msg));
        ipc.on('close', info => {
            this.closed = true;
            this.searches.forEach(s => s._finish({ searchId: s.searchId, canceled: true, total: 0, providers: [] }, 'ECLOSED'));
            this.searches.clear();
            this.emit('close', info);
        });
    }

    /** 'error' is emitted only when someone listens (an unhandled 'error' would throw). */
    _warn(e) { if (this.listenerCount('error') > 0) this.emit('error', e); }

    _onEvent(name, msg) {
        if (api.ENVELOPE_EVENTS.indexOf(name) >= 0) return;
        const v = api.validateEvent(name, msg, { strict: this.strict });
        if (!v.ok) {
            // unknown events are allowed (minor versions add some); malformed known ones are dropped
            if (v.reason !== 'unknown event') this._warn(err('bad_event', 'core event ' + name + ' failed the contract', v.field + ': ' + v.reason));
            return;
        }
        const body = v.value;
        if (name === 'sources.partial' || name === 'sources.done') {
            const s = this.searches.get(body.searchId);
            if (s) s._event(name, body);
        }
        this.emit('event', name, body);
        this.emit(name, body);
    }

    /**
     * @param {string} name canonical method name
     * @param {Object} [args]
     * @param {{signal?: Object, timeoutMs?: number, onId?: function(number): void}} [opts]
     * @returns {Promise<Object>} validated reply data
     */
    call(name, args, opts) {
        opts = opts || {};
        const v = api.validateArgs(name, args || {});
        if (!v.ok) return Promise.reject(err(v.reason === 'unknown method' ? 'unknown_cmd' : 'bad_args', 'core ' + name + ': ' + v.field + ' ' + v.reason, v.field + ': ' + v.reason));
        if (this.closed) return Promise.reject(err('ECLOSED', 'core connection closed'));
        if (opts.signal && opts.signal.aborted) return Promise.reject(err('canceled', 'canceled before sending'));
        // ipc_client assigns the id synchronously inside request(): read it first
        const id = this.ipc.nextId;
        if (opts.onId) opts.onId(id);
        let unsub = () => {};
        const p = this.ipc.request(name, args || {}, { timeoutMs: opts.timeoutMs || api.clientTimeoutMs(name) });
        if (opts.signal) {
            unsub = onAbort(opts.signal, () => { this.cancel(id).catch(() => {}); });
        }
        return p.then(data => {
            unsub();
            const r = api.validateReply(name, data, { strict: this.strict });
            if (!r.ok) throw err('bad_reply', 'core ' + name + ' reply failed the contract', r.field + ': ' + r.reason);
            return r.value;
        }, e => { unsub(); throw e; });
    }

    /** @returns {Promise<boolean>} whether Core found the target running */
    cancel(target) {
        return this.call('cancel', { target: target }).then(r => r.canceled);
    }

    /**
     * Streams a source search. Listeners are registered before the request goes out, so no
     * partial event is lost even when it arrives in the same chunk as the reply.
     * @returns {{started: Promise<Object>, done: Promise<Object>, cancel: function(): void, searchId: number|null}}
     */
    findSources(args, handlers) {
        handlers = handlers || {};
        const self = this;
        let resolveDone, rejectDone;
        const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
        done.catch(() => {});
        const s = {
            searchId: null, finished: false,
            _event(name, body) {
                if (s.finished) return;
                if (name === 'sources.partial') { try { if (handlers.onPartial) handlers.onPartial(body); } catch (e) { self._warn(e); } }
                else s._finish(body);
            },
            _finish(body, failCode) {
                if (s.finished) return;
                s.finished = true;
                self.searches.delete(s.searchId);
                if (failCode) { rejectDone(err(failCode, 'source search ended: ' + failCode)); return; }
                try { if (handlers.onDone) handlers.onDone(body); } catch (e) { self._warn(e); }
                resolveDone(body);
            },
            cancel() { if (s.searchId !== null && !s.finished) self.cancel(s.searchId).catch(() => {}); },
            done: done,
            started: null
        };
        s.started = this.call('sources.find', args, { onId: id => { s.searchId = id; self.searches.set(id, s); } })
            .then(r => r, e => { if (!s.finished) { s.finished = true; self.searches.delete(s.searchId); rejectDone(e); } throw e; });
        s.started.catch(() => {});
        return s;
    }

    close() { this.ipc.close(); }
}

/**
 * @param {{path: string, version?: string, timeoutMs?: number, strict?: boolean}} opts
 * @returns {Promise<CoreClient>}
 */
function connectCore(opts) {
    opts = opts || {};
    return connectIpc({ path: opts.path, proto: api.PROTO, app: 'cinedrive', version: opts.version || '0', timeoutMs: opts.timeoutMs || 5000 })
        .then(ipc => new CoreClient(ipc, opts));
}

module.exports = { connectCore: connectCore, CoreClient: CoreClient };
