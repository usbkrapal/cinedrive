// SPDX-License-Identifier: MIT
'use strict';
// JSON-lines request/response server on a Unix socket (ARCHITECTURE §4.1-4.2).
//
//   const srv = createIpcServer({ path, proto: 1, version, caps, commands, checkPeer, log });
//   await srv.listen();  srv.broadcast('status', {...});  await srv.close();
//
// Protocol (proto 1):
//   client -> {"cmd":"hello","proto":1,"app":"cinedrive","version":"0.0.1"}   first message
//   server -> {"ev":"hello","proto":1,"version":"...","caps":[...]}
//   client -> {"id":7,"cmd":"settings.get", ...fields}                       id: uint32, required
//   server -> {"ev":"reply","id":7,"ok":true,"data":{...}}
//          |  {"ev":"reply","id":7,"ok":false,"err":"bad_args","detail":"url: not a URL"}
//   server -> {"ev":"<name>","seq":n, ...}                                    events, seq per conn
// Reply errors: unknown_cmd, bad_args, bad_state, busy, timeout, too_large, internal, or a handler's
// own code (throw an Error with .ipcCode = 'not_found' etc. and optional .ipcDetail).
// Protocol violations close the connection after {"ev":"error","code":...}: too_long, bad_json,
// bad_utf8, bad_message (not an object / no cmd / no id), proto (no hello first, major mismatch),
// hello_timeout, slow_consumer.
//
// commands: {name: {schema: {field: spec} (ipc_schema), strict?: bool, timeoutMs?: number,
//                   handle(args, ctx) -> value | Promise}}  ctx = {conn, id, signal, log, event}
//   ctx.id is the request id (Core uses it as a searchId); ctx.event(name, data) sends an event on
//   this connection. conn.data is a free per-connection object for handlers; conn.cancelRequest(id,
//   code?) ends an in-flight request at once with the reply error `code` (default 'canceled') and
//   aborts its signal (reason = code); it returns false when no such request is in flight.
//   `signal` is per request: it aborts when the request times out (reason 'timeout') or the
//   connection closes. A timed-out handler keeps its in-flight slot until it really settles, so
//   maxInflight bounds the handlers that are actually running (a handler that ignores the signal
//   makes later requests get 'busy', never an unbounded pile of hung handlers).
// Options: path, mode (0o600; the supervisor sets owner/group), maxLine (64 KiB), helloTimeoutMs
// (5000), requestTimeoutMs (10000), maxInflight (32 per connection), maxQueue (256 events queued
// while the socket is congested; a coalescable event removes the queued one with the same name and
// is appended at the tail, so seq stays increasing on the wire; when the queue is still over
// maxQueue the connection is closed as slow_consumer), onReady(conn) after a good hello, onClose(conn)
// once when the connection ends, checkPeer(socket) -> bool | Promise<bool> (called before
// any byte is read; false -> destroy). Without checkPeer every peer is refused unless
// allowAnyPeer: true (tests/emulator).
// Logs carry cmd names and ids, never arguments or replies.

const net = require('net'), fs = require('fs');
const { LineDecoder, encodeLine, MAX_LINE } = require('./ipc_framing');
const { validate } = require('./ipc_schema');
const { createCancelSource, onAbort } = require('../networking/cancel_token');
const logSilent = require('../log/log').silent;

const CMD_RE = /^[a-z][A-Za-z0-9_.]{0,63}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,31}$/;

