// SPDX-License-Identifier: MIT
'use strict';
// ADR-0020 while moving, through the real UI buttons, on the FAKE Core, the FAKE player and a FAKE park
// gate the test flips: switching mode 3 off in Settings (the player has no off button, ADR-0020 rev 6), «Пауза» holding through
// transient player states, no sound at the start of playback in motion, no keyboard / editors / wizard
// changes / audio-only confirmation in motion; plus covered screens not reloading during playback, the
// grid page cap, stale Home answers and a broken platform failing closed. Desk only, nothing about the car.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const { createDriveState } = require('../drive_state');
const kit = require('../screen_kit');
const SM = require('../settings_model');
const fs = require('fs'), path = require('path');
const { Settings } = require('../../../packages/core/settings');

const wait = ms => new Promise(r => setTimeout(r, ms));
const videoOps = h => h.lines().filter(l => /^VIDEO /.test(l));

async function toPlayer(h, tmdbId) {
    h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: tmdbId }, title: 'FIXTURE movie', autoplay: true, resume: false });
    await h.settle(); await wait(30); await h.settle();
    for (let i = 0; i < 30 && h.top().id !== 'player'; i++) { await wait(20); await h.settle(); }
    assert.strictEqual(h.top().id, 'player');
}
async function playMovie(h, tmdbId) {
    await toPlayer(h, tmdbId);
    for (let i = 0; i < 40 && (h.top().model.state !== 'Playing' || !h.top().model.videoPath); i++) { await wait(20); await h.settle(); }
    assert.strictEqual(h.top().model.state, 'Playing');
}
async function armMode3(h) {
    h.app.open('settings', { cat: 'player' }); await h.settle();
    h.top().setMode('videoForPassengers');
    const consent = h.top();
    const pg = h.find('consent:page'); pg.state.scroll = pg.state.max; h.clk.advance(1);
    consent.accept(); await h.settle();
    assert.strictEqual(h.fake.settings['playback.drivingMode'], 'videoForPassengers');
    assert.strictEqual(h.fake.settings['playback.vimArmed'], true);
}
/** Counts Core calls by name from now on. */
function countCalls(h) {
    const n = {}, call = h.app.core.call.bind(h.app.core);
    h.app.core.call = function (name) { n[name] = (n[name] || 0) + 1; return call.apply(null, arguments); };
    return n;
}

