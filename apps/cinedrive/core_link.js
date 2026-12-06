// SPDX-License-Identifier: MIT
'use strict';
// The UI's connection to cinedrive-core (docs/CORE_API.md), kept up with a backoff: Core may start after
// the app, restart, or be updated. Screens call link.call(); while the link is down calls reject with
// ECLOSED and screens show their error state with "Повторить" (and reload on 'up').
//
//   const link = new CoreLink({ path, connect: connectCore, timers, log, version });
//   link.on('up' | 'down' | 'event' | '<event name>', ...); link.start(); link.call(name, args, opts)
// Never throws into the event loop; 'error' is never emitted.
const EventEmitter = require('events');

const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 10000];

function closedError() { const e = new Error('core connection closed'); e.code = 'ECLOSED'; return e; }

class CoreLink extends EventEmitter {
    /**
     * @param {{path?: string, connect?: function(Object): Promise<Object>, client?: Object, timers?: Object,
     *   log?: Object, version?: string}} opts client: an already connected CoreClient (tests)
     */
    constructor(opts) {
        super();
        const o = opts || {};
        this.path = o.path || '';
        this.connectFn = o.connect || null;
        this.timers = o.timers || { setTimeout: setTimeout, clearTimeout: clearTimeout };
        this.log = o.log || { info() {}, warn() {}, error() {} };
        this.version = o.version || '0';
        this.client = null;
        this.state = 'idle';
        this.attempt = 0;
        this.retryTimer = null;
        this.stopped = false;
        this.hello = null;
        this.lastError = null;
        if (o.client) this._up(o.client);
    }
    get up() { return this.state === 'up'; }

    start() {
        if (this.state === 'up' || this.state === 'connecting' || this.stopped) return this;
        if (!this.connectFn || !this.path) { this._down(Object.assign(new Error('no core socket configured'), { code: 'ECONFIG' }), true); return this; }
        this.state = 'connecting';
        this.emit('state', this.state);
        let p;
        try { p = this.connectFn({ path: this.path, version: this.version, timeoutMs: 5000 }); } catch (e) { p = Promise.reject(e); }
        Promise.resolve(p).then(c => { if (this.stopped) { try { c.close(); } catch (e) { /* closed */ } return; } this._up(c); }, e => this._down(e));
        return this;
    }
    _up(c) {
        this.client = c;
        this.hello = c.hello || null;
        this.attempt = 0;
        this.lastError = null;
        this.state = 'up';
        c.on('event', (name, body) => { this.emit('event', name, body); if (name !== 'up' && name !== 'down' && name !== 'state') this.emit(name, body); });
        c.on('close', () => { if (this.client === c) this._down(closedError()); });
        this.log.info('core: connected' + (this.hello && this.hello.version ? ' (' + this.hello.version + ')' : ''));
        this.emit('state', this.state);
        this.emit('up');
    }
    _down(e, noRetry) {
        const was = this.state;
        this.client = null;
        this.state = 'down';
        this.lastError = e || null;
        if (was !== 'down') this.log.warn('core: ' + (e && (e.code || e.message) || 'down'));
        this.emit('state', this.state);
        this.emit('down', e);
        if (noRetry || this.stopped || this.retryTimer) return;
        const ms = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
        this.attempt++;
        this.retryTimer = this.timers.setTimeout(() => { this.retryTimer = null; this.start(); }, ms);
        if (this.retryTimer && this.retryTimer.unref) this.retryTimer.unref();
    }
    /** Reconnect now (the user pressed "Повторить"). */
    retry() {
        if (this.state === 'up' || this.state === 'connecting') return;
        if (this.retryTimer) { this.timers.clearTimeout(this.retryTimer); this.retryTimer = null; }
        this.start();
    }
    /** @returns {Promise<Object>} */
    call(name, args, opts) {
        if (!this.client) return Promise.reject(closedError());
        try { return this.client.call(name, args, opts); } catch (e) { return Promise.reject(e); }
    }
    findSources(args, handlers) {
        if (!this.client) {
            const err = closedError(), rej = Promise.reject(err);
            rej.catch(() => {});
            return { searchId: null, started: rej, done: rej, cancel() {} };
        }
        return this.client.findSources(args, handlers);
    }
    cancel(target) { return this.client ? this.client.cancel(target) : Promise.resolve(false); }
    stop() {
        this.stopped = true;
        if (this.retryTimer) { this.timers.clearTimeout(this.retryTimer); this.retryTimer = null; }
        if (this.client) { const c = this.client; this.client = null; try { c.close(); } catch (e) { /* closed */ } }
        this.state = 'idle';
    }
}

module.exports = { CoreLink: CoreLink, BACKOFF_MS: BACKOFF_MS };
