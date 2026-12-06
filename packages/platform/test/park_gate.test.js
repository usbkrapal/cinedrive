// SPDX-License-Identifier: MIT
'use strict';
// Park gate (ARCHITECTURE §9.5, ADR-0020): fail closed on missing, invalid and stale speed; boundary
// speeds; selector P codes; missing selector; listener behaviour. FAKE signals and a manual clock.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const G = require('../park_gate');
const { fakeClock, fakeSignals, flushAll } = require('./fake_platform');

const V2 = G.VEHICLE2, VI = G.VEHICLE_INFO;
const speed = raw => ({ speedVehicleCentreOfGravity: raw });
const stage = v => ({ statusActualStageDrive: v });
const gsel = v => ({ statusGearSelectionDrive: v });

async function setup(sigOpts, gateOpts) {
    const clock = fakeClock();
    const sig = fakeSignals(sigOpts);
    const gate = G.start(sig, Object.assign({ now: clock.now, setInterval: clock.setInterval, clearInterval: clock.clearInterval }, gateOpts || {}));
    await flushAll();
    const changes = [];
    gate.onChange((p, r) => changes.push([p, r]));
    return { clock, sig, gate, changes };
}

describe('park gate: parsing', () => {
    it('speed scale 0.015625 and boundaries', () => {
        assert.strictEqual(G.parseSpeed(speed(0)).kmh, 0);
        assert.strictEqual(G.parseSpeed(speed(63)).kmh, 0.984375);
        assert.strictEqual(G.parseSpeed(speed(64)).kmh, 1);
        assert.strictEqual(G.parseSpeed(speed(65534)).kmh, 65534 * 0.015625);
        assert.strictEqual(G.parseSpeed(64).kmh, 1, 'a bare number is accepted');
    });
    it('invalid speed values', () => {
        [speed(65535), speed(65536), speed(-1), speed(NaN), speed(Infinity), speed('0'), speed(null), {}, null, undefined, 'x']
            .forEach(v => assert.ok(G.parseSpeed(v).invalid, JSON.stringify(v)));
    });
    it('selector P codes: stage P = 1 or "P", gear selection P = 3 or "P", NP is not P', () => {
        assert.strictEqual(G.parseStage(stage(1)), 'P');
        assert.strictEqual(G.parseStage(stage('P')), 'P');
        assert.strictEqual(G.parseStage(stage('p')), 'P');
        assert.strictEqual(G.parseStage(stage(3)), 'notP');
        assert.strictEqual(G.parseStage(stage('D')), 'notP');
        assert.strictEqual(G.parseStage(stage(null)), 'unknown');
        assert.strictEqual(G.parseStage({}), 'unknown');
        assert.strictEqual(G.parseGearSelection(gsel(3)), 'P');
        assert.strictEqual(G.parseGearSelection(gsel('P')), 'P');
        assert.strictEqual(G.parseGearSelection(gsel(1)), 'notP');
        assert.strictEqual(G.parseGearSelection(gsel(4)), 'notP', 'NP (N or P) is not P');
        assert.strictEqual(G.parseGearSelection(gsel('NP')), 'notP');
    });
});

describe('park gate: pure rule', () => {
    const base = (sp, sels) => ({ startedAt: 0, speed: sp, selectors: sels || [{ present: false, value: null }] });
    it('no speed / invalid / stale are driving', () => {
        assert.deepStrictEqual(G.evaluate(base(null), 10000), { parked: false, reason: 'no_speed' });
        assert.strictEqual(G.evaluate(base({ invalid: true, at: 10000 }), 10000).reason, 'invalid_speed');
        assert.strictEqual(G.evaluate(base({ kmh: 0, at: 10000 }), 12000).parked, true, 'exactly 2 s old is fresh');
        assert.strictEqual(G.evaluate(base({ kmh: 0, at: 10000 }), 12001).reason, 'stale_speed');
        assert.strictEqual(G.evaluate(base({ kmh: 0, at: 10001 }), 10000).reason, 'stale_speed', 'a reading from the future is not trusted');
    });
    it('speed must be below 1 km/h', () => {
        assert.strictEqual(G.evaluate(base({ kmh: 0.984375, at: 10000 }), 10000).parked, true);
        assert.strictEqual(G.evaluate(base({ kmh: 1, at: 10000 }), 10000).reason, 'moving');
        assert.strictEqual(G.evaluate(base({ kmh: 120, at: 10000 }), 10000).reason, 'moving');
    });
    it('selectors: every reported one must be P; a field that never reported is ignored', () => {
        const sp = { kmh: 0, at: 10000 };
        assert.strictEqual(G.evaluate(base(sp, [{ value: 'P' }, { value: null }]), 10000).reason, 'parked');
        assert.strictEqual(G.evaluate(base(sp, [{ value: 'P' }, { value: 'notP' }]), 10000).reason, 'selector_not_p');
        assert.strictEqual(G.evaluate(base(sp, [{ value: 'unknown' }]), 10000).reason, 'selector_unknown');
        assert.strictEqual(G.evaluate(base(sp, [{ value: 'notP' }, { value: 'P' }]), 10000).reason, 'selector_not_p');
    });
    it('no selector at all: speed only, after the grace time', () => {
        const sp = { kmh: 0, at: 4000 };
        assert.strictEqual(G.evaluate(base(sp), 4000).reason, 'selector_wait');
        assert.strictEqual(G.evaluate(base({ kmh: 0, at: 5000 }), 5000).reason, 'parked_speed_only');
    });
    it('garbage state is driving', () => {
        assert.strictEqual(G.evaluate(null, 1).parked, false);
        assert.strictEqual(G.evaluate(base({ kmh: NaN, at: 1 }), 1).parked, false);
    });
});

