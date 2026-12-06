// SPDX-License-Identifier: MIT
'use strict';
// Core-side client for player-ctl.sock (docs/PLAYER_CLIENT.md §3; ARCHITECTURE §5.3; ADR-0017 §3).
// Core hands the player a session: the stream URL and the TorrServer Basic credentials, in memory.
// Nothing here is logged; callers must not log the arguments either (ADR-0012 §8).
//
//   const { connectPlayerCtl } = require('../player_client/player_ctl_client');
//   const ctl = await connectPlayerCtl({ path, version });
//   await ctl.openSession({ session, url, auth: {user, password}, title, ttlMs: 60000 });
//   await ctl.revoke(session);   ctl.close();
//   await ctl.openSession(a, { timeoutMs: 5000 });   // per-call timeout (0.1.3)
// opts.timeoutMs bounds the connect + hello only; requests use opts.requestTimeoutMs (default 5000)
// or the per-call timeout. A short connect timeout (sources.find warm-up: 1.5 s) must never become
// the session.open timeout (0.1.3 car finding: «Открытие…» failed after ~1 s with ETIMEDOUT).
// Rejections: err.code = the player's code (bad_request, bad_url, ...), bad_args, ECLOSED, ETIMEDOUT.

const crypto = require('crypto');
const { connectIpc } = require('../ipc/ipc_client');
const P = require('./player_schemas');

function err(code, message, detail) {
    const e = new Error(message || code);
    e.code = code;
    if (detail) e.detail = detail;
    return e;
}

/** @returns {string} a new 128-bit session token (32 lowercase hex) */
function newSessionToken() { return crypto.randomBytes(16).toString('hex'); }

class PlayerCtlClient {
    constructor(ipc, opts) {
        this.ipc = ipc;
        this.hello = ipc.hello;
        this.timeoutMs = (opts && opts.requestTimeoutMs) || 5000;
        this.closed = false;
        ipc.on('close', () => { this.closed = true; });
    }
    _cmd(name, args, o) {
        const v = P.validateCommand(P.CTL_COMMANDS, name, args);
        // the detail names the field only: the value may be a URL with a key in it
        if (!v.ok) return Promise.reject(err('bad_args', 'player-ctl ' + name + ': ' + v.field + ' ' + v.reason, v.field));
        if (this.closed) return Promise.reject(err('ECLOSED', 'player-ctl connection closed'));
        return this.ipc.request(name, v.value, { timeoutMs: (o && o.timeoutMs > 0) ? o.timeoutMs : this.timeoutMs });
    }
    /** @param {Object} a @param {{timeoutMs?: number}} [o] */
    openSession(a, o) { return this._cmd('session.open', a, o); }
    revoke(session, o) { return this._cmd('session.revoke', { session: session }, o); }
    status(o) { return this._cmd('status', undefined, o); }
    close() { this.ipc.close(); }
}

function connectPlayerCtl(opts) {
    opts = opts || {};
    return connectIpc({ path: opts.path, proto: P.PROTO, app: 'cinedrive-core', version: opts.version || '0', timeoutMs: opts.timeoutMs || 5000 })
        .then(ipc => new PlayerCtlClient(ipc, opts));
}

module.exports = { connectPlayerCtl: connectPlayerCtl, PlayerCtlClient: PlayerCtlClient, newSessionToken: newSessionToken };
