// SPDX-License-Identifier: MIT
'use strict';
// The car's route for the 0.1.7 PCM film sound (pcm_route_mgu.js) on the EMULATED AudioManager + MediaPlayer
// (emu_media_player.js), on a manual clock. Desk only: passing here proves nothing about a car.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { createMguPcmRoute, HELD_MS } = require('../pcm_route_mgu');
const { createEmuPcmRoute } = require('../pcm_route_emu');
const { fakeClock, fakeSomeip, flushAll } = require('./fake_platform');

const CARD = '/run/cinedrive-media/s1/card-1.aac';

function rig(car) {
    const clock = fakeClock();
    const sig = fakeSomeip(Object.assign({ now: clock.now, setInterval: clock.setInterval, setTimeout: clock.setTimeout }, car || {}));
    const r = createMguPcmRoute(Object.assign({ signals: sig, monoMs: clock.now }, clock));
    const t = { clock: clock, sig: sig, car: sig.car, r: r, states: [], lost: [], cards: [], ends: 0 };
    r.on('routeState', e => t.states.push(e.state + ':' + e.dev));
    r.on('routeLost', e => t.lost.push(e.reason + ':' + e.dev));
    r.on('card', e => t.cards.push(e.state));
    r.on('cardEnd', () => t.ends++);
    t.run = async ms => { for (let i = 0; i < ms; i += 50) { clock.advance(50); await flushAll(3); } };
    /** a promise, the clock running until it settles */
    t.settle = async (p, ms) => {
        let done = false, v, e;
        p.then(x => { done = true; v = x; }, x => { done = true; e = x; });
        for (let i = 0; i < (ms || 20000) && !done; i += 50) await t.run(50);
        await flushAll(3);
        assert.ok(done, 'settled');
        if (e) throw e;
        return v;
    };
    t.mine = () => t.sig.mineNow();
    return t;
}
async function rejects(p, code) { try { await p; } catch (e) { assert.strictEqual(e.code, code, e.stack); return e; } assert.fail('expected ' + code); }

describe('pcm route: connect', () => {
    it('media_sink: OAPGenericMedia -> MediaSink_Front, CS_CONNECTED; the same device again keeps the route', async () => {
        const t = rig();
        const a = await t.settle(t.r.connect('media_sink'));
        assert.strictEqual(a.connected, true);
        assert.deepStrictEqual(t.mine().map(c => [c.sourceID, c.sinkID]), [[901, 1024]]);
        assert.deepStrictEqual(t.r.snapshot().dev, 'media_sink');
        const b = await t.settle(t.r.connect('media_sink'));
        assert.strictEqual(b.kept, true);
        assert.strictEqual(t.car.calls.filter(c => c === 'connect').length, 1);
        assert.deepStrictEqual(t.car.hooks, [], 'no availability change for media_sink');
    });
    it('takeover: an old connection of our source on that sink goes first and is checked gone', async () => {
        const t = rig({ connections: [{ mainConnectionID: 7, sourceID: 901, sinkID: 1024 }] });
        await t.settle(t.r.connect('media_sink'));
        assert.ok(t.car.calls.indexOf('disconnect:7') >= 0 && t.car.calls.indexOf('disconnect:7') < t.car.calls.indexOf('connect'));
        assert.deepStrictEqual(t.mine().map(c => c.mainConnectionID), [50]);
    });
    it('a takeover the AudioManager refuses: audio_takeover_refused, nothing connected', async () => {
        const t = rig({ connections: [{ mainConnectionID: 7, sourceID: 901, sinkID: 1024 }] });
        const call = t.sig.call;
        t.sig.call = (px, m, p) => (m === 'disconnect' ? Promise.resolve({ amError: 'E_NOT_POSSIBLE' }) : call(px, m, p));
        await rejects(t.settle(t.r.connect('media_sink')), 'audio_takeover_refused');
        assert.strictEqual(t.car.calls.indexOf('connect'), -1);
    });
    it('the car holds the new connection (a call): car_holds_sound after the held time, our connection goes', async () => {
        const t = rig();
        t.sig.takeRoute('car_holds_sound', true);
        const t0 = t.clock.now();
        await rejects(t.settle(t.r.connect('media_sink')), 'car_holds_sound');
        assert.ok(t.clock.now() - t0 >= HELD_MS && t.clock.now() - t0 < 2000, 'after ' + (t.clock.now() - t0));
        await t.run(2000);
        assert.deepStrictEqual(t.mine(), []);
    });
    it('no source, no sink, no AudioManager: the matching audio_* code', async () => {
        await rejects(rig({ sources: [{ sourceID: 902, name: 'FAKE_Tuner' }] }).settle(createRouteOf('media_sink')), 'audio_no_source');
        const t2 = rig({ sinks: [{ sinkID: 1, name: 'FAKE_Main' }] });
        await rejects(t2.settle(t2.r.connect('media_sink')), 'audio_no_sink');
        const t3 = rig({ available: false });
        await rejects(t3.settle(t3.r.connect('media_sink'), 20000), 'audio_unavailable');
        const t4 = rig({ sinks: [{ sinkID: 1, name: 'FAKE_Main' }] });
        await rejects(t4.settle(t4.r.connect('carlife')), 'audio_no_sink');
        function createRouteOf(dev) { const t = rig({ sources: [{ sourceID: 902, name: 'FAKE_Tuner' }] }); return t.r.connect(dev); }
    });
    it('a refused connect is asked again after 500, 1000, 2000 ms, then audio_connect_refused', async () => {
        const t = rig({ connectReply: { amError: 'E_NOT_POSSIBLE' } });
        const t0 = t.clock.now();
        await rejects(t.settle(t.r.connect('media_sink')), 'audio_connect_refused');
        assert.strictEqual(t.car.calls.filter(c => c === 'connect').length, 4);
        assert.ok(t.clock.now() - t0 >= 3500);
    });
});

