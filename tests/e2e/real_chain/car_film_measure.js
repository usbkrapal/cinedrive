// SPDX-License-Identifier: MIT
'use strict';
// Phase car: what the viewer saw and heard, from the 40 ms samples of one case (README.md).
//   sample {t, n: frame shown, pic: its film ms, snd: film ms heard, pos, state, msg: text on screen, retry}
const STILL_MS = 1000;          // a picture this old stands still
const SILENT_LIMIT_S = 3;       // standing picture (or missing sound) this long with no text on screen = failure
const sec = ms => Math.round(ms / 100) / 10;

/** Longest and all runs of samples where f(sample) holds: [{from, to}] in sample time. */
function runs(S, f, minMs) {
    const out = [];
    let a = null;
    S.forEach((s, i) => {
        if (f(s, i)) { if (a === null) a = s.t; } else if (a !== null) { if (s.t - a >= minMs) out.push({ from: a, to: s.t }); a = null; }
    });
    if (a !== null && S.length && S[S.length - 1].t - a >= minMs) out.push({ from: a, to: S[S.length - 1].t, open: true });
    return out;
}

function analyse(S, marks, r) {
    let last = null, t0 = null;
    S.forEach(s => { if (s.n !== null && s.n !== last) { last = s.n; t0 = s.t; } s.still = t0 === null ? Infinity : s.t - t0; });
    const failures = r.error ? [r.error] : [], steps = [];
    if (r.notByItself) failures.push('did not recover by itself after "' + r.notByItself.afterMark + '": ' + r.notByItself.message);
    marks.forEach((m, k) => {
        const end = k + 1 < marks.length ? marks[k + 1].t : Infinity, w = S.filter(s => s.t >= m.t && s.t < end);
        if (!w.length) return;
        const d = { what: m.what, lastsS: sec(w[w.length - 1].t - m.t) };
        /* picture: 1 s of steady new frames (at the new place after a jump); sound: film sound close to it */
        const here = s => m.targetMs === undefined || Math.abs(s.pic - m.targetMs) < 60000;
        let run = null, pic = null, snd = null;
        for (const s of w) {
            if (s.pic !== null && s.still < 300 && here(s)) { if (!run || s.pic < run.pic) run = s; if (pic === null && s.t - run.t >= 1000) pic = run; } else run = null;
            if (snd === null && s.snd !== null && here({ pic: s.snd }) && (m.targetMs !== undefined || pic)) snd = s;
            if (pic && snd) break;
        }
        d.pictureS = pic ? sec(pic.t - m.t) : null; d.soundS = snd ? sec(snd.t - m.t) : null;
        if (m.jump && pic) d.landedOffS = sec(pic.pic - m.targetMs);
        /* standing picture, missing sound, and how much of it without any text */
        const still = s => s.still > STILL_MS, longest = l => sec(Math.max.apply(null, [0].concat(l.map(x => x.to - x.from))));
        const total = l => sec(l.reduce((a, x) => a + x.to - x.from, 0));
        const st = runs(w, still, 0), no = runs(w, s => s.snd === null, 60);
        d.pictureStoodS = total(st); d.soundMissingS = total(no);
        d.stoodNoTextMaxS = longest(runs(w, s => still(s) && !s.msg, 0));
        d.silentNoTextMaxS = longest(runs(w, s => s.snd === null && !still(s) && !s.msg, 0));
        const late = w.filter(s => s.snd !== null && s.pic !== null && s.still < 300).map(s => s.snd - s.pic).sort((a, b) => a - b);
        d.soundMinusPictureMs = late.length ? Math.round(late[late.length >> 1]) : null;
        const seen = [];
        let prev = null;
        w.forEach(s => { const q = s.msg.replace(/\d+/g, '#') + (s.retry ? ' [Повторить]' : ''); if (q !== prev) { prev = q; seen.push(sec(s.t - m.t) + ' s: ' + (s.msg || '(no text)') + (s.retry ? ' [Повторить]' : '')); } });
        d.screen = seen.slice(0, 14);
        steps.push(d);
        if (d.stoodNoTextMaxS > SILENT_LIMIT_S) failures.push(m.what + ': picture stood ' + d.stoodNoTextMaxS + ' s with no text');
        if (d.silentNoTextMaxS > SILENT_LIMIT_S) failures.push(m.what + ': no sound for ' + d.silentNoTextMaxS + ' s with no text');
        if (m.limitS && (pic === null || d.pictureS > m.limitS || snd === null || d.soundS > m.limitS + 3)) failures.push(m.what + ': picture after ' + d.pictureS + ' s, sound after ' + d.soundS + ' s (limit ' + m.limitS + ' s, sound 3 s more)');
        if (m.limitS && pic && Math.abs(d.landedOffS) > 12) failures.push(m.what + ': landed ' + d.landedOffS + ' s off');
        if (m.recoverS) {
            // the last time the picture stood or the sound was away for more than a second
            const bad = runs(w, s => s.still > STILL_MS || s.snd === null, 1000).pop();
            d.troubleFromS = bad ? Math.max(0, sec(runs(w, s => s.still > STILL_MS || s.snd === null, 1000)[0].from - m.t)) : 0;
            d.troubleOverAfterS = bad ? sec(bad.to - m.t) : 0;
            if (bad && (bad.open || d.troubleOverAfterS - d.troubleFromS > m.recoverS)) failures.push(m.what + ': picture or sound away until ' + d.troubleOverAfterS + ' s' + (bad.open ? ' and not back' : '') + ' (limit ' + m.recoverS + ' s)');
        }
    });
    return { steps: steps, failures: failures };
}

/**
 * Cases stutter-* (ADR-0034): from `from` on, how the film went. Player states from the UI model: Playing
 * vs waiting (Buffering, Reconnecting, Opening, ...); an underrun is Playing -> waiting. Also the picture
 * that really stood still longer than 1 s (from the MGVF frames: analyse() must have run first).
 * @returns {{playS, waitS, underruns, playRunsS: number[], waitRunsS: number[], stoodCount, stoodS, stoodMaxS}}
 */
function stutter(S, from) {
    const w = S.filter(s => s.t >= from);
    const waiting = st => !!st && st !== 'Playing' && st !== 'Paused' && st !== 'Ended' && st !== 'Idle';
    let playMs = 0, waitMs = 0, underruns = 0, playFrom = null, waitFrom = null;
    const plays = [], waits = [];
    for (let i = 1; i < w.length; i++) {
        const a = w[i - 1], b = w[i], dt = b.t - a.t;
        if (a.state === 'Playing') playMs += dt; else if (waiting(a.state)) waitMs += dt;
        if (b.state === 'Playing' && a.state !== 'Playing') { if (waitFrom !== null) waits.push(sec(b.t - waitFrom)); waitFrom = null; playFrom = b.t; }
        if (a.state === 'Playing' && waiting(b.state)) { underruns++; if (playFrom !== null) plays.push(sec(b.t - playFrom)); playFrom = null; waitFrom = b.t; }
    }
    if (w.length && w[0].state === 'Playing' && playFrom === null && !plays.length && !underruns) playFrom = w[0].t;
    const stood = runs(w, x => x.still > 1000, 0);
    return { playS: sec(playMs), waitS: sec(waitMs), underruns: underruns, playRunsS: plays, waitRunsS: waits,
        stoodCount: stood.length, stoodS: sec(stood.reduce((t, x) => t + x.to - x.from, 0)), stoodMaxS: sec(Math.max.apply(null, [0].concat(stood.map(x => x.to - x.from)))) };
}

module.exports = { analyse: analyse, runs: runs, stutter: stutter };
