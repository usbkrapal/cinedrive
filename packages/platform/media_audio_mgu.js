// SPDX-License-Identifier: MIT
'use strict';
// Car audio through BMW's MediaPlayer (ADR-0004, PLAYER_RESEARCH §2.1-2.2, D5, D7). UNVERIFIED ON CAR
// for CINEDRIVE: the interface names, methods and field shapes below are the ones media-client and
// RideTube use on cars (VERIFIED as code facts in PLAYER_RESEARCH); whether they work from our app uid
// on firmware 23w24 is U-A1, the tick cadence U-A2, the accepted codecs U-A3.
//
//   const a = createMguMediaAudio({ signals: ctx.signals, log });
//   await a.connect();                                   // AudioManager: OAPGenericMedia -> MediaSink_Front
//   await a.playFile(path, { startMs, atMs, fileId });   // playFile, then setTime(atMs - startMs)
//   a.on('clock', c => player.clock(c.elapsedMs, c.monoMs));   // media time of the film, CLOCK_MONOTONIC ms
//   await a.pause(); await a.resume(); await a.setTime(mediaMs);
//   await a.release();                                   // PAUSE, then our own connection goes
//
// Events: 'clock' {elapsedMs, monoMs, fileElapsedMs, totalMs, fileId?}, 'state' {state, reason?},
// 'routeLost' {reason}. Errors reject the call with err.code (audio_*), never throw into the UI.
// Written by us. AudioManager reply handling follows our own mgu-lampa browser_vehicle_audio.js (MIT,
// same authors); no media-client or RideTube code is copied.

const EventEmitter = require('events');
const { monoMs: defaultMono } = require('./platform_clock');

const AM_IFACE = 'org.genivi.am.commandinterface.CommandControl';
const AM_INSTANCE = '1';
const MP_IFACE = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const MP_INSTANCE = 'OapGenericMedia';
const SOURCE_RE = /oap.?generic.?media/i;
const SINK_RE = /mediasink.?front/i;
const MEDIA_DIR = '/run/cinedrive-media/';   // ARCHITECTURE §3 tmpfs; the player's --media-dir on the car

function aerr(code, msg) { const e = new Error(msg || code); e.code = code; return e; }
function list(reply) {
    if (Array.isArray(reply)) return reply.slice(0, 1024);
    if (reply && typeof reply === 'object') {
        const keys = Object.keys(reply);
        for (let i = 0; i < keys.length; i++) if (Array.isArray(reply[keys[i]])) return reply[keys[i]].slice(0, 1024);
    }
    throw aerr('audio_bad_reply', 'AudioManager reply is not a list');
}
function amOk(r) { return !!r && (r.amError === undefined || r.amError === 0 || r.amError === 'E_OK'); }
function amMissing(r) { return !!r && (r.amError === 8 || r.amError === 'E_NON_EXISTENT'); }
function connected(c) { return !!c && (c.connectionState === undefined || c.connectionState === 'CS_CONNECTED' || c.connectionState === 2); }
function validId(v) { return typeof v === 'number' && v % 1 === 0 && v > 0 && v <= 65535; }

/** A path the MediaPlayer may open: absolute, inside mediaDir, no '..', an .aac/.m4a file. */
function safeMediaPath(p, dir) {
    dir = dir || MEDIA_DIR;
    if (typeof p !== 'string' || p.length === 0 || p.length > 1024 || p.indexOf('\0') >= 0) return false;
    if (p.indexOf(dir) !== 0 || p.split('/').indexOf('..') >= 0) return false;
    return /\.(aac|m4a)$/i.test(p);
}

class MguMediaAudio extends EventEmitter {
    constructor(opts) {
        super();
        opts = opts || {};
        this.signals = opts.signals || null;
        this.log = opts.log || null;
        this.monoMs = opts.monoMs || defaultMono;
        this.now = opts.now || Date.now;
        this.t = {
            setTimeout: opts.setTimeout || setTimeout, clearTimeout: opts.clearTimeout || clearTimeout,
            setInterval: opts.setInterval || setInterval, clearInterval: opts.clearInterval || clearInterval
        };
        this.waitMs = opts.waitMs || 8000;
        this.pollMs = opts.pollMs || 500;            // D7: poll fallback when no currentItemTime event comes
        this.connectPollMs = opts.connectPollMs || 100;
        this.routeCheckMs = opts.routeCheckMs || 5000;
        this.kickMs = opts.kickMs || 2000;           // no tick this long after playFile: one PLAY press
        this.mediaDir = opts.mediaDir || MEDIA_DIR;
        this.state = 'idle';
        this.am = null; this.mp = null;
        this.conn = null; this.sinkId = null; this.sourceId = null;
        this.file = null;          // {path, startMs, fileId?}
        this.settle = null;        // {ms, until}: ticks from before our setTime
        this.lastTickAt = 0; this.lastElapsed = null; this.lastMono = 0;
        this.queue = Promise.resolve();
        this.timer = null; this.routeTimer = null; this.kickTimer = null;
        this.subscribed = false;
    }