describe('pcm route: carlife (287) and its availability', () => {
    it('287 is marked available first, connected to 1024; release restores A_UNAVAILABLE once no 287 connection is left', async () => {
        const t = rig();
        await t.settle(t.r.connect('carlife'));
        assert.deepStrictEqual(t.car.hooks, [{ sourceID: 287, availability: 'A_AVAILABLE' }]);
        assert.deepStrictEqual(t.mine().map(c => [c.sourceID, c.sinkID]), [[287, 1024]]);
        assert.strictEqual(t.r.snapshot().spoof, true);
        await t.settle(t.r.release());
        assert.deepStrictEqual(t.mine(), []);
        assert.deepStrictEqual(t.car.hooks.map(h => h.availability), ['A_AVAILABLE', 'A_UNAVAILABLE']);
        assert.ok(t.car.calls.lastIndexOf('hookSourceAvailablityStatusChange') > t.car.calls.lastIndexOf('disconnect:50'), 'restored after the disconnect');
        assert.strictEqual(t.r.snapshot().spoofed, true, 'the report says it happened');
    });
    it('287 already available: no spoof, nothing restored', async () => {
        const t = rig();
        t.sig.setCarLife(true);
        await t.settle(t.r.connect('carlife'));
        await t.settle(t.r.release());
        assert.deepStrictEqual(t.car.hooks, []);
        assert.strictEqual(t.r.snapshot().spoofed, false);
    });
    it('another 287 connection still there: the availability is not restored by us', async () => {
        const t = rig();
        await t.settle(t.r.connect('carlife'));
        t.car.connections.push({ mainConnectionID: 99, sourceID: 287, sinkID: 1024 });
        await t.settle(t.r.release());
        assert.deepStrictEqual(t.car.hooks.map(h => h.availability), ['A_AVAILABLE']);
    });
    it('without RoutingControlObserver: audio_unavailable; a refused availability: audio_availability_refused', async () => {
        const t = rig({ routingAvailable: false });
        await rejects(t.settle(t.r.connect('carlife'), 20000), 'audio_unavailable');
        const t2 = rig();
        const call = t2.sig.call;
        t2.sig.call = (px, m, p) => (m === 'hookSourceAvailablityStatusChange' ? Promise.resolve({ amError: 'E_NOT_POSSIBLE' }) : call(px, m, p));
        await rejects(t2.settle(t2.r.connect('carlife')), 'audio_availability_refused');
    });
    it('the connect of 287 is retried only on E_ALREADY_EXISTS', async () => {
        const t = rig({ connectReply: { amError: 'E_NOT_POSSIBLE' } });
        await rejects(t.settle(t.r.connect('carlife')), 'audio_connect_refused');
        assert.strictEqual(t.car.calls.filter(c => c === 'connect').length, 1);
        const t2 = rig({ connectReply: { amError: 5 } });
        await rejects(t2.settle(t2.r.connect('carlife')), 'audio_connect_refused');
        assert.strictEqual(t2.car.calls.filter(c => c === 'connect').length, 4);
        assert.deepStrictEqual(t2.car.hooks.map(h => h.availability), ['A_AVAILABLE', 'A_UNAVAILABLE'], 'restored after the failure');
    });
    it('switching devices: the media_sink route goes before 287 connects', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        await t.settle(t.r.connect('carlife'));
        assert.deepStrictEqual(t.mine().map(c => c.sourceID), [287]);
    });
});

