// SPDX-License-Identifier: MIT
'use strict';
// Emulator car audio: the REAL adapter (media_audio_mgu.js) on the emulated AudioManager + MediaPlayer of
// emu_media_player.js, so the emulator and the desk tests run the code the car runs. Nothing is audible.
// The emulated player reads the player's ADTS files to know their length and, like the car, plays only what
// was in the file when it was opened.
// opts.logCalls logs each car call (file basename only); opts.mediaDir is the player's --media-dir
// (default /run/cinedrive-media/; same path check as on the car); opts.emu passes switches of
// emu_media_player.js. A kit signals object in opts is never used: this class cannot reach a head unit.

const { MguMediaAudio, MEDIA_DIR } = require('./media_audio_mgu');
const { createEmuMediaPlayer } = require('./emu_media_player');

function aerr(code, msg) { const e = new Error(msg || code); e.code = code; return e; }

class EmuMediaAudio extends MguMediaAudio {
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
        this.failConnect = opts.failConnect || null;   // test knob: an audio_* code connect() rejects with
    }
    _connect(epoch) {
        if (!this.failConnect) return super._connect(epoch);
        this._set('error', this.failConnect);
        return Promise.reject(aerr(this.failConnect, 'emulator: connect refused (test knob)'));
    }
    /** Test/dev knob: the car takes the sound away: 'car_holds_sound' (a call) or 'connection_gone' (another source). */
    simulateRouteLost(reason) {
        this.emu.takeRoute(reason || 'car_holds_sound');
        return this._checkRoute();
    }
}

function createEmuMediaAudio(opts) { return new EmuMediaAudio(opts); }

module.exports = { createEmuMediaAudio, EmuMediaAudio };
