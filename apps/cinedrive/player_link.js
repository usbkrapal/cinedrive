// SPDX-License-Identifier: MIT
'use strict';
// The UI's connection to cinedrive-playerd (docs/PLAYER_CLIENT.md), opened when playback starts and kept
// while the player lives. Core opens the session (playback.prepare -> player-ctl.sock session.open); the
// UI opens it here with the one-use token. The UI never sees a URL or TorrServer credentials.
// A player that closes the connection (crash, restart) is reported as 'close'; the next ensure()
// connects again (a new session is needed: tokens are single-use).
const EventEmitter = require('events');

class PlayerLink extends EventEmitter {
    /** @param {{path?: string, connect?: function(Object): Promise<Object>, log?: Object, version?: string}} opts */
    constructor(opts) {
        super();
        const o = opts || {};
        this.path = o.path || '';
        this.connectFn = o.connect || null;
        this.log = o.log || { info() {}, warn() {} };
        this.version = o.version || '0';
        this.client = null;
        this.pending = null;
    }
    /** @returns {Promise<Object>} a connected PlayerClient */
    ensure() {
        if (this.client && !this.client.closed) return Promise.resolve(this.client);
        if (this.pending) return this.pending;
        if (!this.connectFn || !this.path) { const e = new Error('no player socket configured'); e.code = 'player_down'; return Promise.reject(e); }
        let p;
        try { p = this.connectFn({ path: this.path, version: this.version, timeoutMs: 5000 }); } catch (e) { p = Promise.reject(e); }
        this.pending = Promise.resolve(p).then(c => {
            this.pending = null;
            this.client = c;
            c.on('close', info => { if (this.client === c) { this.client = null; this.log.warn('player: connection closed'); this.emit('close', info); } });
            this.log.info('player: connected' + (c.hello && c.hello.version ? ' (' + c.hello.version + ')' : ''));
            return c;
        }, e => {
            this.pending = null;
            const err = new Error('player unreachable: ' + (e && (e.code || e.message)));
            err.code = 'player_down';
            throw err;
        });
        return this.pending;
    }
    get version_() { return this.client && this.client.hello ? this.client.hello.version : null; }
    close() { if (this.client) { const c = this.client; this.client = null; try { c.close(); } catch (e) { /* closed */ } } }
}

module.exports = { PlayerLink: PlayerLink };
