// SPDX-License-Identifier: MIT
'use strict';
// Drive lock and driving modes (ADR-0020): three modes, arming only while parked, off at once,
// armed state across a restart while moving, consent version bump, vehicle adapter answers.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const L = require('../drive_lock');
const { fixedVim, vehicleAllowsVideoInMotion } = require('../vehicle_vim');
const CoreSettings = require('../../core_api/core_api_settings');

const CONSENT = { version: L.CONSENT_VERSION, acceptedAt: '2026-12-01T10:00:00.000Z' };
const flush = () => new Promise(r => setImmediate(r));

/** FAKE Core settings store: persist() writes here, like settings.set over core.sock. */
function fakeStore(values) {
    const st = { values: Object.assign({ 'playback.drivingMode': 'pause', 'playback.vimConsent': null, 'playback.vimArmed': false }, values || {}), writes: [], fail: false };
    st.persist = patch => {
        st.writes.push(patch);
        if (st.fail) return Promise.reject(Object.assign(new Error('FAKE core down'), { code: 'unreachable' }));
        Object.assign(st.values, patch);
        return Promise.resolve({ values: st.values });
    };
    return st;
}

describe('drive lock: decision table', () => {
    const d = (mode, extra, moving) => L.decide(Object.assign({ mode: mode, consentOk: true, armed: true, vim: 'unknown' }, extra || {}), moving);
    it('parked: picture and sound in every mode', () => {
        L.MODES.forEach(m => assert.deepStrictEqual(d(m, null, false), { video: true, audio: 'play', reason: 'parked' }));
    });
    it('moving, mode pause: no picture, sound paused (also for unknown modes)', () => {
        assert.deepStrictEqual(d('pause', null, true), { video: false, audio: 'pause', reason: 'moving_pause' });
        assert.deepStrictEqual(d('FAKE-mode', null, true), { video: false, audio: 'pause', reason: 'moving_pause' });
        assert.deepStrictEqual(L.decide(null, true), { video: false, audio: 'pause', reason: 'moving_pause' });
    });
    it('moving, mode audioOnly: no picture, sound plays', () => {
        assert.deepStrictEqual(d('audioOnly', null, true), { video: false, audio: 'play', reason: 'moving_audio_only' });
    });
    it('moving, mode videoForPassengers: needs consent and arming; vehicle false gives audio only', () => {
        assert.deepStrictEqual(d('videoForPassengers', null, true), { video: true, audio: 'play', reason: 'passenger_video' });
        assert.strictEqual(d('videoForPassengers', { consentOk: false }, true).reason, 'consent_required');
        assert.strictEqual(d('videoForPassengers', { consentOk: false }, true).video, false);
        assert.deepStrictEqual(d('videoForPassengers', { armed: false }, true), { video: false, audio: 'play', reason: 'not_armed' });
        assert.deepStrictEqual(d('videoForPassengers', { vim: false }, true), { video: false, audio: 'play', reason: 'vehicle_disallows' });
        assert.strictEqual(d('videoForPassengers', { vim: true }, true).video, true);
    });
    it('consent validity is the version check', () => {
        assert.ok(L.consentValid({ version: L.CONSENT_VERSION }));
        assert.ok(!L.consentValid({ version: L.CONSENT_VERSION + 1 }));
        assert.ok(!L.consentValid({ version: 0 }));
        assert.ok(!L.consentValid(null));
        assert.ok(!L.consentValid({ version: 2 }, 3));
        assert.strictEqual(L.CONSENT_VERSION, CoreSettings.CONSENT_VERSION, 'one agreement version for Core and UI');
    });
    it('vehicle adapter answers unknown (U-VIM), which does not block', () => {
        assert.strictEqual(vehicleAllowsVideoInMotion(), 'unknown');
        assert.strictEqual(fixedVim(false)(), false);
        assert.strictEqual(fixedVim('x')(), 'unknown');
    });
});

