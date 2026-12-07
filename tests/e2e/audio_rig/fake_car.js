// SPDX-License-Identifier: MIT
'use strict';
// FAKE AudioManager + FAKE MediaPlayer behind the kit's `signals` API, for the audio rig (README.md).
// Strict on purpose: it does what the reference apps' car notes say, and where they disagree, the worse
// case. It is a model, NOT the car: no number here was measured by CINEDRIVE on a car.
//
//   const car = createFakeCar({ film, track, appJson, log }, config);
//   createMguMediaAudio({ signals: car.signals })
//   car.heard()      -> null (silence) or {filmMs, track, file}: what the speakers play right now
//   car.routeLoss(ms) the car takes the route for ms; connect is refused (E_NOT_POSSIBLE) meanwhile
//   car.mute('amp' | 'pause') the mute key: only the speakers, or the car also pauses the MediaPlayer; car.unmute()
//
// Rules (sources: research notes in STATUS/ADR-0004; RT = RideTube's car logs, MC = media-client):
//  - playFile opens the file after openDelayMs, keeps the frames that are in it THEN, starts gapMs later;
//  - at that end: STOP, elapsed stays. Any STOP makes the player "dead": playFile and PLAY answer OK and do
//    nothing until a new AudioManager connection exists (RT);
//  - without a connected route playFile does nothing (Vizualyse);
//  - {elapsed:0,total:1} between playFile and the open (RT);
//  - setTime 0 is ignored; setTime before the first tick of a file on a NEW connection is dropped; past the
//    end: ITEM_UNPLAYABLE and STOP (RT);
//  - elapsed moves in steps of tickMs; events only with events:true (default: polling only);
//  - a connection that never plays goes back to the radio after idleRouteMs (Vizualyse);
//  - files must be readable by others (0644-like, folders o+x), ADTS only;
//  - methods, fields and events must be declared in the app's app.json, as on the car.

const fs = require('fs'), path = require('path');

const AM = 'org.genivi.am.commandinterface.CommandControl';
const MP = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const SRC = 5, SINK = 6, RADIO_SRC = 2;

const DEFAULTS = {
    rpcMs: 20,             // one call, there and back
    connectMs: 600,        // connect() until CS_CONNECTED
    openDelayMs: 80,       // playFile until the length is read
    gapMs: 120,            // then silence until the sound starts
    tickMs: 250,           // elapsed moves in these steps
    elapsedRate: 1,        // the reported elapsed runs this fast while the sound is right
    events: false,         // currentItemTime / playerState events (false: the getters only)
    lateMs: 0,             // a getter's answer (or event) is up to this late; the value is the old one
    setTimeErrMs: 0,       // setTime: the SOUND lands this far from the place elapsed claims
    setTimeLandMs: 0,      // setTime: sound and elapsed both land this far from the target
    totalScale: 1,         // the reported total is an estimate (ADTS has no index): real length * this
    totalFixed: null,      // the reported total is always this (0 or 1); elapsed moves
    growing: false,        // true: not our car, follows a growing file (to compare)
    neverStart: false,     // opens every file, elapsed stays 0
    freezeAfterMs: 0,      // the sound freezes mid-file each time this much was heard; 0 = never
    freezeState: 'PLAYER_STATE_PLAY',
    freezeTimes: 1,
    rejectFiles: 0,        // the first N playFile calls answer EntError GENERAL_ERROR (Infinity: all)
    deadAfterStop: true,   // RT; false: a stopped player takes playFile (media-client's music player)
    pauseIgnored: false,   // RT: PAUSE answers OK and the sound goes on
    stopIgnored: false,    // a guess, no reference reports it: STOP answers OK and the sound goes on
    playStops: false,      // RT: PLAY while playing stops the player mid-file
    connectRefusals: 0,    // the first N connects answer E_NOT_POSSIBLE
    idleRouteMs: 10000,
    checkModes: true       // false only in selftest.js (a Mac's temp folder is private)
};

function monoNow() { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }

