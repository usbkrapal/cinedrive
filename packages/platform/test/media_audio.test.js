// SPDX-License-Identifier: MIT
'use strict';
// The car audio adapter (ADR-0004) on the emulated AudioManager/MediaPlayer, with a manual clock. The bridge
// is in media_audio_bridge.test.js.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const M = require('../media_audio_mgu');
const { createEmuMediaAudio } = require('../media_audio_emu');
const { createEmuMediaPlayer, adtsMs } = require('../emu_media_player');
const { fakeSomeip, fakeClock, flushAll } = require('./fake_platform');

const DIR = M.MEDIA_DIR;
const FILE = DIR + 's1-1/a-1.aac', FILE2 = DIR + 's1-1/a-2.aac';
function rejectsWith(p, code) {
    return p.then(() => { throw new Error('expected ' + code); }, e => { assert.strictEqual(e.code, code, e.message); return e; });
}
/** Adapter on an emulated car; go(ms) runs time, settle(p) runs time until p is done. */
function rig(opts, aopts) {
    const clock = fakeClock(), events = [], log = [];
    const sig = opts && opts.raw ? opts.raw : fakeSomeip(Object.assign({}, clock, opts || {}));
    const a = M.createMguMediaAudio(Object.assign({ signals: sig, monoMs: clock.now, log: { info: m => log.push(m), warn: m => log.push(m) } }, clock, aopts || {}));
    ['clock', 'started', 'stalled', 'fileEnd', 'mpState', 'routeLost'].forEach(k => a.on(k, e => events.push([k, e, clock.now()])));
    const r = {
        clock: clock, sig: sig, a: a, events: events, log: log,
        of: k => events.filter(e => e[0] === k).map(e => e[1]),
        async go(ms) { for (let t = 0; t < ms; t += 50) { clock.advance(50); await flushAll(3); } },
        async settle(p) {
            let done = false;
            p.then(() => { done = true; }, () => { done = true; });
            for (let i = 0; i < 1000 && !done; i++) { await flushAll(2); if (!done) clock.advance(50); }
            return p;
        },
        presses: () => sig.car.calls.filter(c => /PRESS$/.test(c)).map(c => c.replace(/^sendButtonEvent:|\/PRESS$/g, '')),
        async start(o) { await r.settle(a.reconnect()); return r.settle(a.playFile(FILE, Object.assign({ fileId: 1, lenMs: 60000 }, o || {}))); }
    };
    return r;
}

describe('emulated MediaPlayer: what cars are reported to do', () => {
    it('counts whole ADTS frames; a file that grows after playFile still stops at the length seen at open, elapsed frozen', async () => {
        const dir = tmp.mkdtemp('cd-emu-mp-'), f = path.join(dir, 'a-1.aac');
        const frame = Buffer.from([0xff, 0xf1, 0x4c, 0x80, 0x01, 0x1f, 0xfc, 0, 0]);       // FIXTURE: 48 kHz, 8 bytes + 1 stray
        frame[4] = 8 >> 3; frame[5] = (8 & 7) << 5 | 0x1f;
        const frames = n => Buffer.concat(Array.from({ length: n }, () => frame.slice(0, 8)));
        assert.ok(Math.abs(adtsMs(Buffer.concat([frames(100), frame.slice(0, 5)])) - 2133.3) < 1);
        fs.writeFileSync(f, frames(100));
        const clock = fakeClock(), sig = createEmuMediaPlayer(clock);
        const am = await sig.proxy('org.genivi.am.commandinterface.CommandControl', '1'), mp = await sig.proxy(M.MP_IFACE, M.MP_INSTANCE);
        await sig.call(am, 'connect', { sourceID: 901, sinkID: 1024 });
        await sig.call(mp, 'playFile', { path: f });
        assert.deepStrictEqual(await mp.getValue('currentItemTime'), { elapsed: 0, total: 1 });
        fs.appendFileSync(f, frames(1000));
        clock.advance(10000);
        assert.deepStrictEqual(await mp.getValue('currentItemTime'), { elapsed: 2133, total: 2133 });
        assert.strictEqual(await mp.getValue('playerState'), 'PLAYER_STATE_STOP');
        await sig.call(mp, 'playFile', { path: f });
        await sig.call(mp, 'sendButtonEvent', { button: 'PLAY', action: 'PRESS' });
        clock.advance(2000);
        assert.strictEqual((await mp.getValue('currentItemTime')).elapsed, 2133, 'a stopped player ignores playFile and PLAY');
        await sig.call(am, 'disconnect', { mainConnectionID: 50 });
        await sig.call(am, 'connect', { sourceID: 901, sinkID: 1024 });
        await sig.call(mp, 'playFile', { path: f });
        clock.advance(2000);
        assert.ok(sig.heard().ms > 1900, 'a new connection revives it');
        tmp.rmrf(dir);
    });
    it('no progress without a route; nothing played for 10 s after a connect: back to the radio', async () => {
        const r = rig();
        await r.settle(r.a.reconnect());
        await r.go(10500);
        assert.strictEqual(r.sig.car.radio, 1);
        assert.deepStrictEqual(r.sig.car.connections, []);
        await r.start();
        await r.go(1000);
        r.sig.takeRoute('connection_gone');
        assert.strictEqual(r.sig.heard(), null);
    });
});

