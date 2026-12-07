// SPDX-License-Identifier: MIT
'use strict';
// Audio rig: scenarios, FAKE car variants and limits (README.md). The limits are our own targets for a desk
// run, not car measurements.
//   A case = scenario + variant. car: settings of fake_car.js; link: Mbit/s, or a function of the seconds
//   since the film was opened.

const VARIANTS = {
    normal: { car: {} },
    events: { car: { events: true } },
    'never-starts': { car: { neverStart: true }, limits: { soundPct: 0, inSyncPct: 0, gapMaxMs: Infinity, speed: 0.9, frozenMaxS: 6, frozenS: 10 } },
    'freeze-play': { car: { freezeAfterMs: 20000 }, limits: { soundPct: 80, inSyncPct: 75, gapMaxMs: 9000, speed: 0.85, frozenMaxS: 8, frozenS: 10 } },
    'freeze-stop': { car: { freezeAfterMs: 20000, freezeState: 'PLAYER_STATE_STOP' }, limits: { soundPct: 80, inSyncPct: 75, gapMaxMs: 9000, speed: 0.85, frozenMaxS: 8, frozenS: 10 } },
    'total-0': { car: { totalFixed: 0 }, limits: { soundPct: 0, inSyncPct: 0, gapMaxMs: Infinity, speed: 0.85, frozenMaxS: 8, frozenS: 12 } },
    'total-1': { car: { totalFixed: 1 }, limits: { soundPct: 0, inSyncPct: 0, gapMaxMs: Infinity, speed: 0.85, frozenMaxS: 8, frozenS: 12 } },
    'total-long': { car: { totalScale: 1.15 } },
    'total-short': { car: { totalScale: 0.85 } },
    'late-ticks': { car: { lateMs: 1200 }, limits: { soundPct: 90, inSyncPct: 70, gapMaxMs: 3000, speed: 0.9, offsetMs: 400 } },
    'slow-open': { car: { openDelayMs: 900, gapMs: 600, connectMs: 2500 }, limits: { soundPct: 65, inSyncPct: 55, gapMaxMs: 3000, soundAfterPictureMs: 6000, speed: 0.9, frozenMaxS: 4, frozenS: 8 } },
    // firstOffsetMs: the delay is learned from the first file, so that one may be late
    'slow-calls': { car: { rpcMs: 60, openDelayMs: 900 }, limits: { soundPct: 85, inSyncPct: 75, gapMaxMs: 3000, firstOffsetMs: 2000, speed: 0.95 } },
    'slower-calls': { car: { rpcMs: 120, openDelayMs: 900, gapMs: 600 }, limits: { soundPct: 80, inSyncPct: 70, gapMaxMs: 4000, firstOffsetMs: 2000, speed: 0.95 } },
    'elapsed-fast': { car: { elapsedRate: 1.1 }, limits: { inSyncPct: 60, speed: 0.97, offsetMs: 900 } },
    'settime-off': { car: { setTimeErrMs: 400 } },
    'settime-land': { car: { setTimeLandMs: -700 }, limits: { soundPct: 90, inSyncPct: 80 } },
    'rejects-once': { car: { rejectFiles: 1 }, limits: { soundPct: 85, inSyncPct: 80, gapMaxMs: 10000, speed: 0.85, frozenMaxS: 8, frozenS: 10 } },
    rejects: { car: { rejectFiles: Infinity }, limits: { soundPct: 0, inSyncPct: 0, gapMaxMs: Infinity, speed: 0.9, frozenMaxS: 6, frozenS: 10 } },
    'pause-ignored': { car: { pauseIgnored: true, playStops: true } },
    'busy-route': { car: { connectRefusals: 3 }, limits: { soundPct: 80, inSyncPct: 75, gapMaxMs: 12000, speed: 0.85, frozenMaxS: 10, frozenS: 12 } },
    'slow-net': { car: {}, link: 2.6, limits: { soundPct: 55, inSyncPct: 50, gapMaxMs: 30000, speed: 0.5, frozenMaxS: 30, frozenS: 60, soundNoPictureS: 4 } },
    'net-stalls': { car: {}, link: s => (s % 45 > 33 ? 0 : 12), limits: { soundPct: 75, inSyncPct: 70, gapMaxMs: 14000, speed: 0.75, frozenMaxS: 14, frozenS: 25, soundNoPictureS: 4 } },
    growing: { car: { growing: true } }
};

