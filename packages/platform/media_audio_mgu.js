// SPDX-License-Identifier: MIT
'use strict';
// Car audio through BMW's MediaPlayer (ADR-0004, PLAYER_RESEARCH §2.1-2.2). Interface names, methods and
// field shapes are the ones media-client and RideTube use on cars. First car run of 0.1.3: the route
// connects and playFile starts, then the sound stops at the length the file had when it was opened. So this
// adapter only gets finished files, and only an ADVANCING currentItemTime counts as playback.
//
//   const a = createMguMediaAudio({ signals: ctx.signals, log });
//   await a.reconnect();                          // a fresh AudioManager route OAPGenericMedia -> MediaSink_Front
//   await a.playFile(path, { fileId, startMs, lenMs, final });     // then 'started' or 'stalled' {start: true}
//   await a.quiet();                              // silence, the route kept only while the silence is proven
//   await a.release();                            // PAUSE, our connection goes; safe in any state, twice too
//   a.shutdown();                                 // the app ends: release() at once, nothing starts after it
//
// connect()/reconnect()/playFile() waiting or running when quiet(), release() or a newer reconnect() is called
// reject with audio_aborted, so no sound starts after the caller changed its mind.
// Events: 'clock' {fileId, fileElapsedMs (raw), totalMs, endMs, monoMs, errMs, via, sync} advancing readings only;
// monoMs is when that value was true, +-errMs; sync false: errMs is not known yet; sure false: it still gets smaller.
// 'started' {fileId, startMonoMs (first estimate), firstMs}; 'stalled' {fileId, start, elapsed, total, mpState};
// 'fileEnd' {fileId}; 'mpState' {state}; 'routeLost' {reason, healthy} (car_holds_sound also from the watch after quiet()); 'state' {state, reason?}.
// Errors reject the call with err.code (audio_*), never throw into the UI.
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

const KICK_MS = 2000;        // not started by then: one PLAY press, only when playerState is known and not PLAY
const START_MS = 3500;       // not started by then: 'stalled' {start: true}
const STALL_MS = 2000;       // no advancing reading this long
const CONFIRM_MS = 300;      // STOP / PAUSE must still be there after this
const POLL_AFTER_MS = 700;   // no advancing event this long: ask the getter
const READINGS = 8;          // the file's start time is worked out from this many last readings
const FRESH_MS = 40;         // ... or from fewer, once it is known this well
const EVENT_READINGS = 3, EVENT_ERR_MS = 30;
const EDGE_POLL_MS = 60, EDGES = 8, REST_MS = 1200, BURST_MS = 1200;
const LOOK_MS = 1500;        // a file after a sounding one is not started by then: look at the route
const HEALTHY_MS = 3000;     // the sound advanced within this: a lost route means another source was chosen
const STALE_MS = 600;        // an event this much older than the others: the player really paused
const PAST_END_MS = 500;     // this long past the end of our own file without a reading: it has ended
const QUIET_CALL_MS = 1200;
const HELD_MS = 750;         // a route the car holds must still be held after this: a short warning tone is no call
// must be silent (_silence): all times count from its first moment, none waits for an answer
const LOOK_MS_FAST = 250, LOOK_MS_SLOW = 2000, FAST_FOR_MS = 2600;     // fast for this long after the last press: longer than a slow update
const STOP_GAP_MS = 450;     // a button gets this long before the next step
const GIVE_UP_MS = 1500;     // no sign of silence by then: our connection goes
const GIVE_UP_LATE_MS = 2400;    // signs, but no proof by then: the same
const STILL_MS = 600;        // proof: the time stands still this long and playerState says PAUSE or STOP ...
const STILL_BLIND_MS = 1750; // ... or this long when playerState tells nothing (with calls of 0.1 s there is time for it)
const ANSWER_MS = 1500;
const VERIFY_MS = 500;       // after an accepted disconnect: is the connection really gone?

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
/** The car took the sound for now (a call). CS_CONNECTING is none: how long a normal connect takes is not known. */
function suspended(c) { return !!c && (c.connectionState === 'CS_SUSPENDED' || c.connectionState === 5); }
/** PLAYER_STATE_PLAY / PLAY / {value: ...} -> PLAY, STOP, PAUSE, ...; numbers (unknown enum order) -> 'unknown'. */
function mpStateName(v) {
    if (v && typeof v === 'object') v = v.playerState !== undefined ? v.playerState : v.value;
    return typeof v === 'string' && /^[A-Z_]{2,40}$/.test(v) ? v.replace(/^PLAYER_STATE_/, '').replace(/^UNKNOWN$/, 'unknown') : 'unknown';
}
function unref(t) { if (t && typeof t.unref === 'function') t.unref(); return t; }
function validId(v) { return typeof v === 'number' && v % 1 === 0 && v > 0 && v <= 65535; }

