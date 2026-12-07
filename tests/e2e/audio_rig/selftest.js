// SPDX-License-Identifier: MIT
'use strict';
// Audio rig: checks of the rig itself (FAKE car rules, the measuring). No Docker, about 5 s:
//   node tests/e2e/audio_rig/selftest.js
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { createFakeCar, monoNow } = require('./fake_car');
const { measure } = require('./measure');
const { getCase, judge } = require('./cases');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const AM = 'org.genivi.am.commandinterface.CommandControl', MP = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const appJson = { signals: {} };
appJson.signals[AM] = { _methods: ['connect', 'disconnect', 'getListMainConnections'] };
appJson.signals[MP] = { currentItemTime: 'rs', playerState: 'r', _methods: ['playFile', 'setTime', 'sendButtonEvent'] };

const FRAME_MS = 1024 / 48, film = { audio: [{ frames: {} }] };
function adts(from, n) {
    const out = [];
    for (let i = from; i < from + n; i++) {
        const p = Buffer.alloc(60, i & 255), len = 67;
        p.writeUInt32BE(i, 8);
        film.audio[0].frames['60:' + p.toString('hex', 8, 56)] = i * FRAME_MS;
        out.push(Buffer.from([0xff, 0xf1, 0x4c, 0x80 | len >> 11, len >> 3 & 255, (len & 7) << 5 | 31, 0xfc]), p);
    }
    return Buffer.concat(out);
}

async function carRules(dir) {
    const f = n => path.join(dir, n);
    fs.writeFileSync(f('a.aac'), adts(0, 30));            // 640 ms
    fs.writeFileSync(f('b.aac'), adts(100, 100));         // 2133 ms
    const car = createFakeCar({ film: film, appJson: appJson }, { rpcMs: 2, connectMs: 20, openDelayMs: 10, gapMs: 20, tickMs: 50, checkModes: false, idleRouteMs: 400 });
    const s = car.signals, mp = await s.proxy(MP, 'OapGenericMedia'), am = await s.proxy(AM, '1');
    const play = n => s.call(mp, 'playFile', { path: f(n), languageCode: 0 }), time = () => mp.getValue('currentItemTime');
    const connect = async () => { const r = await s.call(am, 'connect', { sourceID: 5, sinkID: 6 }); await sleep(40); return r; };
    await play('a.aac'); await sleep(60);
    assert.strictEqual(car.heard(), null, 'no route, no sound');
    const c1 = await connect();
    assert.strictEqual(c1.amError, 'E_OK');
    assert.strictEqual((await s.call(am, 'connect', { sourceID: 5, sinkID: 6 })).amError, 'E_ALREADY_EXISTS');
    await play('a.aac');
    assert.deepStrictEqual(await time(), { elapsed: 0, total: 1 });
    await s.call(mp, 'setTime', { newTimeElapsed: 400 });               // dropped: new connection, no tick yet
    await sleep(60);
    fs.appendFileSync(f('a.aac'), adts(30, 60));                         // grows after the open: not seen
    assert.ok(car.heard().filmMs < 120, 'starts at 0: ' + car.heard().filmMs);
    await sleep(800);
    assert.strictEqual(car.heard(), null, 'stops at the length seen at the open');
    assert.deepStrictEqual(await time(), { elapsed: 640, total: 640 });
    assert.strictEqual(await mp.getValue('playerState'), 'PLAYER_STATE_STOP');
    assert.strictEqual((await play('b.aac')).EntError, 'OK');
    await s.call(mp, 'sendButtonEvent', { button: 'PLAY', action: 'PRESS' });
    await sleep(100);
    assert.deepStrictEqual(await time(), { elapsed: 640, total: 640 }, 'a stopped player ignores playFile and PLAY');
    await s.call(am, 'disconnect', { mainConnectionID: c1.mainConnectionID });
    await connect(); await play('b.aac'); await sleep(150);
    const h = car.heard();
    assert.ok(h && h.filmMs > 100 * FRAME_MS && h.filmMs < 100 * FRAME_MS + 250, 'a new connection plays again');
    await s.call(mp, 'setTime', { newTimeElapsed: 1500 });
    assert.ok(Math.abs(car.heard().filmMs - 100 * FRAME_MS - 1500) < 60, 'setTime while playing');
    await s.call(mp, 'setTime', { newTimeElapsed: 5000 });
    assert.deepStrictEqual(car.stats.errors, ['ITEM_UNPLAYABLE'], 'setTime past the end');
    assert.strictEqual(car.heard(), null);
    car.routeLoss(50);
    assert.strictEqual((await connect()).amError, 'E_NOT_POSSIBLE');
    await sleep(30);
    await connect(); await sleep(450);
    assert.strictEqual(car.stats.idleRouteDrops, 1, 'an idle route goes back to the radio');
    await s.on(mp, 'playbackErrorEvent', () => {}).then(() => assert.fail('undeclared event'), () => {});
    assert.strictEqual(car.stats.violations.length, 1);
    car.stop();
}

