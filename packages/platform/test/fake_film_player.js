// SPDX-License-Identifier: MIT
'use strict';
// FAKE film player for the sound tests: the part of cinedrive-playerd that matters to the bridge (film clock,
// read-ahead, audioCut, rebuffer, clock rules of docs/PLAYER_CLIENT.md), on a manual clock, no media.
//   legacy: true       also what 0.1.3 did: one growing file, announced by 'audioFile' when it starts
//   hole: [from, to]   no sound packets there: a cut ends at it
//   naiveClock: true   the 0.1.3 clock rule: believe every tick and re-anchor above 120 ms
//   quietCap: true     hello caps has audio_quiet: audioCut takes quietFromMs/quietToMs/holeMs (docs/PLAYER_CLIENT.md)
//   quiet: [[from, to], ...]  FAKE film times of silence: the quiet switch window goes as late as fits in one
//   quietError: e      a quiet ask is refused with e (a plain ask is not)
//   quietWhy: 'decode' the quiet search fails: the plain cut at the position (as the real player falls back)
// 0.1.7 PCM (docs/PLAYER_CLIENT.md §2.0, the frozen contract): audioOut(on, route), carCard(fromMs), status() with pcm,
// the 'audioOut' event (opening ready playing paused failed lost ended off none); needs timers (o.timers, else the clock's).
//   noPcm: true            a 0.1.6 player: no pcm_out / car_card caps, no hello.pcm
//   noCardCap: true        pcm_out without car_card
//   helloPcm: {...}        hello.pcm instead of {ok: true, ...} (e.g. {ok: false, reason: 'alsa_load'}, caps without pcm_out)
//   pcmFail: {media_sink: {reason, err?, lock?} | 'silent', carlife: ...}   the open fails with that §2.0 reason (or never answers)
//   pcmOpenMs (50), pcmFirstMs (100)   the open's time; from Playing to the 'playing' event
//   pcmHang: true          audioOut gets no answer and no event, and the device keeps writing (a hung player)
//   cardError: e           carCard is refused with e
// p.pcm: {on, route, open, state, cmds, offsets}; p.pcmWriting(): the device takes the film's sound now;
// p.pcmEvent(ev): an 'audioOut' event as the player would send it; p.writtenMs(): the sound written so far.
const EventEmitter = require('events');
const PCM_ROUTES = ['media_sink', 'carlife'];
const DEVICE = { media_sink: 'smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL', carlife: 'plug:smartx:CarLifeMedia_CF_48_STEREO' };

const DIR = '/run/cinedrive-media/s1/';
function perr(code, detail) { const e = new Error(code); e.code = code; if (detail) e.detail = detail; return e; }

