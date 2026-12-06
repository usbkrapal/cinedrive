// SPDX-License-Identifier: MIT
'use strict';
// 0.1.3 review fixes for ADR-0020 rev 4: every start of the car reaches the screens, no arming on a stale
// reading, off without Core (and no return of mode 3 from Core's old values), Search / Settings / Diagnostics
// left open when the car starts. Real park gate and lock on FAKE signals and clock; FAKE Core. Desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness, fakeGate, fakeKitCtx } = require('./harness');
const cdApp = require('../cinedrive_app');
const { FakeLink, fakeClock } = require('../../../packages/ui/test/fake_link');
const { connectCore } = require('../../../packages/core_api/core_client');
const driveLock = require('../../../packages/platform/drive_lock');
const { createDriveState } = require('../drive_state');
const G = require('../../../packages/platform/park_gate');
const { flushAll } = require('../../../packages/platform/test/fake_platform');
const SM = require('../settings_model');

const MODE = 'playback.drivingMode', CONSENT = 'playback.vimConsent', ARMED = 'playback.vimArmed';
const quiet = { info() {}, warn() {} };
const speed = kmh => ({ speedVehicleCentreOfGravity: kmh / G.SPEED_FACTOR });
const mode3 = armed => ({ [MODE]: 'videoForPassengers', [CONSENT]: { version: SM.CONSENT_VERSION, acceptedAt: 1 }, [ARMED]: armed });

/** drive_state on the real gate, parked (P, 0 km/h just read); no tick runs unless the test advances. */
async function realGate() {
    let now = 10000, tick = null;
    const handlers = {};
    const signals = { watch: (iface, inst, h) => { handlers[iface] = h; return Promise.resolve({ available: true }); } };
    const gate = G.start(signals, { now: () => now, setInterval: fn => { tick = fn; return 1; }, clearInterval() {} });
    await flushAll();
    const persisted = [], events = [];
    const ds = createDriveState({ gate: gate, allowed: true, log: quiet, persist: p => { persisted.push(p); return Promise.resolve(); } });
    ds.onChange((d, parked) => events.push((parked ? 'parked' : 'moving') + ':' + d.reason));
    const t = { ds: ds, gate: gate, events: events, persisted: persisted, tick: () => tick(), at: v => { now = v; },
        speed: kmh => handlers[G.VEHICLE2].statusCarSpeed2(speed(kmh)), gearP: () => handlers[G.VEHICLE_INFO].statusGearboxDrive({ statusActualStageDrive: 1 }) };
    return t;
}

describe('a start of the car always reaches the screens', () => {
    it('a settings update on a stale reading between two ticks does not swallow the next real start', async () => {
        const t = await realGate();
        t.gearP(); t.speed(0);
        assert.deepStrictEqual(t.events, ['parked:parked']);
        t.at(12100); t.ds.update({ [MODE]: 'pause' });
        t.at(12150); t.speed(0);
        assert.strictEqual(t.ds.parked(), true);
        t.events.length = 0;
        t.at(13000); t.speed(100);
        assert.deepStrictEqual(t.events, ['moving:moving_pause']);
    });
    it('the same with a gate that has no recheck()', () => {
        let parked = true, cb = null;
        const ds = createDriveState({ gate: { isParked: () => parked, onChange: f => { cb = f; } }, log: quiet }), events = [];
        ds.onChange((d, p) => events.push(p));
        parked = false; ds.update({});          // live read says moving, the gate has not notified
        parked = true;                          // fresh again: no flip, no notification
        events.length = 0;
        parked = false; cb(false);
        assert.deepStrictEqual(events, [false]);
    });
    it('parked is never reported before the gate notified it (end of the selector grace time)', async () => {
        const t = await realGate();
        t.at(14000); t.speed(0);
        t.at(15500);
        assert.strictEqual(t.ds.parked(), false, 'the grace time is over, but no tick yet');
        t.tick();
        assert.strictEqual(t.ds.parked(), true);
        t.speed(50);
        assert.deepStrictEqual(t.events, ['parked:parked', 'moving:moving_pause']);
    });
    it('a throwing drive listener does not keep the event from the next one', async () => {
        const h = await startHarness({});
        try {
            let got = 0;
            h.app.on('drive', () => { throw new Error('FIXTURE listener'); });
            h.app.on('drive', () => { got++; });
            h.gate.set(false);
            assert.strictEqual(got, 1);
        } finally { await h.stop(); }
    });
});