describe('mode 3 switched off while moving (ADR-0020: off works at once)', () => {
    it('Settings: «Пауза» pressed while moving turns mode 3 off; the revoke row works too', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            await armMode3(h);
            assert.strictEqual(h.top().id, 'settings');
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'passenger_video');
            h.press('set:drive:pause'); await h.settle();
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'pause');
            assert.strictEqual(h.app.drive.decision().reason, 'moving_pause');
            h.press('set:drive:revoke'); await h.settle();
            const c = h.fake.settings['playback.vimConsent'];
            assert.ok(!(c && c.version), 'agreement revoked');
            // the on direction stays locked while moving
            h.press('set:drive:audioOnly'); await h.settle();
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'pause');
            assert.ok(!h.find('set:dlg'), 'no audio-only dialog in motion');
        } finally { await h.stop(); }
    });
    // ADR-0020 revision 6 (0.1.7, the owner): no «Выключить видео» / «Не показывать в пути» in the player, as in RideTube
    it('player: no off button in mode 3, parked or moving, panels shown or hidden', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            await armMode3(h);
            h.app.openSection('home'); await h.settle();
            await playMovie(h, 900002);
            const none = what => {
                assert.ok(!h.find('pl:vimOff') && !h.find('pl:offLayer'), what);
                assert.ok(h.host.focus.focusables().every(n => !/vimOff/.test(n.key)), what + ': focus');
                assert.ok(!h.lines().some(l => /Выключить видео|Не показывать в пути/.test(l)), what + ': text');
            };
            none('parked, shown');
            const osd = h.top().osd;
            h.clk.advance(5000); await h.settle();
            assert.ok(osd.hidden(), 'panels hidden'); none('parked, hidden');
            h.gate.set(false); await wait(30); await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'passenger_video');
            assert.strictEqual(videoOps(h).length, 1, 'passengers keep the picture');
            h.clk.advance(5000); await h.settle();
            assert.ok(osd.hidden(), 'moving, panels hidden'); none('moving, hidden');
            osd.show(); await h.settle();
            assert.ok(!osd.hidden()); none('moving, shown');
        } finally { await h.stop(); }
    });
    it('Settings «Пауза» pressed while moving over the playing film: the picture goes at once, the film pauses', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            await armMode3(h);
            h.app.openSection('home'); await h.settle();
            await playMovie(h, 900002);
            const film = h.top();
            h.gate.set(false); await wait(30); await h.settle();
            assert.strictEqual(videoOps(h).length, 1, 'passengers keep the picture');
            // passengers may open Settings in motion (rev 4): the switch off is there, never refused
            h.app.open('settings', { cat: 'player' }); await h.settle();
            assert.strictEqual(h.top().id, 'settings');
            h.press('set:drive:pause');
            assert.strictEqual(h.app.drive.decision().video, false, 'off in the same press, before Core answers');
            assert.strictEqual(h.app.drive.decision().reason, 'moving_pause');
            await h.settle();
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'pause');
            h.host.back('test'); await h.settle(); await wait(30); await h.settle();
            assert.strictEqual(h.top(), film);
            assert.strictEqual(videoOps(h).length, 0, 'no picture back on the film');
            assert.strictEqual(film.model.state, 'Paused', '«Пауза» now holds');
            // the agreement can be revoked in motion as well
            h.app.open('settings', { cat: 'player' }); await h.settle();
            h.press('set:drive:revoke'); await h.settle();
            const c = h.fake.settings['playback.vimConsent'];
            assert.ok(!(c && c.version), 'agreement revoked');
        } finally { await h.stop(); }
    });
});

describe('«Пауза» while moving holds through transient player states', () => {
    it('gate closes while Reconnecting: paused as soon as the player is back in Playing', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            await playMovie(h, 900002);
            const client = await h.app.player.ensure();
            let pauses = 0;
            const orig = client.pause.bind(client);
            client.pause = function () { pauses++; return orig.apply(null, arguments); };
            client.emit('state', { state: 'Reconnecting', from: 'Playing' });
            h.gate.set(false); await wait(30); await h.settle();
            assert.strictEqual(pauses, 0, 'pause is a no-op in Reconnecting: not sent there');
            assert.strictEqual(h.top().model.movingPaused, true);
            client.emit('state', { state: 'Playing', from: 'Buffering' });
            await wait(30); await h.settle();
            assert.strictEqual(pauses, 1);
            assert.strictEqual(h.top().model.state, 'Paused');
            assert.strictEqual(client.snapshot().state, 'Paused');
        } finally { await h.stop(); }
    });
    it('playback started while moving in «Пауза» opens without autoplay (no sound at all)', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true, parked: false });
        try {
            const client = await h.app.player.ensure();
            const opened = [];
            const orig = client.open.bind(client);
            client.open = function (a) { opened.push(a); return orig.apply(null, arguments); };
            await toPlayer(h, 900002);
            for (let i = 0; i < 20 && !opened.length; i++) { await wait(20); await h.settle(); }
            await wait(100); await h.settle();
            assert.strictEqual(opened.length, 1);
            assert.strictEqual(opened[0].autoplay, false);
            assert.notStrictEqual(h.top().model.state, 'Playing');
            assert.strictEqual(h.find('pl:status').props.text, h.app.t('player.pausedMoving'));
        } finally { await h.stop(); }
    });
    it('mode 3 without the agreement: the status names the missing agreement', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            await playMovie(h, 900002);
            h.app.drive.allowOn();
            h.app.drive.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: 0 } });
            h.gate.set(false); await wait(30); await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'consent_required');
            assert.strictEqual(h.find('pl:status').props.text, h.app.t('player.consentRequired'));
        } finally { await h.stop(); }
    });
});