describe('media audio mgu: AudioManager route', () => {
    it('connects OAPGenericMedia to MediaSink_Front and waits for CS_CONNECTED; connect() keeps a live route', async () => {
        const r = rig({ connectedAfter: 2 });
        const states = [];
        r.a.on('state', s => states.push(s.state));
        await r.settle(r.a.connect());
        assert.deepStrictEqual(r.sig.car.connections, [{ mainConnectionID: 50, sourceID: 901, sinkID: 1024 }]);
        assert.ok(r.sig.car.calls.filter(c => c === 'getListMainConnections').length >= 3, 'polled until connected');
        assert.deepStrictEqual(states, ['connecting', 'connected']);
        await r.settle(r.a.connect());
        assert.strictEqual(r.sig.car.calls.filter(c => c === 'connect').length, 1, 'a second connect() is a no-op');
        await r.settle(r.a.reconnect());
        assert.deepStrictEqual(r.sig.car.connections.map(c => c.mainConnectionID), [51], 'reconnect() always makes a new one');
        await r.settle(r.a.release());
        await r.settle(r.a.release());
        assert.deepStrictEqual(r.sig.car.connections, []);
    });
    it('a stale connection of our source on that sink goes first; other sources are left alone', async () => {
        const r = rig({ connections: [{ mainConnectionID: 7, sourceID: 901, sinkID: 1024 }, { mainConnectionID: 8, sourceID: 902, sinkID: 1024 }] });
        await r.settle(r.a.reconnect());
        assert.ok(r.sig.car.calls.indexOf('disconnect:7') >= 0);
        assert.ok(r.sig.car.calls.indexOf('disconnect:8') < 0);
        await r.settle(r.a.release());
        assert.deepStrictEqual(r.sig.car.connections.map(c => c.mainConnectionID), [8], 'release drops only our own connection');
    });
    it('no source / no sink / refused / never connected: rejected with a code, state error, nothing left behind', async () => {
        let r = rig({ sources: [{ sourceID: 5, name: 'FAKE_Other' }] });
        await rejectsWith(r.settle(r.a.connect()), 'audio_no_source');
        r = rig({ sinks: [{ sinkID: 9, name: 'FAKE_Phone' }] });
        await rejectsWith(r.settle(r.a.connect()), 'audio_no_sink');
        r = rig({ connectReply: { amError: 'E_NOT_POSSIBLE' } });
        const t0 = r.clock.now();
        await rejectsWith(r.settle(r.a.connect()), 'audio_connect_refused');
        assert.strictEqual(r.a.state, 'error');
        assert.strictEqual(r.sig.car.calls.filter(c => c === 'connect').length, 4, 'three retries');
        assert.ok(r.clock.now() - t0 >= 3500, 'after 0.5, 1 and 2 s');
        r = rig({ connectedAfter: 1e9 });
        await rejectsWith(r.settle(r.a.connect()), 'audio_connect_timeout');
        assert.deepStrictEqual(r.sig.car.connections, [], 'the half-made connection was removed');
    });
    it('a call holds the new connection: car_holds_sound after 0.75 s, nothing left behind; a slow connect or a short tone is no call', async () => {
        let r = rig();
        r.sig.takeRoute('car_holds_sound', true);
        const t0 = r.clock.now();
        await rejectsWith(r.settle(r.a.reconnect()), 'car_holds_sound');
        assert.ok(r.clock.now() - t0 >= 750 && r.clock.now() - t0 < 2000);
        assert.deepStrictEqual(r.sig.car.connections, []);
        r = rig({ connectedAfter: 30 });
        await r.settle(r.a.reconnect());
        assert.ok(r.clock.now() >= 2500, 'CS_CONNECTING for long');
        r = rig();
        r.sig.takeRoute('car_holds_sound', true);
        const p = r.a.reconnect();
        await r.go(400); r.sig.giveBack();
        assert.deepStrictEqual(await r.settle(p), { connected: true });
    });
    it('the watch after quiet() tells of a call', async () => {
        const r = rig();
        await r.start(); await r.go(2000);
        r.a.quiet(); r.sig.takeRoute('car_holds_sound', true);
        await r.go(600);
        assert.deepStrictEqual(r.of('routeLost'), [{ reason: 'car_holds_sound', healthy: true }]);
        assert.deepStrictEqual(r.sig.car.connections, []);
        const o = rig();                                 // on its way out for another reason: given up, but no call
        await o.start(); await o.go(2000);
        o.a.quiet(); o.sig.car.connections[0].connectionState = 'CS_DISCONNECTING';
        await o.go(600);
        assert.deepStrictEqual([o.of('routeLost'), o.sig.car.connections], [[], []]);
    });
    it('no SOME/IP (emulator kit stub, or none): audio_unavailable', async () => {
        let r = rig({ raw: {} });
        await rejectsWith(r.settle(r.a.connect()), 'audio_unavailable');
        r = rig({ raw: { proxy: () => Promise.reject(new Error('emulator: no SOME/IP')), call: () => null, onAvailable: () => null } });
        await rejectsWith(r.settle(r.a.connect()), 'audio_error');
        r = rig({ available: false });
        await rejectsWith(r.settle(r.a.connect()), 'audio_unavailable');
    });
    it('quiet() or release() during a connect aborts it: no route stays, no file starts', async () => {
        for (const stop of ['quiet', 'release']) {
            const r = rig({ connectDelay: 1500 });
            const c = r.a.reconnect(), f = r.a.playFile(FILE, { fileId: 1 });
            const seen = Promise.all([rejectsWith(c, 'audio_aborted'), rejectsWith(f, 'audio_aborted')]);
            await r.go(500);
            r.a[stop]();
            await r.go(3000);
            await seen;
            assert.deepStrictEqual(r.sig.car.connections, [], stop);
            assert.deepStrictEqual(r.sig.car.opened, []);
        }
    });
});