describe('drive lock: arming (RideTube model)', () => {
    it('starts as moving (gate unknown): mode 3 not armed shows no picture', () => {
        const store = fakeStore({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        const lock = L.create({ values: store.values, persist: store.persist });
        assert.strictEqual(lock.noVideo(true), true);
        assert.strictEqual(lock.decide(true).reason, 'not_armed');
        assert.deepStrictEqual(store.writes, []);
    });
    it('switched on while moving: no picture until the next stop, then armed and persisted', async () => {
        const store = fakeStore();
        const lock = L.create({ values: store.values, persist: store.persist });
        lock.setParked(false);
        lock.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT, 'playback.vimArmed': false });
        assert.strictEqual(lock.noVideo(true), true);
        assert.strictEqual(lock.state().armed, false);
        await lock.setParked(true);
        assert.strictEqual(lock.state().armed, true);
        assert.deepStrictEqual(store.writes, [{ 'playback.vimArmed': true }]);
        lock.setParked(false);
        assert.strictEqual(lock.noVideo(true), false, 'armed: the passengers keep the picture');
        assert.strictEqual(lock.decide(true).reason, 'passenger_video');
    });
    it('switched on while parked: armed at once', async () => {
        const store = fakeStore();
        const lock = L.create({ values: store.values, persist: store.persist });
        lock.setParked(true);
        await lock.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        assert.strictEqual(lock.state().armed, true);
        assert.deepStrictEqual(store.writes, [{ 'playback.vimArmed': true }]);
    });
    it('switching off works at once, even while moving', async () => {
        const store = fakeStore();
        const lock = L.create({ values: store.values, persist: store.persist });
        lock.setParked(true);
        await lock.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        lock.setParked(false);
        assert.strictEqual(lock.noVideo(true), false);
        lock.update({ 'playback.drivingMode': 'audioOnly', 'playback.vimArmed': false });
        assert.strictEqual(lock.state().armed, false);
        assert.deepStrictEqual(lock.decide(true), { video: false, audio: 'play', reason: 'moving_audio_only' });
        lock.update({ 'playback.drivingMode': 'videoForPassengers' });
        assert.strictEqual(lock.noVideo(true), true, 'back on while moving: not armed until a stop');
    });
    it('disarm() is immediate and persisted', async () => {
        const store = fakeStore();
        const lock = L.create({ values: store.values, persist: store.persist });
        lock.setParked(true);
        await lock.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        lock.setParked(false);
        await lock.disarm();
        assert.strictEqual(lock.noVideo(true), true);
        assert.deepStrictEqual(store.writes[store.writes.length - 1], { 'playback.vimArmed': false });
    });
    it('disarm() holds while parked: no re-arm on the next stop or on Core\'s echo, until mode or consent changes', async () => {
        const store = fakeStore({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        const lock = L.create({ values: store.values, persist: store.persist });
        await lock.setParked(true);
        assert.strictEqual(lock.state().armed, true);
        await lock.disarm();
        assert.strictEqual(lock.state().armed, false);
        await lock.update({ 'playback.vimArmed': false });          // Core echo
        await lock.setParked(false); await lock.setParked(true);    // drive off, stop again
        await lock.update(Object.assign({}, store.values));         // a full snapshot with the same consent
        assert.strictEqual(lock.state().armed, false);
        assert.deepStrictEqual(store.writes.map(w => w['playback.vimArmed']), [true, false]);
        await lock.update({ 'playback.vimArmed': true });           // someone writes it true again
        assert.strictEqual(lock.state().armed, false);
        assert.strictEqual(store.writes[store.writes.length - 1]['playback.vimArmed'], false);
        // the user switches the mode off and on again: the hold ends, the next stop arms
        await lock.update({ 'playback.drivingMode': 'pause' });
        await lock.update({ 'playback.drivingMode': 'videoForPassengers' });
        assert.strictEqual(lock.state().armed, true, 'parked: armed again after a mode change');
        assert.strictEqual(lock.state().userDisarmed, false);
    });
    it('a new consent ends the disarm hold too', async () => {
        const store = fakeStore({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        const lock = L.create({ values: store.values, persist: store.persist });
        lock.setParked(true);
        await lock.disarm();
        lock.update({ 'playback.vimConsent': Object.assign({}, CONSENT, { acceptedAt: '2026-12-02T10:00:00.000Z' }) });
        assert.strictEqual(lock.state().armed, true);
    });
    it('partial updates before the full snapshot do not decide whether the stored arm is trusted', async () => {
        const store = fakeStore({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT, 'playback.vimArmed': true });
        const lock = L.create({ persist: store.persist });
        lock.setParked(false);
        await lock.update({ 'playback.drivingMode': 'videoForPassengers' });                        // settings.changed first
        await lock.update({ 'playback.vimConsent': CONSENT, 'playback.vimArmed': true });           // partial, still not full
        assert.strictEqual(lock.state().armed, false, 'not trusted before the full snapshot');
        assert.deepStrictEqual(store.writes, [], 'and not written back either');
        await lock.update(Object.assign({}, store.values));                                         // the settings.get snapshot
        assert.strictEqual(lock.state().armed, true, 'a restart while moving keeps the passengers\' picture');
        assert.strictEqual(lock.decide(true).reason, 'passenger_video');
        assert.deepStrictEqual(store.writes, []);
        await lock.update(Object.assign({}, store.values, { 'playback.vimArmed': false }));
        await lock.update(Object.assign({}, store.values));                                         // a second full one is not "first"
        assert.strictEqual(lock.state().armed, false);
        assert.deepStrictEqual(store.writes, [{ 'playback.vimArmed': false }]);
    });
    it('armed state survives a restart while moving', async () => {
        const store = fakeStore();
        const lock1 = L.create({ values: store.values, persist: store.persist });
        lock1.setParked(true);
        // the user chooses mode 3 and accepts the agreement (Core settings.set), Core emits settings.changed
        Object.assign(store.values, { 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        await lock1.update(store.values);
        assert.strictEqual(store.values['playback.vimArmed'], true);
        // app restart (update, head-unit restart) while the car drives: the gate is unknown = moving
        const lock2 = L.create({ values: JSON.parse(JSON.stringify(store.values)), persist: store.persist });
        assert.strictEqual(lock2.state().parked, false);
        assert.strictEqual(lock2.noVideo(true), false);
        assert.strictEqual(lock2.decide(true).reason, 'passenger_video');
    });
    it('a restart with armed but an old consent version: disarmed', () => {
        const store = fakeStore({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: L.CONSENT_VERSION, acceptedAt: 'x' }, 'playback.vimArmed': true });
        const lock = L.create({ values: store.values, persist: store.persist, consentVersion: L.CONSENT_VERSION + 1 });
        assert.strictEqual(lock.state().consentOk, false);
        assert.strictEqual(lock.state().armed, false);
        assert.strictEqual(lock.noVideo(true), true);
        assert.strictEqual(lock.decide(true).reason, 'consent_required');
    });
    it('consent revoked or replaced by another version while moving: disarmed at once', () => {
        const store = fakeStore({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT, 'playback.vimArmed': true });
        const lock = L.create({ values: store.values, persist: store.persist });
        assert.strictEqual(lock.noVideo(true), false);
        lock.update({ 'playback.vimConsent': { version: 0 } });
        assert.strictEqual(lock.state().armed, false);
        assert.strictEqual(lock.noVideo(true), true);
        lock.update({ 'playback.vimConsent': CONSENT });
        assert.strictEqual(lock.noVideo(true), true, 'a new consent while moving does not arm');
        lock.update({ 'playback.vimConsent': null });
        assert.strictEqual(lock.state().consentOk, false);
    });
    it('a later vimArmed=true while moving that the lock did not make is refused and written back', async () => {
        const store = fakeStore({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        const lock = L.create({ values: store.values, persist: store.persist });
        lock.setParked(false);
        await lock.update({ 'playback.vimArmed': true });
        assert.strictEqual(lock.state().armed, false);
        assert.deepStrictEqual(store.writes, [{ 'playback.vimArmed': false }]);
        assert.strictEqual(lock.noVideo(true), true);
    });
    it('vehicle says no: audio only in mode 3; unknown does not block', () => {
        const values = { 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT, 'playback.vimArmed': true };
        assert.strictEqual(L.create({ values: values, vim: fixedVim(false) }).decide(true).reason, 'vehicle_disallows');
        assert.strictEqual(L.create({ values: values, vim: fixedVim('unknown') }).decide(true).video, true);
        assert.strictEqual(L.create({ values: values, vim: () => { throw new Error('FAKE'); } }).decide(true).video, true, 'a throwing adapter counts as unknown');
    });
    it('persist failures never throw; arming stays in memory only', async () => {
        const store = fakeStore();
        store.fail = true;
        const warned = [];
        const lock = L.create({ values: store.values, persist: store.persist, log: { warn: m => warned.push(m) } });
        lock.setParked(true);
        Object.assign(store.values, { 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': CONSENT });
        const r = await lock.update(store.values);
        assert.strictEqual(r, false);
        assert.strictEqual(lock.state().armed, true);
        assert.ok(/persist vimArmed=true failed: unreachable/.test(warned[0]), warned[0]);
        const lock2 = L.create({ values: store.values, persist: store.persist });
        assert.strictEqual(lock2.noVideo(true), true, 'nothing was stored: a restart while moving is unarmed (safe side)');
        const lock3 = L.create({ values: { 'playback.drivingMode': 'pause' }, persist: () => { throw new Error('FAKE sync throw'); } });
        lock3.setParked(true);
        await flush();
    });
    it('onChange reports decision changes only', async () => {
        const lock = L.create({ values: { 'playback.drivingMode': 'audioOnly' } });
        const seen = [];
        lock.onChange(d => seen.push(d.reason));
        lock.setParked(false);
        lock.setParked(false);
        lock.setParked(true);
        lock.update({ 'playback.drivingMode': 'pause' });
        lock.setParked(false);
        assert.deepStrictEqual(seen, ['parked', 'moving_pause'], 'the first decision went out at create, before the listener');
    });
    it('Core accepts what the lock writes (contract check against core_api_settings)', () => {
        const v = CoreSettings.defaults();
        v['playback.vimConsent'] = CONSENT;
        v['playback.drivingMode'] = 'videoForPassengers';
        v['playback.vimArmed'] = true;
        assert.strictEqual(CoreSettings.crossCheck(v), null);
        v['playback.drivingMode'] = 'pause';
        assert.ok(CoreSettings.crossCheck(v), 'Core refuses armed without mode 3');
    });
});