// offsetMs: |A/V offset| after each reopen; frozenMaxS / frozenS: one stop / all together, outside the waits
// after an action; waitMs: an action until steady picture; landMs: a seek may land this far from the place
// the UI shows (with quick +10 s presses: the sum of all presses)
const LIMITS = { soundPct: 95, inSyncPct: 93, gapMaxMs: 1500, speed: 0.97, frozenMaxS: 1, frozenS: 2, offsetMs: 200, waitMs: 12000, landMs: 3000, soundAfterPictureMs: 3500, pausedSoundMaxS: 3, soundNoPictureS: 2, tmpfsMB: 64, playerMB: 320 };

// soundPct: a lower limit where the film starts often and each start is a little silent.
// run(x): x.play(s), x.seek({ms|deltaMs}), x.pause(), x.resume(), x.track(n), x.end(maxS), x.routeLoss(s)
const SCENARIOS = {
    start: { soundPct: 92, run: x => x.play(45) },
    play: { run: x => x.play(90) },
    long: { run: x => x.play(x.longS) },
    seek: { soundPct: 88, run: async x => {
        await x.play(15); await x.seek({ deltaMs: 60000 }); await x.play(18); await x.seek({ ms: 23500 }); await x.play(18);
        await x.seek({ deltaMs: 10000 }); await x.play(15); await x.seek({ deltaMs: -10000 }); await x.play(18);
    } },
    quickseek: { soundPct: 85, run: async x => {
        await x.play(12);
        for (let i = 0; i < 8; i++) { await x.seek({ deltaMs: 10000 }); await x.sleep(i % 2 ? 250 : 700); }
        await x.play(20);
        for (let i = 0; i < 6; i++) { await x.seek({ deltaMs: i % 3 === 2 ? 30000 : -10000 }); await x.sleep(150); }
        await x.play(25);
    } },
    pause: { soundPct: 85, run: async x => {
        await x.play(12); await x.pause(); await x.sleep(4000); await x.resume(); await x.play(15);
        await x.pause(); await x.sleep(25000); await x.resume(); await x.play(12);
        await x.pause(); await x.seek({ deltaMs: 30000 }); await x.sleep(2000); await x.resume(); await x.play(15);
    } },
    track: { soundPct: 88, run: async x => { await x.play(15); await x.track(1); await x.play(20); await x.track(0); await x.play(20); } },
    end: { soundPct: 88, startMs: -35000, run: x => x.end(70) },
    resumeat: { soundPct: 88, startMs: 123400, run: x => x.play(30) },
    audioonly: { soundPct: 92, video: false, run: x => x.play(60) },
    route: { soundPct: 85, run: async x => { await x.play(20); await x.routeLoss(12); await x.play(20); await x.routeLoss(4); await x.play(20); } }
};

// what a viewer does with the 75-minute car film (run.js --car-film); their variants are not in CASES
const CAR = require('./carcases'), PLAY = Object.keys(VARIANTS);
Object.assign(VARIANTS, CAR.VARIANTS);
Object.assign(SCENARIOS, CAR.SCENARIOS);

const CASES = ['start/normal', 'seek/normal', 'quickseek/normal', 'pause/normal', 'track/normal', 'end/normal', 'resumeat/normal', 'audioonly/normal', 'route/normal', 'long/normal',
    'pause/pause-ignored', 'seek/settime-off', 'seek/slow-open', 'seek/slow-calls', 'seek/late-ticks', 'seek/never-starts']
    .concat(PLAY.filter(v => ['normal', 'growing', 'pause-ignored'].indexOf(v) < 0).map(v => 'play/' + v));