/** A path the MediaPlayer may open: absolute, inside mediaDir, no '..', an .aac/.m4a file. */
function safeMediaPath(p, dir) {
    dir = dir || MEDIA_DIR;
    if (dir.charAt(dir.length - 1) !== '/') dir += '/';   // a sibling folder with the same prefix is outside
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
        this.t = {
            setTimeout: opts.setTimeout || setTimeout, clearTimeout: opts.clearTimeout || clearTimeout,
            setInterval: opts.setInterval || setInterval, clearInterval: opts.clearInterval || clearInterval
        };
        this.waitMs = opts.waitMs || 8000;
        this.watchMs = opts.watchMs || 500;          // deadlines: start, stall
        this.connectPollMs = opts.connectPollMs || 100;
        this.retryMs = opts.retryMs || [500, 1000, 2000];   // a refused AudioManager connect is asked again after these
        this.routeCheckMs = opts.routeCheckMs || 1000;
        this.mediaDir = opts.mediaDir || MEDIA_DIR;
        this.state = 'idle';                         // idle connecting connected playing quiet suspended error
        this.am = null; this.mp = null;
        this.conn = null; this.sinkId = null; this.sourceId = null;
        this.file = null;          // the file given to the last playFile, see playFile()
        this.touched = false;      // playFile was called on this connection: the MediaPlayer may be sounding
        this.epoch = 0;            // raised by quiet / release / reconnect: older starts abort
        this.giveWay = null;       // ends the wait for a playFile answer when the epoch changes
        this.mute = null;          // must be silent: see _silence(); only a new start ends it
        this.drops = [];           // connections given up, until the AudioManager confirms each
        this.pressing = Promise.resolve();
        this.closed = false;
        this.mpState = 'unknown';
        this.stats = { events: 0, polls: 0, routes: 0, lost: 0, presses: 0 };
        this.queue = Promise.resolve();
        this.timer = null; this.routeTimer = null;
        this.asking = false; this.heldSince = null; this.routeWarned = false;
        this.pollTimer = null;
        this.heardMono = null;     // last advancing reading on this connection, any file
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
    /** Whatever was started before is void; a playFile without an answer must not hold the queue. */
    _bump() { this.epoch++; if (this.giveWay) this.giveWay(); return this.epoch; }
    _fresh(epoch) { if (epoch !== this.epoch) throw aerr('audio_aborted', 'superseded'); }
    _sleep(ms) { return new Promise(res => this.t.setTimeout(res, ms)); }
    _timeout(p, ms, what) {
        return new Promise((resolve, reject) => {
            const tm = this.t.setTimeout(() => reject(aerr('audio_timeout', what + ': no answer')), ms);
            Promise.resolve(p).then(v => { this.t.clearTimeout(tm); resolve(v); }, e => { this.t.clearTimeout(tm); reject(e); });
        });
    }
    /** A native call from its own tick; what it throws is a rejection, never an exception of the UI process. */
    _native(fn) { return new Promise((resolve, reject) => setImmediate(() => { try { resolve(fn()); } catch (e) { reject(e); } })); }
    /**
     * urgent: what makes silence. The kit sends one call at a time and waits for its answer (signals.js
     * nativeTick), so an unanswered playFile would hold PAUSE back for seconds: these go to the proxy directly,
     * as the getters always do. UNVERIFIED ON CAR: two method calls under way at once.
     */
    _call(px, method, params, ms, urgent) {
        const s = this.signals;
        let p;
        if (urgent && px && typeof px.callMethod === 'function') p = this._native(() => px.callMethod(method, params || {}, ms));
        else try { p = s.call(px, method, params || {}, ms || this.waitMs); } catch (e) { p = Promise.reject(e); }
        return this._timeout(p, ms || this.waitMs + 2000, method);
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
                else if (!a && done && iface === AM_IFACE) {
                    // AudioManager restarted: ids may be void or reused. Ours goes only if the list still shows it as ours.
                    this.drops.forEach(d => { d.suspect = true; });
                    if (this.conn === null) return;
                    this._drop(true);
                    if (!this.mute) this._lost('audiomanager_restart', false);
                } else if (!a && done && iface === MP_IFACE && this.mp === px) {
                    // MediaPlayer restarted: the proxy and its subscription are stale; the next playFile
                    // builds them again (UNVERIFIED ON CAR whether a restart keeps the proxy usable)
                    this.mp = null;
                    this.subscribed = false;
                    if (this.file && this.state === 'playing') this._lost('mediaplayer_restart', false);
                }
            })).catch(() => {});
        }));
    }
    /**
     * healthy: the sound advanced until just now, so somebody else took it; false: our own playback failed.
     * Our connection is given up either way: the film must not come back by itself when a call ends.
     */
    _lost(reason, healthy) {
        this.stats.lost++;
        this._info('route lost: ' + reason + (healthy ? '' : ' (no sound before)'));
        this._silence(false);
        this._set('suspended', reason);
        this.emit('routeLost', { reason: reason, healthy: !!healthy });
    }
    _stopTimers() {
        if (this.timer) { this.t.clearInterval(this.timer); this.timer = null; }
        if (this.routeTimer) { this.t.clearInterval(this.routeTimer); this.routeTimer = null; }
        if (this.pollTimer) { this.t.clearTimeout(this.pollTimer); this.pollTimer = null; }
        this.heldSince = null;
    }

    /** AudioManager route: our source (OAPGenericMedia) on the front media sink. A live route is kept. */
    connect() {
        const epoch = this.epoch;
        return this._task(() => (this.conn !== null && (this.state === 'connected' || this.state === 'playing') ? { connected: true } : this._connect(epoch)));
    }
    /** A fresh route: our connection and any leftover of our source go first. A stopped MediaPlayer needs this. */
    reconnect() {
        const epoch = this._bump();
        return this._task(() => this._connect(epoch));
    }
    async _connect(epoch) {
        this._fresh(epoch);                          // first: a start called off before it ran leaves the silence at work
        if (this.closed) throw aerr('audio_aborted', 'shut down');
        this._endMute();
        this._stopTimers();
        this.file = null;
        this._set('connecting');
        try {
            this._drop();
            await this._dropped().catch(e => this._warn('disconnect: ' + (e && e.code || e)));   // a leftover is dropped below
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
            this._forget();                          // whatever was ours is gone now
            let r = null;
            for (let i = 0; ; i++) {
                this._fresh(epoch);
                r = await this._call(this.am, 'connect', { sourceID: this.sourceId, sinkID: this.sinkId });
                if (amOk(r) && validId(r.mainConnectionID)) break;
                if (i >= this.retryMs.length) throw aerr('audio_connect_refused', 'AudioManager refused the connection');
                await this._sleep(this.retryMs[i]);
            }
            this.conn = r.mainConnectionID;
            this.touched = false;
            this.heardMono = null;
            const until = this.monoMs() + this.waitMs;
            let heldFrom = null;
            for (;;) {
                this._fresh(epoch);
                const c = list(await this._call(this.am, 'getListMainConnections')).filter(x => x && x.mainConnectionID === this.conn)[0];
                if (c && c.sourceID === this.sourceId && c.sinkID === this.sinkId && connected(c)) break;
                if (!suspended(c)) heldFrom = null; else if (heldFrom === null) heldFrom = this.monoMs();
                if (heldFrom !== null && this.monoMs() - heldFrom >= HELD_MS) throw aerr('car_holds_sound', 'the car holds the new connection');
                if (this.monoMs() >= until) throw aerr('audio_connect_timeout', 'connection not established');
                await this._sleep(this.connectPollMs);
            }
            this._fresh(epoch);
            this.stats.routes++;
            this._info('route connected');
            this._set('connected');
            return { connected: true };
        } catch (e) {
            this._drop();
            await this._dropped().catch(() => {});
            if (e.code === 'audio_aborted') this._set('idle'); else this._set('error', e.code || 'audio_error');
            throw e.code ? e : aerr('audio_error', String(e && e.message || e));
        }
    }

    async _mp() {
        if (this.mp) return this.mp;
        const mp = this.mp = await this._proxy(MP_IFACE, MP_INSTANCE);
        if (!this.subscribed && typeof this.signals.on === 'function') {
            this.subscribed = true;
            const sub = (name, fn) => Promise.resolve().then(() => this.signals.on(mp, name, v => { if (this.mp === mp) fn(v); }, this.log)).catch(e => this._warn('subscribe ' + name + ': ' + (e && e.message || e)));
            sub('currentItemTime', v => this._onTime(v, 'event'));
            sub('playerState', v => this._onState(v));
        }
        return mp;
    }

    _button(b, ms, urgent) {
        const mp = this.mp;
        this.stats.presses++;
        this._info('button ' + b);
        return this._call(mp, 'sendButtonEvent', { button: b, action: 'PRESS' }, ms || 4000, urgent)
            .then(() => this._call(mp, 'sendButtonEvent', { button: b, action: 'RELEASE' }, ms || 4000, urgent));
    }
    /** A field by its getter; null when it does not answer. */
    _get(name, ms) {
        const mp = this.mp;
        if (!mp || typeof mp.getValue !== 'function') return Promise.resolve(null);
        return this._timeout(this._native(() => mp.getValue(name, ms || 3000)), ms || 3000, name).catch(() => null);
    }

    /**
     * One reading of currentItemTime. Only a value GREATER than the last one of this file counts: 0.1.3 stamped
     * the frozen value of a stopped player with a fresh time and so held the film there.
     */
    _onTime(v, via, since) {
        const f = this.file, mono = this.monoMs();
        if (this.state !== 'playing' || !f || !v || typeof v.elapsed !== 'number' || !isFinite(v.elapsed) || v.elapsed < 0) return;
        const e = Math.round(v.elapsed), total = typeof v.total === 'number' && isFinite(v.total) ? v.total : 0;
        if (total <= 1 && e <= 1) return;                               // {elapsed:0,total:1} right after playFile
        if (!f.started) {
            if (e > mono - f.callMono + 1000) return;                   // still the previous file's value
            if (f.last < 0 || e < f.last) { f.last = e; f.total = total; return; }      // baseline; the next larger one confirms
        }
        if (e <= f.last) return;
        f.last = e; f.lastMono = this.heardMono = mono; f.total = total;
        this.stats[via === 'event' ? 'events' : 'polls']++;
        if (via === 'event') { f.eventMono = mono; f.events++; }
        const est = this._mark(f, e - mono, since === undefined ? Infinity : e - since, via === 'event');
        if (!f.started) {
            f.started = true;
            this.emit('started', { fileId: f.fileId, startMonoMs: Math.round(-est.off), firstMs: Math.round(mono - f.callMono) });
            if (this.file !== f || this.state !== 'playing') return;
        }
        this.emit('clock', { fileId: f.fileId, fileElapsedMs: e, totalMs: total, endMs: this._endMs(f), monoMs: Math.round(e - est.off), errMs: Math.round(est.err), via: via, sync: est.sync, sure: est.sure });
    }
    /**
     * elapsed - mono of the file, from its last readings. A value is published some time before we have it, so
     * each reading gives a lower limit (lo). A value that a poll sent at `since` did not show yet also gives an
     * upper one (hi), however slow the calls are. The limits of several readings together are narrow; the
     * middle is right when a call takes as long there as back. Events are taken as fresh.
     */
    _mark(f, lo, hi, event) {
        const max = () => Math.max.apply(null, f.marks.map(m => m.lo)), min = () => Math.min.apply(null, f.marks.map(m => m.hi));
        // it contradicts the earlier ones: the player paused, jumped or runs at another speed
        if (f.marks.length && (hi < max() - 10 || lo > min() + 10 || (event && lo < max() - STALE_MS))) f.marks = [];
        f.marks.push({ lo: lo, hi: hi });
        if (f.marks.length > READINGS) f.marks.shift();
        const a = max(), b = min();
        if (f.events >= EVENT_READINGS) return { off: a, err: EVENT_ERR_MS, sync: true, sure: true };
        if (b === Infinity) return { off: a, err: STALE_MS, sync: false, sure: false };
        const err = Math.max(0, b - a) / 2;
        return { off: (a + b) / 2, err: err, sync: true, sure: err <= FRESH_MS || f.marks.length >= READINGS };
    }
    /**
     * The getter, while no events come. It holds the last published value, up to a whole tick old, and a steady
     * poll would see the same age every time (the sound would stay that much ahead of the picture). So it asks
     * quickly until it has seen enough changes (_mark), then rests and looks for one change at a time.
     */
    _poll(f, ms) {
        if (this.pollTimer) this.t.clearTimeout(this.pollTimer);
        this.pollTimer = unref(this.t.setTimeout(() => {
            this.pollTimer = null;
            const sent = this.monoMs();
            if (this.file !== f || this.state !== 'playing' || f.done) return;
            if (f.eventMono !== null && sent - f.eventMono < POLL_AFTER_MS) { f.prevPoll = null; this._poll(f, POLL_AFTER_MS); return; }
            if (f.prevPoll === null) f.burst = sent;
            this._get('currentItemTime', 1500).then(v => {
                if (this.file !== f || this.state !== 'playing') return;
                const before = f.last, since = f.prevPoll;
                f.prevPoll = v ? sent : null;                    // no answer: the next change has no known age
                this._onTime(v, 'poll', since === null ? undefined : since);
                if (this.file !== f) return;
                const found = since !== null && before >= 0 && f.last > before;
                if (found) f.edges++;
                if ((found && f.edges >= EDGES) || (f.started && this.monoMs() - f.burst >= BURST_MS && f.edges === 0)) { f.prevPoll = null; this._poll(f, found ? REST_MS : POLL_AFTER_MS); } else this._poll(f, EDGE_POLL_MS);
            });
        }, ms));
    }
    /** Where the MediaPlayer will stop: our own length, or its total when that is smaller but plausible (ADTS totals may be estimates). */
    _endMs(f) { return f.lenMs === null ? f.total : f.total < f.lenMs && f.total >= f.lenMs / 2 ? f.total : f.lenMs; }

    _onState(v) {
        const s = mpStateName(v), f = this.file;
        if (s !== this.mpState) { this.mpState = s; this.emit('mpState', { state: s }); }
        if ((s !== 'STOP' && s !== 'PAUSE') || this.state !== 'playing' || !f || !f.started || f.confirm) return;
        f.confirm = true;                                                // look again: it can be the previous file's STOP
        unref(this.t.setTimeout(() => {
            if (this.file !== f) return;
            this._get('playerState').then(x => {
                f.confirm = false;
                const again = mpStateName(x);
                if (this.file === f && this.state === 'playing' && (again === 'STOP' || again === 'PAUSE')) this._stalled(f);
            });
        }, CONFIRM_MS));
    }

    _watch() {
        const f = this.file, mono = this.monoMs();
        if (this.state !== 'playing' || !f) return;
        if (!f.started) {
            const age = mono - f.callMono;
            if (age >= START_MS) { this._stalled(f); return; }
            if (age >= KICK_MS && !f.kicked) {
                f.kicked = true;
                this._get('playerState').then(x => {
                    const s = mpStateName(x);
                    if (this.file !== f || f.started || this.state !== 'playing' || s === 'unknown' || s === 'PLAY') return null;
                    return this._button('PLAY');
                }).catch(e => this._warn('PLAY: ' + (e && e.code || e)));
            }
            if (age >= LOOK_MS && this.heardMono !== null && !f.looked) { f.looked = true; this._checkRoute(); }
        } else if (mono - f.lastMono >= STALL_MS || (f.lenMs !== null && !f.final && f.last >= f.lenMs - 1500 && f.last + mono - f.lastMono >= f.lenMs + PAST_END_MS)) this._stalled(f);
    }
    /** The file does not advance: its end, a lost route (asked first, so «another source» is not taken for a fault), or a stall. */
    _stalled(f) {
        if (f.done) return;
        f.done = true;
        this._checkRoute().then(() => {
            if (this.file !== f || this.state !== 'playing') return;
            // the last reading can be up to a tick short of the end; a final file must reach its own length
            const end = f.final && f.lenMs !== null ? f.lenMs : this._endMs(f);
            if (f.started && f.last >= end - Math.min(1500, end * 0.2)) { this.emit('fileEnd', { fileId: f.fileId }); return; }
            this._warn((f.started ? 'stopped' : 'not started') + ' at ' + f.last + '/' + f.total + ' ms, player ' + this.mpState);
            this.emit('stalled', { fileId: f.fileId, start: !f.started, elapsed: f.last, total: f.total, mpState: this.mpState });
        });
    }

    /** steady: the check every second. There a held route counts only when it is still held HELD_MS later. */
    _checkRoute(steady) {
        if (this.conn === null || !this.am || (steady && this.asking)) return Promise.resolve();
        const conn = this.conn, ok = this.heardMono !== null && this.monoMs() - this.heardMono <= HEALTHY_MS;
        if (steady) this.asking = true;
        const done = () => { if (steady) this.asking = false; };
        return this._call(this.am, 'getListMainConnections', {}, steady ? 3000 : 0).then(l => {
            done();
            if (this.conn !== conn || (this.state !== 'playing' && this.state !== 'connected')) return;      // re-connected, quiet or released meanwhile
            const s = this._route(l, conn);
            this.routeWarned = false;
            if (s === 'up') this.heldSince = null;
            else if (s === 'gone') { this.conn = null; this._lost('connection_gone', ok); }
            else if (!steady || (this.heldSince !== null && this.monoMs() - this.heldSince >= HELD_MS)) this._lost('car_holds_sound', ok);
            else if (this.heldSince === null) { this.heldSince = this.monoMs(); unref(this.t.setTimeout(() => { this._checkRoute(true); }, HELD_MS)); }
        }).catch(e => { done(); if (!this.routeWarned) this._warn('route check: ' + (e && e.code || e)); this.routeWarned = true; });
    }
    /** Our connection in an AudioManager list: up, gone, suspended (a call) or held (another state on the way). */
    _route(l, id) {
        const c = list(l).filter(x => x && x.mainConnectionID === id)[0];
        return !c || c.sourceID !== this.sourceId || c.sinkID !== this.sinkId ? 'gone' : connected(c) ? 'up' : suspended(c) ? 'suspended' : 'held';
    }

    _startTimers() {
        if (!this.timer) this.timer = unref(this.t.setInterval(() => this._watch(), this.watchMs));
        if (!this.routeTimer) this.routeTimer = unref(this.t.setInterval(() => { this._checkRoute(true); }, this.routeCheckMs));
    }

    /**
     * Open a FINISHED audio file of the player; it plays from its start.
     * @param {string} path @param {{fileId?: number, startMs?: number, lenMs?: number, final?: boolean}} [opts] lenMs: length of the file
     */
    playFile(path, opts) {
        opts = opts || {};
        const epoch = this.epoch;
        return this._task(async () => {
            if (!safeMediaPath(path, this.mediaDir)) throw aerr('audio_bad_path', 'audio file outside the media folder');
            this._fresh(epoch);
            if (this.conn === null || this.state === 'suspended' || this.state === 'quiet') throw aerr('audio_not_connected', 'reconnect() first');
            await this._mp();
            await this.pressing;                         // a late button must not hit the new file
            this._fresh(epoch);
            if (this.conn === null) throw aerr('audio_not_connected', 'the route went away');
            const f = this.file = {
                path: path, fileId: opts.fileId, startMs: opts.startMs || 0, lenMs: opts.lenMs > 0 ? opts.lenMs : null, final: opts.final === true,
                callMono: this.monoMs(), started: false, last: -1, lastMono: 0, total: 0, marks: [], kicked: false, done: false, confirm: false, looked: false,
                eventMono: null, events: 0, prevPoll: null, burst: 0, edges: 0
            };
            this.touched = true;
            this._set('playing');
            this._startTimers();
            this._poll(f, EDGE_POLL_MS);
            let r;
            try {
                const off = new Promise((resolve, reject) => { this.giveWay = () => reject(aerr('audio_aborted', 'superseded')); });
                r = await Promise.race([this._call(this.mp, 'playFile', { path: path, languageCode: 0 }), off]);
            } catch (e) {
                if (this.file !== f || !f.started) {          // playing without an answer is playing
                    if (this.file === f) this.file = null;
                    throw e.code ? e : aerr('audio_error', String(e && e.message || e));
                }
            }
            this.giveWay = null;
            // only an advancing clock proves playback: another answer is recorded, the start deadline decides
            const ent = r && (r.EntError !== undefined ? r.EntError : r.amError), reply = ent === undefined ? 'none' : String(ent).slice(0, 40);
            if (reply !== 'OK') this._warn('playFile answer ' + reply);
            this._fresh(epoch);
            return { reply: reply, callMono: f.callMono };
        });
    }

    /* ---------- must be silent ---------- */
    // One machine for pause, driving, a lost route, leaving and shutdown. It starts with PAUSE and has two phases:
    //   watch   (quiet() of a sounding file) the route is kept, so the radio does not start at every pause, but only
    //           while the silence is proven: the car's time stands still, playerState is not PLAY and our route is
    //           up. Time running: STOP, STOP, give up. No proof in time, a held route, later movement: give up.
    //           The watch goes on as long as the silence lasts.
    //   given   our connection goes: without a route the MediaPlayer cannot be heard, now or after a call. Repeated
    //           until the AudioManager confirms it, with STOP presses as long as it does not.
    // Nothing here waits in the queue or for an earlier answer. Only a new start (_connect) ends it.
    _silence(keep) {
        this._bump();
        this._stopTimers();
        this.file = null;
        let m = this.mute;
        if (m) return m;                             // at work already (Buffering, then Paused): it goes on
        const now = this.monoMs();
        m = this.mute = { since: now, given: false, safe: false, stops: 0, pressAt: now, moves: 0, moved: false, time: null, state: null, route: null, timer: null, paused: this._press('PAUSE') };
        if (keep && this.conn !== null) this._next(m); else this._giveUp(m);
        return m;
    }
    _endMute() { const m = this.mute; this.mute = null; if (m && m.timer) this.t.clearTimeout(m.timer); }
    _press(b) {
        if (!this.touched || !this.mp) return Promise.resolve();
        const p = this._button(b, QUIET_CALL_MS, true).catch(e => this._warn(b + ': ' + (e && e.code || e)));
        this.pressing = Promise.all([this.pressing, p]);
        return p;
    }
    _giveUp(m, why) {
        if (m.given) return;
        m.given = true;
        if (m.timer) this.t.clearTimeout(m.timer);
        if (why) this._warn(why + ': disconnect');
        this._drop();
    }
    _next(m) { m.timer = unref(this.t.setTimeout(() => this._look(m), this.monoMs() - m.pressAt < FAST_FOR_MS ? LOOK_MS_FAST : LOOK_MS_SLOW)); }
    _look(m) {
        const sent = this.monoMs();
        this._judge(m);
        if (this.mute !== m || m.given) return;
        this._next(m);
        // answers count on their own, in the order of their questions
        const take = (what, fn) => v => {
            if (this.mute !== m || m.given || v === null || (m[what] && m[what].sent > sent)) return;
            fn(v, this.monoMs());
            this._judge(m);
        };
        this._get('currentItemTime', ANSWER_MS).then(take('time', (v, got) => {
            const e = v && v.elapsed, was = m.time;
            if (typeof e !== 'number' || !isFinite(e)) return;
            m.time = { e: e, from: was && was.e === e ? was.from : got, sent: sent, got: got };
            if (was && e > was.e) this._moved(m, got);
        }));
        this._get('playerState', ANSWER_MS).then(take('state', (v, got) => { m.state = { s: mpStateName(v), sent: sent, got: got }; }));
        const conn = this.conn;
        this._call(this.am, 'getListMainConnections', {}, ANSWER_MS, true).then(l => this._route(l, conn)).catch(() => null)
            .then(take('route', (s, got) => { m.route = { s: s, sent: sent, got: got }; }));
    }
    /** The car's time runs although it must not. */
    _moved(m, now) {
        m.moves++; m.moved = true;
        if (m.safe) { this._giveUp(m, 'playing again'); return; }
        if (now - m.pressAt < STOP_GAP_MS) return;
        if (m.stops >= 2) { this._giveUp(m, 'still playing after STOP'); return; }
        m.stops++; m.pressAt = now; m.moved = false;
        this._press('STOP');
    }
    _judge(m) {
        if (this.mute !== m || m.given) return;
        const now = this.monoMs(), age = now - m.since, fresh = x => !!x && now - x.got <= (now - m.pressAt < FAST_FOR_MS ? 1000 : 5000);
        if (m.route && (m.route.s === 'held' || m.route.s === 'suspended')) {
            this._giveUp(m, 'the car holds the route');
            if (m.route.s === 'suspended') this.emit('routeLost', { reason: 'car_holds_sound', healthy: true });
            return;
        }
        if (m.route && m.route.s === 'gone') {                           // somebody else has the sound
            if (!m.safe) this._press('STOP');
            this.conn = null;
            this._giveUp(m);
            return;
        }
        const told = m.state && /^(PAUSE|STOP)/.test(m.state.s), blind = m.state && m.state.s === 'unknown';
        const calm = fresh(m.time) && fresh(m.state) && fresh(m.route) && (told || blind);
        if (m.safe) { if (!calm) this._giveUp(m, 'silence no longer certain'); return; }
        if (calm && m.time.sent - m.time.from >= (told ? STILL_MS : STILL_BLIND_MS)) { m.safe = true; return; }
        if (age >= (calm && !(told ? m.moved : m.moves) ? GIVE_UP_LATE_MS : GIVE_UP_MS)) this._giveUp(m, 'silence not proven');
    }

    /** Our connection goes. suspect: the AudioManager restarted, its list must show the connection as ours first. */
    _drop(suspect) {
        if (this.conn === null) return;
        const d = { id: this.conn, suspect: !!suspect, check: false, n: 0, timer: null, first: null };
        this.conn = null;
        this.drops.push(d);
        d.first = this._away(d);
        d.first.catch(() => {});
    }
    /** The first try of every connection on its way out. */
    _dropped() { return Promise.all(this.drops.map(d => d.first)); }
    _forget(d) {
        this.drops = this.drops.filter(x => { if (d && x !== d) return true; if (x.timer) this.t.clearTimeout(x.timer); return false; });
        if (!this.drops.length && this.conn === null) this.touched = false;
    }
    async _away(d) {
        const ms = Math.min(8000, 700 * Math.pow(2, d.n)), ask = () => this._call(this.am, 'getListMainConnections', {}, ms, true).then(l => this._route(l, d.id));
        const again = (wait, fn) => { if (this.drops.indexOf(d) >= 0) d.timer = unref(this.t.setTimeout(fn, wait)); };
        const failed = why => {
            if (this.drops.indexOf(d) < 0) return;
            if (d.n === 0) this._warn('disconnect: ' + why + ', again until it is gone');
            if (this.mute && d.n < 5) this._press('STOP');
            d.check = true;
            again(Math.min(5000, 250 * Math.pow(2, d.n++)), () => this._away(d).catch(() => {}));
        };
        try {
            if (d.suspect || d.check) {
                const s = await ask().catch(e => { if (d.suspect) throw e; return null; });
                if (s === 'gone') { this._forget(d); return; }
            }
            if (this.drops.indexOf(d) < 0) return;
            const r = await this._call(this.am, 'disconnect', { mainConnectionID: d.id }, ms, true);
            if (amMissing(r)) { this._forget(d); return; }
            if (!amOk(r)) throw aerr('audio_release_refused', 'disconnect refused');
            again(VERIFY_MS, () => ask().then(s => { if (s === 'gone') this._forget(d); else failed('still there'); }, () => this._forget(d)));
        } catch (e) {
            failed(e && e.code || e);
            throw e;
        }
    }

    /** Silence. The route of a sounding file is kept while that is safe; every other one goes at once. */
    quiet() {
        const m = this._silence(this.state === 'playing' && !!this.file && this.file.started);
        if (this.state !== 'connecting' && this.state !== 'idle') this._set('quiet');
        return this._task(() => Promise.all([m.paused, this._dropped().catch(() => {})]).then(() => ({ quiet: true })));
    }
    /** Stop the sound and drop our connection. */
    release() {
        const m = this._silence(false);
        this._giveUp(m);
        if (this.state !== 'connecting' && this.state !== 'idle') this._set('quiet');
        return this._task(() => Promise.all([m.paused, this._dropped()]).then(() => { this._set('idle'); return { released: true }; }, e => { this._set('idle'); throw e; }));
    }
    /** The app is about to end: PAUSE and disconnect leave in this very tick, nothing starts any more. */
    shutdown() { this.closed = true; return this.release().catch(() => {}); }

    snapshot() {
        return { state: this.state, connected: this.conn !== null, file: this.file ? this.file.path.split('/').pop() : null, lastElapsed: this.file ? this.file.last : null, mpState: this.mpState, stats: Object.assign({}, this.stats) };
    }
}

function createMguMediaAudio(opts) { return new MguMediaAudio(opts); }

module.exports = { createMguMediaAudio, MguMediaAudio, safeMediaPath, AM_IFACE, AM_INSTANCE, MP_IFACE, MP_INSTANCE, MEDIA_DIR };