describe('pcm route: release, shutdown', () => {
    it('release verifies: a disconnect that is answered but not done is sent again until the connection is gone', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        const call = t.sig.call;
        let lie = 2;
        t.sig.call = (px, m, p) => (m === 'disconnect' && lie-- > 0 ? Promise.resolve({ amError: 'E_OK' }) : call(px, m, p));
        await t.settle(t.r.release());
        assert.strictEqual(t.car.calls.filter(c => c === 'disconnect:50').length, 1, 'the third one was the real one');
        assert.deepStrictEqual(t.mine(), []);
    });
    it('release never rejects, also without a route and twice', async () => {
        const t = rig();
        assert.deepStrictEqual(await t.settle(t.r.release()), { released: true });
        await t.settle(t.r.connect('media_sink'));
        const a = t.r.release(), b = t.r.release();
        await t.settle(Promise.all([a, b]));
        assert.deepStrictEqual(t.mine(), []);
    });
    it('release during a connect: the connect is aborted, nothing stays connected', async () => {
        const t = rig({ connectedAfter: 20 });
        const p = t.r.connect('media_sink');
        await t.run(300);
        t.r.release();
        await rejects(t.settle(p), 'audio_aborted');
        await t.run(3000);
        assert.deepStrictEqual(t.mine(), []);
    });
    it('shutdown, carlife: disconnect and the availability restore leave back to back in this very tick', async () => {
        const t = rig();
        await t.settle(t.r.connect('carlife'));
        const n = t.car.calls.length;
        t.r.shutdown();
        assert.deepStrictEqual(t.car.calls.slice(n), ['disconnect:50', 'hookSourceAvailablityStatusChange']);
        assert.deepStrictEqual(t.car.hooks.map(h => h.availability), ['A_AVAILABLE', 'A_UNAVAILABLE']);
        await rejects(t.r.connect('media_sink'), 'audio_aborted');
    });
    it('shutdown, media_sink with a card shown: PAUSE then disconnect in this very tick', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        await t.settle(t.r.card.play(CARD));
        await t.run(1500);
        assert.deepStrictEqual(t.cards, ['shown']);
        const n = t.car.calls.length;
        t.r.shutdown();
        assert.deepStrictEqual(t.car.calls.slice(n), ['sendButtonEvent:PAUSE/PRESS', 'sendButtonEvent:PAUSE/RELEASE', 'disconnect:50']);
    });
});