describe('park gate: running on signals', () => {
    it('declares the documented signals and polls the speed', async () => {
        const { sig, gate } = await setup();
        const w = sig.watched;
        assert.deepStrictEqual(w.map(x => x.iface), [V2, VI]);
        assert.deepStrictEqual(w[0].fields, ['statusCarSpeed2']);
        assert.ok(w[0].opts.pollMs > 0 && w[0].opts.pollMs <= 1000);
        assert.deepStrictEqual(w[1].fields.sort(), ['DataPowerTrain2', 'statusGearboxDrive']);
        gate.stop();
    });
    it('starts closed; opens with fresh speed 0 and P; closes when the speed goes stale', async () => {
        const { clock, sig, gate, changes } = await setup();
        assert.strictEqual(gate.isParked(), false);
        assert.strictEqual(gate.reason(), 'no_speed');
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.isParked(), true);
        assert.deepStrictEqual(changes, [[true, 'parked']]);
        clock.advance(2000);
        assert.strictEqual(gate.isParked(), true, '2.0 s old is still fresh');
        clock.advance(250);
        assert.strictEqual(gate.isParked(), false);
        assert.deepStrictEqual(changes[1], [false, 'stale_speed'], 'the tick closes the gate without a new reading');
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.isParked(), true);
        gate.stop();
    });
    it('boundary speeds: raw 63 parked, raw 64 (1.0 km/h) driving, 65535 invalid closes', async () => {
        const { sig, gate } = await setup();
        sig.feed(VI, 'statusGearboxDrive', stage(1));
        sig.feed(V2, 'statusCarSpeed2', speed(63));
        assert.strictEqual(gate.isParked(), true);
        sig.feed(V2, 'statusCarSpeed2', speed(64));
        assert.strictEqual(gate.reason(), 'moving');
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.isParked(), true);
        sig.feed(V2, 'statusCarSpeed2', speed(65535));
        assert.strictEqual(gate.reason(), 'invalid_speed', 'invalid replaces an earlier valid reading');
        sig.feed(V2, 'statusCarSpeed2', { nonsense: 1 });
        assert.strictEqual(gate.isParked(), false);
        gate.stop();
    });
    it('selector not P, NP, or one of two selectors not P: closed', async () => {
        const { sig, gate } = await setup();
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        sig.feed(VI, 'statusGearboxDrive', stage('D'));
        assert.strictEqual(gate.reason(), 'selector_not_p');
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        assert.strictEqual(gate.isParked(), true);
        sig.feed(VI, 'DataPowerTrain2', gsel(4));
        assert.strictEqual(gate.reason(), 'selector_not_p', 'NP is not P');
        sig.feed(VI, 'DataPowerTrain2', gsel(3));
        assert.strictEqual(gate.isParked(), true);
        sig.feed(VI, 'DataPowerTrain2', gsel(undefined));
        assert.strictEqual(gate.reason(), 'selector_unknown');
        gate.stop();
    });
    it('missing selector signal: closed during the grace time, then speed only', async () => {
        const { clock, sig, gate, changes } = await setup({ fail: { [VI]: true } });
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.reason(), 'selector_wait');
        for (let i = 0; i < 6; i++) { clock.advance(1000); sig.feed(V2, 'statusCarSpeed2', speed(0)); }
        assert.strictEqual(gate.isParked(), true);
        assert.strictEqual(gate.reason(), 'parked_speed_only');
        assert.deepStrictEqual(changes, [[true, 'parked_speed_only']]);
        gate.stop();
    });
    it('selector provider available but silent: closed during the grace time, then speed only', async () => {
        const { clock, sig, gate } = await setup({ available: { [VI]: true } });
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.reason(), 'selector_wait');
        for (let i = 0; i < 6; i++) { clock.advance(1000); sig.feed(V2, 'statusCarSpeed2', speed(0)); }
        assert.strictEqual(gate.reason(), 'parked_speed_only');
        sig.feed(VI, 'statusGearboxDrive', stage('R'));
        assert.strictEqual(gate.reason(), 'selector_not_p', 'a late selector value is honoured at once');
        gate.stop();
    });
    it('selector provider goes away while in P (tick): the cached P is unknown until it reports again', async () => {
        const { clock, sig, gate } = await setup();
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.isParked(), true);
        sig.setAvailable(VI, false);
        clock.advance(250);
        assert.strictEqual(gate.isParked(), false);
        assert.strictEqual(gate.reason(), 'selector_unknown');
        for (let i = 0; i < 10; i++) { clock.advance(1000); sig.feed(V2, 'statusCarSpeed2', speed(0)); }
        assert.strictEqual(gate.reason(), 'selector_unknown', 'a red light in D after a provider restart stays closed');
        sig.feed(VI, 'statusGearboxDrive', stage('D'));
        assert.strictEqual(gate.reason(), 'selector_not_p');
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        assert.strictEqual(gate.isParked(), true);
        gate.stop();
    });
    it('selector provider goes away (kit onAvailable event): closed at once, also for a short flap', async () => {
        const { sig, gate, changes } = await setup({ withProxy: true });
        sig.feed(VI, 'DataPowerTrain2', gsel(3));
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.isParked(), true);
        sig.dropProvider(VI);
        sig.setAvailable(VI, true);          // back before the next tick
        assert.strictEqual(gate.isParked(), false);
        assert.deepStrictEqual(changes[changes.length - 1], [false, 'selector_unknown']);
        gate.stop();
    });
    it('options can only tighten the gate', async () => {
        const o = G.start(null, { maxKmh: 200, maxAgeMs: 60000, tickMs: 0, pollMs: 0, selectorGraceMs: 0 });
        o.stop();
        const { sig, gate } = await setup({}, { maxKmh: 200, maxAgeMs: 60000, selectorGraceMs: 0 });
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        sig.feed(V2, 'statusCarSpeed2', speed(64));
        assert.strictEqual(gate.reason(), 'moving', 'maxKmh is capped at 1');
        gate.stop();
        const sig2 = await setup({}, { pollMs: 0, tickMs: 0, selectorGraceMs: 0 });
        assert.strictEqual(sig2.sig.watched[0].opts.pollMs, 50, 'pollMs >= 50');
        sig2.sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(sig2.gate.reason(), 'selector_wait', 'the selector grace time cannot be shortened');
        sig2.gate.stop();
        const st = { startedAt: 0, speed: { kmh: 0, at: 0 }, selectors: [] };
        assert.strictEqual(G.evaluate(st, 3000, G.DEFAULTS).reason, 'stale_speed');
        assert.deepStrictEqual(G.LIMITS.maxKmh, [0, 1]);
        assert.deepStrictEqual(G.LIMITS.maxAgeMs, [0, 2000]);
        assert.ok(G.LIMITS.selectorGraceMs[0] >= 5000);
    });
    it('stale speed through the tick with the default monotonic clock (no opts.now)', async () => {
        const sig = fakeSignals();
        const gate = G.start(sig, {});
        await flushAll();
        assert.strictEqual(gate.snapshot().speedAgeMs, null);
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        const age = gate.snapshot().speedAgeMs;
        assert.ok(age >= 0 && age < 1000, String(age));
        gate.stop();
    });
    it('a car that reports only DataPowerTrain2 works', async () => {
        const { sig, gate } = await setup();
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        sig.feed(VI, 'DataPowerTrain2', gsel(3));
        assert.strictEqual(gate.reason(), 'parked');
        gate.stop();
    });
    it('missing speed signal: never parked', async () => {
        const { clock, sig, gate } = await setup({ fail: { [V2]: true } });
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        clock.advance(10000);
        assert.strictEqual(gate.isParked(), false);
        assert.strictEqual(gate.reason(), 'no_speed_signal');
        gate.stop();
    });
    it('no signal source at all, or a throwing one: closed', async () => {
        const g1 = G.start(null, {});
        await flushAll();
        assert.strictEqual(g1.isParked(), false);
        g1.stop();
        const g2 = G.start({ watch() { throw new Error('FAKE boom'); } }, {});
        await flushAll();
        assert.strictEqual(g2.isParked(), false);
        g2.stop();
    });
    it('a throwing listener does not stop the others; unsubscribe works', async () => {
        const { sig, gate } = await setup();
        const seen = [];
        gate.onChange(() => { throw new Error('FAKE listener'); });
        const off = gate.onChange(p => seen.push(p));
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        off();
        sig.feed(V2, 'statusCarSpeed2', speed(5000));
        assert.deepStrictEqual(seen, [true]);
        gate.stop();
    });
    it('stop(): closed, listeners told once, timer cleared, late signals ignored', async () => {
        const { clock, sig, gate, changes } = await setup();
        sig.feed(VI, 'statusGearboxDrive', stage('P'));
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        const before = clock.count();
        gate.stop();
        assert.strictEqual(clock.count(), before - 1);
        assert.strictEqual(gate.isParked(), false);
        assert.deepStrictEqual(changes, [[true, 'parked'], [false, 'stopped']]);
        sig.feed(V2, 'statusCarSpeed2', speed(0));
        assert.strictEqual(gate.isParked(), false);
        assert.strictEqual(gate.snapshot().reason, 'stopped');
    });
    it('snapshot has no more than state numbers', async () => {
        const { sig, gate } = await setup();
        sig.feed(V2, 'statusCarSpeed2', speed(128));
        const s = gate.snapshot();
        assert.strictEqual(s.speedKmh, 2);
        assert.strictEqual(s.speedAgeMs, 0);
        assert.strictEqual(s.parked, false);
        gate.stop();
    });
});