describe('no arming on a stale parked state', () => {
    [false, true].forEach(stored => it('mode 3 (vimArmed ' + stored + ') arriving on a stale reading stays off until a fresh stop', async () => {
        const t = await realGate();
        t.gearP(); t.speed(0);
        t.ds.update({ [MODE]: 'pause', [CONSENT]: null, [ARMED]: false });
        t.at(12100); t.ds.update(mode3(stored));
        assert.strictEqual(t.ds.lockState().armed, false);
        assert.strictEqual(t.ds.restricted(), true);
        assert.ok(!t.persisted.some(p => p[ARMED] === true), JSON.stringify(t.persisted));
        t.at(12200); t.speed(0);
        assert.strictEqual(t.ds.lockState().armed, true, 'armed at the fresh parked reading');
    }));
});

/** Mode 3 armed, then driving; returns Core's call with a switch to make settings.set fail. */
async function armedAndMoving(h, cat) {
    assert.ok(await h.app.driveOn({ [CONSENT]: { version: SM.CONSENT_VERSION }, [MODE]: 'videoForPassengers' }));
    h.app.open('settings', { cat: cat || 'player' }); await h.settle();
    h.gate.set(false); await h.settle();
    assert.strictEqual(h.app.drive.decision().reason, 'passenger_video');
    const call = h.app.core.call.bind(h.app.core), ctl = { down: true, sets: [] };
    h.app.core.call = function (name, a) {
        if (name === 'settings.set') { ctl.sets.push(a.values); if (ctl.down) return Promise.reject(Object.assign(new Error('closed'), { code: 'ECLOSED' })); }
        return call.apply(null, arguments);
    };
    return ctl;
}
const locked = h => {
    assert.strictEqual(h.app.drive.decision().reason, 'moving_pause');
    assert.strictEqual(h.app.drive.restricted(), true);
};

describe('mode 3 off while moving without Core', () => {
    ['set:drive:pause', 'set:drive:revoke'].forEach(key => it(key + ': locked in the same press, not undone by Core\'s old values, saved later', async () => {
        const h = await startHarness({});
        try {
            const ctl = await armedAndMoving(h);
            h.press(key);
            locked(h);                                            // before any reply
            await h.settle();
            locked(h);
            assert.strictEqual(h.fake.settings[MODE], 'videoForPassengers', 'Core does not know yet');
            assert.strictEqual(h.host._toast.text, h.app.t('settings.drive.offPending'));
            // a reconnect while saving still fails: Core's full old snapshot (mode 3, armed)
            h.app.core.emit('up'); await h.settle();
            locked(h);
            h.app.core.emit('settings.changed', { keys: [MODE, ARMED], values: Object.assign({}, h.fake.settings) }); await h.settle();
            locked(h);
            // neither does the next stop
            h.gate.set(true); await h.settle();
            assert.strictEqual(h.app.drive.lockState().armed, false);
            h.gate.set(false); await h.settle();
            locked(h);
            ctl.down = false;
            h.app.core.emit('up'); await h.settle();
            assert.strictEqual(h.fake.settings[MODE], 'pause', 'saved once Core answers');
            assert.ok(!h.fake.settings[ARMED]);
            if (/revoke/.test(key)) assert.ok(!h.fake.settings[CONSENT], 'agreement revoked in Core');
            locked(h);
        } finally { await h.stop(); }
    }));
    it('Core up but refusing: saved by the retry timer; accepting again (parked) switches mode 3 on', async () => {
        const h = await startHarness({});
        try {
            const ctl = await armedAndMoving(h);
            h.press('set:drive:pause'); await h.settle();
            ctl.down = false;
            h.clk.advance(60000); await h.settle();
            assert.strictEqual(h.fake.settings[MODE], 'pause');
            const n = ctl.sets.length;
            h.clk.advance(200000); await h.settle();
            assert.strictEqual(ctl.sets.length, n, 'no more retries');
            h.gate.set(true); await h.settle();
            assert.ok(await h.app.driveOn({ [CONSENT]: { version: SM.CONSENT_VERSION }, [MODE]: 'videoForPassengers' }));
            await h.settle();
            assert.strictEqual(h.app.drive.lockState().armed, true);
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'passenger_video');
        } finally { await h.stop(); }
    });
    it('«Только звук» chosen before the off was saved replaces it; a pending revoke is kept', async () => {
        const h = await startHarness({});
        try {
            const ctl = await armedAndMoving(h);
            h.press('set:drive:revoke'); h.press('set:drive:pause'); await h.settle();
            h.gate.set(true); await h.settle();
            ctl.down = false;
            assert.ok(await h.app.driveOn({ [MODE]: 'audioOnly' })); await h.settle();
            assert.strictEqual(h.fake.settings[MODE], 'audioOnly');
            assert.ok(!h.fake.settings[CONSENT]);
            assert.strictEqual(h.app.settings[MODE], 'audioOnly');
        } finally { await h.stop(); }
    });
    it('«Пауза» pressed while the mode-3 save is still on its way wins', async () => {
        const h = await startHarness({});
        try {
            h.app.open('settings', { cat: 'player' }); await h.settle();
            h.app.driveOn({ [CONSENT]: { version: SM.CONSENT_VERSION }, [MODE]: 'videoForPassengers' });
            h.press('set:drive:pause');
            await h.settle();
            assert.strictEqual(h.fake.settings[MODE], 'pause');
            h.gate.set(false); await h.settle();
            locked(h);
        } finally { await h.stop(); }
    });
});

