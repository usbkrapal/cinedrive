// SPDX-License-Identifier: MIT
'use strict';
// Emulator PCM route: the REAL route (pcm_route_mgu.js) on the emulated AudioManager + MediaPlayer of
// emu_media_player.js (source 287 CarLifeMedia, RoutingControlObserver, MediaSink_Front 1024), so the emulator and
// the desk tests run the code the car runs. Nothing is audible and no samples pass here.
// opts.logCalls logs each car call (file basename only); opts.mediaDir is the player's --media-dir (the card's folder;
// default /run/cinedrive-media/); opts.emu passes switches of emu_media_player.js. A kit signals object in opts is
// never used: this class cannot reach a head unit.
// Test knobs (desk tests only; dev/emu.js has no panel of its own for them): simulateRouteLost(reason)
// (car_holds_sound: a call; connection_gone: another source), simulateSuspend(ms) (held for ms, then given back),
// failConnect[dev] = 'audio_*' code, setCarLife(on). A call by hand: the simulator's «car» panel (dev/simulator,
// hu_preload.js holds the connections of this emulated car the same way).

const { MguPcmRoute } = require('./pcm_route_mgu');
const { MEDIA_DIR } = require('./media_audio_mgu');
const { createEmuMediaPlayer } = require('./emu_media_player');

function aerr(code, msg) { const e = new Error(msg || code); e.code = code; return e; }

class EmuPcmRoute extends MguPcmRoute {
    constructor(opts) {
        opts = opts || {};
        const calls = [], log = opts.log || null;
        const onCall = c => {
            const line = c.replace(/^(playFile:).*\//, '$1');
            calls.push(line);
            if (calls.length > 200) calls.shift();
            if (opts.logCalls && !/^getValue|^getList/.test(line)) { try { if (log && log.info) log.info('emu audio: ' + line); } catch (e) { /* never */ } }
        };
        const car = createEmuMediaPlayer(Object.assign({ now: opts.now, setInterval: opts.setInterval, setTimeout: opts.setTimeout, onCall: onCall }, opts.emu || {}));
        const dir = typeof opts.mediaDir === 'string' && opts.mediaDir.charAt(0) === '/' ? (opts.mediaDir.slice(-1) === '/' ? opts.mediaDir : opts.mediaDir + '/') : MEDIA_DIR;
        super(Object.assign({}, opts, { signals: car, mediaDir: dir }));
        this.emu = car;
        this.calls = calls;
        this.failConnect = Object.assign({}, opts.failConnect || {});      // {media_sink: 'audio_connect_refused', ...}
        this.held = null;
    }
    connect(dev) {
        const code = this.failConnect && this.failConnect[dev];
        if (code) return Promise.reject(aerr(code, 'emulator: connect refused (test knob)'));
        return super.connect(dev);
    }
    /** The car takes the sound: 'car_holds_sound' (a call: suspended) or 'connection_gone' (another source). */
    simulateRouteLost(reason) { this.emu.takeRoute(reason || 'car_holds_sound'); this._look(); }
    /** A call of ms: our connection is suspended, then given back. */
    simulateSuspend(ms) {
        if (this.held) this.t.clearTimeout(this.held);
        this.emu.takeRoute('car_holds_sound');
        this._look();
        this.held = this.t.setTimeout(() => { this.held = null; this.emu.giveBack(); this._look(); }, ms > 0 ? ms : 0);
        if (this.held && this.held.unref) this.held.unref();
    }
    setCarLife(on) { this.emu.setCarLife(on === true); }
}

function createEmuPcmRoute(opts) { return new EmuPcmRoute(opts); }

module.exports = { createEmuPcmRoute, EmuPcmRoute };
