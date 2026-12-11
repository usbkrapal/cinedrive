// SPDX-License-Identifier: MIT
'use strict';
// Small JSON-lines Unix-socket server for the FAKE Core and FAKE player (development and tests only).
// Same framing as the real sockets (packages/ipc/ipc_framing.js: UTF-8 JSON lines ≤ 64 KiB), the
// ADR-0012 envelope, hello first, per-connection event seq. Unlike packages/ipc/ipc_server.js it
// gives handlers their request id (ctx.id), which the contract's `cancel {target}` needs.
//
//   const srv = createFakeServer({ path, proto: 1, version, caps, helloMode: 'close'|'reply',
//                                  maxClients, helloExtra, handle(cmd, args, ctx) -> value | Promise });
//   helloExtra: more members of the hello event (the player's 0.1.7 `pcm`)
//   ctx = {conn, id, signal, event(name, body)}; throw fakeError('not_found', 'detail') for an err reply.
//   await srv.listen(); srv.broadcast(name, body); await srv.close();
// helloMode 'close' (core.sock): anything before hello -> {"ev":"error","code":"proto"} + close.
// helloMode 'reply' (player.sock, PLAYER.md §7): reply hello_required and keep the connection.

const net = require('net'), fs = require('fs');
const { LineDecoder, encodeLine, MAX_LINE } = require('../../packages/ipc/ipc_framing');
const { createCancelSource } = require('../../packages/networking/cancel_token');

function fakeError(code, detail) {
    const e = new Error(code + (detail ? ': ' + detail : ''));
    e.ipcCode = code;
    if (detail) e.ipcDetail = detail;
    return e;
}

function createFakeServer(opts) {
    const conns = new Set();
    let server = null, nextConn = 1;

    function onConnection(socket) {
        socket.on('error', () => {});
        if (opts.maxClients > 0 && conns.size >= opts.maxClients) { socket.destroy(); return; }
        const conn = { n: nextConn++, socket: socket, ready: false, closed: false, seq: 0, inflight: new Map(), data: {} };
        conns.add(conn);
        const decoder = new LineDecoder({ maxLine: MAX_LINE });
        conn.send = obj => {
            if (conn.closed) return false;
            try { socket.write(encodeLine(obj, MAX_LINE)); return true; } catch (e) { return false; }
        };
        conn.event = (name, body) => {
            const m = Object.assign({}, body || {});
            m.ev = name;
            m.seq = ++conn.seq;
            return conn.send(m);
        };
        conn.close = () => {
            if (conn.closed) return;
            conn.closed = true;
            conns.delete(conn);
            conn.inflight.forEach(c => c.cancel('connection closed'));
            socket.end();
            setTimeout(() => socket.destroy(), 200).unref();
            if (opts.onClose) { try { opts.onClose(conn); } catch (e) { /* ignore */ } }
        };
        const protocolError = code => { conn.send({ ev: 'error', code: code }); conn.close(); };
        const reply = (id, ok, payload) => {
            const m = { ev: 'reply', id: id === undefined ? null : id, ok: ok };
            if (ok) m.data = payload === undefined ? {} : payload;
            else { m.err = payload.err; if (payload.detail) m.detail = String(payload.detail).slice(0, 200); }
            if (!conn.send(m) && ok) conn.send({ ev: 'reply', id: m.id, ok: false, err: 'too_large' });
        };

        function onMessage(msg) {
            if (typeof msg.cmd !== 'string') { protocolError('bad_message'); return; }
            if (!conn.ready) {
                if (msg.cmd !== 'hello') {
                    if (opts.helloMode === 'reply') { reply(msg.id, false, { err: 'hello_required' }); return; }
                    protocolError('proto'); return;
                }
                if (msg.proto !== opts.proto) { protocolError('proto'); return; }
                conn.ready = true;
                conn.clientApp = typeof msg.app === 'string' ? msg.app.slice(0, 64) : null;
                conn.send(Object.assign({}, opts.helloExtra || {}, { ev: 'hello', proto: opts.proto, version: opts.version || '0', caps: (opts.caps || []).slice(), seq: ++conn.seq }));
                if (opts.onReady) { try { opts.onReady(conn); } catch (e) { /* ignore */ } }
                return;
            }
            const id = msg.id;
            if (id !== undefined && id !== null && !(Number.isInteger(id) && id >= 0 && id <= 4294967295)) { protocolError('bad_message'); return; }
            if (msg.cmd === 'hello') { reply(id, false, { err: 'bad_state', detail: 'hello already done' }); return; }
            const args = Object.assign({}, msg);
            delete args.id; delete args.cmd;
            const cancel = createCancelSource();
            const key = id === undefined || id === null ? null : id;
            if (key !== null) conn.inflight.set(key, cancel);
            let done = false;
            cancel.token.addEventListener('abort', () => {
                if (done) return;
                done = true;
                if (key !== null) conn.inflight.delete(key);
                if (!conn.closed) reply(id, false, { err: 'canceled' });
            });
            const ctx = { conn: conn, id: key, signal: cancel.token, event: conn.event };
            Promise.resolve().then(() => opts.handle(msg.cmd, args, ctx)).then(data => {
                if (done) return;
                done = true;
                if (key !== null) conn.inflight.delete(key);
                reply(id, true, data);
            }, e => {
                if (done) return;
                done = true;
                if (key !== null) conn.inflight.delete(key);
                if (e && typeof e.ipcCode === 'string') reply(id, false, { err: e.ipcCode, detail: e.ipcDetail });
                else { if (opts.log) opts.log('handler failed: ' + (e && e.stack || e)); reply(id, false, { err: 'internal' }); }
            });
        }

        socket.on('data', chunk => {
            if (conn.closed) return;
            const r = decoder.push(chunk);
            for (let i = 0; i < r.messages.length && !conn.closed; i++) onMessage(r.messages[i]);
            if (r.error) protocolError(r.error.code);
        });
        socket.on('close', () => conn.close());
        socket.on('end', () => conn.close());
    }

    function listen() {
        return new Promise((resolve, reject) => {
            try { if (fs.lstatSync(opts.path).isSocket()) fs.unlinkSync(opts.path); } catch (e) { /* none */ }
            server = net.createServer(onConnection);
            server.once('error', reject);
            server.listen(opts.path, () => {
                try { fs.chmodSync(opts.path, 0o600); } catch (e) { /* best effort */ }
                server.removeListener('error', reject);
                server.on('error', () => {});
                resolve();
            });
        });
    }

    function close() {
        return new Promise(resolve => {
            conns.forEach(c => { c.close(); c.socket.destroy(); });
            if (!server) { resolve(); return; }
            const s = server;
            server = null;
            s.close(() => {
                try { if (fs.lstatSync(opts.path).isSocket()) fs.unlinkSync(opts.path); } catch (e) { /* gone */ }
                resolve();
            });
        });
    }

    function broadcast(name, body) { conns.forEach(c => { if (c.ready) c.event(name, body); }); }

    return { listen: listen, close: close, broadcast: broadcast, connections: conns };
}

module.exports = { createFakeServer: createFakeServer, fakeError: fakeError };