describe('Search, Settings and Diagnostics left open when the car starts («Пауза»)', () => {
    function counter(h) {
        const n = {}, call = h.app.core.call.bind(h.app.core);
        h.app.core.call = function (name) { n[name] = (n[name] || 0) + 1; return call.apply(null, arguments); };
        return n;
    }
    const toast = h => (h.host._toast ? h.host._toast.text : null);
    it('Search: chips, retry, «Показать ещё» and history do nothing but a toast; they work again parked', async () => {
        const h = await startHarness({});
        try {
            h.app.openSection('search'); await h.settle();
            const s = h.top();
            await s.setQuery('fixture'); await h.settle();
            s.model.items = [{ tmdbType: 'movie', tmdbId: 900002, title: 'FIXTURE' }]; s.model.page = 1; s.model.totalPages = 5;
            h.gate.set(false); await h.settle();
            const n = counter(h);
            assert.ok(h.find('search:moving'), 'note');
            const refused = key => { h.host._toast = null; h.press(key); assert.strictEqual(toast(h), h.app.t('toast.moving'), key); };
            refused('search:field'); refused('search:kind:movie'); refused('search:more');
            s.model.status = 'error'; s.model.error = { code: 'timeout' }; h.host.refresh(s); refused('search:retry');
            s.model.query = ''; h.host.refresh(s); refused('search:h0');
            await h.settle();
            assert.ok(!n['catalog.search'], 'no search in motion');
            assert.strictEqual(s.model.kind, 'multi');
            assert.strictEqual(s.model.query, '');
            h.gate.set(true); await h.settle();
            assert.ok(!h.find('search:moving'));
            h.press('search:h0'); await h.settle();
            assert.strictEqual(n['catalog.search'], 1);
        } finally { await h.stop(); }
    });
    it('Settings: «Проверить» and Diagnostics refused, «Пауза» still reachable; open Diagnostics refuses its actions', async () => {
        const h = await startHarness({});
        try {
            h.app.open('settings', { cat: 'tmdb' }); await h.settle();
            h.gate.set(false); await h.settle();
            const n = counter(h);
            const refused = key => { h.host._toast = null; h.press(key); assert.strictEqual(toast(h), h.app.t('common.movingBlocked'), key); };
            refused('set:testbtn:tmdb:');
            h.press('set:cat:diag'); refused('set:diag:open');
            assert.strictEqual(h.top().id, 'settings');
            h.press('set:cat:player');
            assert.ok(h.find('set:drive:pause'));
            h.gate.set(true); h.app.open('diag'); await h.settle();
            h.gate.set(false); await h.settle();
            const before = n['diag.status'];
            refused('diag:nettest'); refused('diag:refresh'); await h.settle();
            assert.ok(!n['settings.test'] && !n['diag.net'], JSON.stringify(n));
            assert.strictEqual(n['diag.status'], before);
        } finally { await h.stop(); }
    });
});

