// SPDX-License-Identifier: MIT
'use strict';
// The car's side of the 0.1.7 film sound (ADR-0004 rev 5, docs/PLAYER_CLIENT.md §2.0): the AudioManager route for
// one of the two PCM devices the player writes into, and the silent card that shows title and poster on the cluster.
// The samples never pass here: the player writes them into SmartX. UNVERIFIED ON CAR: everything.
//
//   const r = createMguPcmRoute({ signals: ctx.signals, log });
//   await r.connect('media_sink' | 'carlife');   // -> {connected: true, dev, ms}; rejects only with err.code
//   r.watchFast(true);                            // poll the route every 250 ms (sound on), else every 1 s
//   r.on('routeState', ({state, dev}) => ...)     // suspended | gone | connected | am_restart, at once on each change
//   r.on('routeLost', ({reason, dev}) => ...)     // car_holds_sound (held HELD_MS), connection_gone, audiomanager_restart
//   await r.card.play(path); r.card.stop();       // media_sink only: 'card' {state: shown | not_shown}, 'cardEnd'
//   await r.release();                            // never rejects: card PAUSE, our connection goes, CarLife restored
//   r.shutdown();                                 // the app ends: PAUSE, disconnect and restore leave in this tick
//
// Devices (fixed; the player has the matching ALSA table):
//   media_sink: our OAPGenericMedia source -> MediaSink_Front, the card plays on BMW's MediaPlayer over it.
//   carlife:    source 287 CarLifeMedia -> sink 1024. 287 is marked available first when it is not (the «spoof»); the
//               saved availability comes back once no 287 connection is left.
// Every native call runs from its own tick; a handler that throws is caught: nothing can throw into the UI loop.
// Written by us. The AudioManager steps follow our own mgu-lampa browser_vehicle_audio.js and media_audio_mgu.js
// (MIT, same authors); no media-client or RideTube code is copied.

const EventEmitter = require('events');
const { monoMs: defaultMono } = require('./platform_clock');
const { safeMediaPath, AM_IFACE, AM_INSTANCE, MP_IFACE, MP_INSTANCE, MEDIA_DIR } = require('./media_audio_mgu');

const ROUTING_IFACE = 'org.genivi.am.routinginterface.RoutingControlObserver';
const DEVICES = {
    media_sink: { src: /oap.?generic.?media/i, sink: /mediasink.?front/i, spoof: false, card: true },
    carlife: { sourceId: 287, sourceName: 'CarLifeMedia', sinkId: 1024, spoof: true, card: false }
};
const RETRY_MS = [500, 1000, 2000];
const CONNECT_POLL_MS = 100, CONNECT_MS = 8000;
const HELD_MS = 750;                 // a held route counts as a call only when it is still held after this
const WATCH_FAST_MS = 250, WATCH_SLOW_MS = 1000;
const TAKEOVER_MS = 2000;
const VERIFY_MS = 300;               // after an accepted disconnect: is it really gone?
const AWAY_TRIES = 6;
const CARD_SHOWN_MS = 3500;          // the card's time must advance within this
const CARD_POLL_MS = 500;
const E_ALREADY_EXISTS = [5, 'E_ALREADY_EXISTS'];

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
function suspended(c) { return !!c && (c.connectionState === 'CS_SUSPENDED' || c.connectionState === 5); }
function validId(v) { return typeof v === 'number' && v % 1 === 0 && v > 0 && v <= 65535; }
function unref(t) { if (t && typeof t.unref === 'function') t.unref(); return t; }
/** availability of a source entry: {availability, availabilityReason} or null when it has none we understand. */
function availabilityOf(src) {
    const v = src && src.availability;
    if (!v || typeof v !== 'object' || ['A_AVAILABLE', 'A_UNAVAILABLE', 1, 2].indexOf(v.availability) < 0) return null;
    return { availability: v.availability, availabilityReason: typeof v.availabilityReason === 'number' && v.availabilityReason % 1 === 0 ? v.availabilityReason : 0 };
}
function isUnavailable(a) { return !!a && (a.availability === 'A_UNAVAILABLE' || a.availability === 2); }

