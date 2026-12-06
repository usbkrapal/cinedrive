// SPDX-License-Identifier: MIT
'use strict';
// Client for the JSON-lines protocol of ipc_server.js (the UI talks to Core with it; tests too).
//
//   const c = await connectIpc({ path, proto: 1, app: 'cinedrive', version: '0.0.1', timeoutMs });
//   c.hello                       the server's hello {proto, version, caps}
//   await c.request('settings.get', {fields}, {timeoutMs}) -> data
//       rejects with err.code = the server's err ('bad_args', ...), 'ETIMEDOUT', or 'ECLOSED';
//       err.detail carries the server's detail.
//   c.on('event', (name, msg)); c.on('close', info); c.close()
// Request ids are u32, wrapping. Lines over maxLine (64 KiB) are refused locally (code too_long).

const net = require('net'), EventEmitter = require('events');
const { LineDecoder, encodeLine, MAX_LINE } = require('./ipc_framing');

function err(code, message, detail) {
    const e = new Error(message || code);
    e.code = code;
    if (detail) e.detail = detail;
    return e;
}

class IpcClient extends EventEmitter {
    constructor(socket, opts) {
        super();
        this.socket = socket;
        this.maxLine = opts.maxLine > 0 ? opts.maxLine : MAX_LINE;
        this.defaultTimeout = opts.timeoutMs > 0 ? opts.timeoutMs : 10000;
        this.nextId = 1;
        this.pending = new Map();
        this.closed = false;
        this.hello = null;
        this.decoder = new LineDecoder({ maxLine: this.maxLine });
        socket.on('data', chunk => {
            const r = this.decoder.push(chunk);
            r.messages.forEach(m => this._onMessage(m));
            if (r.error) this._closeWith({ code: r.error.code });
        });
        socket.on('error', e => this._closeWith({ code: 'ECLOSED', cause: e && e.code }));
        socket.on('close', () => this._closeWith({ code: 'ECLOSED' }));
    }

    _onMessage(m) {
        if (m.ev === 'reply' && this.pending.has(m.id)) {
            const p = this.pending.get(m.id);
            this.pending.delete(m.id);
            clearTimeout(p.timer);
            if (m.ok === true) p.resolve(m.data === undefined ? {} : m.data);
            else p.reject(err(typeof m.err === 'string' ? m.err : 'internal', 'ipc ' + p.cmd + ' failed: ' + m.err, m.detail));
            return;
        }
        if (m.ev === 'hello' && !this.hello) { this.hello = m; this.emit('hello', m); return; }
        if (m.ev === 'error') this.lastError = m.code;
        if (typeof m.ev === 'string') this.emit('event', m.ev, m);
    }

    _closeWith(info) {
        if (this.closed) return;
        this.closed = true;
        const code = (info && info.code) || 'ECLOSED';
        this.pending.forEach(p => { clearTimeout(p.timer); p.reject(err('ECLOSED', 'ipc connection closed (' + (this.lastError || code) + ')')); });
        this.pending.clear();
        try { this.socket.destroy(); } catch (e) { /* ignore */ }
        this.emit('close', { code: this.lastError || code });
    }

    send(obj) {
        if (this.closed) throw err('ECLOSED', 'ipc connection closed');
        this.socket.write(encodeLine(obj, this.maxLine));
    }

    request(cmd, fields, ropts) {
        return new Promise((resolve, reject) => {
            if (this.closed) { reject(err('ECLOSED', 'ipc connection closed')); return; }
            const id = this.nextId;
            this.nextId = this.nextId >= 4294967295 ? 1 : this.nextId + 1;
            const msg = Object.assign({}, fields || {});
            msg.id = id;
            msg.cmd = cmd;
            let buf;
            try { buf = encodeLine(msg, this.maxLine); } catch (e) { reject(e); return; }
            const ms = ropts && ropts.timeoutMs > 0 ? ropts.timeoutMs : this.defaultTimeout;
            const timer = setTimeout(() => { this.pending.delete(id); reject(err('ETIMEDOUT', 'ipc ' + cmd + ' timed out')); }, ms);
            this.pending.set(id, { resolve: resolve, reject: reject, timer: timer, cmd: cmd });
            this.socket.write(buf);
        });
    }

    close() { this._closeWith({ code: 'ECLOSED' }); }
}

function connectIpc(opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
        const socket = net.connect(opts.path);
        const client = new IpcClient(socket, opts);
        const timer = setTimeout(() => { client.close(); reject(err('ETIMEDOUT', 'ipc hello timed out')); }, opts.timeoutMs > 0 ? opts.timeoutMs : 5000);
        client.once('hello', () => { clearTimeout(timer); resolve(client); });
        client.once('close', info => { clearTimeout(timer); reject(err(info.code === 'ECLOSED' ? 'ECLOSED' : info.code, 'ipc connection closed before hello (' + info.code + ')')); });
        socket.once('connect', () => {
            try { client.send({ cmd: 'hello', proto: opts.proto || 1, app: opts.app || 'cinedrive', version: opts.version || '0' }); } catch (e) { reject(e); }
        });
    });
}

module.exports = { connectIpc: connectIpc, IpcClient: IpcClient };