describe('no keyboard or settings changes while moving', () => {
    it('the keyboard does not open in motion and an open one closes without a change when the car starts', async () => {
        const h = await startHarness({});
        try {
            let done = 0;
            h.gate.set(false);
            assert.strictEqual(h.app.open('keyboard', { title: 'x', onDone: () => { done++; } }), null);
            assert.notStrictEqual(h.top().id, 'keyboard');
            h.gate.set(true);
            h.app.open('keyboard', { title: 'x', onDone: () => { done++; } }); await h.settle();
            assert.strictEqual(h.top().id, 'keyboard');
            h.top().osk.press('c:a');
            h.gate.set(false); await h.settle();
            assert.notStrictEqual(h.top().id, 'keyboard');
            assert.strictEqual(done, 0, 'onDone not called');
        } finally { await h.stop(); }
    });
    it('wizard in motion: note shown, fields do not open the keyboard, nothing is saved', async () => {
        const h = await startHarness({ profile: 'empty', parked: false });
        try {
            assert.strictEqual(h.top().id, 'wizard');
            assert.ok(h.find('wz:moving'), '«остановитесь» note');
            let sets = 0;
            const call = h.app.core.call.bind(h.app.core);
            h.app.core.call = function (name) { if (name === 'settings.set') sets++; return call.apply(null, arguments); };
            h.press('wz:lang:en'); await h.settle();
            assert.strictEqual(h.top().model.step, 'lang');
            h.top().go('parser'); await h.settle();
            h.press('wz:p:url'); await h.settle();
            assert.strictEqual(h.top().id, 'wizard');
            h.top().go('two'); await h.settle();
            h.top().model.pUrl = 'http://192.0.2.1:9117'; h.top().model.tsUrl = 'http://192.0.2.2:8090';
            h.press('wz:save'); await h.settle();
            assert.strictEqual(h.top().model.step, 'two');
            assert.strictEqual(sets, 0);
            h.gate.set(true); await h.settle();
            assert.ok(!h.find('wz:moving'), 'note gone when parked');
        } finally { await h.stop(); }
    });
    it('parser editor left open when the car starts: note, no keyboard, no save, no delete', async () => {
        const h = await startHarness({});
        try {
            const before = JSON.stringify(h.fake.settings.parsers);
            const item = h.app.settings.parsers[0];
            h.app.open('editParser', { item: item }); await h.settle();
            h.gate.set(false); await h.settle();
            assert.ok(h.find('ed:moving'));
            h.press('ed:url'); await h.settle();
            assert.strictEqual(h.top().id, 'edit:parser');
            h.press('ed:enabled'); h.press('ed:save'); await h.settle();
            h.press('ed:delete'); await h.settle();
            assert.strictEqual(h.top().id, 'edit:parser');
            assert.strictEqual(JSON.stringify(h.fake.settings.parsers), before);
        } finally { await h.stop(); }
    });
    it('the «Только звук» warning closes when the car starts and cannot be confirmed in motion', async () => {
        const h = await startHarness({});
        try {
            h.app.open('settings', { cat: 'player' }); await h.settle();
            h.top().setMode('audioOnly'); await h.settle();
            assert.ok(h.find('set:dlg:ok'));
            h.gate.set(false); await h.settle();
            assert.ok(!h.find('set:dlg:ok'), 'dialog closed');
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'pause');
            h.press('set:cat:cache'); await h.settle();
            const n = countCalls(h);
            h.press('set:cache:all'); await h.settle();
            assert.ok(!n['cache.clear'], 'cache clearing refused in motion');
        } finally { await h.stop(); }
    });
});