describe('media audio mgu: MediaPlayer', () => {
    it('refuses paths outside the media folder; playFile needs the route first', async () => {
        const r = rig();
        await rejectsWith(r.settle(r.a.playFile(FILE, {})), 'audio_not_connected');
        await r.settle(r.a.connect());
        for (const p of ['/tmp/x.aac', DIR + '../etc/x.aac', DIR + 'a/../../x.aac', DIR + 'x.mp3', 'http://192.0.2.1/x.aac', '', DIR + 'x\0.aac']) {
            await rejectsWith(r.settle(r.a.playFile(p, {})), 'audio_bad_path');
        }
        assert.ok(M.safeMediaPath(FILE));
        assert.ok(!M.safeMediaPath(DIR.replace(/\/$/, '-x/a.aac')));
        assert.ok(!M.safeMediaPath('/run/m-x/a.aac', '/run/m'));
        assert.ok(M.safeMediaPath('/run/m/a.aac', '/run/m'));
        assert.ok(!r.sig.car.calls.some(c => /^playFile/.test(c)));
    });
    it('started after two advancing readings; the clock is the raw file time, stamped when it was true; never setTime', async () => {
        const r = rig();
        await r.start();
        await r.go(3000);
        const s = r.of('started'), c = r.of('clock'), played = r.sig.car.opened[0].at + 40;
        assert.strictEqual(s.length, 1);
        assert.ok(Math.abs(s[0].startMonoMs - played) <= 60, s[0].startMonoMs + ' / ' + played);
        assert.ok(c.length >= 8 && c.every((x, i) => x.fileId === 1 && (i === 0 || x.fileElapsedMs > c[i - 1].fileElapsedMs)));
        c.forEach(x => assert.ok(Math.abs(x.monoMs - x.fileElapsedMs - played) <= 60, JSON.stringify(x)));
        assert.ok(!r.sig.car.calls.some(x => /^setTime/.test(x)));
    });
    it('events off: polls of the getter alone confirm the start and give the same clock', async () => {
        const r = rig({ eventsOff: true });
        await r.start();
        await r.go(10000);
        const c = r.of('clock'), played = r.sig.car.opened[0].at + 40;
        assert.ok(r.of('started').length === 1 && c.length >= 8 && c.every(x => x.via === 'poll'), c.length + ' clocks');
        // the getter's value is up to 250 ms old; what may correct a clock is not
        assert.ok(c.filter(x => x.sync).length >= 8);
        c.filter(x => x.sync).forEach(x => assert.ok(Math.abs(x.monoMs - x.fileElapsedMs - played) <= 110, JSON.stringify(x)));
        const asked = r.sig.car.calls.filter(x => /^getValue/.test(x)).length;
        assert.ok(asked <= 80, asked + ' getter calls in 10 s');
        assert.deepStrictEqual(r.of('stalled'), []);
    });
    it('a frozen value never becomes a tick; polls alone notice the stall within 3.6 s', async () => {
        const r = rig({ freezeAt: 2100, eventsOff: true });
        await r.start();
        await r.go(10000);
        const c = r.of('clock'), st = r.events.filter(e => e[0] === 'stalled');
        assert.strictEqual(c.filter(x => x.fileElapsedMs === 2100).length, 1);
        assert.strictEqual(st.length, 1);
        assert.ok(!st[0][1].start && st[0][1].elapsed === 2100);
        assert.ok(st[0][2] - (r.sig.car.ends[0].at) <= 3600, 'late by ' + (st[0][2] - r.sig.car.ends[0].at));
    });
    it('playerState STOP, still there 300 ms later: stalled at once; a passing STOP and a number are not', async () => {
        let r = rig({ freezeAt: 2100 });
        await r.start();
        await r.go(4000);
        const st = r.events.filter(e => e[0] === 'stalled')[0];
        assert.ok(st && st[2] - r.sig.car.ends[0].at <= 500, 'confirmed STOP');
        assert.strictEqual(st[1].mpState, 'STOP');
        r = rig();
        await r.start();
        await r.go(1000);
        r.sig.fireState('PLAYER_STATE_STOP'); r.sig.fireState(2); r.sig.fireState('PAUSE');
        await r.go(3000);
        assert.deepStrictEqual(r.of('stalled'), []);
        assert.deepStrictEqual(r.of('mpState').map(e => e.state), ['PLAY', 'STOP', 'unknown', 'PAUSE']);
    });
    it('the getter keeps the old file\'s frozen value after playFile: not started, stalled {start} at 3.5 s', async () => {
        const r = rig();
        await r.start();
        await r.go(5000);
        r.sig.car.sw.neverStarts = true; r.sig.car.sw.keepOldTime = true;
        await r.settle(r.a.playFile(FILE2, { fileId: 2, lenMs: 60000 }));
        const n = r.of('clock').length;
        await r.go(6000);
        assert.strictEqual(r.of('started').length, 1, 'only the first file');
        assert.strictEqual(r.of('clock').length, n);
        assert.deepStrictEqual(r.of('stalled').map(e => [e.fileId, e.start]), [[2, true]]);
    });
    it('not started after 2 s: one PLAY press, only when playerState is known and not PLAY', async () => {
        const r = rig({ neverStarts: true });
        await r.start();
        await r.go(1800);
        assert.deepStrictEqual(r.presses(), []);
        await r.go(4000);
        assert.deepStrictEqual(r.presses(), ['PLAY']);
        const u = rig({ neverStarts: true });
        const proxy = u.sig.proxy;
        u.sig.proxy = (i, n) => proxy(i, n).then(px => (px.kind === 'mp' ? Object.assign({}, px, { getValue: f => Promise.resolve(f === 'playerState' ? 2 : { elapsed: 0, total: 1 }) }) : px));
        await u.settle(u.a.reconnect());
        await u.settle(u.a.playFile(FILE, { fileId: 1 }));
        await u.go(4000);
        assert.deepStrictEqual(u.presses(), []);
    });
    it('a playFile answer other than OK is recorded, not an abort; the start deadline decides', async () => {
        const r = rig({ refuse: 'NOT_SUPPORTED' });
        assert.strictEqual((await r.start()).reply, 'NOT_SUPPORTED');
        await r.go(4000);
        assert.strictEqual(r.of('stalled').length, 1);
        assert.ok(r.log.some(m => /playFile answer NOT_SUPPORTED/.test(m)));
    });
    it('the end of a file is fileEnd, not a stall; a final file that stops early is a stall', async () => {
        let r = rig({ lengthOf: () => 5000 });
        await r.start({ lenMs: 5000, final: true });
        await r.go(9000);
        assert.deepStrictEqual([r.of('fileEnd').length, r.of('stalled').length], [1, 0]);
        r = rig({ freezeAt: 4000, totalWrong: () => 4000 });
        await r.start({ lenMs: 7000, final: true });
        await r.go(8000);
        assert.deepStrictEqual([r.of('fileEnd').length, r.of('stalled').length], [0, 1]);
    });
    it('quiet(): PAUSE is enough on a good car and the route stays', async () => {
        const r = rig();
        await r.start();
        await r.go(2000);
        const n = r.of('clock').length;
        r.a.quiet();
        await r.go(4000);
        assert.deepStrictEqual(r.presses(), ['PAUSE']);
        assert.strictEqual(r.sig.car.connections.length, 1);
        assert.strictEqual(r.of('clock').length, n, 'no clock while quiet');
        await rejectsWith(r.settle(r.a.playFile(FILE2, {})), 'audio_not_connected');
    });
    [['pauseIgnored', ['PAUSE', 'STOP'], 1], ['stopIgnored', ['PAUSE', 'STOP', 'STOP'], 0]].forEach(x => {
        it('quiet() on a car with ' + x[0] + ': ' + x[1].join(', ') + (x[2] ? '' : ', disconnect') + '; silent within 2.5 s', async () => {
            const r = rig({ pauseIgnored: true, stopIgnored: x[0] === 'stopIgnored' });
            await r.start();
            await r.go(2000);
            r.a.quiet();
            await r.go(2500);
            assert.strictEqual(r.sig.heard(), null);
            assert.strictEqual(r.sig.car.connections.length, x[2]);
            await r.go(3000);
            assert.deepStrictEqual(r.presses().slice(0, x[1].length), x[1]);
        });
    });
    it('quiet() before the file started: the route goes at once, so nothing starts by itself later', async () => {
        const r = rig({ startDelay: 5000 });
        await r.start();
        r.a.quiet();
        await r.go(300);
        assert.deepStrictEqual(r.sig.car.connections, []);
        await r.go(8000);
        assert.strictEqual(r.sig.heard(), null);
    });
    it('a new start cancels the quiet checks', async () => {
        const r = rig({ pauseIgnored: true });
        await r.start();
        await r.go(2000);
        r.a.quiet();
        await r.go(300);
        await r.start({ fileId: 2 });
        await r.go(5000);
        assert.deepStrictEqual(r.presses(), ['PAUSE']);
        assert.ok(r.sig.heard());
    });
    it('route lost: healthy when the sound advanced until then (another source, a call), not when it had stalled', async () => {
        let r = rig();
        await r.start();
        await r.go(2000);
        r.sig.takeRoute('connection_gone');
        await r.go(3000);
        assert.deepStrictEqual(r.of('routeLost'), [{ reason: 'connection_gone', healthy: true }]);
        assert.deepStrictEqual(r.of('stalled'), []);
        assert.strictEqual(r.a.state, 'suspended');
        await r.start({ fileId: 2 });
        await r.go(2000);
        assert.ok(r.sig.heard(), 'reconnect() + playFile() make a new route');
        r.sig.takeRoute('car_holds_sound');
        await r.go(3000);
        assert.strictEqual(r.of('routeLost')[1].reason, 'car_holds_sound');
        r.a.quiet();
        await r.go(500);
        assert.deepStrictEqual(r.sig.car.connections, [], 'a route the car holds is dropped: it must not come back by itself');
        r = rig({ neverStarts: true });
        await r.start();
        r.sig.takeRoute('connection_gone');
        await r.go(5000);
        assert.deepStrictEqual(r.of('routeLost'), [{ reason: 'connection_gone', healthy: false }]);
    });
    it('a bad route-check reply is a warning, never an unhandled rejection', async () => {
        const r = rig(), unhandled = [], onU = e => unhandled.push(e);
        process.on('unhandledRejection', onU);
        try {
            await r.start();
            const call = r.sig.call;
            r.sig.call = (px, method, params) => (method === 'getListMainConnections' ? Promise.resolve({ notAList: 1 }) : call(px, method, params));
            await r.go(6000);
            r.sig.call = call;
            assert.deepStrictEqual(unhandled, []);
            assert.ok(r.log.some(m => /route check: audio_bad_reply/.test(m)), JSON.stringify(r.log));
            assert.strictEqual(r.a.state, 'playing');
        } finally { process.removeListener('unhandledRejection', onU); }
    });
    it('MediaPlayer unavailable while playing: routeLost (our failure), the proxy is built again on the next start', async () => {
        const r = rig();
        await r.start();
        await r.go(1000);
        r.sig.car.mpAvail(false);
        assert.deepStrictEqual(r.of('routeLost'), [{ reason: 'mediaplayer_restart', healthy: false }]);
        assert.strictEqual(r.a.mp, null);
        await r.start({ fileId: 2 });
        await r.go(1000);
        assert.ok(r.a.mp && r.sig.heard());
    });
    it('declares the interfaces it uses (names as in PLAYER_RESEARCH §2)', () => {
        assert.strictEqual(M.AM_IFACE, 'org.genivi.am.commandinterface.CommandControl');
        assert.strictEqual(M.MP_IFACE, 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer');
        assert.strictEqual(M.MP_INSTANCE, 'OapGenericMedia');
    });
});

/** The kit's signals.call: one call at a time, the next one waits for the answer; the proxy itself does not. */
function kitChain(sig) {
    const call = sig.call, proxy = sig.proxy;
    let chain = Promise.resolve();
    sig.deaf = null;
    const direct = (px, m, p) => (sig.deaf && sig.deaf.test(m) ? (call(px, m, p), new Promise(() => {})) : call(px, m, p));
    sig.call = (px, m, p) => { const r = chain.then(() => direct(px, m, p)); chain = r.catch(() => {}); return r; };
    sig.proxy = (i, n) => proxy(i, n).then(px => { px.callMethod = (m, p) => direct(px, m, p); return px; });
}
/** ms after the call of fn until the last sound, watched for ms. */
async function lastSound(r, fn, ms) {
    const t0 = r.clock.now();
    let last = 0;
    fn();
    for (let t = 0; t < ms; t += 50) { await r.go(50); if (r.sig.heard()) last = r.clock.now() - t0; }
    return last;
}
const PS = { pauseIgnored: true, stopIgnored: true };

describe('media audio mgu: must be silent', () => {
    [{}, { pauseIgnored: true }, PS].forEach(car => [false, true].forEach(opaque => {
        it('the car\'s time moves every 250 to 2000 ms, any phase, ' + JSON.stringify(car) + (opaque ? ', playerState tells nothing' : '') + ': silent within 2.5 s and for good', async () => {
            for (const tick of [250, 500, 750, 1000, 1500, 2000]) {
                for (let k = 0; k < 8; k++) {
                    const r = rig(Object.assign({ opaqueState: opaque, eventsOff: true }, car));
                    await r.start(); await r.go(3000);
                    r.sig.car.sw.tickMs = tick;
                    await r.go(250 + Math.round(tick * k / 8 / 50) * 50);
                    assert.ok(r.a.file && r.a.file.started && r.sig.heard());
                    const last = await lastSound(r, () => r.a.quiet(), 20000);
                    assert.ok(last <= 2500, 'update every ' + tick + ', phase ' + k + ': sound for ' + last);
                    if (!car.pauseIgnored) assert.deepStrictEqual([last, r.sig.car.connections.length], [0, 1], 'a good car keeps the route, updates every ' + tick + ' phase ' + k);
                }
            }
        });
    }));
    it('a car that ignores PAUSE and STOP but reports PAUSE, updates every 2 s: movement after the proof still ends it, within 3.1 s', async () => {
        for (let k = 0; k < 8; k++) {
            const r = rig(Object.assign({ eventsOff: true }, PS));
            await r.start(); await r.go(3000);
            r.sig.car.sw.tickMs = 2000;
            await r.go(250 + k * 250);
            const get = r.a.mp.getValue;
            r.a.mp.getValue = f => (f === 'playerState' ? Promise.resolve('PLAYER_STATE_PAUSE') : get(f));
            const last = await lastSound(r, () => r.a.quiet(), 20000);
            assert.ok(last <= 3100, 'phase ' + k + ': sound for ' + last);
        }
    });
    it('playerState tells nothing and calls take 100 ms: a good car still keeps the route', async () => {
        const r = rig({ opaqueState: true, eventsOff: true }), wait = v => new Promise(res => r.clock.setTimeout(() => res(v), 50)), call = r.sig.call;
        await r.start(); await r.go(3000);
        const get = r.a.mp.getValue;
        r.sig.call = (px, m, p) => wait().then(() => call(px, m, p)).then(wait);
        r.a.mp.getValue = f => wait().then(() => get(f)).then(wait);
        r.a.quiet(); await r.go(30000);
        assert.strictEqual(r.sig.car.connections.length, 1);
    });
    it('quiet() twice (driving: the gate, then the player\'s Paused) keeps the route of a good car', async () => {
        const r = rig();
        await r.start(); await r.go(2000);
        r.a.quiet(); await r.go(50); r.a.quiet();
        await r.go(60000);
        assert.deepStrictEqual([r.presses(), r.sig.car.connections.length], [['PAUSE'], 1]);
    });
    [{}, { pauseIgnored: true }, PS].forEach(car => {
        it('a call from 2 s before to 5 s after the pause, over 30 s later, car ' + JSON.stringify(car) + ': the film never comes back by itself', async () => {
            for (let at = -2000; at <= 5000; at += 250) {
                const r = rig(car);
                await r.start(); await r.go(5000);
                if (at < 0) { r.sig.takeRoute('car_holds_sound'); await r.go(-at); r.a.quiet(); } else { r.a.quiet(); await r.go(at); r.sig.takeRoute('car_holds_sound'); }
                await r.go(30000);
                r.sig.giveBack();
                assert.strictEqual(await lastSound(r, () => {}, 10000), 0, 'call at ' + at);
                assert.deepStrictEqual(r.sig.car.connections, [], 'our connection is gone');
            }
        });
    });
    it('a held route is given up without waiting for anybody; PLAY from elsewhere during a pause is stopped', async () => {
        let r = rig({ pauseIgnored: true });
        await r.start(); await r.go(2000);
        r.sig.takeRoute('car_holds_sound');
        await r.go(2500);
        assert.deepStrictEqual(r.sig.car.connections, [], 'nobody called quiet()');
        r = rig();
        await r.start(); await r.go(2000);
        r.a.quiet(); await r.go(20000);
        const mp = r.a.mp;
        assert.ok(await lastSound(r, () => r.sig.call(mp, 'sendButtonEvent', { button: 'PLAY', action: 'PRESS' }), 20000) <= 4500);
        assert.strictEqual(r.sig.heard(), null);
    });
    ['getListMainConnections', 'disconnect'].forEach(deaf => [false, true].forEach(refuse => {
        it((refuse ? 'refused' : 'unanswered') + ' ' + deaf + ' while a file starts: STOP keeps it silent; the disconnect is repeated until it is confirmed', async () => {
            for (const stop of ['quiet', 'release']) {
                const r = rig({ startDelay: 900 }), call = r.sig.call;
                await r.start();
                r.sig.call = (px, m, p) => (m !== deaf ? call(px, m, p) : refuse ? Promise.resolve({ amError: 'E_NOT_POSSIBLE' }) : new Promise(() => {}));
                assert.strictEqual(await lastSound(r, () => { r.a[stop]().catch(() => {}); }, 30000), 0, stop);
                r.sig.call = call;
                await r.go(15000);
                assert.deepStrictEqual([r.sig.car.connections, r.a.drops], [[], []], stop);
                await r.start({ fileId: 2 }); await r.go(2000);
                assert.ok(r.sig.heard(), 'the next film plays');
                await r.go(20000);
                assert.ok(r.sig.heard(), 'no old disconnect hits it');
            }
        });
    }));
    it('an accepted disconnect that does nothing is repeated', async () => {
        const r = rig(PS), call = r.sig.call;
        await r.start(); await r.go(2000);
        r.sig.call = (px, m, p) => (m === 'disconnect' ? Promise.resolve({ amError: 'E_OK' }) : call(px, m, p));
        r.a.release();
        await r.go(1000);
        r.sig.call = call;
        await r.go(3000);
        assert.strictEqual(r.sig.heard(), null);
    });
    it('AudioManager restarts during the silence: our old connection goes if it is still listed as ours, a foreign one with its id stays', async () => {
        for (const foreign of [false, true]) {
            const r = rig(PS);
            await r.start(); await r.go(2000);
            r.a.quiet(); await r.go(200);
            if (foreign) r.sig.car.connections = [{ mainConnectionID: 50, sourceID: 902, sinkID: 1024 }];
            r.sig.car.amAvail(false);
            await r.go(5000);
            assert.strictEqual(r.sig.heard(), null);
            assert.strictEqual(r.sig.car.connections.length, foreign ? 1 : 0);
        }
    });
    [300, 1000, 2000].forEach(rtt => it('every call takes ' + rtt + ' ms there and back, PAUSE and STOP ignored: silent within 1.5 s + one way', async () => {
        const r = rig(PS), wait = v => new Promise(res => r.clock.setTimeout(() => res(v), rtt / 2)), call = r.sig.call;
        await r.start(); await r.go(5000);
        const get = r.a.mp.getValue;
        r.sig.call = (px, m, p) => wait().then(() => call(px, m, p)).then(wait);
        r.a.mp.getValue = f => wait().then(() => get(f)).then(wait);
        const last = await lastSound(r, () => r.a.quiet(), 20000);
        assert.ok(last <= 1500 + rtt / 2 && last <= 2500, 'sound for ' + last);
    }));
    it('an unanswered playFile does not hold PAUSE and disconnect back in the kit\'s call queue', async () => {
        for (const car of [{}, PS]) {
            const r = rig(car);
            kitChain(r.sig);
            await r.settle(r.a.reconnect());
            r.sig.deaf = /^playFile$/;
            r.a.playFile(FILE, { fileId: 1, lenMs: 60000 }).catch(() => {});
            await r.go(2000);
            assert.ok(r.sig.heard());
            assert.ok(await lastSound(r, () => r.a.quiet(), 12000) <= (car.pauseIgnored ? 1600 : 50), JSON.stringify(car));
        }
    });
    it('shutdown(): PAUSE and disconnect are on their way at once; nothing starts after it', async () => {
        const r = rig(PS);
        await r.start(); await r.go(2000);
        r.a.shutdown();
        await flushAll(3);
        assert.deepStrictEqual([r.presses(), r.sig.car.connections], [['PAUSE'], []], 'without any time passing');
        await rejectsWith(r.settle(r.a.reconnect()), 'audio_aborted');
        assert.deepStrictEqual(r.sig.car.connections, []);
    });
    it('a lost route is noticed within 1.1 s (another source) and 1.9 s (a call), a tone of 0.6 s is no loss', async () => {
        for (let k = 0; k < 10; k++) {
            for (const x of [['connection_gone', 1100], ['car_holds_sound', 1900]]) {
                const r = rig({ eventsOff: true });
                await r.start(); await r.go(5000 + k * 100);
                const t0 = r.clock.now();
                r.sig.takeRoute(x[0]);
                await r.go(3000);
                const e = r.events.filter(y => y[0] === 'routeLost')[0];
                assert.ok(e && e[1].reason === x[0] && e[1].healthy && e[2] - t0 <= x[1], x[0] + ' after ' + (e && e[2] - t0));
            }
            const r = rig();
            await r.start(); await r.go(5000 + k * 100);
            r.sig.takeRoute('car_holds_sound'); await r.go(600); r.sig.giveBack();
            await r.go(5000);
            assert.deepStrictEqual([r.of('routeLost'), r.of('stalled'), !!r.sig.heard()], [[], [], true]);
        }
    });
});

describe('media audio emu', () => {
    it('is the real adapter on the emulated car and never uses the kit\'s signals; media folder configurable; calls logged by basename', async () => {
        const lines = [], kit = { proxy() { throw new Error('kit signals used'); } };
        const a = createEmuMediaAudio({ signals: kit, mediaDir: '/tmp/cd-media', logCalls: true, log: { info: m => lines.push(m), warn() {} }, emu: { lengthOf: () => 60000 } });
        assert.ok(a instanceof M.MguMediaAudio && a.constructor.name === 'EmuMediaAudio');
        await a.reconnect();
        await rejectsWith(a.playFile(FILE, {}), 'audio_bad_path');
        await a.playFile('/tmp/cd-media/s1/a-1.aac', { fileId: 1 });
        assert.strictEqual(a.state, 'playing');
        assert.ok(a.calls.indexOf('playFile:a-1.aac') >= 0 && lines.indexOf('emu audio: playFile:a-1.aac') >= 0);
        await a.release();
        assert.strictEqual(a.snapshot().connected, false);
    });
    it('test knobs: connect refused, route lost', async () => {
        await rejectsWith(createEmuMediaAudio({ failConnect: 'audio_no_source' }).connect(), 'audio_no_source');
        const a = createEmuMediaAudio({ emu: { lengthOf: () => 60000 } }), lost = [];
        a.on('routeLost', e => lost.push(e.reason));
        await a.reconnect();
        await a.playFile(FILE, { fileId: 1 });
        await a.simulateRouteLost();
        assert.deepStrictEqual(lost, ['car_holds_sound']);
        await rejectsWith(a.playFile(FILE, {}), 'audio_not_connected');
        await a.release();
    });
});
