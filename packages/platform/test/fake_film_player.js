// SPDX-License-Identifier: MIT
'use strict';
// FAKE film player for the sound tests: the part of cinedrive-playerd that matters to the bridge (film clock,
// read-ahead, audioCut, rebuffer, clock rules of docs/PLAYER_CLIENT.md), on a manual clock, no media.
//   legacy: true       also what 0.1.3 did: one growing file, announced by 'audioFile' when it starts
//   hole: [from, to]   no sound packets there: a cut ends at it
//   naiveClock: true   the 0.1.3 clock rule: believe every tick and re-anchor above 120 ms
const EventEmitter = require('events');

const DIR = '/run/cinedrive-media/s1/';
function perr(code, detail) { const e = new Error(code); e.code = code; if (detail) e.detail = detail; return e; }

function createFakeFilmPlayer(clock, o) {
    o = Object.assign({ lead: 90000, duration: 7200000, startLead: 10000 }, o || {});
    const p = new EventEmitter();
    let anchor = 0, at = clock.now(), nextId = 1, legacyFile = null;
    const files = {};
    p.state = 'Idle'; p.opts = o; p.files = files; p.cuts = []; p.clocks = []; p.replies = []; p.paused = 0; p.rebuffers = 0; p.frames = 0; p.minStep = 0;
    p.lead = () => Math.max(0, Math.min(typeof o.lead === 'function' ? o.lead() : o.lead, o.duration - p.pos()));
    p.pos = () => Math.min(o.duration, p.state === 'Playing' ? anchor + (clock.now() - at) : anchor);
    function setPos(ms) { anchor = ms; at = clock.now(); }
    p.set = (state, reason) => {
        if (state === p.state) return;
        const from = p.state;
        setPos(p.pos());
        p.state = state;
        p.emit('state', { state: state, from: from, reason: reason });
    };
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
        if (o.noTrack) throw perr('no_audio', 'none');
        if (p.state !== 'Playing') throw perr('bad_state');
        const pos = p.pos(), end = o.audioEnd || o.duration, start = Math.ceil((pos + a.aheadMs - 10) / 21.333) * 21.333;
        let have = Math.min(end, pos + p.lead());
        const final = have >= end;
        if (o.hole && start < o.hole[0]) have = Math.min(have, o.hole[0]);
        else if (o.hole && start < o.hole[1]) throw perr('no_audio', 'ahead');
        if (start >= have) throw perr('no_audio', final ? 'end' : 'ahead');
        if (have - start < a.minMs && !final) throw perr('short_audio');
        const f = { fileId: nextId++, startMs: Math.round(start), untilMs: Math.round(have), final: final, dueMonoMs: Math.round(clock.now() + start - pos), posMs: Math.round(pos), bytes: 1000, last: -1, back: 0, fwd: 0 };
        f.path = DIR + 'a-' + f.fileId + '.aac';
        files[f.fileId] = f;
        p.cuts.push(Object.assign({ at: clock.now(), minMs: a.minMs, aheadMs: a.aheadMs }, f));
        return f;
    });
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
    return p;
}

module.exports = { createFakeFilmPlayer: createFakeFilmPlayer, perr: perr };
