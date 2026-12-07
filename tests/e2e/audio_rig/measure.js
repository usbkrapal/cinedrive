// SPDX-License-Identifier: MIT
'use strict';
// Audio rig: turns the 20 ms samples of one run into numbers (README.md "What is measured").
//   sample: {t, pic, n, snd, trk, open, pos, want}   t: monotonic ms; pic: film ms of the picture shown (null: none)
//           n: changes with every new picture; snd: film ms heard (null: silence, NaN: sound that is not the film)
//   paused: the user paused the film. action: {t, kind, targetMs?, newFile?: sound of a file opened before it does not count}

const WAIT_MAX_MS = 15000;      // start, seek, resume, track change: waiting this long is not "frozen" yet
const STILL_MS = 500;           // a picture older than this while it should play = frozen
const SYNC_MS = 200;
const GAP_MIN_MS = 60;

function median(a) { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y); return Math.round(b[b.length >> 1]); }
function pct(a, p) { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y); return Math.round(b[Math.min(b.length - 1, Math.floor(b.length * p))]); }
const audible = s => s.snd !== null;

function measure(samples, actions, opens, opts) {
    const stepMax = opts.audioOnly ? 900 : 260;     // a bigger film step between two samples is a jump
    const S = samples, N = S.length;
    /* 1. progress: only film time not shown before counts, so a loop over the same second is "still". A step
     *    back is a new start when it is big (> 3 s), or once after each action (the seek itself). */
    let last = -1e9, prev = null, top = null, ai = -1, free = false;
    const still = new Array(N), adv = new Array(N);
    for (let i = 0; i < N; i++) {
        const s = S[i];
        adv[i] = 0;
        while (ai + 1 < actions.length && actions[ai + 1].t <= s.t) { ai++; free = true; }
        if (s.pic !== null) {
            const back = prev !== null ? prev.pic - s.pic : 0;
            if (top === null || back > 3000 || back > 60 && free && s.t - actions[ai].t < WAIT_MAX_MS) { if (top !== null) free = false; top = s.pic; last = s.t; }
            else if (s.pic > top) { if (s.pic - top <= stepMax + 60) adv[i] = s.pic - top; if (prev === null || s.n !== prev.n) last = s.t; top = s.pic; }
            prev = s;
        }
        still[i] = s.t - last;
    }
    /* 2. waits after an action: until 400 ms of steady picture. play[i]: it should be playing here */
    const play = S.map(s => s.want), acts = [], firstSound = [];
    actions.forEach((a, k) => {
        const next = k + 1 < actions.length ? actions[k + 1].t : Infinity;
        let settled = null, run = null, sound = null, first = null, moved = false, i0 = S.findIndex(s => s.t >= a.t);
        for (let i = Math.max(0, i0); i < N && i0 >= 0 && S[i].t < next; i++) {
            const s = S[i];
            // the picture has left the old place, even if it went somewhere else than asked
            if (i > 0 && s.pic !== null && S[i - 1].pic !== null && (s.pic < S[i - 1].pic - 60 || s.pic > S[i - 1].pic + stepMax + 60)) moved = true;
            if (!s.want) continue;
            // sound of the new place: close to the target or to the new picture (old sound may still run)
            if (sound === null && audible(s) && !(a.newFile && opens[s.open] && opens[s.open].mono < a.t) && (a.targetMs === undefined || Math.abs(s.snd - a.targetMs) < 6000 || moved && Math.abs(s.snd - s.pic) < 2000)) sound = s.t - a.t;
            if (settled === null) {
                const ok = still[i] < 150 * (opts.audioOnly ? 3 : 1) && s.t - a.t > 60 && (a.targetMs === undefined || moved || Math.abs(s.pic - a.targetMs) < 6000);
                if (!ok) run = null; else if (run === null) { run = s.t; first = s.pic; }
                if (run !== null && s.t - run >= 400) settled = run - a.t;
            }
            if (settled !== null && sound !== null) break;
        }
        const until = a.t + Math.min(WAIT_MAX_MS, settled === null ? Infinity : settled);
        for (let i = Math.max(0, i0); i < N && i0 >= 0 && S[i].t < Math.min(until, next); i++) play[i] = false;
        const r = { kind: a.kind, pictureMs: settled === null ? null : Math.round(settled), soundMs: sound === null ? null : Math.round(sound) };
        if (a.targetMs !== undefined) { r.targetMs = Math.round(a.targetMs); r.landErrMs = settled === null ? null : Math.round(first - a.targetMs); }
        if (settled !== null && sound !== null) r.soundAfterPictureMs = Math.round(Math.max(0, sound - settled));
        if (next - a.t < 2500) r.interrupted = true;
        firstSound.push(sound === null ? next : a.t + sound);
        acts.push(r);
    });
    /* 3. inside the play windows */
    let wall = 0, film = 0, pos = 0, posBack = 0, jumps = 0, frozen = 0, frozenMax = 0, heard = 0, synced = 0, aloneMs = 0, foreign = 0, pausedRun = 0, pausedMax = 0, act = -1;
    const gaps = [], off = [];
    let gap = null, fr = null, lastPic = null, lastPos = null, sampleGap = 0;
    for (let i = 1; i < N; i++) {
        const s = S[i], dt = s.t - S[i - 1].t;
        sampleGap = Math.max(sampleGap, dt);
        while (act + 1 < actions.length && actions[act + 1].t <= s.t) act++;
        pausedRun = !s.paused ? 0 : audible(s) ? pausedRun + dt : pausedRun;
        pausedMax = Math.max(pausedMax, pausedRun);
        if (s.want && audible(s) && still[i] > STILL_MS) aloneMs += dt;
        if (!play[i]) { if (gap) { gaps.push(gap); gap = null; } fr = null; lastPic = lastPos = null; continue; }
        wall += dt;
        if (s.pic !== null) {
            if (lastPic !== null) { const d = s.pic - lastPic; if (d < -60 || d > stepMax + dt) jumps++; film += adv[i]; }
            lastPic = s.pic;
        }
        if (lastPos !== null) { pos += s.pos - lastPos; if (s.pos < lastPos - 60) posBack++; }
        lastPos = s.pos;
        if (still[i] > STILL_MS) { if (fr === null) { fr = 0; frozen += Math.min(still[i], wall); fr = Math.min(still[i], wall); } else { frozen += dt; fr += dt; } frozenMax = Math.max(frozenMax, fr); } else fr = null;
        if (audible(s)) {
            heard += dt;
            if (gap) { gaps.push(gap); gap = null; }
            if (s.snd !== s.snd) foreign += dt;
            else if (s.pic !== null) { const o = s.snd - s.pic; off.push(o); if (Math.abs(o) <= SYNC_MS && still[i] <= STILL_MS) synced += dt; }
        } else if (gap) gap.ms += dt; 
        else if (act < 0 || s.t > firstSound[act]) gap = { ms: dt };     // the silence before an action's first sound is in actions[].soundMs
    }
    if (gap) gaps.push(gap);
    const real = gaps.filter(g => g.ms >= GAP_MIN_MS).map(g => Math.round(g.ms));
    /* 4. every opened file: silence before it, film skipped (+) or repeated (-), offset right after and at its end */
    const reopens = opens.map((o, k) => {
        const mine = S.filter(s => s.open === k);
        const r = { file: o.file, lenMs: o.lenMs, filmFromMs: o.filmFromMs, atMs: o.atMs, endedBy: o.endedBy };
        if (!mine.length) { r.heardMs = 0; return r; }
        const a = mine[0], b = mine[mine.length - 1], i = S.indexOf(a);
        let j = i - 1;
        while (j >= 0 && !audible(S[j])) j--;
        const cut = actions.some(x => j >= 0 && x.t > S[j].t - 1500 && x.t <= a.t);
        r.heardMs = Math.round(b.t - a.t);
        if (j >= 0) { r.silenceMs = Math.round(a.t - S[j].t); if (!cut) r.filmSkipMs = Math.round(a.snd - S[j].snd - 20); }
        if (cut || j < 0) r.afterAction = true;
        const diff = l => median(l.filter(s => s.pic !== null && s.snd === s.snd).map(s => s.snd - s.pic));
        r.offsetMs = diff(mine.filter(s => s.t >= a.t + 300 && s.t <= a.t + 1800));
        r.offsetEndMs = diff(mine.filter(s => s.t > b.t - 1500));
        return r;
    });
    const sec = x => Math.round(x / 10) / 100, share = x => (wall ? Math.round(x / wall * 1000) / 10 : null);
    return {
        playS: sec(wall), pictureSpeed: wall ? Math.round(film / wall * 1000) / 1000 : null, positionSpeed: wall ? Math.round(pos / wall * 1000) / 1000 : null,
        positionBack: posBack, pictureJumps: jumps, frozenS: sec(frozen), frozenMaxS: sec(frozenMax),
        soundPct: share(heard), inSyncPct: share(synced), soundNoPictureS: sec(aloneMs), foreignSoundS: sec(foreign), pausedSoundMaxS: sec(pausedMax),
        gaps: real.length, gapMaxMs: real.length ? Math.max.apply(null, real) : 0, gapTotalMs: real.reduce((x, y) => x + y, 0), gapListMs: real.slice(0, 200),
        offsetP50Ms: median(off), offsetP95AbsMs: pct(off.map(Math.abs), 0.95), actions: acts, reopens: reopens, samplerGapMaxMs: Math.round(sampleGap)
    };
}

module.exports = { measure: measure, WAIT_MAX_MS: WAIT_MAX_MS, STILL_MS: STILL_MS, SYNC_MS: SYNC_MS };