describe('load on the head unit', () => {
    it('covered Details and Home do not reload on every progress save; they reload once shown again', async () => {
        const h = await startHarness({});
        try {
            // the FIXTURE library is empty, so Home has no «Продолжить» row yet: add one to its model
            h.top().model.rows.push({ rowId: 'continue', source: 'library' });
            h.app.open('details', { tmdbType: 'tv', tmdbId: 950001 }); await h.settle();
            h.app.open('diag'); await h.settle();
            const n = countCalls(h);
            for (let i = 0; i < 5; i++) h.app.emit('library', { what: 'progress' });
            await h.settle();
            assert.ok(!n['catalog.details'] && !n['catalog.season'] && !n['library.continue.list'], JSON.stringify(n));
            h.host.back('test'); await h.settle();
            assert.strictEqual(n['catalog.details'], 1, 'Details reloads once when shown');
            assert.ok(!n['library.continue.list'], 'Home still covered');
            h.host.back('test'); await h.settle();
            assert.strictEqual(h.top().id, 'home');
            assert.strictEqual(n['library.continue.list'], 1, 'Home reloads «Продолжить» once when shown');
            h.app.emit('library', { what: 'progress' }); await h.settle();
            assert.strictEqual(n['library.continue.list'], 2, 'shown: reloads at once');
        } finally { await h.stop(); }
    });
    it('Browse and Search grids stop at MAX_GRID_PAGES with a note instead of «Показать ещё»', async () => {
        const h = await startHarness({});
        try {
            h.app.openSection('movies'); await h.settle();
            const b = h.top();
            assert.ok(h.find('browse:more'));
            b.model.page = kit.MAX_GRID_PAGES; b.model.totalPages = 500; h.host.refresh(b); await h.settle();
            assert.ok(!h.find('browse:more'));
            assert.ok(h.find('browse:limit'));
        } finally { await h.stop(); }
    });
    it('Home: answers from an older load (old language) do not overwrite the new rows', async () => {
        const h = await startHarness({});
        try {
            const home = h.top();
            const call = h.app.core.call.bind(h.app.core);
            const held = [];
            let hold = true;
            h.app.core.call = function (name, args) {
                if (name === 'catalog.row' && hold) return new Promise(res => held.push(() => res({ items: [{ tmdbType: 'movie', tmdbId: 1, title: 'OLD FIXTURE' }], page: 1, totalPages: 1 })));
                return call.apply(null, arguments);
            };
            home.load();                                   // the old load: its row answers are held
            for (let i = 0; i < 20 && !held.length; i++) await wait(5);
            assert.ok(held.length > 0);
            hold = false;
            await home.load();                             // the new load answers first
            held.forEach(f => f()); await h.settle();      // then the old answers arrive
            Object.keys(home.model.rowState).forEach(k => {
                assert.ok(!home.model.rowState[k].items.some(c => c.title === 'OLD FIXTURE'), 'row ' + k + ' overwritten by a stale answer');
            });
        } finally { await h.stop(); }
    });
});

describe('a broken platform fails closed', () => {
    it('createDriveLock and gate.onChange throwing: the UI starts, treated as moving, no video', () => {
        const warns = [];
        const platform = {
            startParkGate() { return { isParked: () => true, onChange() { throw new Error('FAKE broken gate'); } }; },
            createDriveLock() { throw new Error('FAKE broken lock'); }
        };
        const ds = createDriveState({ platform: platform, allowed: true, log: { info() {}, warn: m => warns.push(m) } });
        assert.strictEqual(ds.moving(), true);
        assert.strictEqual(ds.decision().video, false);
        ds.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: SM.CONSENT_VERSION } });
        assert.strictEqual(ds.decision().video, false);
        assert.ok(warns.some(w => /broken lock/.test(w)) && warns.some(w => /broken gate/.test(w)));
    });
});

