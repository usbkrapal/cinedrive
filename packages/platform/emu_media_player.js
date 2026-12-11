// SPDX-License-Identifier: MIT
'use strict';
// EMULATED car sound source: a kit-style SOME/IP object (hasNative/proxy/onAvailable/on/call) with an
// AudioManager and BMW's MediaPlayer behind it, for the emulator (media_audio_emu.js), the unit tests and
// the Docker rig. Nothing is audible. It copies what media-client and RideTube report about cars
// (ADR-0004, PLAYER_RESEARCH §2), not BMW's code: passing on it proves nothing about a car.
//
// - playFile counts the ADTS frames present AT THAT MOMENT. That is the length for good: there the player
//   goes to STOP with `elapsed` frozen and the getter keeps returning the frozen value. A file that grows
//   later is not noticed (the first car run of 0.1.3: 2 s of sound, then a frozen clock).
// - {elapsed:0, total:1} right after playFile; PLAY after startDelay (40 ms); currentItemTime every 250 ms,
//   the getter returns the last published value (so it is up to 250 ms old).
// - After STOP or PAUSE a playFile is answered OK and ignored, after STOP also PLAY, until a new connection.
// - setTime(0) and setTime before the first tick are dropped. No progress without a connected route.
// - About 10 s after a connect with nothing played the HMI takes the route (back to the radio).
// - 0.1.7 PCM (pcm_route_emu.js): source 287 CarLifeMedia starts A_UNAVAILABLE; RoutingControlObserver
//   hookSourceAvailablityStatusChange sets it; a connect of 287 is refused (E_NOT_POSSIBLE) while it is unavailable.
//   Sink 1024 is MediaSink_Front. The idle rule above is unchanged: on media_sink the silent card keeps the route.
//   takeRoute / giveBack act on the connections of both our sources (OAPGenericMedia and 287).
// Switches in `car.sw` (opts of the same name): pauseIgnored, stopIgnored, eventsOff, refuse (EntError name),
// neverStarts, keepOldTime (with neverStarts: the getter keeps the old file's value), freezeAt (ms inside
// every file), slow (rate), totalWrong (function(lengthMs) -> total), startDelay, connectDelay,
// pauseTakesRouteMs (the HMI takes the route after this long in PAUSE), idleRouteMs (10000; 0: never), tickMs (currentItemTime is published this
// often, in steps of 250), opaqueState (playerState is a number that tells nothing).

const fs = require('fs');

const AM_IFACE = 'org.genivi.am.commandinterface.CommandControl';
const MP_IFACE = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const ROUTING_IFACE = 'org.genivi.am.routinginterface.RoutingControlObserver';
const CARLIFE = 287;
const TICK_MS = 250, IDLE_ROUTE_MS = 10000;
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Length in ms of the complete ADTS frames in a buffer. An ID3v2 tag in front (title and poster for the car's media
 *  display, player.carInfo) is skipped, as audio players do; whether BMW's MediaPlayer does is a car check. */
function adtsMs(b) {
    let i = 0, ms = 0;
    if (b.length >= 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) i = 10 + ((b[6] & 127) << 21 | (b[7] & 127) << 14 | (b[8] & 127) << 7 | (b[9] & 127));
    while (i + 7 <= b.length && b[i] === 0xff && (b[i + 1] & 0xf6) === 0xf0) {
        const n = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5), rate = RATES[(b[i + 2] >> 2) & 15];
        if (n < 7 || !rate || i + n > b.length) break;
        ms += 1024000 * ((b[i + 6] & 3) + 1) / rate;
        i += n;
    }
    return ms;
}
function fileMs(path) { try { return adtsMs(fs.readFileSync(path)); } catch (e) { return 0; } }