function createFakeFilmPlayer(clock, o) {
    o = Object.assign({ lead: 90000, duration: 7200000, startLead: 10000 }, o || {});
    const p = new EventEmitter();
    let anchor = 0, at = clock.now(), nextId = 1, legacyFile = null;
    const files = {};
    const T = o.timers || { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval };
    p.hello = { proto: 1, caps: ['sw', 'mp_audio', 'sessions', 'audio_cut'].concat(o.quietCap ? ['audio_quiet'] : []) };
    if (!o.noPcm) {
        p.hello.pcm = o.helloPcm || { ok: true, reason: null, routes: PCM_ROUTES.slice(), smartxGid: 2023 };
        if (p.hello.pcm.ok) p.hello.caps = p.hello.caps.concat(o.noCardCap ? ['pcm_out'] : ['pcm_out', 'car_card']);
    }
    p.state = 'Idle'; p.opts = o; p.files = files; p.cuts = []; p.clocks = []; p.replies = []; p.paused = 0; p.rebuffers = 0; p.frames = 0; p.minStep = 0;
    p.lead = () => Math.max(0, Math.min(typeof o.lead === 'function' ? o.lead() : o.lead, o.duration - p.pos()));
    p.pos = () => Math.min(o.duration, p.state === 'Playing' ? anchor + (clock.now() - at) : anchor);
    function setPos(ms) { anchor = ms; at = clock.now(); }
    p.set = (state, reason) => {
        if (state === p.state) return;
        const from = p.state;
        acc();
        setPos(p.pos());
        p.state = state;
        p.emit('state', { state: state, from: from, reason: reason });
        pcmFollow(from, state);
    };

    /* ---------- 0.1.7 PCM ---------- */
    const pcm = p.pcm = { on: false, route: null, open: false, state: 'off', cmds: [], offsets: [], cards: [], written: 0, wAt: clock.now(), xruns: 0, timer: null };
    p.pcmWriting = () => pcm.on && pcm.open && p.state === 'Playing' && pcm.state === 'playing';
    function acc() { const t = clock.now(); if (p.pcmWriting()) pcm.written += t - pcm.wAt; pcm.wAt = t; }
    p.writtenMs = () => { acc(); return pcm.written; };
    function later(fn, ms) { if (pcm.timer && T.clearTimeout) T.clearTimeout(pcm.timer); pcm.timer = T.setTimeout(() => { pcm.timer = null; fn(); }, ms); }
    function ev(state, extra) {
        acc();
        pcm.state = state;
        const e = Object.assign({ state: state }, pcm.route ? { route: pcm.route, device: DEVICE[pcm.route] } : {}, extra || {});
        p.emit('audioOut', e);
        return e;
    }
    p.pcmEvent = e => {
        acc();
        if (e.state) pcm.state = e.state;
        if (e.state === 'failed' || e.state === 'lost') pcm.open = false;           // closed; the real player opens again later by itself
        if (e.state === 'playing' && pcm.on) pcm.open = true;
        p.emit('audioOut', Object.assign({ route: pcm.route || undefined }, e));
    };
    function firstSample() {
        later(() => { if (pcm.on && pcm.open && p.state === 'Playing' && pcm.state !== 'playing') ev('playing'); }, o.pcmFirstMs !== undefined ? o.pcmFirstMs : 100);
    }
    function pcmFollow(from, to) {
        if (!pcm.on || !pcm.open) return;
        if (to === 'Playing') firstSample();
        else if (to === 'Idle' || to === 'Error') { pcm.on = pcm.open = false; ev('off'); }
        else if (to === 'Ended') ev('ended');
        else if (pcm.state === 'playing') ev('paused');
    }
    p.audioOut = (on, route) => Promise.resolve().then(() => {
        pcm.cmds.push(on ? 'on:' + route : 'off');
        if (o.pcmHang) return new Promise(() => {});
        if (o.noPcm) throw perr('unknown_cmd');
        if (on !== true) {
            acc();
            const was = pcm.on || pcm.open;
            pcm.on = pcm.open = false;
            if (pcm.timer && T.clearTimeout) { T.clearTimeout(pcm.timer); pcm.timer = null; }
            if (was) ev('off');
            return { state: 'off', writtenMs: Math.round(pcm.written), xruns: pcm.xruns };
        }
        if (PCM_ROUTES.indexOf(route) < 0) throw perr('bad_request', 'route');
        if (o.noTrack) { pcm.route = route; ev('none'); return { state: 'none' }; }
        if (pcm.on && pcm.open && pcm.route === route) return { state: pcm.state };
        if (pcm.open && pcm.route !== route) { pcm.open = false; ev('off'); }
        pcm.on = true; pcm.route = route;
        ev('opening');
        const f = (o.pcmFail || {})[route];
        later(() => {
            if (!pcm.on || pcm.route !== route || f === 'silent') return;
            if (f) { ev('failed', { reason: f.reason, err: f.err, lock: f.lock }); return; }
            pcm.open = true;
            ev('ready', { bufferMs: 160, periodMs: 40 });
            if (p.state === 'Playing') firstSample();
        }, o.pcmOpenMs !== undefined ? o.pcmOpenMs : 50);
        return { state: 'opening' };
    });
    p.carCard = fromMs => Promise.resolve().then(() => {
        if (o.cardError) throw o.cardError;
        if (p.state === 'Idle') throw perr('bad_state');
        const n = pcm.cards.length + 1, len = Math.max(60000, Math.min(3600000, o.duration - fromMs));
        pcm.cards.push(fromMs);
        return { path: DIR + 'card-' + n + '.aac', lenMs: len, bytes: Math.ceil(len * 48 / 1024) * 14, tagBytes: 0, capped: o.duration - fromMs > 3600000 };
    });
    p.offset = ms => { pcm.offsets.push(ms); return Promise.resolve({}); };
    p.status = () => Promise.resolve().then(() => {
        if (o.pcmHang) return new Promise(() => {});
        acc();
        return { state: p.state, posMs: Math.round(p.pos()), route: 'pcm', pcm: pcm.on || pcm.open ? { on: pcm.on, route: pcm.route, state: pcm.state, writtenFrames: Math.round(pcm.written * 48), xruns: pcm.xruns, starves: 0, snaps: 0, delayMs: 160, driftMs: 2, ringMs: 640, lock: { state: 'ok', gid: 2023, mode: '0660' } } : null };
    });
    p.start = ms => {
        setPos(ms || 0);
        p.set('Resolving'); p.set('Connecting'); p.set('Buffering');
        if (o.legacy) {
            legacyFile = { id: nextId++, startMs: ms || 0, openedAt: clock.now() };
            files[legacyFile.id] = legacyFile;
            p.emit('audioFile', { fileId: legacyFile.id, path: DIR + 'a-' + legacyFile.id + '.aac', startMs: legacyFile.startMs });
        }
        p.set('Playing');
    };
    p.seek = ms => {
        p.set('Seeking');
        Object.keys(files).forEach(k => { files[k].stale = true; });
        setPos(Math.max(0, ms));
        p.set('Buffering'); p.set('Playing');
    };
    /** Length of a file as it is on disk now (the emulated MediaPlayer reads it at playFile). */
    p.lengthOf = path => {
        const f = files[Number(/a-(\d+)\.aac$/.exec(path)[1])];
        if (!f) return 0;
        return f === legacyFile ? 2100 + (clock.now() - f.openedAt) * 3 : f.untilMs - f.startMs;      // 0.1.3: still being written
    };
    p.audioCut = a => Promise.resolve().then(() => {
        if (o.cutError) throw o.cutError;
        if (o.quietError && a.holeMs !== undefined) throw o.quietError;
        if (o.noTrack) throw perr('no_audio', 'none');
        if (p.state !== 'Playing') throw perr('bad_state');
        const pos = p.pos(), end = o.audioEnd || o.duration;
        let have = Math.min(end, pos + p.lead()), q = null;
        if (a.holeMs !== undefined && o.quietCap) q = quiet(a, pos, have);
        const start = q && q.switchMs !== undefined ? q.switchMs + q.hole : Math.ceil((pos + a.aheadMs - 10) / 21.333) * 21.333;
        const final = have >= end;
        if (o.hole && start < o.hole[0]) have = Math.min(have, o.hole[0]);
        else if (o.hole && start < o.hole[1]) throw perr('no_audio', 'ahead');
        if (start >= have) throw perr('no_audio', final ? 'end' : 'ahead');
        if (have - start < a.minMs && !final) throw perr('short_audio');
        const f = { fileId: nextId++, startMs: Math.round(start), untilMs: Math.round(have), final: final, dueMonoMs: Math.round(clock.now() + start - pos), posMs: Math.round(pos), bytes: 1000, last: -1, back: 0, fwd: 0 };
        f.path = DIR + 'a-' + f.fileId + '.aac';
        if (q && q.switchMs !== undefined) { f.switchMs = f.startMs - q.hole; f.switchDueMonoMs = f.dueMonoMs - q.hole; f.quietDb = q.db; } else if (q) f.quietWhy = q.why;
        files[f.fileId] = f;
        p.cuts.push(Object.assign({ at: clock.now(), minMs: a.minMs, aheadMs: a.aheadMs, quietFromMs: a.quietFromMs, quietToMs: a.quietToMs, holeMs: a.holeMs }, f));
        return f;
    });
    /** The real player's rule (docs/PLAYER.md §4.3) on FAKE silence: the latest window of holeMs + 100 in [from, to]. */
    function quiet(a, pos, have) {
        const hole = Math.max(50, Math.min(3000, a.holeMs)), win = hole + 100;
        const lo = Math.max(a.quietFromMs, pos + 400), hi = Math.min(a.quietToMs, have - a.minMs - win);
        if (o.quietWhy) return { why: o.quietWhy, hole: hole };
        if (have - lo - win < a.minMs && have < (o.audioEnd || o.duration)) throw perr('short_audio');
        if (hi < lo) return { why: 'range', hole: hole };
        let best = null;
        (o.quiet || []).forEach(z => { const t = Math.min(hi, z[1] - win); if (t >= lo && t >= z[0] && (best === null || t > best)) best = t; });
        return { switchMs: Math.round((best === null ? hi : best) + 50), hole: hole, db: best === null ? 0 : -60 };
    }
    p.rebuffer = () => Promise.resolve().then(() => {
        p.rebuffers++;
        if (p.state !== 'Playing') throw perr('bad_state');
        if ((o.videoLead !== undefined ? o.videoLead : p.lead()) >= o.startLead) return { applied: false };
        p.set('Buffering', 'audio_low');
        return { applied: true };
    });
    p.clock = (elapsed, mono, id) => {
        const r = judge(elapsed, mono, id);
        p.clocks.push([elapsed, mono, id]); p.replies.push(r);
        return Promise.resolve(r);
    };
    function judge(elapsed, mono, id) {
        const now = clock.now(), f = files[id];
        if (p.state !== 'Playing') return { applied: false, why: 'state' };
        if (mono > now + 50 || now - mono > 2000) return { applied: false, why: 'time' };
        if (!f || f.stale) return { applied: false, why: 'file' };
        const d = Math.round(f.startMs + elapsed + now - mono - p.pos());
        if (!o.naiveClock) {
            if (elapsed <= f.last) return { applied: false, why: 'repeat', driftMs: d };
            f.last = elapsed;
            if (Math.abs(d) > 1000) return { applied: false, why: 'far', driftMs: d };
            if (d < -120 && f.back - d > 1500) return { applied: false, why: 'budget', driftMs: d };
            if (d > 120 && f.fwd + d > 1500) return { applied: false, why: 'budget', driftMs: d };
            if (d < -120) f.back -= d;
            if (d > 120) f.fwd += d;
        }
        if (Math.abs(d) > 120) setPos(p.pos() + d);
        return { applied: true, driftMs: d };
    }
    p.pause = () => { p.paused++; p.set('Paused'); return Promise.resolve({}); };
    /** 'time' as the player sends it (4 a second while Playing) when the test gives timers with setInterval. */
    if (o.timeEvents && T.setInterval) T.setInterval(() => { if (p.state === 'Playing') p.emit('time', { posMs: Math.round(p.pos()), durationMs: o.duration }); }, 250);
    return p;
}

module.exports = { createFakeFilmPlayer: createFakeFilmPlayer, perr: perr };