function getCase(id) {
    const p = String(id).split('/'), sc = SCENARIOS[p[0]], v = VARIANTS[p[1] || 'normal'];
    if (p.length > 2 || !sc || !v) throw new Error('no such case: ' + id);
    const limits = Object.assign({}, LIMITS, sc.limits || {}, v.limits || {});
    if (sc.soundPct) { limits.soundPct = Math.min(limits.soundPct, sc.soundPct); limits.inSyncPct = Math.min(limits.inSyncPct, sc.soundPct - 3); }
    return { id: id, scenario: sc, variant: v, limits: limits };
}

/** @returns {string[]} what is over the limit; empty = ok */
function judge(c, r) {
    const L = c.limits, m = r.measure, bad = [];
    const low = (n, v, lim) => { if (!(v >= lim)) bad.push(n + ' ' + v + ' < ' + lim); };
    const high = (n, v, lim) => { if (!(v <= lim)) bad.push(n + ' ' + v + ' > ' + lim); };
    if (r.error) bad.push('run error: ' + r.error);
    (r.scenarioFailures || []).forEach(s => bad.push(s));
    if (c.scenario.only === 'scenario') return bad;
    if (!m || !(m.playS > 5)) { bad.push('nothing played'); return bad; }
    low('pictureSpeed', m.pictureSpeed, L.speed);
    high('frozenMaxS', m.frozenMaxS, L.frozenMaxS); high('frozenS', m.frozenS, L.frozenS);
    low('soundPct', m.soundPct, L.soundPct); low('inSyncPct', m.inSyncPct, L.inSyncPct);
    high('gapMaxMs', m.gapMaxMs, L.gapMaxMs); high('soundNoPictureS', m.soundNoPictureS, L.soundNoPictureS);
    high('pausedSoundMaxS', m.pausedSoundMaxS, L.pausedSoundMaxS);
    if (m.foreignSoundS > 0.5) bad.push('sound that is not the film: ' + m.foreignSoundS + ' s');
    m.actions.forEach((a, i) => {
        if (a.interrupted) return;
        const n = 'action ' + i + ' ' + a.kind;
        if (a.pictureMs === null) bad.push(n + ': no steady picture'); else high(n + ' picture after ms', a.pictureMs, L.waitMs);
        if (Math.abs(a.landErrMs) > L.landMs) bad.push(n + ' to ' + a.targetMs + ' landed ' + a.landErrMs + ' ms away');
        if (L.soundPct > 0) { if (a.soundMs === null) bad.push(n + ': no sound'); else if (a.pictureMs !== null) high(n + ' sound after the picture ms', a.soundAfterPictureMs, Math.max(L.soundAfterPictureMs, L.gapMaxMs)); }
    });
    if (L.soundPct > 0) m.reopens.forEach((o, i) => {
        if (o.offsetMs != null && o.heardMs > 1800) high('reopen ' + i + ' ' + o.file + ' |A/V offset| ms', Math.abs(o.offsetMs), i === 0 && L.firstOffsetMs || L.offsetMs);
    });
    high('tmpfs MB', r.peak.tmpfsMB, L.tmpfsMB); high('player MB', r.peak.playerMB, L.playerMB);
    if (r.wrongTrackS > 0.5) bad.push('wrong audio track heard for ' + r.wrongTrackS + ' s');
    if (r.ended) { if (!r.ended.reached) bad.push('the end was not reached'); else if (L.soundPct > 0) low('sound heard up to the end minus ms', r.ended.soundLeftMs === null ? NaN : -r.ended.soundLeftMs, -1500); }
    r.car.violations.forEach(v => bad.push('car rule: ' + v));
    return bad;
}

/** The car symptom of 0.1.3: the picture stands still for good and the shown time keeps jumping back. */
function isCarFreeze(r) { const m = r.measure; return !!m && m.frozenMaxS >= 10 && m.positionBack >= 3 && r.car.runOuts >= 1; }

module.exports = { VARIANTS: VARIANTS, SCENARIOS: SCENARIOS, CASES: CASES, CAR_CASES: CAR.CASES, LIMITS: LIMITS, getCase: getCase, judge: judge, isCarFreeze: isCarFreeze };