/** Whole ADTS frames of a file, with the film time of each (null: not a frame of the film). */
function readAdts(buf, tracks) {
    let i = 0;
    if (buf.length > 10 && buf.toString('latin1', 0, 3) === 'ID3') i = 10 + ((buf[6] & 127) << 21 | (buf[7] & 127) << 14 | (buf[8] & 127) << 7 | buf[9] & 127);
    const frames = [];
    let bad = false, rate = 48000;
    const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    while (i + 7 <= buf.length) {
        if (buf[i] !== 0xff || (buf[i + 1] & 0xf6) !== 0xf0) { bad = true; break; }
        const n = (buf[i + 3] & 3) << 11 | buf[i + 4] << 3 | buf[i + 5] >> 5, h = buf[i + 1] & 1 ? 7 : 9;
        if (n < h) { bad = true; break; }
        if (i + n > buf.length) break;                       // the last frame is still being written
        rate = RATES[buf[i + 2] >> 2 & 15] || 48000;
        const key = (n - h) + ':' + buf.toString('hex', i + h + 8, Math.min(i + n, i + h + 56));
        let hit = null;
        for (let t = 0; t < tracks.length && !hit; t++) {
            const ms = tracks[t].frames[key];
            if (ms !== undefined) hit = { ms: ms, track: t };
        }
        frames.push(hit);
        i += n;
    }
    return { frames: frames, bad: bad, frameMs: 1024000 / rate, bytes: buf.length };
}

