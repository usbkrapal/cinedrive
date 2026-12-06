// SPDX-License-Identifier: MIT
'use strict';
// Emulator car audio: the same API and events as media_audio_mgu.js, but nothing is played. The
// "MediaPlayer" clock is simulated from the wall clock: after playFile + setTime it counts up while
// playing and stands still while paused, and 'clock' events go out every tickMs (like currentItemTime).
// opts.logCalls logs each call (file basename only). Playing the ADTS file through a host audio player
// (ARCHITECTURE §10.1) is not done: the UI process does not spawn host programs.
// Paths get the same check as on the car (safeMediaPath: inside opts.mediaDir, default
// /run/cinedrive-media/, no '..', .aac/.m4a), so a wrong --media-dir or extension shows up here too.

const EventEmitter = require('events');
const { monoMs: defaultMono } = require('./platform_clock');
const { safeMediaPath, MEDIA_DIR } = require('./media_audio_mgu');

function aerr(code, msg) { const e = new Error(msg || code); e.code = code; return e; }

class EmuMediaAudio extends EventEmitter {
    constructor(opts) {
        super();
        opts = opts || {};
        this.log = opts.log || null;
        this.logCalls = !!opts.logCalls;
        this.monoMs = opts.monoMs || defaultMono;
        this.now = opts.now || Date.now;
        this.t = { setInterval: opts.setInterval || setInterval, clearInterval: opts.clearInterval || clearInterval };
        this.tickMs = opts.tickMs || 500;
        this.mediaDir = typeof opts.mediaDir === 'string' && opts.mediaDir.charAt(0) === '/'
            ? (opts.mediaDir.slice(-1) === '/' ? opts.mediaDir : opts.mediaDir + '/') : MEDIA_DIR;
        this.failConnect = opts.failConnect || null;   // test knob: an audio_* code connect() rejects with
        this.state = 'idle';
        this.connected = false;
        this.file = null;
        this.base = 0;        // file elapsed ms at `since`
        this.since = 0;
        this.timer = null;
        this.calls = [];
    }

    _log(m) {
        this.calls.push(m);
        if (this.calls.length > 200) this.calls.shift();
        if (this.logCalls) { try { if (this.log && this.log.info) this.log.info('emu audio: ' + m); } catch (e) { /* never */ } }
    }
    _set(state, reason) {
        if (this.state === state) return;
        this.state = state;
        this.emit('state', reason ? { state: state, reason: reason } : { state: state });
    }
    _elapsed() { return this.state === 'playing' ? this.base + (this.now() - this.since) : this.base; }
    _tick() {
        if (this.state !== 'playing' || !this.file) return;
        const e = Math.max(0, Math.round(this._elapsed()));
        const c = { elapsedMs: Math.max(0, Math.round(this.file.startMs + e)), monoMs: this.monoMs(), fileElapsedMs: e, totalMs: e + 60000, via: 'emu' };
        if (this.file.fileId !== undefined) c.fileId = this.file.fileId;
        this.emit('clock', c);
    }
    _timer(on) {
        if (on && !this.timer) {
            this.timer = this.t.setInterval(() => this._tick(), this.tickMs);
            if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
        } else if (!on && this.timer) { this.t.clearInterval(this.timer); this.timer = null; }
    }

    connect() {
        this._log('connect');
        if (this.failConnect) { this._set('error', this.failConnect); return Promise.reject(aerr(this.failConnect, 'emulator: connect refused (test knob)')); }
        this.connected = true;
        if (this.state === 'idle' || this.state === 'error' || this.state === 'suspended') this._set('connected');
        return Promise.resolve({ connected: true });
    }

    playFile(path, opts) {
        opts = opts || {};
        if (!safeMediaPath(path, this.mediaDir)) return Promise.reject(aerr('audio_bad_path', 'audio file outside the media folder'));
        if (!this.connected) return Promise.reject(aerr('audio_not_connected', 'connect() first'));
        const startMs = typeof opts.startMs === 'number' && isFinite(opts.startMs) ? opts.startMs : 0;
        const target = typeof opts.atMs === 'number' && isFinite(opts.atMs) ? Math.max(0, Math.round(opts.atMs - startMs)) : 0;
        this.file = { path: path, startMs: startMs, fileId: Number.isInteger(opts.fileId) && opts.fileId >= 0 ? opts.fileId : undefined };
        this.base = target; this.since = this.now();
        this._log('playFile ' + path.split('/').pop() + ' at ' + target);
        this._set('playing');
        this._timer(true);
        return Promise.resolve({ fileElapsedMs: target });
    }

    setTime(mediaMs) {
        if (!this.file) return Promise.reject(aerr('audio_no_file', 'no file playing'));
        this.base = Math.max(0, Math.round(mediaMs - this.file.startMs)); this.since = this.now();
        this._log('setTime ' + this.base);
        return Promise.resolve({ fileElapsedMs: this.base });
    }

    pause() {
        if (!this.file) return Promise.resolve({ paused: false });
        this.base = this._elapsed(); this.since = this.now();
        this._log('pause');
        this._set('paused');
        return Promise.resolve({ paused: true });
    }

    resume() {
        if (!this.connected) return Promise.reject(aerr('audio_not_connected', 'no audio route: connect() and playFile() again'));
        if (!this.file) return Promise.resolve({ playing: false });
        this.since = this.now();
        this._log('resume');
        this._set('playing');
        this._timer(true);
        return Promise.resolve({ playing: true });
    }

    release() {
        this._log('release');
        this._timer(false);
        this.file = null; this.connected = false;
        this._set('idle');
        return Promise.resolve({ released: true });
    }

    /** Test/dev knob: the car takes the sound away (phone call, another source). */
    simulateRouteLost(reason) {
        this._timer(false);
        this.connected = false;
        this._set('suspended', reason || 'car_holds_sound');
        this.emit('routeLost', { reason: reason || 'car_holds_sound' });
    }

    snapshot() {
        return { state: this.state, connected: this.connected, file: this.file ? this.file.path.split('/').pop() : null, lastElapsed: this.file ? Math.round(this._elapsed()) : null };
    }
}

function createEmuMediaAudio(opts) { return new EmuMediaAudio(opts); }

module.exports = { createEmuMediaAudio, EmuMediaAudio };
