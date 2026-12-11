// SPDX-License-Identifier: MIT
'use strict';
// Platform Adapter selection (CINEDRIVE_PLATFORM, fail safe), the emu vehicle simulation through the
// real park gate, and app.json declaring every SOME/IP interface the platform code uses.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it } = require('../../../test/run');
const { createPlatform, selectPlatform } = require('../platform_adapter');
const G = require('../park_gate');
const M = require('../media_audio_mgu');
const { fakeClock, fakeSignals, flushAll } = require('./fake_platform');

const timersOf = c => ({ now: c.now, setInterval: c.setInterval, clearInterval: c.clearInterval, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout });

describe('platform adapter: selection', () => {
    it('unset or mgu -> mgu; emu -> emu; anything else -> mgu with a warning', () => {
        assert.deepStrictEqual(selectPlatform({}, null), { name: 'mgu', warning: null });
        assert.deepStrictEqual(selectPlatform({ CINEDRIVE_PLATFORM: 'mgu' }, null), { name: 'mgu', warning: null });
        assert.deepStrictEqual(selectPlatform({ CINEDRIVE_PLATFORM: 'emu' }, null), { name: 'emu', warning: null });
        const odd = selectPlatform({ CINEDRIVE_PLATFORM: 'EMU ' }, null);
        assert.strictEqual(odd.name, 'mgu');
        assert.ok(odd.warning);
    });
    it('emu is refused where the native SOME/IP module exists (a head unit)', () => {
        const sel = selectPlatform({ CINEDRIVE_PLATFORM: 'emu' }, fakeSignals({ native: true }));
        assert.strictEqual(sel.name, 'mgu');
        assert.ok(/refused/.test(sel.warning));
        const warned = [];
        const p = createPlatform({ env: { CINEDRIVE_PLATFORM: 'emu' }, signals: fakeSignals({ native: true }), log: { warn: m => warned.push(m) } });
        assert.strictEqual(p.name, 'mgu');
        assert.strictEqual(p.emuVehicle, null);
        assert.strictEqual(warned.length, 1);
        const throwing = { hasNative() { throw new Error('FAKE'); }, watch: () => Promise.resolve({}) };
        assert.strictEqual(selectPlatform({ CINEDRIVE_PLATFORM: 'emu' }, throwing).name, 'emu');
    });
    it('mgu builds the MediaPlayer adapter, emu the simulated one', () => {
        assert.ok(createPlatform({ env: {}, signals: null }).createMediaAudio() instanceof M.MguMediaAudio);
        const emu = createPlatform({ env: { CINEDRIVE_PLATFORM: 'emu' }, signals: null });
        assert.strictEqual(emu.createMediaAudio().constructor.name, 'EmuMediaAudio');
        emu.stop();
    });
    it('0.1.7: mgu builds the PCM route on the kit signals, emu the emulated one; createMediaAudio stays (unused by the app)', () => {
        const R = require('../pcm_route_mgu');
        assert.ok(createPlatform({ env: {}, signals: null }).createPcmRoute() instanceof R.MguPcmRoute);
        const emu = createPlatform({ env: { CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_MEDIA_DIR: '/tmp/cd-fake-media' }, signals: null });
        const r = emu.createPcmRoute();
        assert.strictEqual(r.constructor.name, 'EmuPcmRoute');
        assert.strictEqual(r.mediaDir, '/tmp/cd-fake-media/');
        assert.strictEqual(typeof emu.createMediaAudio, 'function');
        emu.stop();
    });
    it('vehicleAllowsVideoInMotion: unknown; emu override only on emu', () => {
        assert.strictEqual(createPlatform({ env: { CINEDRIVE_EMU_VIM: 'false' } }).vehicleAllowsVideoInMotion(), 'unknown');
        const emu = createPlatform({ env: { CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_EMU_VIM: 'false' } });
        assert.strictEqual(emu.vehicleAllowsVideoInMotion(), false);
        assert.strictEqual(emu.createDriveLock({ values: { 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: require('../drive_lock').CONSENT_VERSION }, 'playback.vimArmed': true } }).decide(true).reason, 'vehicle_disallows');
        emu.stop();
    });
    it('monoMs is monotonic milliseconds', () => {
        const p = createPlatform({ env: {} });
        const a = p.monoMs(), b = p.monoMs();
        assert.ok(Number.isInteger(a) && b >= a);
    });
});