    _warn(m) { try { if (this.log && this.log.warn) this.log.warn('media audio: ' + m); } catch (e) { /* never */ } }
    _info(m) { try { if (this.log && this.log.info) this.log.info('media audio: ' + m); } catch (e) { /* never */ } }
    _set(state, reason) {
        if (this.state === state) return;
        this.state = state;
        this.emit('state', reason ? { state: state, reason: reason } : { state: state });
    }
    _task(fn) {
        const run = () => fn();
        const p = this.queue.then(run, run);
        this.queue = p.catch(() => {});
        return p;
    }
    _timeout(p, ms, what) {
        return new Promise((resolve, reject) => {
            const tm = this.t.setTimeout(() => reject(aerr('audio_timeout', what + ': no answer')), ms);
            Promise.resolve(p).then(v => { this.t.clearTimeout(tm); resolve(v); }, e => { this.t.clearTimeout(tm); reject(e); });
        });
    }
    _call(px, method, params, ms) {
        const s = this.signals;
        let p;
        try { p = s.call(px, method, params || {}, ms || this.waitMs); } catch (e) { p = Promise.reject(e); }
        return this._timeout(p, (ms || this.waitMs) + 2000, method);
    }
    _proxy(iface, inst) {
        const s = this.signals;
        if (!s || typeof s.proxy !== 'function' || typeof s.call !== 'function' || typeof s.onAvailable !== 'function') {
            return Promise.reject(aerr('audio_unavailable', 'no SOME/IP on this platform'));
        }
        return this._timeout(Promise.resolve().then(() => s.proxy(iface, inst)), this.waitMs, 'proxy ' + iface).then(px => new Promise((resolve, reject) => {
            let done = false;
            const tm = this.t.setTimeout(() => { if (!done) { done = true; reject(aerr('audio_unavailable', iface + ' not offered or not allowed')); } }, this.waitMs);
            Promise.resolve(s.onAvailable(px, a => {
                if (a && !done) { done = true; this.t.clearTimeout(tm); resolve(px); }
                else if (!a && done && iface === AM_IFACE && this.conn !== null) {
                    // AudioManager restarted: connection ids are void, never act on them again
                    this.conn = null;
                    this._lost('audiomanager_restart');
                } else if (!a && done && iface === MP_IFACE && this.mp === px) {
                    // MediaPlayer restarted: the proxy and its subscription are stale; the next playFile
                    // builds them again (UNVERIFIED ON CAR whether a restart keeps the proxy usable)
                    this.mp = null;
                    this.subscribed = false;
                    if (this.file && (this.state === 'playing' || this.state === 'paused')) this._lost('mediaplayer_restart');
                }
            })).catch(() => {});
        }));
    }
    _lost(reason) {
        this._stopTimers();
        this._set('suspended', reason);
        this.emit('routeLost', { reason: reason });
    }
    _stopTimers() {
        if (this.timer) { this.t.clearInterval(this.timer); this.timer = null; }
        if (this.routeTimer) { this.t.clearInterval(this.routeTimer); this.routeTimer = null; }
        if (this.kickTimer) { this.t.clearTimeout(this.kickTimer); this.kickTimer = null; }
    }