describe('pcm route: the watch', () => {
    [[true, 250], [false, 1000]].forEach(x => it('a call (suspended) is told within ' + x[1] + ' ms; held for ' + HELD_MS + ' ms it is lost and released', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        t.r.watchFast(x[0]);
        await t.run(x[1] * 2);
        t.sig.takeRoute('car_holds_sound');
        const t0 = t.clock.now();
        while (!t.states.length) { await t.run(50); assert.ok(t.clock.now() - t0 <= x[1] + 100, 'told at once'); }
        assert.deepStrictEqual(t.states, ['suspended:media_sink']);
        assert.deepStrictEqual(t.lost, []);
        await t.run(HELD_MS + x[1] + 100);
        assert.deepStrictEqual(t.lost, ['car_holds_sound:media_sink']);
        await t.run(2000);
        assert.deepStrictEqual(t.mine(), [], 'released');
    }));
    it('a short hold (a warning tone): suspended, then connected again, nothing lost', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        t.r.watchFast(true);
        t.sig.takeRoute('car_holds_sound');
        await t.run(300);
        t.sig.giveBack();
        await t.run(1500);
        assert.deepStrictEqual(t.states, ['suspended:media_sink', 'connected:media_sink']);
        assert.deepStrictEqual(t.lost, []);
        assert.strictEqual(t.mine().length, 1);
    });
    it('another source took it (gone): routeState gone and routeLost at once', async () => {
        const t = rig();
        await t.settle(t.r.connect('carlife'));
        t.r.watchFast(true);
        t.sig.takeRoute('connection_gone');
        await t.run(300);
        assert.deepStrictEqual(t.states, ['gone:carlife']);
        assert.deepStrictEqual(t.lost, ['connection_gone:carlife']);
        await t.run(1000);
        assert.deepStrictEqual(t.car.hooks.map(h => h.availability), ['A_AVAILABLE', 'A_UNAVAILABLE'], 'carlife restored');
    });
    it('the AudioManager restarts: am_restart and audiomanager_restart', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        t.sig.restartAm();
        await t.run(200);
        assert.deepStrictEqual(t.states, ['am_restart:media_sink']);
        assert.deepStrictEqual(t.lost, ['audiomanager_restart:media_sink']);
    });
    it('after an AudioManager restart the next connect is not held up by disconnects of void ids', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        t.sig.restartAm();
        await t.run(200);
        const t0 = t.clock.now();
        await t.settle(t.r.connect('media_sink'));
        assert.ok(t.clock.now() - t0 < 2000, 'connected again after ' + (t.clock.now() - t0) + ' ms');
        assert.strictEqual(t.mine().length, 1);
    });
    it('an AudioManager restart keeps the CarLife mark: it goes back at the next connect of media_sink', async () => {
        const t = rig();
        await t.settle(t.r.connect('carlife'));
        t.sig.restartAm();
        await t.run(200);
        await t.settle(t.r.connect('media_sink'));
        assert.deepStrictEqual(t.car.hooks.map(h => h.availability), ['A_AVAILABLE', 'A_UNAVAILABLE']);
        assert.strictEqual(t.r.snapshot().spoof, false);
    });
    it('emulator knobs: simulateSuspend gives the route back, failConnect refuses one device', async () => {
        const clock = fakeClock();
        const r = createEmuPcmRoute(Object.assign({ monoMs: clock.now, now: clock.now, emu: { lengthOf: () => 60000 }, failConnect: { carlife: 'audio_connect_refused' } }, clock));
        const states = [];
        r.on('routeState', e => states.push(e.state));
        const run = async ms => { for (let i = 0; i < ms; i += 50) { clock.advance(50); await flushAll(3); } };
        const p = r.connect('media_sink');
        await run(1000);
        await p;
        r.watchFast(true);
        r.simulateSuspend(400);
        await run(1000);
        assert.deepStrictEqual(states, ['suspended', 'connected']);
        await rejects(r.connect('carlife'), 'audio_connect_refused');
    });
});

describe('pcm route: the silent card (media_sink)', () => {
    it('shown once its time advances; stop is PAUSE; not on carlife; only a file in the media folder', async () => {
        const t = rig();
        await rejects(t.r.card.play(CARD), 'audio_no_card');
        await t.settle(t.r.connect('media_sink'));
        await rejects(t.r.card.play('/tmp/card-1.aac'), 'audio_bad_path');
        await t.settle(t.r.card.play(CARD));
        await t.run(1500);
        assert.deepStrictEqual(t.cards, ['shown']);
        assert.ok(t.sig.heard(), 'the emulated MediaPlayer plays it');
        await t.settle(t.r.card.stop());
        assert.strictEqual(t.car.state, 'PAUSE');
        const t2 = rig();
        await t2.settle(t2.r.connect('carlife'));
        await rejects(t2.r.card.play(CARD), 'audio_no_card');
    });
    it('a MediaPlayer that never starts it: not_shown after 3.5 s', async () => {
        const t = rig({ neverStarts: true });
        await t.settle(t.r.connect('media_sink'));
        await t.settle(t.r.card.play(CARD));
        await t.run(4500);
        assert.deepStrictEqual(t.cards, ['not_shown']);
    });
    it('the card reaches its end: cardEnd', async () => {
        const t = rig({ lengthOf: () => 3000 });
        await t.settle(t.r.connect('media_sink'));
        await t.settle(t.r.card.play(CARD));
        await t.run(8000);
        assert.deepStrictEqual(t.cards, ['shown']);
        assert.strictEqual(t.ends, 1);
    });
    it('the card keeps the route from the idle rule of the HMI (10 s without playback)', async () => {
        const t = rig();
        await t.settle(t.r.connect('media_sink'));
        await t.settle(t.r.card.play(CARD));
        await t.run(15000);
        assert.strictEqual(t.car.radio, 0);
        const t2 = rig();
        await t2.settle(t2.r.connect('media_sink'));
        t2.r.watchFast(false);
        await t2.run(12000);
        assert.strictEqual(t2.car.radio, 1, 'without a card the HMI takes it');
        assert.deepStrictEqual(t2.lost, ['connection_gone:media_sink']);
    });
});