describe('platform adapter: park gate per platform', () => {
    it('mgu on the kit signals: closed until the car reports', async () => {
        const c = fakeClock();
        const sig = fakeSignals();
        const p = createPlatform({ env: {}, signals: sig, timers: timersOf(c) });
        const gate = p.startParkGate();
        await flushAll();
        c.advance(10000);
        assert.strictEqual(gate.isParked(), false);
        sig.feed(G.VEHICLE2, 'statusCarSpeed2', { speedVehicleCentreOfGravity: 0 });
        sig.feed(G.VEHICLE_INFO, 'statusGearboxDrive', { statusActualStageDrive: 'P' });
        assert.strictEqual(gate.isParked(), true);
        gate.stop();
    });
    it('emu default profile parked opens the gate; driving and none keep it closed', async () => {
        const c = fakeClock();
        const p = createPlatform({ env: { CINEDRIVE_PLATFORM: 'emu' }, signals: null, timers: timersOf(c) });
        const gate = p.startParkGate();
        await flushAll();
        c.advance(600);
        assert.strictEqual(gate.isParked(), true);
        assert.strictEqual(gate.reason(), 'parked');
        p.emuVehicle.setProfile('driving');
        assert.strictEqual(gate.reason(), 'moving');
        p.emuVehicle.setProfile('none');
        c.advance(2500);
        assert.strictEqual(gate.reason(), 'stale_speed');
        assert.strictEqual(p.emuVehicle.setProfile('FAKE-bad'), 'none');
        gate.stop(); p.stop();
    });
    it('emu: the kit emulator panel overrides the simulation while it feeds', async () => {
        const c = fakeClock();
        const panel = fakeSignals();
        const p = createPlatform({ env: { CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_EMU_VEHICLE: 'parked' }, signals: panel, timers: timersOf(c) });
        const gate = p.startParkGate();
        await flushAll();
        c.advance(600);
        assert.strictEqual(gate.isParked(), true);
        for (let i = 0; i < 4; i++) {
            panel.feed(G.VEHICLE2, 'statusCarSpeed2', { speedVehicleCentreOfGravity: 3200 });   // 50 km/h from the panel
            c.advance(500);
            assert.strictEqual(gate.reason(), 'moving', 'panel wins at step ' + i);
        }
        c.advance(3000);   // the panel went quiet: the simulation takes over again
        assert.strictEqual(gate.isParked(), true);
        gate.stop(); p.stop();
    });
    it('startParkGate options cannot loosen the gate nor replace its clock', async () => {
        const c = fakeClock();
        const sig = fakeSignals();
        const p = createPlatform({ env: {}, signals: sig, timers: timersOf(c) });
        const frozen = () => 0;
        const gate = p.startParkGate({ maxKmh: 200, maxAgeMs: 600000, selectorGraceMs: 0, now: frozen });
        await flushAll();
        sig.feed(G.VEHICLE2, 'statusCarSpeed2', { speedVehicleCentreOfGravity: 3200 });   // 50 km/h
        sig.feed(G.VEHICLE_INFO, 'statusGearboxDrive', { statusActualStageDrive: 'P' });
        assert.strictEqual(gate.reason(), 'moving', 'maxKmh clamped to 1');
        sig.feed(G.VEHICLE2, 'statusCarSpeed2', { speedVehicleCentreOfGravity: 0 });
        assert.strictEqual(gate.isParked(), true);
        c.advance(2500);   // the platform clock moves on; a caller's frozen now() is ignored
        assert.strictEqual(gate.reason(), 'stale_speed', 'maxAgeMs clamped to 2000');
        gate.stop();
    });
    it('emu profile from the environment: CINEDRIVE_EMU_VEHICLE=driving', async () => {
        const c = fakeClock();
        const p = createPlatform({ env: { CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_EMU_VEHICLE: 'driving' }, timers: timersOf(c) });
        const gate = p.startParkGate();
        await flushAll();
        c.advance(600);
        assert.strictEqual(gate.reason(), 'moving');
        gate.stop(); p.stop();
    });
});

describe('platform adapter: app.json declares what the platform uses', () => {
    const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'apps', 'cinedrive', 'app.json'), 'utf8'));
    const sig = spec.signals || {};
    it('park gate signals with the flags the code needs', () => {
        assert.ok(/r/.test(sig[G.VEHICLE2].statusCarSpeed2) && /s/.test(sig[G.VEHICLE2].statusCarSpeed2), 'speed is polled and notified');
        assert.ok(/s/.test(sig[G.VEHICLE_INFO].statusGearboxDrive));
        assert.ok(/s/.test(sig[G.VEHICLE_INFO].DataPowerTrain2));
    });
    it('AudioManager and MediaPlayer with every method the adapter calls, all _optional', () => {
        const am = sig[M.AM_IFACE], mp = sig[M.MP_IFACE];
        assert.ok(am && mp, 'audio interfaces missing');
        assert.strictEqual(am._instances, M.AM_INSTANCE);
        assert.strictEqual(mp._instances, M.MP_INSTANCE);
        ['connect', 'disconnect', 'getListMainSources', 'getListMainSinks', 'getListMainConnections'].forEach(m => assert.ok(am._methods.indexOf(m) >= 0, m));
        ['playFile', 'sendButtonEvent', 'setTime'].forEach(m => assert.ok(mp._methods.indexOf(m) >= 0, m));
        assert.ok(/r/.test(mp.currentItemTime) && /s/.test(mp.currentItemTime));
        assert.ok(typeof am._optional === 'string' && typeof mp._optional === 'string');
    });
    it('0.1.7: RoutingControlObserver with the method the PCM route calls (CarLifeMedia), _optional', () => {
        const rt = sig[require('../pcm_route_mgu').ROUTING_IFACE];
        assert.ok(rt, 'RoutingControlObserver missing');
        assert.strictEqual(rt._instances, '1');
        assert.deepStrictEqual(rt._methods, ['hookSourceAvailablityStatusChange']);
        assert.ok(/CarLifeMedia/.test(rt._optional));
    });
});