describe('the keyboard (and the agreement) covered by another screen when the car starts', () => {
    const onStack = (h, id) => h.host.nav.entries.some(e => e.screen.id === id);
    ['plain', 'parkedOnly'].forEach(kind => it(kind + ' keyboard under the wizard: gone in motion, not back when the wizard closes, no value handed over', async () => {
        const h = await startHarness({});
        try {
            let done = 0;
            if (kind === 'parkedOnly') await h.app.driveOn({ [CONSENT]: { version: SM.CONSENT_VERSION }, [MODE]: 'videoForPassengers' });
            h.app.openSection('search');
            const kb = h.app.open('keyboard', { title: 'x', value: 'ab', parkedOnly: kind === 'parkedOnly', onDone() { done++; } });
            h.app.open('wizard'); await h.settle();
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.top().id, 'wizard');
            assert.ok(!onStack(h, 'keyboard'), 'off the stack while covered');
            h.host.close(h.top()); await h.settle();
            assert.strictEqual(h.top().id, 'search');
            kb.press(kb.osk.keys()[1][1]);                       // a late press on the old tree
            assert.strictEqual(kb.osk.value, 'ab');
            h.gate.set(true); await h.settle(); h.gate.set(false); await h.settle();
            assert.strictEqual(h.top().id, 'search');
            assert.strictEqual(done, 0);
        } finally { await h.stop(); }
    }));
    it('a gate that went to moving without an event: the keyboard closes when it comes on top, and types nothing', async () => {
        const h = await startHarness({});
        try {
            let parked = true;
            h.gate.isParked = () => parked;                      // live read, no onChange
            h.app.openSection('search');
            const kb = h.app.open('keyboard', { title: 'x', onDone() {} });
            h.app.open('wizard'); await h.settle();
            parked = false;
            h.host.close(h.top());
            assert.strictEqual(h.top().id, 'search', 'in the same call, before a frame');
            parked = true;
            const kb2 = h.app.open('keyboard', { title: 'x', onDone() {} });
            parked = false;
            kb2.press(kb2.osk.keys()[1][1]);
            assert.strictEqual(kb.osk.value + kb2.osk.value, '');
            assert.strictEqual(h.top().id, 'search');
        } finally { await h.stop(); }
    });
    it('still parked: the covered keyboard comes back with its value; mode 3 armed keeps it in motion', async () => {
        const h = await startHarness({});
        try {
            await h.app.driveOn({ [CONSENT]: { version: SM.CONSENT_VERSION }, [MODE]: 'videoForPassengers' });
            const kb = h.app.open('keyboard', { title: 'x', value: 'ab', onDone() {} });
            h.app.open('wizard'); h.host.close(h.top()); await h.settle();
            assert.strictEqual(h.top(), kb);
            h.app.open('wizard'); h.gate.set(false); await h.settle();
            h.host.close(h.top()); await h.settle();
            assert.strictEqual(h.top(), kb, 'passengers');
            assert.strictEqual(kb.osk.value, 'ab');
        } finally { await h.stop(); }
    });
    it('the agreement page covered when the car starts is closed itself, not the screen over it', async () => {
        const h = await startHarness({});
        try {
            h.app.open('consent', { onAccept() { throw new Error('accepted'); } });
            h.app.open('wizard'); await h.settle();
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.top().id, 'wizard');
            assert.ok(!onStack(h, 'consent'));
        } finally { await h.stop(); }
    });
});