describe('ADR-0020 rev 4: Search, keyboard and Settings in motion only for passengers (mode 3 armed)', () => {
    const toastText = h => (h.host._toast ? h.host._toast.text : null);

    it('mode 3 armed, moving: Search, its keyboard, Settings, a settings change and an editor keyboard all work', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            await armMode3(h);
            h.app.openSection('home'); await h.settle();
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'passenger_video');
            assert.strictEqual(h.app.drive.restricted(), false);
            assert.notStrictEqual(h.find('rail:search:label').props.color, h.host.theme.colors.textDisabled, 'rail not shown locked');
            h.press('rail:search'); await h.settle();
            assert.strictEqual(h.top().id, 'search');
            h.press('search:field'); await h.settle();
            assert.strictEqual(h.top().id, 'keyboard', 'search keyboard opens for passengers');
            const kb = h.top();
            kb.osk.value = 'fixture';
            kb.press({ id: 'done', kind: 'done' });
            await h.settle();
            assert.strictEqual(h.top().id, 'search');
            assert.strictEqual(h.top().model.query, 'fixture', 'query taken from the keyboard');
            h.press('rail:settings'); await h.settle();
            assert.strictEqual(h.top().id, 'settings');
            h.press('set:cat:player'); await h.settle();
            const before = h.fake.settings['player.resume'];
            h.press('set:pl:resume'); await h.settle();
            assert.strictEqual(h.fake.settings['player.resume'], !before, 'a settings change in motion (passengers)');
            h.press('set:cat:parsers'); await h.settle();
            h.press('set:p0:edit'); await h.settle();
            assert.strictEqual(h.top().id, 'edit:parser');
            assert.ok(!h.find('ed:moving'), 'no «changes unavailable» note');
            h.press('ed:url'); await h.settle();
            assert.strictEqual(h.top().id, 'keyboard', 'editor keyboard opens');
            // the car stops being "passenger mode" (switched off): the open keyboard closes at once
            h.app.drive.disarm(); await h.settle();
            assert.notStrictEqual(h.top().id, 'keyboard', 'keyboard closed when the lock went');
            assert.strictEqual(h.app.drive.restricted(), true);
        } finally { await h.stop(); }
    });
    it('moving in «Пауза», «Только звук» and mode 3 not armed: Search, keyboard and Settings blocked with a toast', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const blocked = label => {
                h.app.openSection('home');
                h.host._toast = null;
                h.press('rail:search');
                assert.notStrictEqual(h.top().id, 'search', label + ': search opened');
                assert.strictEqual(toastText(h), h.app.t('toast.moving'), label + ': search toast');
                h.host._toast = null;
                h.press('rail:settings');
                assert.notStrictEqual(h.top().id, 'settings', label + ': settings opened');
                assert.strictEqual(toastText(h), h.app.t('toast.moving'), label + ': settings toast');
                h.host._toast = null;
                assert.strictEqual(h.app.open('keyboard', { title: 'x', onDone() {} }), null, label + ': keyboard opened');
                assert.strictEqual(toastText(h), h.app.t('common.movingBlocked'), label + ': keyboard toast');
                assert.strictEqual(h.app.drive.restricted(), true, label);
            };
            h.gate.set(false); await h.settle();
            blocked('pause');
            h.app.drive.update({ 'playback.drivingMode': 'audioOnly' }); await h.settle();
            blocked('audioOnly');
            // mode 3 with a valid agreement but chosen while moving: not armed until the next stop
            h.app.drive.allowOn();
            h.app.drive.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.vimArmed': false });
            await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'not_armed');
            blocked('mode 3 not armed');
            // mode 3 with an old agreement version: also blocked
            h.app.drive.update({ 'playback.vimConsent': { version: SM.CONSENT_VERSION - 1 } }); await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'consent_required');
            blocked('mode 3 old agreement');
        } finally { await h.stop(); }
    });
    it('Settings open in motion (mode 3 armed): arming another mode, the agreement and «Только звук» stay parked-only', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            await armMode3(h);
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.top().id, 'settings');
            h.host._toast = null;
            h.press('set:drive:audioOnly'); await h.settle();
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'videoForPassengers');
            assert.ok(!h.find('set:dlg'), 'no audio-only dialog in motion');
            assert.strictEqual(toastText(h), h.app.t('settings.drive.parkedOnly'));
            assert.ok(h.find('set:drive:parked'), '«только на стоянке» note');
            // off still works at once; after it Settings are locked like in «Пауза»
            h.press('set:drive:pause'); await h.settle();
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'pause');
            assert.strictEqual(h.app.drive.restricted(), true);
            h.press('set:drive:videoForPassengers'); await h.settle();
            assert.strictEqual(h.top().id, 'settings', 'no agreement page in motion');
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'pause', 'mode 3 not switched on in motion');
            const before = h.fake.settings['player.resume'];
            h.press('set:pl:resume'); await h.settle();
            assert.strictEqual(h.fake.settings['player.resume'], before, 'locked again after the off');
        } finally { await h.stop(); }
    });
    it('the first-run wizard stays blocked in motion even with mode 3 armed', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({ profile: 'empty' });
        try {
            assert.strictEqual(h.top().id, 'wizard');
            assert.ok(await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' }));
            await h.settle();
            assert.strictEqual(h.app.drive.lockState().armed, true, 'armed while parked');
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.app.drive.decision().reason, 'passenger_video');
            assert.strictEqual(h.top().id, 'wizard');
            assert.ok(h.find('wz:moving'), '«остановитесь» note');
            h.top().go('parser'); await h.settle();
            h.host._toast = null;
            h.press('wz:p:url'); await h.settle();
            assert.strictEqual(h.top().id, 'wizard', 'the wizard keyboard is parked-only');
            assert.strictEqual(toastText(h), h.app.t('common.movingBlocked'));
            // a wizard keyboard already open when the car starts closes, also in mode 3
            h.gate.set(true); await h.settle();
            h.press('wz:p:url'); await h.settle();
            assert.strictEqual(h.top().id, 'keyboard');
            h.gate.set(false); await h.settle();
            assert.strictEqual(h.top().id, 'wizard', 'closed in motion');
        } finally { await h.stop(); }
    });
});