function createIpcServer(opts) {
    opts = opts || {};
    if (!opts.path) throw new TypeError('ipc server needs a socket path');
    const log = opts.log || logSilent;
    const maxLine = opts.maxLine > 0 ? opts.maxLine : MAX_LINE;
    const helloTimeoutMs = opts.helloTimeoutMs > 0 ? opts.helloTimeoutMs : 5000;
    const requestTimeoutMs = opts.requestTimeoutMs > 0 ? opts.requestTimeoutMs : 10000;
    const maxInflight = opts.maxInflight > 0 ? opts.maxInflight : 32;
    const maxQueue = opts.maxQueue > 0 ? opts.maxQueue : 256;
    const proto = opts.proto > 0 ? opts.proto : 1;
    const commands = opts.commands || {};
    const checkPeer = typeof opts.checkPeer === 'function' ? opts.checkPeer : (opts.allowAnyPeer === true ? () => true : () => false);
    const conns = new Set();
    let nextConnId = 1, server = null;

    function onConnection(socket) {
        socket.on('error', () => { /* reported through close */ });
        let verdict;
        try { verdict = checkPeer(socket); } catch (e) { verdict = false; }
        Promise.resolve(verdict).then(ok => {
            if (ok !== true || socket.destroyed) { log.warn('ipc peer refused'); socket.destroy(); return; }
            startConnection(socket);
        }, () => socket.destroy());
    }

    function startConnection(socket) {
        const conn = {
            id: nextConnId++, socket: socket, ready: false, closed: false, seq: 0, inflight: 0,
            queue: [], congested: false, cancel: createCancelSource(), clientApp: null, clientVersion: null,
            data: {}, requests: new Map()
        };
        const clog = log.child({ conn: conn.id });
        conns.add(conn);
        const decoder = new LineDecoder({ maxLine: maxLine });
        const helloTimer = setTimeout(() => protocolError('hello_timeout'), helloTimeoutMs);

        function writeNow(buf) {
            if (!socket.write(buf)) conn.congested = true;
        }
        function send(obj, coalesceName) {
            if (conn.closed) return false;
            let buf;
            try { buf = encodeLine(obj, maxLine); } catch (e) {
                if (obj.ev === 'reply') buf = encodeLine({ ev: 'reply', id: obj.id, ok: false, err: 'too_large' }, maxLine);
                else { clog.warn('ipc event too large, dropped', { ev: obj.ev }); return false; }
            }
            if (!conn.congested) { writeNow(buf); return true; }
            if (coalesceName) {
                // drop the older one and append: replacing it in place would send this (higher seq)
                // event before queued events with lower seq
                for (let i = conn.queue.length - 1; i >= 0; i--) {
                    if (conn.queue[i].name === coalesceName) { conn.queue.splice(i, 1); break; }
                }
            }
            conn.queue.push({ name: coalesceName || null, buf: buf });
            if (conn.queue.length > maxQueue) { protocolError('slow_consumer'); return false; }
            return true;
        }
        socket.on('drain', () => {
            conn.congested = false;
            while (conn.queue.length && !conn.congested) writeNow(conn.queue.shift().buf);
        });
        conn.send = send;
        conn.event = (name, data, eopts) => {
            const msg = Object.assign({}, data || {});
            msg.ev = name;
            msg.seq = ++conn.seq;
            return send(msg, eopts && eopts.coalesce ? name : null);
        };
        conn.close = () => close();
        conn.cancelRequest = (id, code) => {
            const r = conn.requests.get(id);
            if (!r) return false;
            return r.cancel(code || 'canceled');
        };

        function close() {
            if (conn.closed) return;
            conn.closed = true;
            clearTimeout(helloTimer);
            conns.delete(conn);
            conn.cancel.cancel('connection closed');
            if (conn.ready && typeof opts.onClose === 'function') { try { opts.onClose(conn); } catch (e) { /* ignore */ } }
            socket.end();
            setTimeout(() => socket.destroy(), 1000).unref();
        }
        function protocolError(code) {
            if (conn.closed) return;
            clog.warn('ipc protocol error, closing', { code: code });
            try { socket.write(encodeLine({ ev: 'error', code: code }, maxLine)); } catch (e) { /* ignore */ }
            close();
        }
        function reply(id, ok, payload) {
            const msg = { ev: 'reply', id: id, ok: ok };
            if (ok) msg.data = payload === undefined ? {} : payload;
            else { msg.err = payload.err; if (payload.detail) msg.detail = String(payload.detail).slice(0, 200); }
            send(msg);
        }

        function onMessage(msg) {
            if (typeof msg.cmd !== 'string' || !CMD_RE.test(msg.cmd)) { protocolError('bad_message'); return; }
            if (!conn.ready) {
                if (msg.cmd !== 'hello') { protocolError('proto'); return; }
                const h = validate({ proto: { type: 'int', min: 0, max: 1000 }, app: { type: 'string', max: 64, optional: true }, version: { type: 'string', max: 64, optional: true } }, msg);
                if (!h.ok || h.value.proto !== proto) { protocolError('proto'); return; }
                clearTimeout(helloTimer);
                conn.ready = true;
                conn.clientApp = h.value.app || null;
                conn.clientVersion = h.value.version || null;
                send({ ev: 'hello', proto: proto, version: String(opts.version || '0'), caps: (opts.caps || []).slice() });
                clog.debug('ipc hello', { app: conn.clientApp, version: conn.clientVersion });
                if (typeof opts.onReady === 'function') { try { opts.onReady(conn); } catch (e) { clog.warn('onReady failed'); } }
                return;
            }
            const id = msg.id;
            if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id > 4294967295) { protocolError('bad_message'); return; }
            if (msg.cmd === 'hello') { reply(id, false, { err: 'bad_state', detail: 'hello already done' }); return; }
            const def = Object.prototype.hasOwnProperty.call(commands, msg.cmd) ? commands[msg.cmd] : null;
            if (!def) { reply(id, false, { err: 'unknown_cmd' }); return; }
            const fields = Object.assign({}, msg);
            delete fields.id;
            delete fields.cmd;
            const v = validate(def.schema || {}, fields, { strict: def.strict === true });
            if (!v.ok) { reply(id, false, { err: 'bad_args', detail: v.field + ': ' + v.reason }); return; }
            if (conn.inflight >= maxInflight) { reply(id, false, { err: 'busy' }); return; }
            conn.inflight++;
            clog.debug('ipc request', { cmd: msg.cmd, id: id });
            let finished = false;
            const limit = def.timeoutMs > 0 ? def.timeoutMs : requestTimeoutMs;
            const reqCancel = createCancelSource();
            const unsub = onAbort(conn.cancel.token, () => reqCancel.cancel('connection closed'));
            const timer = setTimeout(() => {
                if (finished) return;
                finished = true;
                reqCancel.cancel('timeout');
                reply(id, false, { err: 'timeout' });
            }, limit);
            const entry = {
                cancel: code => {
                    if (finished) return false;
                    finished = true;
                    reqCancel.cancel(code);
                    reply(id, false, { err: code });
                    return true;
                }
            };
            if (!conn.requests.has(id)) conn.requests.set(id, entry);
            const settle = () => { clearTimeout(timer); unsub(); conn.inflight--; if (conn.requests.get(id) === entry) conn.requests.delete(id); };
            const ctx = { conn: conn, id: id, signal: reqCancel.token, log: clog, event: (name, data, eo) => conn.event(name, data, eo) };
            Promise.resolve().then(() => def.handle(v.value, ctx)).then(data => {
                settle();
                if (finished) return;
                finished = true;
                reply(id, true, data);
            }, e => {
                settle();
                if (finished) return;
                finished = true;
                if (e && typeof e.ipcCode === 'string' && CODE_RE.test(e.ipcCode)) reply(id, false, { err: e.ipcCode, detail: e.ipcDetail });
                else { clog.error('ipc handler failed', { cmd: msg.cmd, id: id, error: errorSummary(e) }); reply(id, false, { err: 'internal' }); }
            });
        }

        socket.on('data', chunk => {
            if (conn.closed) return;
            const r = decoder.push(chunk);
            for (let i = 0; i < r.messages.length && !conn.closed; i++) onMessage(r.messages[i]);
            if (r.error) protocolError(r.error.code);
        });
        socket.on('close', () => close());
        socket.on('end', () => close());
        if (typeof opts.onConnection === 'function') { try { opts.onConnection(conn); } catch (e) { /* ignore */ } }
    }

    function listen() {
        return new Promise((resolve, reject) => {
            // remove a stale socket file (only a socket: never delete a regular file by mistake)
            try { if (fs.lstatSync(opts.path).isSocket()) fs.unlinkSync(opts.path); } catch (e) { /* none */ }
            server = net.createServer(onConnection);
            server.on('error', reject);
            server.listen(opts.path, () => {
                try { fs.chmodSync(opts.path, opts.mode === undefined ? 0o600 : opts.mode); } catch (e) { reject(e); return; }
                server.removeListener('error', reject);
                server.on('error', e => log.error('ipc server error', { err: e }));
                log.info('ipc listening');
                resolve();
            });
        });
    }

    function close() {
        return new Promise(resolve => {
            conns.forEach(c => c.close());
            if (!server) { resolve(); return; }
            server.close(() => resolve());
            conns.forEach(c => c.socket.destroy());
            server = null;
        });
    }

    function broadcast(name, data, eopts) {
        conns.forEach(c => { if (c.ready) c.event(name, data, eopts); });
    }

    return { listen: listen, close: close, broadcast: broadcast, connections: conns };
}

// Handler errors are logged without their message (it may quote arguments): name, code and the
// stack frames only.
function errorSummary(e) {
    if (!e || typeof e !== 'object') return { type: typeof e };
    const frames = typeof e.stack === 'string' ? e.stack.split('\n').filter(l => /^\s+at /.test(l)).slice(0, 6).map(l => l.trim()) : [];
    return { name: String(e.name || 'Error'), code: typeof e.code === 'string' ? e.code.slice(0, 40) : undefined, frames: frames };
}

/** Error helper for handlers: throw ipcError('not_found', 'no such item'). */
function ipcError(code, detail) {
    const e = new Error(code + (detail ? ': ' + detail : ''));
    e.ipcCode = code;
    if (detail) e.ipcDetail = detail;
    return e;
}

module.exports = { createIpcServer: createIpcServer, ipcError: ipcError };