    /** AudioManager route: our source (OAPGenericMedia) on the front media sink. */
    connect() {
        return this._task(async () => {
            if (this.conn !== null && (this.state === 'connected' || this.state === 'playing' || this.state === 'paused')) return { connected: true };
            this._set('connecting');
            try {
                if (!this.am) this.am = await this._proxy(AM_IFACE, AM_INSTANCE);
                const sources = list(await this._call(this.am, 'getListMainSources'));
                const sinks = list(await this._call(this.am, 'getListMainSinks'));
                const src = sources.filter(x => x && typeof x.name === 'string' && SOURCE_RE.test(x.name));
                const snk = sinks.filter(x => x && typeof x.name === 'string' && SINK_RE.test(x.name));
                if (src.length !== 1 || !validId(src[0].sourceID)) throw aerr('audio_no_source', 'no unique OAPGenericMedia source');
                if (snk.length < 1 || !validId(snk[0].sinkID)) throw aerr('audio_no_sink', 'no MediaSink_Front');
                this.sourceId = src[0].sourceID; this.sinkId = snk[0].sinkID;
                // an old connection of the same source on that sink (a killed run, or another OAP app on
                // the shared source) makes the AudioManager refuse ours: it goes first
                const conns = list(await this._call(this.am, 'getListMainConnections'));
                const stale = conns.filter(c => c && c.sourceID === this.sourceId && c.sinkID === this.sinkId && validId(c.mainConnectionID));
                for (let i = 0; i < stale.length; i++) {
                    const r = await this._call(this.am, 'disconnect', { mainConnectionID: stale[i].mainConnectionID });
                    if (!amOk(r) && !amMissing(r)) throw aerr('audio_takeover_refused', 'old connection stays');
                }
                let r = await this._call(this.am, 'connect', { sourceID: this.sourceId, sinkID: this.sinkId });
                if (!amOk(r) || !validId(r.mainConnectionID)) {
                    await new Promise(res => this.t.setTimeout(res, this.connectPollMs * 5));
                    r = await this._call(this.am, 'connect', { sourceID: this.sourceId, sinkID: this.sinkId });
                }
                if (!amOk(r) || !validId(r.mainConnectionID)) throw aerr('audio_connect_refused', 'AudioManager refused the connection');
                this.conn = r.mainConnectionID;
                const until = this.now() + this.waitMs;
                for (;;) {
                    const c = list(await this._call(this.am, 'getListMainConnections')).filter(x => x && x.mainConnectionID === this.conn)[0];
                    if (c && c.sourceID === this.sourceId && c.sinkID === this.sinkId && connected(c)) break;
                    if (this.now() >= until) throw aerr('audio_connect_timeout', 'connection not established');
                    await new Promise(res => this.t.setTimeout(res, this.connectPollMs));
                }
                this._info('route connected');
                this._set('connected');
                return { connected: true };
            } catch (e) {
                await this._disconnectOwn().catch(() => {});
                this._set('error', e.code || 'audio_error');
                throw e.code ? e : aerr('audio_error', String(e && e.message || e));
            }
        });
    }

    async _mp() {
        if (this.mp) return this.mp;
        this.mp = await this._proxy(MP_IFACE, MP_INSTANCE);
        if (!this.subscribed && typeof this.signals.on === 'function') {
            this.subscribed = true;
            Promise.resolve(this.signals.on(this.mp, 'currentItemTime', v => this._onTime(v, 'event'), this.log)).catch(e => this._warn('subscribe currentItemTime: ' + (e && e.message || e)));
        }
        return this.mp;
    }

    _button(b) {
        return this._call(this.mp, 'sendButtonEvent', { button: b, action: 'PRESS' }, 4000)
            .then(() => this._call(this.mp, 'sendButtonEvent', { button: b, action: 'RELEASE' }, 4000));
    }

    _onTime(v, how) {
        if (this.state !== 'playing' || !this.file || !v || typeof v.elapsed !== 'number' || !isFinite(v.elapsed) || v.elapsed < 0) return;
        if (!(typeof v.total === 'number' && v.total > 1)) return;     // {elapsed:0,total:1} right after playFile
        const t = this.now();
        if (this.settle) {
            // before our setTime landed (forward or backward seek): ticks far from the target are old
            if (t < this.settle.until && Math.abs(v.elapsed - this.settle.ms) > 2000) return;
            this.settle = null;
        }
        this.lastTickAt = t;
        if (this.kickTimer) { this.t.clearTimeout(this.kickTimer); this.kickTimer = null; }
        const mono = this.monoMs();
        this.lastElapsed = v.elapsed; this.lastMono = mono;
        const c = { elapsedMs: Math.max(0, Math.round(this.file.startMs + v.elapsed)), monoMs: mono, fileElapsedMs: v.elapsed, totalMs: v.total, via: how };
        if (this.file.fileId !== undefined) c.fileId = this.file.fileId;      // the player drops ticks of a deleted file
        this.emit('clock', c);
    }

    _poll() {
        if (this.state !== 'playing' || !this.mp || typeof this.mp.getValue !== 'function') return;
        if (this.now() - this.lastTickAt < this.pollMs * 2) return;
        const mp = this.mp;
        new Promise(res => setImmediate(() => res(mp.getValue('currentItemTime', 3000))))
            .then(v => this._onTime(v, 'poll'), () => {});
    }

    _checkRoute() {
        if (this.conn === null || !this.am) return;
        const conn = this.conn;
        this._call(this.am, 'getListMainConnections').then(l => {
            if (this.conn !== conn) return;          // re-connected or released meanwhile
            const c = list(l).filter(x => x && x.mainConnectionID === conn)[0];
            if (!c || c.sourceID !== this.sourceId || c.sinkID !== this.sinkId) { this.conn = null; this._lost('connection_gone'); }
            else if (!connected(c)) this._lost('car_holds_sound');
        }).catch(e => this._warn('route check: ' + (e && e.code || e)));
    }