describe('ADR-0020 rev 4: agreement version bump', () => {
    it('Core: a stored agreement of the previous version is not valid; mode 3 falls back to «Пауза», arming off', () => {
        const tmp = require('../../../test/lib/tmp');
        const dir = tmp.mkdtemp('cd-consent-');
        try {
            assert.ok(SM.CONSENT_VERSION >= 2, 'rev 4 bumped the agreement version');
            fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ schema: 2, values: {
                'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: SM.CONSENT_VERSION - 1, acceptedAt: 1 }, 'playback.vimArmed': true } }), { mode: 0o600 });
            const s = new Settings({ dir: dir, clock: () => 42 });
            s.load();
            assert.strictEqual(s.value('playback.drivingMode'), 'pause');
            assert.strictEqual(s.value('playback.vimArmed'), false);
            // the UI's lock agrees: the old agreement does not arm, and mode 3 cannot be set without a new one
            const ds = createDriveState({ allowed: true, gate: { isParked: () => true, onChange: () => () => {} }, log: { info() {}, warn() {} } });
            ds.update({ 'playback.drivingMode': 'videoForPassengers', 'playback.vimConsent': { version: SM.CONSENT_VERSION - 1 }, 'playback.vimArmed': true });
            assert.strictEqual(ds.lockState().consentOk, false);
            assert.strictEqual(ds.lockState().armed, false);
            assert.throws(() => s.set({ 'playback.drivingMode': 'videoForPassengers' }), /consent required/);
        } finally { tmp.rmrf(dir); }
    });
    it('UI: with an old agreement «Видео в движении» asks for the new agreement again (parked only)', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            h.app.drive.update({ 'playback.vimConsent': { version: SM.CONSENT_VERSION - 1 } });
            h.app.open('settings', { cat: 'player' }); await h.settle();
            h.gate.set(false); await h.settle();
            h.top().setMode('videoForPassengers'); await h.settle();
            assert.strictEqual(h.top().id, 'settings', 'not in motion');
            h.gate.set(true); await h.settle();
            h.top().setMode('videoForPassengers'); await h.settle();
            assert.strictEqual(h.top().id, 'consent', 'the agreement is asked again');
            assert.ok(h.find('consent:p4') && h.find('consent:p4').props.text === h.app.t('consent.p5'), 'passengers-only point shown');
            const pg = h.find('consent:page'); pg.state.scroll = pg.state.max; h.clk.advance(1);
            h.top().accept(); await h.settle();
            assert.strictEqual(h.fake.settings['playback.vimConsent'].version, SM.CONSENT_VERSION);
        } finally { await h.stop(); }
    });
});