function createFakeCar(env, config) {
    const c = Object.assign({}, DEFAULTS);
    Object.keys(config || {}).forEach(k => { if (!(k in DEFAULTS)) throw new Error('fake car: unknown setting ' + k); c[k] = config[k]; });
    const tracks = env.film.audio, log = env.log || (() => {});
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const stats = { playFile: 0, ignoredPlayFile: 0, opened: 0, runOuts: 0, freezes: 0, setTime: 0, droppedSetTime: 0, connects: 0, refusedConnects: 0,
        buttons: {}, playWhilePlaying: 0, idleRouteDrops: 0, errors: [], violations: [] };
    const opens = [];           // every opened file, for the report
    const warnOnce = {};
    function violation(s) { if (!warnOnce[s]) { warnOnce[s] = 1; stats.violations.push(s); log('CAR VIOLATION ' + s); } }

    /* ---- declared in app.json? (the installer strips everything else from the interface config) ---- */
    const decl = env.appJson.signals || {};
    function allowed(iface, kind, name) {
        const d = decl[iface];
        const ok = !!d && (kind === 'method' ? (d._methods || []).indexOf(name) >= 0 : kind === 'get' ? /r/.test(d[name] || '')
            : /s/.test(d[name] || '') || (d._broadcasts || []).indexOf(name) >= 0);
        if (!ok) violation('not declared in app.json: ' + kind + ' ' + iface.split('.').pop() + '.' + name);
        return ok;
    }

    /* ---- AudioManager ---- */
    let conns = [{ mainConnectionID: 3, sourceID: RADIO_SRC, sinkID: SINK, delay: 0, connectionState: 'CS_CONNECTED' }];
    let nextConn = 10, lossUntil = 0, refusals = c.connectRefusals;
    function own() { return conns.filter(x => x.sourceID === SRC)[0] || null; }
    function routeUp() { const o = own(); return !!o && o.connectionState === 'CS_CONNECTED'; }
    function dropOwn(why) {
        if (!own()) return;
        log('CAR route gone (' + why + ')');
        stopPlayer('route');
        conns = [{ mainConnectionID: nextConn++, sourceID: RADIO_SRC, sinkID: SINK, delay: 0, connectionState: 'CS_CONNECTED' }];
    }
    const am = {
        getListMainSources: () => [{ name: 'Radio', sourceID: RADIO_SRC }, { name: 'OAPGenericMedia', sourceID: SRC }],
        getListMainSinks: () => [{ name: 'MediaSink_Front', sinkID: SINK }, { name: 'PhoneSink', sinkID: 9 }],
        getListMainConnections: () => conns.map(x => Object.assign({}, x)),
        connect: a => {
            stats.connects++;
            if (a.sourceID !== SRC || a.sinkID !== SINK) return { amError: 'E_NON_EXISTENT', mainConnectionID: 0 };
            if (own()) { stats.refusedConnects++; return { amError: 'E_ALREADY_EXISTS', mainConnectionID: 0 }; }
            if (monoNow() < lossUntil || refusals > 0) { if (refusals > 0) refusals--; stats.refusedConnects++; return { amError: 'E_NOT_POSSIBLE', mainConnectionID: 0 }; }
            const k = { mainConnectionID: nextConn++, sourceID: SRC, sinkID: SINK, delay: 0, connectionState: 'CS_CONNECTING' };
            conns = [k];
            mp.dead = false; mp.fresh = true; mp.heardOnRoute = false;
            setTimeout(() => {
                if (conns.indexOf(k) < 0) return;
                k.connectionState = 'CS_CONNECTED';
                log('CAR route connected, id ' + k.mainConnectionID);
                if (c.idleRouteMs > 0) setTimeout(() => {
                    if (conns.indexOf(k) < 0 || mp.heardOnRoute) return;
                    stats.idleRouteDrops++;
                    dropOwn('nothing played for ' + c.idleRouteMs + ' ms, back to the radio');
                }, c.idleRouteMs);
            }, c.connectMs);
            return { amError: 'E_OK', mainConnectionID: k.mainConnectionID };
        },
        disconnect: a => {
            const k = conns.filter(x => x.mainConnectionID === a.mainConnectionID)[0];
            if (!k) return { amError: 'E_NON_EXISTENT' };
            if (k.sourceID !== SRC) { violation('disconnect of a foreign connection'); return { amError: 'E_OK' }; }
            dropOwn('disconnect');
            return { amError: 'E_OK' };
        }
    };

    /* ---- MediaPlayer ---- */
    // file: {name, frames, frameMs, lenMs}; base/at: elapsed `base` at mono `at`, moving while run
    const mp = { state: 'PLAYER_STATE_UNKNOWN', file: null, base: 0, at: 0, run: false, err: 0, dead: false, fresh: true, gen: 0, pending: null, heardOnRoute: false, heardMs: 0 };
    let muted = null, mutedFile = null;
    let freezesLeft = c.freezeTimes, rejects = c.rejectFiles;
    const subs = {};
    function emit(name, v) { if (subs[name]) setTimeout(() => subs[name].forEach(f => f(v)), c.lateMs ? Math.random() * c.lateMs : 0); }
    function error(ev) { stats.errors.push(ev); log('CAR playbackErrorEvent ' + ev); emit('playbackErrorEvent', { event: ev }); }
    function setState(s) { if (mp.state !== s) { mp.state = s; log('CAR playerState ' + s); if (c.events) emit('playerState', s); } }
    function raw() { return mp.base + (mp.run ? monoNow() - mp.at : 0); }
    function len() {
        if (!mp.file) return 0;
        if (c.growing && (monoNow() - mp.file.readAt > 200 || raw() > mp.file.lenMs - 50)) { const f = load(mp.file.path); if (f.frames) { mp.file.frames = f.frames; mp.file.lenMs = f.lenMs; } mp.file.readAt = monoNow(); }
        return mp.file.lenMs;
    }
    function hold() { mp.base = Math.min(raw(), len()); mp.run = false; }
    function heardMark() { if (mp.run) { const d = monoNow() - mp.heardAt; mp.heardMs += d; mp.heardAt = monoNow(); if (d > 0) mp.heardOnRoute = true; } }
    function stopPlayer(why) {
        mp.gen++;
        if (mp.file) { hold(); closeOpen(why); }
        mp.run = false;
        if (mp.state !== 'PLAYER_STATE_UNKNOWN') setState('PLAYER_STATE_STOP');
        if (c.deadAfterStop) mp.dead = true;
    }
    function closeOpen(why) { const o = mp.file && mp.file.rec; if (o && o.endedBy === null) { o.endedBy = why; o.endMono = monoNow(); o.playedToMs = Math.round(mp.base); } }
    /** Runs every 5 ms and before every answer: end of the file, freeze. */
    function step() {
        if (!mp.run) return;
        heardMark();
        if (mp.fresh && raw() >= c.tickMs) mp.fresh = false;
        if (raw() >= len()) {
            stats.runOuts++;
            log('CAR ran out: ' + mp.file.name + ' at ' + Math.round(len()) + ' ms');
            stopPlayer('run-out');
        } else if (c.freezeAfterMs && freezesLeft > 0 && mp.heardMs >= c.freezeAfterMs) {
            freezesLeft--; stats.freezes++; mp.heardMs = 0;
            hold(); closeOpen('freeze');
            mp.dead = c.deadAfterStop;
            log('CAR FREEZE mid-file at ' + Math.round(mp.base) + ' ms');
            setState(c.freezeState);
        }
    }
    const stepTimer = setInterval(step, 5);
    let lastTick = '';
    const tickTimer = setInterval(() => { if (!c.events) return; const v = time(), s = JSON.stringify(v); if (mp.file && s !== lastTick) { lastTick = s; emit('currentItemTime', v); } }, Math.max(20, c.tickMs));
    function time() {
        step();
        if (!mp.file) return { elapsed: 0, total: mp.state === 'PLAYER_STATE_UNKNOWN' ? 0 : 1 };
        const e = Math.min(raw(), len());
        const q = mp.run ? Math.floor(e / c.tickMs) * c.tickMs : e;
        return { elapsed: Math.max(0, Math.round(q * c.elapsedRate)), total: c.totalFixed !== null ? c.totalFixed : Math.round(len() * c.totalScale) };
    }
    function load(p) {
        try {
            let d = path.dirname(p);
            for (; c.checkModes;) { if (!(fs.statSync(d).mode & 1)) return { why: 'folder not o+x: ' + d }; if (d === '/') break; d = path.dirname(d); }
            if (c.checkModes && !(fs.statSync(p).mode & 4)) return { why: 'file not o+r' };
            const a = readAdts(fs.readFileSync(p), tracks);
            if (a.bad) return { why: 'not plain ADTS' };
            return { frames: a.frames, frameMs: a.frameMs, lenMs: a.frames.length * a.frameMs, bytes: a.bytes };
        } catch (e) { return { why: e.code || String(e) }; }
    }
    function start(base) {
        mp.base = Math.max(0, base); mp.at = mp.heardAt = monoNow(); mp.run = !c.neverStart;
        setState('PLAYER_STATE_PLAY');
    }
    const mpm = {
        playFile: a => {
            stats.playFile++;
            const name = String(a.path).split('/').pop();
            if (rejects > 0) { rejects--; log('CAR rejects playFile ' + name); return { EntError: 'GENERAL_ERROR' }; }
            if (!routeUp() || mp.dead) {
                stats.ignoredPlayFile++;
                log('CAR ignores playFile ' + name + (mp.dead ? ' (stopped: needs a new connection)' : ' (no route)'));
                return { EntError: 'OK' };
            }
            if (mp.file) { hold(); closeOpen('next playFile'); }
            mp.file = null; mp.run = false; mp.err = 0; mp.pending = null;
            if (mp.state === 'PLAYER_STATE_UNKNOWN') mp.state = 'PLAYER_STATE_STOP';
            const gen = ++mp.gen;
            setTimeout(() => {
                if (gen !== mp.gen) return;
                const f = load(a.path);
                if (!f.frames || !f.frames.length) { log('CAR cannot play ' + name + ': ' + (f.why || 'no whole frame in it')); error('ITEM_UNPLAYABLE'); stopPlayer('unplayable'); return; }
                stats.opened++;
                const known = f.frames.filter(x => x), rec = { file: name, mono: monoNow(), lenMs: Math.round(f.lenMs), bytes: f.bytes, filmFromMs: known.length ? known[0].ms : null, track: known.length ? known[0].track : null,
                    unknownFrames: f.frames.length - known.length, atMs: 0, endedBy: null, endMono: null, playedToMs: null };
                opens.push(rec);
                log('CAR opens ' + name + ': ' + rec.lenMs + ' ms of sound in it, film from ' + rec.filmFromMs + ' ms');
                setTimeout(() => {
                    if (gen !== mp.gen) return;
                    mp.file = { name: name, path: a.path, frames: f.frames, frameMs: f.frameMs, lenMs: f.lenMs, readAt: monoNow(), rec: rec };
                    const p = mp.pending;
                    mp.pending = null;
                    if (p !== null) seekTo(p); else start(0);
                }, c.gapMs);
            }, c.openDelayMs);
            return { EntError: 'OK' };
        },
        setTime: a => {
            stats.setTime++;
            const t = a.newTimeElapsed;
            if (!Number.isInteger(t) || t < 0) { violation('setTime with a bad value ' + t); return { EntError: 'BAD_ARGUMENT' }; }
            if (t === 0) { violation('setTime 0 (the car ignores it)'); return { EntError: 'OK' }; }
            if (mp.dead || mp.fresh) {
                stats.droppedSetTime++;
                log('CAR drops setTime ' + t + (mp.dead ? ' (stopped)' : ' (before the first tick of a new connection)'));
            } else if (!mp.file) mp.pending = t;            // a file is being opened on a live connection
            else seekTo(t);
            return { EntError: 'OK' };
        },
        sendButtonEvent: a => {
            if (a.action !== 'PRESS') return { EntError: 'OK' };
            stats.buttons[a.button] = (stats.buttons[a.button] || 0) + 1;
            log('CAR button ' + a.button);
            step();
            if (a.button === 'STOP') { if (!c.stopIgnored && (mp.file || mp.state !== 'PLAYER_STATE_UNKNOWN')) stopPlayer('STOP button'); }
            else if (a.button === 'PAUSE') { if (mp.run && !c.pauseIgnored) { hold(); setState('PLAYER_STATE_PAUSE'); } }
            else if (a.button === 'PLAY') {
                if (mp.state === 'PLAYER_STATE_PLAY') { stats.playWhilePlaying++; if (c.playStops && mp.run) stopPlayer('PLAY while playing'); }
                else if (mp.file && !mp.dead && routeUp()) start(mp.base);
            }
            return { EntError: 'OK' };
        }
    };
    function seekTo(t) {
        const land = t + c.setTimeLandMs;
        if (land >= len()) { log('CAR setTime ' + t + ' is past the end (' + Math.round(len()) + ' ms)'); mp.base = len(); error('ITEM_UNPLAYABLE'); stopPlayer('setTime past the end'); return; }
        mp.err = c.setTimeErrMs;
        if (mp.file.rec.atMs === 0) mp.file.rec.atMs = t;
        if (mp.state === 'PLAYER_STATE_PAUSE') mp.base = Math.max(0, land); else start(land);
        log('CAR setTime ' + t);
    }

    /* ---- the kit's signals API ---- */
    const late = v => sleep(c.rpcMs / 2 + (c.lateMs ? Math.random() * c.lateMs : 0)).then(() => v);
    const mpProxy = {
        iface: MP,
        getValue: name => sleep(c.rpcMs / 2).then(() => {
            if (!allowed(MP, 'get', name)) throw new Error('no getter ' + name);
            if (name === 'currentItemTime') return late(time());
            if (name === 'playerState') { step(); return late(mp.state); }
            throw new Error('no getter ' + name);
        })
    };
    const amProxy = { iface: AM, getValue: name => Promise.reject(new Error('no getter ' + name)) };
    const signals = {
        proxy: (iface, inst) => {
            if (iface === AM && String(inst) === '1') return Promise.resolve(amProxy);
            if (iface === MP && inst === 'OapGenericMedia') return Promise.resolve(mpProxy);
            return Promise.reject(new Error('no such service ' + iface + ' ' + inst));
        },
        onAvailable: (px, fn) => Promise.resolve().then(() => { fn(true); }),
        on: (px, name, fn) => Promise.resolve().then(() => {
            if (!allowed(px.iface, 'subscribe', name)) throw new Error('no event ' + name);
            (subs[name] = subs[name] || []).push(fn);
        }),
        set: () => Promise.reject(new Error('no setter')),
        call: (px, method, params) => sleep(c.rpcMs / 2).then(() => {
            const table = px.iface === AM ? am : mpm;
            if (!allowed(px.iface, 'method', method) || !Object.prototype.hasOwnProperty.call(table, method)) throw new Error('no method ' + method);
            const r = table[method](params || {});
            return sleep(c.rpcMs / 2).then(() => r);
        })
    };

    return {
        signals: signals, stats: stats, opens: opens, config: c,
        heard() {
            step();
            if (muted || !mp.run || !mp.file || !routeUp()) return null;
            const e = Math.min(Math.max(0, raw() + mp.err), mp.file.lenMs - 0.01), i = Math.floor(e / mp.file.frameMs), f = mp.file.frames[i];
            return f ? { filmMs: f.ms + e - i * mp.file.frameMs, track: f.track, file: mp.file.name, open: opens.indexOf(mp.file.rec) } : { filmMs: null, track: null, file: mp.file.name, open: opens.indexOf(mp.file.rec) };
        },
        routeLoss(ms) { lossUntil = monoNow() + ms; dropOwn('the car took the sound for ' + ms + ' ms'); },
        mute(how) {
            step();
            muted = how; mutedFile = null;
            log('CAR mute (' + how + ')');
            if (how === 'pause' && mp.run) { hold(); mutedFile = mp.file; setState('PLAYER_STATE_PAUSE'); }
        },
        unmute() {
            muted = null;
            log('CAR unmute');
            if (mutedFile && mp.file === mutedFile && mp.state === 'PLAYER_STATE_PAUSE' && routeUp()) start(mp.base);
            mutedFile = null;
        },
        stop() { clearInterval(stepTimer); clearInterval(tickTimer); }
    };
}

module.exports = { createFakeCar: createFakeCar, readAdts: readAdts, monoNow: monoNow, DEFAULTS: DEFAULTS };