function createEmuMediaPlayer(opts) {
    opts = opts || {};
    const now = opts.now || Date.now;
    const T = { setInterval: opts.setInterval || setInterval, setTimeout: opts.setTimeout || setTimeout };
    const lengthOf = opts.lengthOf || fileMs;
    const sw = { startDelay: 40, slow: 1, connectDelay: 0, tickMs: TICK_MS, idleRouteMs: IDLE_ROUTE_MS };
    ['pauseIgnored', 'stopIgnored', 'eventsOff', 'refuse', 'neverStarts', 'keepOldTime', 'freezeAt', 'slow', 'totalWrong', 'startDelay', 'connectDelay', 'pauseTakesRouteMs', 'tickMs', 'opaqueState', 'idleRouteMs']
        .forEach(k => { if (opts[k] !== undefined) sw[k] = opts[k]; });
    const car = {
        sw: sw,
        sources: opts.sources || [{ sourceID: 901, name: 'OAPGenericMedia', availability: { availability: 'A_AVAILABLE', availabilityReason: 0 } }, { sourceID: 902, name: 'FAKE_Tuner' },
            { sourceID: CARLIFE, name: 'CarLifeMedia', availability: { availability: 'A_UNAVAILABLE', availabilityReason: 0 } }],
        sinks: opts.sinks || [{ sinkID: 1024, name: 'MediaSink_Front' }],
        connections: opts.connections || [],
        connectReply: opts.connectReply || null,
        connectedAfter: opts.connectedAfter || 0,       // getListMainConnections calls until CS_CONNECTED
        available: opts.available !== false, mpAvailable: opts.mpAvailable !== false,
        nextConn: 50, listCalls: 0, calls: [],
        hooks: [],                                      // RoutingControlObserver calls {sourceID, availability}
        routingAvailable: opts.routingAvailable !== false,
        time: { elapsed: 0, total: 1 },                 // last published currentItemTime
        state: 'STOP',                                  // STOP | PLAY | PAUSE
        dead: false,                                    // stopped or paused: playFile is ignored until a new connection
        item: null,                                     // {path, lenMs, total, pos, size}
        opened: [],                                     // every accepted playFile {path, lenMs, at, size}
        ends: [],                                       // files that ran into their end {path, at}
        radio: 0                                        // times the HMI took the route because nothing played
    };
    const am = { kind: 'am' }, routing = { kind: 'routing' };
    const mp = {
        kind: 'mp',
        getValue(f) {
            note('getValue:' + f);
            sync();
            return Promise.resolve(f === 'currentItemTime' ? Object.assign({}, car.time) : f === 'playerState' ? stateValue() : null);
        }
    };
    const subs = { currentItemTime: [], playerState: [] };
    let last = now(), idleSince = now(), published = 0, timer = null;

    function note(s) { car.calls.push(s); if (car.calls.length > 5000) car.calls.splice(0, 1000); if (opts.onCall) opts.onCall(s); }
    function fire(name, v) { if (!sw.eventsOff) subs[name].slice().forEach(fn => fn(v)); }
    function stateValue() { return sw.opaqueState ? 2 : 'PLAYER_STATE_' + car.state; }
    function setState(s) { if (car.state !== s) { car.state = s; fire('playerState', stateValue()); } }
    function ours(c) { return c.sourceID === car.sources[0].sourceID; }
    /** A connection of one of the app's sources: OAPGenericMedia or 287 CarLifeMedia. */
    function mine(c) { return ours(c) || c.sourceID === CARLIFE; }
    function source(id) { return car.sources.filter(x => x.sourceID === id)[0] || null; }
    function unavailable(src) { const a = src && src.availability; return !!a && (a.availability === 'A_UNAVAILABLE' || a.availability === 2); }
    function routed() { return car.connections.some(c => ours(c) && (c.connectionState === undefined || c.connectionState === 'CS_CONNECTED')); }
    function end(it) { return sw.freezeAt !== undefined && sw.freezeAt !== null ? Math.min(it.lenMs, sw.freezeAt) : it.lenMs; }
    /** Brings the position up to now. */
    function sync() {
        const t = now(), from = last, it = car.item;
        last = t;
        if (!it) return;
        if (it.playAt !== null && t >= it.playAt) {
            it.playAt = null; it.live = true;
            setState('PLAY');
        }
        if (!it.live || car.state !== 'PLAY' || !routed()) return;
        idleSince = t;
        it.pos += Math.max(0, t - Math.max(from, it.from)) * sw.slow;
        if (it.pos >= end(it)) {
            it.pos = end(it);
            car.ends.push({ path: it.path, at: t });
            publish();
            car.dead = true; it.live = false;
            setState('STOP');
        }
    }
    function publish() { const it = car.item; published = now(); car.time = { elapsed: Math.floor(it.pos), total: it.total }; fire('currentItemTime', Object.assign({}, car.time)); }
    function tick() {
        sync();
        const it = car.item;
        if (it && it.live && car.state === 'PLAY' && routed() && now() - published > sw.tickMs - TICK_MS / 2) { it.ticked = true; publish(); }
        const limit = car.state === 'PAUSE' ? sw.pauseTakesRouteMs : sw.idleRouteMs;
        if (limit && (car.state === 'PAUSE' || !car.everPlayed) && routed() && now() - idleSince >= limit) { car.radio++; car.connections = car.connections.filter(c => !ours(c)); }
    }
    function startTimer() {
        if (timer) return;
        timer = T.setInterval(tick, TICK_MS);
        if (timer && timer.unref) timer.unref();
    }
    function playFile(path) {
        if (sw.refuse) return { EntError: sw.refuse };
        if (car.dead) return { EntError: 'OK' };        // answered, not played
        const len = lengthOf(path);
        let size = null;
        try { size = fs.statSync(path).size; } catch (e) { /* unit tests have no files */ }
        car.opened.push({ path: path, lenMs: len, at: now(), size: size });
        if (sw.neverStarts) {
            if (car.item) car.item.live = false;
            if (!sw.keepOldTime) car.time = { elapsed: 0, total: 1 };
            return { EntError: 'OK' };
        }
        car.everPlayed = true;
        idleSince = now();
        const at = now() + sw.startDelay;
        car.item = { path: path, lenMs: len, total: Math.round(sw.totalWrong ? sw.totalWrong(len) : len), pos: 0, live: false, ticked: false, playAt: at, from: at };
        T.setTimeout(sync, sw.startDelay);
        car.time = { elapsed: 0, total: 1 };
        fire('currentItemTime', { elapsed: 0, total: 1 });
        return { EntError: 'OK' };
    }
    function button(b) {
        const it = car.item;
        if (b === 'PAUSE' && !sw.pauseIgnored && it && it.live && car.state === 'PLAY') { setState('PAUSE'); car.dead = true; }
        else if (b === 'STOP' && !sw.stopIgnored && it) { it.live = false; it.playAt = null; car.dead = true; setState('STOP'); }
        else if (b === 'PLAY' && it && it.live && car.state === 'PAUSE') { idleSince = now(); setState('PLAY'); }
        return { EntError: 'OK' };
    }
    function amCall(method, p) {
        if (method === 'getListMainSources') return { listMainSources: car.sources };
        if (method === 'getListMainSinks') return { listMainSinks: car.sinks };
        if (method === 'getListMainConnections') {
            car.listCalls++;
            return { listConnections: car.connections.map(c => Object.assign({}, c, { connectionState: c.connectionState || (car.listCalls > car.connectedAfter ? 'CS_CONNECTED' : 'CS_CONNECTING') })) };
        }
        if (method === 'connect') {
            if (car.connectReply) return car.connectReply;
            if (p.sourceID === CARLIFE && unavailable(source(CARLIFE))) return { amError: 'E_NOT_POSSIBLE' };
            const id = car.nextConn++;
            if (p.sourceID !== car.sources[0].sourceID) {
                car.connections.push(Object.assign({ mainConnectionID: id, sourceID: p.sourceID, sinkID: p.sinkID }, car.holdsNew ? { connectionState: 'CS_SUSPENDED' } : {}));
                return { mainConnectionID: id, amError: 'E_OK' };
            }
            car.connections.push(Object.assign({ mainConnectionID: id, sourceID: p.sourceID, sinkID: p.sinkID }, car.holdsNew ? { connectionState: 'CS_SUSPENDED' } : {}));
            car.dead = false; car.item = null; car.everPlayed = false;      // the getter keeps its old value
            setState('STOP');
            idleSince = now();
            startTimer();
            return { mainConnectionID: id, amError: 'E_OK' };
        }
        if (method === 'disconnect') {
            const n = car.connections.length;
            car.connections = car.connections.filter(c => c.mainConnectionID !== p.mainConnectionID);
            return { amError: n === car.connections.length ? 'E_NON_EXISTENT' : 'E_OK' };
        }
        return null;
    }
    function routingCall(method, p) {
        if (method !== 'hookSourceAvailablityStatusChange') return null;
        const src = source(p.sourceID), a = p.availability;
        car.hooks.push({ sourceID: p.sourceID, availability: a && a.availability });
        if (!src || !a || typeof a !== 'object') return { amError: 'E_NON_EXISTENT' };
        src.availability = { availability: a.availability, availabilityReason: a.availabilityReason || 0 };
        return { amError: 'E_OK' };
    }
    const s = {
        car: car,
        hasNative: () => false,
        proxy(iface, inst) {
            if (iface === AM_IFACE && inst === '1') return Promise.resolve(am);
            if (iface === ROUTING_IFACE && inst === '1' && car.routingAvailable) return Promise.resolve(routing);
            if (iface === MP_IFACE && inst === 'OapGenericMedia') return Promise.resolve(mp);
            return Promise.reject(new Error('EMULATED: no ' + iface));
        },
        onAvailable(px, fn) {
            if (px === routing) { fn(true); return Promise.resolve(); }
            if (px === am) car.amAvail = fn; else car.mpAvail = fn;
            if (px === am ? car.available : car.mpAvailable) fn(true);
            return Promise.resolve();
        },
        on(px, name, fn) { if (px === mp && subs[name]) subs[name].push(fn); return Promise.resolve(); },
        call(px, method, p) {
            p = p || {};
            note(method + (p.button ? ':' + p.button + '/' + p.action : p.path ? ':' + p.path : p.newTimeElapsed !== undefined ? ':' + p.newTimeElapsed : p.mainConnectionID ? ':' + p.mainConnectionID : ''));
            sync();
            let r = null;
            if (px === am) r = amCall(method, p);
            else if (px === routing) r = routingCall(method, p);
            else if (method === 'playFile') r = playFile(p.path);
            else if (method === 'sendButtonEvent') r = p.action === 'PRESS' ? button(p.button) : { EntError: 'OK' };
            else if (method === 'setTime') {
                const it = car.item;
                if (p.newTimeElapsed > 0 && it && it.live && it.ticked) it.pos = Math.min(p.newTimeElapsed, it.lenMs);
                r = { EntError: 'OK' };
            }
            if (!r) return Promise.reject(new Error('EMULATED: unknown method ' + method));
            if (method === 'connect' && sw.connectDelay) return new Promise(res => T.setTimeout(() => res(r), sw.connectDelay));
            return Promise.resolve(r);
        },
        /** The car takes the sound: 'car_holds_sound' (a call: suspended) or 'connection_gone' (another source). newToo: until
         *  giveBack() a new connection is suspended as well (an assumption about the car). */
        takeRoute(reason, newToo) {
            sync();
            car.holdsNew = newToo === true;
            if (reason === 'car_holds_sound') car.connections.filter(mine).forEach(c => { c.connectionState = 'CS_SUSPENDED'; });
            else car.connections = car.connections.filter(c => !mine(c));
        },
        /** The call is over: the car gives a held route back. */
        giveBack() { sync(); car.holdsNew = false; car.connections.forEach(c => { if (c.connectionState === 'CS_SUSPENDED') c.connectionState = 'CS_CONNECTED'; }); },
        /** The AudioManager restarts: its proxies report unavailable, then available again; every connection is void. */
        restartAm() { car.connections = []; if (car.amAvail) { car.amAvail(false); car.amAvail(true); } },
        /** 287 marked available by somebody (the panel's «CarLife доступен»). */
        setCarLife(on) { const src = source(CARLIFE); if (src) src.availability = { availability: on ? 'A_AVAILABLE' : 'A_UNAVAILABLE', availabilityReason: 0 }; },
        /** Our connections now (pcm tests): [{mainConnectionID, sourceID, sinkID, connectionState}]. */
        mineNow() { return car.connections.filter(mine).map(c => Object.assign({}, c)); },
        /** What is heard now: {path, ms inside the file} or null. */
        heard() { sync(); const it = car.item; return it && it.live && car.state === 'PLAY' && routed() ? { path: it.path, ms: it.pos } : null; },
        /** Raw currentItemTime event (unit tests). */
        tick(elapsed, total) { car.time = { elapsed: elapsed, total: total }; fire('currentItemTime', car.time); },
        fireState(v) { fire('playerState', v); }
    };
    return s;
}

module.exports = { createEmuMediaPlayer: createEmuMediaPlayer, adtsMs: adtsMs };