describe('UI restart while moving', () => {
    /** A second UI process on the same FAKE Core, with what the kit's settings file kept (wiped: an empty one). */
    async function restart(h, o) {
        const k = fakeKitCtx(), clk = fakeClock(), link = new FakeLink({}), gate = fakeGate(false), sets = [];
        if (!(o && o.wiped)) k.ctx.settings.values = JSON.parse(JSON.stringify(h.k.ctx.settings.values));
        const core = await connectCore({ path: h.dir + '/core.sock', version: 'test' });
        const call = core.call.bind(core), ctl = { down: !!(o && o.down) };
        core.call = function (name, a) {
            if (name === 'settings.set') { sets.push(a.values); if (ctl.down) return Promise.reject(Object.assign(new Error('x'), { code: 'EACCES' })); }
            return call.apply(null, arguments);
        };
        const r = cdApp.start(k.ctx, {}, { link: link, timers: clk.timers, now: clk.now, env: {}, core: core, gate: gate, platform: { name: 'test', createDriveLock: lo => driveLock.create(lo) } });
        link.becomeReady();
        const t = { app: r.app, k: k, gate: gate, sets: sets, ctl: ctl, clk: clk,
            async settle() { for (let i = 0; i < 6; i++) { await r.app.idle(); await new Promise(q => setImmediate(q)); clk.advance(40); } },
            stop() { r.host.detach(); core.close(); } };
        assert.strictEqual(r.app.drive.restricted(), true, 'before Core answered');
        await t.settle();
        return t;
    }
    ['set:drive:pause', 'set:drive:revoke'].forEach(key => it(key + ' Core did not save: still off after the restart, also after a stop, then saved', async () => {
        const h = await startHarness({});
        let t = null;
        try {
            await armedAndMoving(h);
            h.press(key); await h.settle();
            assert.strictEqual(h.fake.settings[MODE], 'videoForPassengers');
            assert.strictEqual(h.fake.settings[ARMED], true);
            t = await restart(h, { down: true });
            locked(t);
            t.gate.set(true); await t.settle(); t.gate.set(false); await t.settle();
            locked(t);
            assert.strictEqual(h.fake.settings[MODE], 'videoForPassengers', 'Core still refuses');
            t.ctl.down = false;
            t.clk.advance(60000); await t.settle();
            assert.strictEqual(h.fake.settings[MODE], 'pause');
            assert.strictEqual(!h.fake.settings[CONSENT], /revoke/.test(key), 'the agreement is revoked only when asked');
            const kept = t.k.ctx.settings.values.driveVideo;
            assert.deepStrictEqual(kept, { allowed: false, mode: false, consent: false });
            locked(t);
        } finally { if (t) t.stop(); await h.stop(); }
    }));
    it('no off pressed: the passengers keep the picture', async () => {
        const h = await startHarness({});
        let t = null;
        try {
            await armedAndMoving(h);
            t = await restart(h);
            assert.strictEqual(t.app.drive.decision().reason, 'passenger_video');
            assert.deepStrictEqual(t.sets, [], 'nothing written to Core');
        } finally { if (t) t.stop(); await h.stop(); }
    });
    it('the app data was wiped (unexpected exit): off until the agreement is accepted again, parked', async () => {
        const h = await startHarness({});
        let t = null;
        try {
            await armedAndMoving(h);
            t = await restart(h, { wiped: true });
            locked(t);
            assert.strictEqual(h.fake.settings[MODE], 'pause');
            t.gate.set(true); await t.settle();
            assert.ok(await t.app.driveOn({ [CONSENT]: { version: SM.CONSENT_VERSION }, [MODE]: 'videoForPassengers' })); await t.settle();
            t.gate.set(false); await t.settle();
            assert.strictEqual(t.app.drive.decision().reason, 'passenger_video');
            assert.strictEqual(t.k.ctx.settings.values.driveVideo.allowed, true);
        } finally { if (t) t.stop(); await h.stop(); }
    });
    it('a settings store that throws: the UI runs, the off still locks at once', async () => {
        const h = await startHarness({});
        try {
            await armedAndMoving(h);
            h.k.ctx.settings.set = () => { throw new Error('FIXTURE store'); };
            h.press('set:drive:pause'); await h.settle();
            locked(h);
        } finally { await h.stop(); }
    });
});