    _startTimers() {
        if (!this.timer) this.timer = this.t.setInterval(() => this._poll(), this.pollMs);
        if (!this.routeTimer) this.routeTimer = this.t.setInterval(() => this._checkRoute(), this.routeCheckMs);
    }

    /** Open an audio file of the player. opts.startMs: media time of its first sample; opts.atMs: where to play. */
    playFile(path, opts) {
        opts = opts || {};
        return this._task(async () => {
            if (!safeMediaPath(path, this.mediaDir)) throw aerr('audio_bad_path', 'audio file outside the media folder');
            const startMs = typeof opts.startMs === 'number' && isFinite(opts.startMs) ? opts.startMs : 0;
            if (this.conn === null) throw aerr('audio_not_connected', 'connect() first');
            await this._mp();
            const r = await this._call(this.mp, 'playFile', { path: path, languageCode: 0 });
            if (r && r.amError !== undefined && !amOk(r)) throw aerr('audio_play_refused', 'playFile refused');
            this.file = { path: path, startMs: startMs, fileId: Number.isInteger(opts.fileId) && opts.fileId >= 0 ? opts.fileId : undefined };
            const target = typeof opts.atMs === 'number' && isFinite(opts.atMs) ? Math.max(0, Math.round(opts.atMs - startMs)) : 0;
            if (target > 0) {
                await this._call(this.mp, 'setTime', { newTimeElapsed: target });
                this.settle = { ms: target, until: this.now() + 3000 };
            } else this.settle = null;
            this.lastTickAt = this.now();
            this._set('playing');
            this._startTimers();
            if (this.kickTimer) this.t.clearTimeout(this.kickTimer);
            this.kickTimer = this.t.setTimeout(() => {
                this.kickTimer = null;
                if (this.state === 'playing') this._button('PLAY').catch(e => this._warn('PLAY: ' + (e && e.code || e)));
            }, this.kickMs);
            this._info('playFile ' + path.split('/').pop() + (target ? ' at ' + target + ' ms' : ''));
            return { fileElapsedMs: target };
        });
    }

    /** Seek inside the current file (media time). */
    setTime(mediaMs) {
        return this._task(async () => {
            if (!this.file || !this.mp) throw aerr('audio_no_file', 'no file playing');
            const target = Math.max(0, Math.round(mediaMs - this.file.startMs));
            await this._call(this.mp, 'setTime', { newTimeElapsed: target });
            this.settle = { ms: target, until: this.now() + 3000 };
            return { fileElapsedMs: target };
        });
    }

    pause() {
        return this._task(async () => {
            if (!this.mp || !this.file) return { paused: false };
            await this._button('PAUSE');
            if (this.state === 'playing') this._set('paused');
            return { paused: true };
        });
    }

    resume() {
        return this._task(async () => {
            // after a route loss PLAY would play into nothing: the caller must connect() + playFile() again
            if (this.conn === null || this.state === 'suspended') throw aerr('audio_not_connected', 'no audio route: connect() and playFile() again');
            if (!this.mp || !this.file) return { playing: false };
            await this._button('PLAY');
            this.lastTickAt = this.now();
            this._set('playing');
            this._startTimers();
            return { playing: true };
        });
    }

    async _disconnectOwn() {
        if (this.conn === null || !this.am) { this.conn = null; return; }
        const own = this.conn;
        this.conn = null;
        const l = list(await this._call(this.am, 'getListMainConnections'));
        const c = l.filter(x => x && x.mainConnectionID === own)[0];
        // ids can be reused after an AudioManager restart: only our exact source/sink identity goes
        if (c && c.sourceID === this.sourceId && c.sinkID === this.sinkId) {
            const r = await this._call(this.am, 'disconnect', { mainConnectionID: own });
            if (!amOk(r) && !amMissing(r)) throw aerr('audio_release_refused', 'disconnect refused');
        }
    }

    /** Stop the sound and drop our connection. Never touches other sources' connections. */
    release() {
        return this._task(async () => {
            this._stopTimers();
            if (this.mp && this.file) await this._button('PAUSE').catch(e => this._warn('PAUSE: ' + (e && e.code || e)));
            this.file = null;
            try { await this._disconnectOwn(); } finally { this._set('idle'); }
            return { released: true };
        });
    }

    snapshot() {
        return { state: this.state, connected: this.conn !== null, file: this.file ? this.file.path.split('/').pop() : null, lastElapsed: this.lastElapsed };
    }
}

function createMguMediaAudio(opts) { return new MguMediaAudio(opts); }

module.exports = { createMguMediaAudio, MguMediaAudio, safeMediaPath, AM_IFACE, AM_INSTANCE, MP_IFACE, MP_INSTANCE, MEDIA_DIR };