/** 60 s of made-up samples; f(ms) -> {pic, snd} changes the perfect playback. */
function run(f, actions) {
    const S = [];
    for (let t = 0; t <= 60000; t += 20) {
        const pic = Math.floor(t / 41.667) * 41.667;
        const s = Object.assign({ t: t, pic: pic, snd: t, open: 0, pos: Math.floor(t / 250) * 250, want: true, paused: false }, f ? f(t, pic) : {});
        s.n = s.pic;
        S.push(s);
    }
    const r = { measure: measure(S, actions || [{ t: 0, kind: 'start', targetMs: 0 }], [{ file: 'a', lenMs: 60000, filmFromMs: 0, atMs: 0, endedBy: null }], {}), peak: { tmpfsMB: 1, playerMB: 50 }, car: { violations: [], runOuts: 0 }, wrongTrackS: 0 };
    r.bad = judge(getCase('play/normal'), r);
    return r;
}
function measuring() {
    let r = run();
    assert.deepStrictEqual(r.bad, [], 'perfect playback is ok');
    assert.ok(Math.abs(r.measure.pictureSpeed - 1) < 0.01 && r.measure.soundPct === 100 && r.measure.gaps === 0);
    r = run(t => (t > 20000 && t < 20400 ? { snd: null } : {}));
    assert.ok(r.measure.gaps === 1 && Math.abs(r.measure.gapMaxMs - 380) < 30, JSON.stringify(r.measure.gapListMs));
    r = run(t => (t > 10000 ? { pic: 10000 + t % 1500, snd: null } : {}));
    assert.ok(r.measure.frozenMaxS > 40 && r.measure.pictureSpeed < 0.35 && r.bad.length, 'a loop over the same second is frozen');
    r = run(t => ({ snd: t + 350 }));
    assert.ok(r.measure.inSyncPct < 1 && Math.abs(r.measure.reopens[0].offsetMs - 350) < 50 && r.bad.length, 'late or early sound is not in sync');
    r = run((t, pic) => (t < 30000 ? {} : t < 31000 ? { snd: null, pic: 30000 } : { pic: pic - 20000, snd: t - 20000 }), [{ t: 0, kind: 'start', targetMs: 0 }, { t: 30000, kind: 'seek', targetMs: 11000 }]);
    assert.deepStrictEqual(r.bad, [], 'a seek back is not frozen');
    assert.ok(Math.abs(r.measure.actions[1].pictureMs - 1000) < 100 && r.measure.gaps === 0, JSON.stringify(r.measure.actions));
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-rig-self-')), t0 = monoNow();
Promise.resolve().then(measuring).then(() => carRules(dir)).then(() => { console.log('audio rig selftest: ok, ' + Math.round(monoNow() - t0) + ' ms'); return 0; }, e => { console.error(e.stack || e); return 1; })
    .then(rc => { fs.readdirSync(dir).forEach(f => fs.unlinkSync(path.join(dir, f))); fs.rmdirSync(dir); process.exit(rc); });