class MguPcmRoute extends EventEmitter {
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
        this.mediaDir = opts.mediaDir || MEDIA_DIR;
        this.am = null; this.rt = null; this.mp = null;
        this.dev = null;             // the device of our connection (or of the connect under way)
        this.conn = null;            // our mainConnectionID
        this.ids = null;             // {source, sink} of this.dev
        this.spoof = null;           // carlife: the availability 287 had before we marked it available
        this.spoofed = false;        // carlife was marked available at least once (report: carlife spoof=on)
        this.state = 'idle';         // idle connecting connected suspended
        this.epoch = 0;
        this.closed = false;
        this.queue = Promise.resolve();
        this.watchTimer = null; this.fast = false; this.asking = false; this.heldSince = null; this.watchWarned = false;
        this.drops = [];             // [{id, done: Promise}]
        this.stats = { connects: 0, routes: 0, lost: 0, released: 0, refused: 0 };
        this.cardState = 'off';      // off playing shown not_shown stopped
        this.cardFile = null;
        this.cardTimer = null;
        this.subscribed = false;
        this.card = {
            play: path => this._cardPlay(path),
            stop: () => this._cardStop(),
            state: () => this.cardState
        };
    }

    _warn(m) { try { if (this.log && this.log.warn) this.log.warn('pcm route: ' + m); } catch (e) { /* never */ } }
    _info(m) { try { if (this.log && this.log.info) this.log.info('pcm route: ' + m); } catch (e) { /* never */ } }
    /** emit from its own tick; a listener that throws is logged, never thrown into the caller. */
    _emit(name, v) {
        setImmediate(() => { try { this.emit(name, v); } catch (e) { this._warn(name + ' listener: ' + (e && e.message || e)); } });
    }
    _task(fn) {
        const run = () => fn();
        const p = this.queue.then(run, run);
        this.queue = p.catch(() => {});
        return p;
    }
    _fresh(epoch) { if (epoch !== this.epoch || this.closed) throw aerr('audio_aborted', 'superseded'); }
    _sleep(ms) { return new Promise(res => this.t.setTimeout(res, ms)); }
    _timeout(p, ms, what) {
        return new Promise((resolve, reject) => {
            const tm = this.t.setTimeout(() => reject(aerr('audio_timeout', what + ': no answer')), ms);
            Promise.resolve(p).then(v => { this.t.clearTimeout(tm); resolve(v); }, e => { this.t.clearTimeout(tm); reject(e); });
        });
    }
    /** A kit call from its own tick; a throw is a rejection. */
    _call(px, method, params, ms) {
        const s = this.signals;
        const p = new Promise((resolve, reject) => setImmediate(() => {
            try { resolve(s.call(px, method, params || {}, ms || this.waitMs)); } catch (e) { reject(e); }
        }));
        return this._timeout(p, (ms || this.waitMs) + 2000, method);
    }
    /** The same call in this very tick (shutdown): sent, never awaited. */
    _callNow(px, method, params) {
        try { const p = this.signals.call(px, method, params || {}, 1500); if (p && p.catch) p.catch(() => {}); } catch (e) { /* the app ends */ }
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
                try {
                    if (a && !done) { done = true; this.t.clearTimeout(tm); resolve(px); return; }
                    if (a || !done) return;
                    if (iface === AM_IFACE && this.am === px) this._amRestart();
                    else if (iface === MP_IFACE && this.mp === px) { this.mp = null; this.subscribed = false; }
                    else if (iface === ROUTING_IFACE && this.rt === px) this.rt = null;
                } catch (e) { this._warn('availability: ' + (e && e.message || e)); }
            })).catch(() => {});
        })).catch(e => { throw e && e.code ? e : aerr('audio_unavailable', iface + ' not offered or not allowed'); });
    }
    _connections(ms) { return this._call(this.am, 'getListMainConnections', {}, ms).then(list); }
    _ours(l, id) {
        const c = l.filter(x => x && x.mainConnectionID === id)[0];
        return !c || !this.ids || c.sourceID !== this.ids.source || c.sinkID !== this.ids.sink ? 'gone' : connected(c) ? 'up' : 'suspended';
    }

    /* ---------- connect ---------- */
    /** A route for dev. A live route of the same device is kept; another device's goes first. */
    connect(dev) {
        if (!Object.prototype.hasOwnProperty.call(DEVICES, dev)) return Promise.reject(aerr('audio_bad_device', 'unknown device'));
        if (this.closed) return Promise.reject(aerr('audio_aborted', 'shut down'));
        const epoch = this.epoch;
        const t0 = this.monoMs();
        return this._task(() => {
            if (this.conn !== null && this.dev === dev && this.state === 'connected') return { connected: true, dev: dev, ms: 0, kept: true };
            return this._connect(dev, epoch, t0);
        });
    }
    async _connect(dev, epoch, t0) {
        this._fresh(epoch);
        const d = DEVICES[dev];
        let mine = null;
        this.stats.connects++;
        try {
            if (this.conn !== null) { this._dropConn(); this._stopWatch(); }
            await this._settled();
            await this._restore();
            this._fresh(epoch);
            this.dev = dev;
            this.state = 'connecting';
            if (!this.am) {
                this.am = await this._proxy(AM_IFACE, AM_INSTANCE);
                await this._restore();          // a CarLife mark left from before an AudioManager restart
                this._fresh(epoch);
            }
            if (d.spoof && !this.rt) this.rt = await this._proxy(ROUTING_IFACE, '1');
            this._fresh(epoch);
            const ids = await this._find(d);
            this._fresh(epoch);
            this.ids = ids;
            await this._takeover(ids, d, epoch);
            if (d.spoof) await this._markAvailable(ids, epoch);
            let r = null;
            for (let i = 0; ; i++) {
                this._fresh(epoch);
                r = await this._call(this.am, 'connect', { sourceID: ids.source, sinkID: ids.sink });
                if (amOk(r) && validId(r.mainConnectionID)) break;
                const again = !d.spoof || (r && E_ALREADY_EXISTS.indexOf(r.amError) >= 0);
                if (!again || i >= RETRY_MS.length) throw aerr('audio_connect_refused', 'AudioManager refused the connection (' + String(r && r.amError).slice(0, 24) + ')');
                await this._sleep(RETRY_MS[i]);
            }
            mine = r.mainConnectionID;
            this._fresh(epoch);
            this.conn = mine;
            const until = this.monoMs() + CONNECT_MS;
            let heldFrom = null;
            for (;;) {
                this._fresh(epoch);
                const c = (await this._connections()).filter(x => x && x.mainConnectionID === mine)[0];
                if (c && c.sourceID === ids.source && c.sinkID === ids.sink && connected(c)) break;
                if (!suspended(c)) heldFrom = null; else if (heldFrom === null) heldFrom = this.monoMs();
                if (heldFrom !== null && this.monoMs() - heldFrom >= HELD_MS) throw aerr('car_holds_sound', 'the car holds the new connection');
                if (this.monoMs() >= until) throw aerr('audio_connect_timeout', 'connection not established');
                await this._sleep(CONNECT_POLL_MS);
            }
            this._fresh(epoch);
            this.stats.routes++;
            this.state = 'connected';
            this.heldSince = null;
            this._info('connected ' + dev + ' (' + ids.source + ' -> ' + ids.sink + ')');
            this._startWatch();
            return { connected: true, dev: dev, ms: Math.round(this.monoMs() - t0) };
        } catch (e) {
            this.stats.refused++;
            if (mine !== null && this.conn === mine) this._dropConn();
            else if (mine !== null && !this.drops.some(x => x.id === mine)) this._away(mine);      // release() may have it already
            if (this.dev === dev && this.conn === null) this.state = 'idle';
            await this._settled();
            await this._restore();
            const err = e && e.code ? e : aerr('audio_error', String(e && e.message || e));
            if (err.code !== 'audio_aborted') this._warn(dev + ': ' + err.code);
            throw err;
        }
    }
    async _find(d) {
        const sources = list(await this._call(this.am, 'getListMainSources'));
        const sinks = list(await this._call(this.am, 'getListMainSinks'));
        if (d.src) {
            const src = sources.filter(x => x && typeof x.name === 'string' && d.src.test(x.name));
            const snk = sinks.filter(x => x && typeof x.name === 'string' && d.sink.test(x.name));
            if (src.length !== 1 || !validId(src[0].sourceID)) throw aerr('audio_no_source', 'no unique OAPGenericMedia source');
            if (snk.length < 1 || !validId(snk[0].sinkID)) throw aerr('audio_no_sink', 'no MediaSink_Front');
            return { source: src[0].sourceID, sink: snk[0].sinkID };
        }
        const src = sources.filter(x => x && x.sourceID === d.sourceId);
        if (src.length !== 1 || src[0].name !== d.sourceName) throw aerr('audio_no_source', 'no ' + d.sourceName + ' source');
        if (!sinks.some(x => x && x.sinkID === d.sinkId)) throw aerr('audio_no_sink', 'no sink ' + d.sinkId);
        return { source: d.sourceId, sink: d.sinkId };
    }
    /** Our stale connections of this source (media_sink: on that sink; carlife: any) go, and are checked gone. */
    async _takeover(ids, d, epoch) {
        const stale = c => c && c.sourceID === ids.source && (d.spoof || c.sinkID === ids.sink) && validId(c.mainConnectionID);
        const old = (await this._connections()).filter(stale);
        for (let i = 0; i < old.length; i++) {
            this._fresh(epoch);
            const r = await this._call(this.am, 'disconnect', { mainConnectionID: old[i].mainConnectionID });
            if (!amOk(r) && !amMissing(r)) throw aerr('audio_takeover_refused', 'old connection stays');
        }
        if (!old.length) return;
        const until = this.monoMs() + TAKEOVER_MS;
        for (;;) {
            this._fresh(epoch);
            const left = (await this._connections()).filter(c => stale(c) && old.some(o => o.mainConnectionID === c.mainConnectionID));
            if (!left.length) return;
            if (this.monoMs() >= until) throw aerr('audio_takeover_refused', 'old connection stays');
            await this._sleep(CONNECT_POLL_MS);
        }
    }
    /** carlife: 287 must be marked available, else the AudioManager refuses or never connects it. */
    async _markAvailable(ids, epoch) {
        const src = list(await this._call(this.am, 'getListMainSources')).filter(x => x && x.sourceID === ids.source)[0];
        const a = availabilityOf(src);
        this._fresh(epoch);
        if (!isUnavailable(a)) return;
        const r = await this._call(this.rt, 'hookSourceAvailablityStatusChange', { sourceID: ids.source, availability: { availability: 'A_AVAILABLE', availabilityReason: 0 } });
        if (r && r.amError !== undefined && !amOk(r)) throw aerr('audio_availability_refused', 'availability refused');
        if (!this.spoof) this.spoof = { source: ids.source, availability: a };
        this.spoofed = true;
        this._info('carlife marked available');
    }
    /** The saved availability back, once no connection of that source is left. Never rejects. */
    async _restore() {
        const sp = this.spoof;
        if (!sp || !this.am || !this.rt) return;
        try {
            const left = (await this._connections(3000)).filter(c => c && c.sourceID === sp.source);
            if (left.length || this.spoof !== sp) return;
            const r = await this._call(this.rt, 'hookSourceAvailablityStatusChange', { sourceID: sp.source, availability: sp.availability }, 3000);
            if (r && r.amError !== undefined && !amOk(r)) { this._warn('restore refused'); return; }
            if (this.spoof === sp) this.spoof = null;
            this._info('carlife availability restored');
        } catch (e) { this._warn('restore: ' + (e && e.code || e)); }
    }

    /* ---------- watch ---------- */
    watchFast(on) {
        on = on === true;
        if (on === this.fast) return;
        this.fast = on;
        if (this.watchTimer) { this._stopWatch(); this._startWatch(); }
    }
    _startWatch() {
        if (this.watchTimer || this.conn === null) return;
        this.watchTimer = unref(this.t.setInterval(() => this._look(), this.fast ? WATCH_FAST_MS : WATCH_SLOW_MS));
    }
    _stopWatch() { if (this.watchTimer) { this.t.clearInterval(this.watchTimer); this.watchTimer = null; } this.heldSince = null; this.asking = false; }
    _look() {
        if (this.asking || this.conn === null || !this.am) return;
        const conn = this.conn, dev = this.dev;
        this.asking = true;
        this._connections(3000).then(l => {
            this.asking = false;
            this.watchWarned = false;
            if (this.conn !== conn) return;
            const s = this._ours(l, conn);
            if (s === 'up') {
                if (this.state === 'suspended') { this.state = 'connected'; this.heldSince = null; this._emit('routeState', { state: 'connected', dev: dev }); }
                return;
            }
            if (s === 'gone') { this._lost('connection_gone', 'gone'); return; }
            if (this.state !== 'suspended') { this.state = 'suspended'; this.heldSince = this.monoMs(); this._emit('routeState', { state: 'suspended', dev: dev }); }
            else if (this.monoMs() - this.heldSince >= HELD_MS) this._lost('car_holds_sound', null);
        }, e => {
            this.asking = false;
            if (!this.watchWarned) this._warn('route check: ' + (e && e.code || e));
            this.watchWarned = true;
        });
    }
    /** The route is gone for us: tell, then release it (the card, our connection, CarLife's availability). */
    _lost(reason, state) {
        const dev = this.dev;
        this.stats.lost++;
        this._info('lost ' + dev + ': ' + reason);
        if (state) this._emit('routeState', { state: state, dev: dev });
        if (reason === 'connection_gone') this.conn = null;          // not ours any more: nothing to disconnect
        this._emit('routeLost', { reason: reason, dev: dev });
        this.release();
    }
    _amRestart() {
        // The ids of the old AudioManager are void (and may be reused): nothing is disconnected, so the next connect is
        // not held up behind disconnects that cannot reach anyone. The routing proxy and the CarLife mark stay: the
        // saved availability goes back at the next connect or release (or at shutdown).
        const had = this.conn !== null || this.state === 'connecting';
        const dev = this.dev;
        this.am = null;
        this.conn = null;
        if (!had) return;
        this.epoch++;
        this._stopWatch();
        this.stats.lost++;
        this._emit('routeState', { state: 'am_restart', dev: dev });
        this._emit('routeLost', { reason: 'audiomanager_restart', dev: dev });
        this.release();
    }

    /* ---------- release ---------- */
    _dropConn() { const id = this.conn; this.conn = null; if (id !== null) this._away(id); }
    /** One connection on its way out: disconnect until the list no longer shows it. */
    _away(id) {
        const d = { id: id, done: null };
        if (!this.am) return Promise.resolve(false);                // no AudioManager to ask (it restarted): the id is void
        const ask = () => this._connections(3000).then(l => l.some(c => c && c.mainConnectionID === id) ? 'there' : 'gone');
        d.done = (async () => {
            for (let n = 0; n < AWAY_TRIES; n++) {
                try {
                    const r = await this._call(this.am, 'disconnect', { mainConnectionID: id }, 3000);
                    if (amMissing(r)) return true;
                    if (amOk(r)) {
                        await this._sleep(VERIFY_MS);
                        if (await ask() === 'gone') return true;
                    } else if (n === 0) this._warn('disconnect refused, again until it is gone');
                } catch (e) { if (n === 0) this._warn('disconnect: ' + (e && e.code || e)); }
                await this._sleep(Math.min(5000, 250 * Math.pow(2, n)));
            }
            this._warn('connection ' + id + ' still there');
            return false;
        })().catch(() => false).then(v => { this.drops = this.drops.filter(x => x !== d); if (v) this.stats.released++; return v; });
        this.drops.push(d);
        return d.done;
    }
    _settled() { return Promise.all(this.drops.map(d => d.done)); }
    /** The card stops, our connection goes (until the AudioManager confirms it), CarLife's availability comes back. */
    release() {
        this.epoch++;
        this._stopWatch();
        const stop = this._cardStop();
        if (this.conn !== null) this._dropConn();
        if (this.state !== 'idle') this.state = 'idle';
        return Promise.all([stop, this._settled()]).then(() => this._restore()).then(() => ({ released: true }), () => ({ released: false }));
    }
    /** The app ends: PAUSE to the card, disconnect, the availability restore: sent back to back in this very tick. */
    shutdown() {
        this.closed = true;
        this.epoch++;
        this._stopWatch();
        this._cardTimer(null);
        if (this.mp && (this.cardState === 'playing' || this.cardState === 'shown')) {
            this._callNow(this.mp, 'sendButtonEvent', { button: 'PAUSE', action: 'PRESS' });
            this._callNow(this.mp, 'sendButtonEvent', { button: 'PAUSE', action: 'RELEASE' });
            this.cardState = 'stopped';
        }
        if (this.am && this.conn !== null) { this._callNow(this.am, 'disconnect', { mainConnectionID: this.conn }); this.conn = null; }
        if (this.rt && this.spoof) { this._callNow(this.rt, 'hookSourceAvailablityStatusChange', { sourceID: this.spoof.source, availability: this.spoof.availability }); this.spoof = null; }
        this.state = 'idle';
    }

    /* ---------- the silent card (media_sink) ---------- */
    _cardTimer(t) { if (this.cardTimer) this.t.clearTimeout(this.cardTimer); this.cardTimer = t; }
    async _mp() {
        if (this.mp) return this.mp;
        const mp = await this._proxy(MP_IFACE, MP_INSTANCE);
        this.mp = mp;
        if (!this.subscribed && typeof this.signals.on === 'function') {
            this.subscribed = true;
            Promise.resolve().then(() => this.signals.on(mp, 'playerState', v => { try { if (this.mp === mp) this._cardMpState(v); } catch (e) { /* never */ } }, this.log)).catch(() => {});
        }
        return mp;
    }
    _cardMpState(v) {
        if (v && typeof v === 'object') v = v.playerState !== undefined ? v.playerState : v.value;
        if (typeof v === 'string' && /STOP$/.test(v) && this.cardState === 'shown') this._cardEnded();
    }
    _cardEnded() {
        this.cardState = 'ended';
        this._cardTimer(null);
        this._emit('cardEnd', { path: this.cardFile });
    }
    _time() {
        const mp = this.mp;
        if (!mp || typeof mp.getValue !== 'function') return Promise.resolve(null);
        return this._timeout(new Promise((res, rej) => setImmediate(() => { try { res(mp.getValue('currentItemTime', 1500)); } catch (e) { rej(e); } })), 1500, 'currentItemTime').catch(() => null);
    }
    /** playFile the card; 'card' {state: shown} once its time advances within CARD_SHOWN_MS, else not_shown. */
    async _cardPlay(path) {
        if (this.dev !== 'media_sink' || !DEVICES.media_sink.card) throw aerr('audio_no_card', 'no card on this device');
        if (!safeMediaPath(path, this.mediaDir)) throw aerr('audio_bad_path', 'card outside the media folder');
        if (this.conn === null || this.state !== 'connected') throw aerr('audio_not_connected', 'no route');
        const conn = this.conn;
        const mp = await this._mp();
        if (this.conn !== conn) throw aerr('audio_not_connected', 'the route went away');
        this.cardFile = path;
        this.cardState = 'playing';
        this._cardTimer(null);
        const r = await this._call(mp, 'playFile', { path: path, languageCode: 0 });
        const ent = r && (r.EntError !== undefined ? r.EntError : r.amError);
        if (ent !== undefined && ent !== 'OK' && ent !== 0) this._warn('card playFile answer ' + String(ent).slice(0, 40));
        if (this.cardFile !== path || this.cardState !== 'playing') return { state: this.cardState };
        const since = this.monoMs();
        let first = null;
        const look = () => {
            if (this.cardFile !== path || this.cardState !== 'playing') return;
            this._time().then(v => {
                if (this.cardFile !== path || this.cardState !== 'playing') return;
                const e = v && typeof v.elapsed === 'number' && isFinite(v.elapsed) ? v.elapsed : null;
                if (e !== null && first === null) first = e;
                if (e !== null && first !== null && e > first) {
                    this.cardState = 'shown';
                    this._info('card shown');
                    this._emit('card', { state: 'shown' });
                    this._cardTimer(unref(this.t.setTimeout(() => this._cardWatch(path, e), CARD_POLL_MS * 4)));
                    return;
                }
                if (this.monoMs() - since >= CARD_SHOWN_MS) {
                    this.cardState = 'not_shown';
                    this._warn('card not shown');
                    this._emit('card', { state: 'not_shown' });
                    return;
                }
                this._cardTimer(unref(this.t.setTimeout(look, CARD_POLL_MS)));
            });
        };
        this._cardTimer(unref(this.t.setTimeout(look, CARD_POLL_MS)));
        return { state: this.cardState };
    }
    /** A shown card that stops advancing for good has ended (its end, or STOP): 'cardEnd'. */
    _cardWatch(path, last) {
        if (this.cardFile !== path || this.cardState !== 'shown') return;
        this._time().then(v => {
            if (this.cardFile !== path || this.cardState !== 'shown') return;
            const e = v && typeof v.elapsed === 'number' ? v.elapsed : null;
            const total = v && typeof v.total === 'number' ? v.total : 0;
            if (e !== null && total > 1 && e >= total - 1000 && e <= last) { this._cardEnded(); return; }
            this._cardTimer(unref(this.t.setTimeout(() => this._cardWatch(path, e === null ? last : e), CARD_POLL_MS * 4)));
        });
    }
    /** PAUSE to the card. Never rejects. */
    _cardStop() {
        this._cardTimer(null);
        const was = this.cardState;
        if (was === 'off' || was === 'stopped') return Promise.resolve();
        this.cardState = 'stopped';
        if (!this.mp || was === 'ended') return Promise.resolve();
        const mp = this.mp;
        return this._call(mp, 'sendButtonEvent', { button: 'PAUSE', action: 'PRESS' }, 1500)
            .then(() => this._call(mp, 'sendButtonEvent', { button: 'PAUSE', action: 'RELEASE' }, 1500))
            .then(() => {}, e => this._warn('card PAUSE: ' + (e && e.code || e)));
    }

    snapshot() {
        return { dev: this.dev, state: this.state, connected: this.conn !== null, spoof: this.spoof !== null, spoofed: this.spoofed, card: this.cardState, stats: Object.assign({}, this.stats) };
    }
}

function createMguPcmRoute(opts) { return new MguPcmRoute(opts); }

module.exports = { createMguPcmRoute, MguPcmRoute, DEVICES, ROUTING_IFACE, HELD_MS, WATCH_FAST_MS, WATCH_SLOW_MS };
