// SPDX-License-Identifier: MIT
'use strict';
// End-to-end UI flows on the FAKE Core + FAKE player (loopback sockets): focus never acts, playback with
// the park gate and the three driving modes (ADR-0020), progress saving, the keyed-link consent and the
// file picker, the settings editors (secrets kept), the consent page rules. Desk only: nothing here says
// anything about the car.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');

const wait = ms => new Promise(r => setTimeout(r, ms));
const videoOps = h => h.lines().filter(l => /^VIDEO /.test(l));

/** Opens a movie's sources, waits for the search, plays the given source (or the best one). */
async function playMovie(h, tmdbId, pick) {
    h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: tmdbId }, title: 'FIXTURE movie', autoplay: !pick, resume: false });
    await h.settle(); await wait(30); await h.settle();
    if (pick) { const s = pick(Array.from(h.top().model.byId.values())); h.top().play(s); await h.settle(); }
    for (let i = 0; i < 20 && h.top().id !== 'player'; i++) { await wait(20); await h.settle(); }
    // Playing and the player's 'video' event (its MGVF path) arrive in either order: wait for both
    for (let i = 0; i < 40 && h.top().id === 'player' && (h.top().model.state !== 'Playing' || !h.top().model.videoPath); i++) { await wait(20); await h.settle(); }
}

describe('focus and navigation', () => {
    it('turning and tilting the knob over every focusable never runs an action', async () => {
        const h = await startHarness();
        try {
            let core = 0;
            const call = h.app.core.call.bind(h.app.core);
            h.app.core.call = function (name) { if (!/^(catalog|image|library\.(continue|bookmark\.list|history\.list))/.test(name)) core++; return call.apply(null, arguments); };
            for (let i = 0; i < 40; i++) h.host.input({ rotate: 1 });
            ['down', 'down', 'right', 'right', 'up', 'left', 'left', 'down'].forEach(d => h.host.input({ tilt: d }));
            h.clk.advance(50);
            assert.strictEqual(h.host.nav.depth, 1, 'no screen opened by focus');
            assert.strictEqual(core, 0, 'no Core action by focus');
        } finally { await h.stop(); }
    });
    it('while moving, Search and Settings do not open (toast instead)', async () => {
        const h = await startHarness({ parked: false });
        try {
            h.press('rail:search');
            assert.strictEqual(h.host.nav.depth, 1);
            assert.strictEqual(h.find('toast').props.visible, true);
            h.press('rail:settings');
            assert.strictEqual(h.host.nav.depth, 1);
            h.press('rail:movies');
            assert.strictEqual(h.host.nav.depth, 2, 'browsing stays available');
        } finally { await h.stop(); }
    });
    it('the keyboard types into Search and «Готово» runs the query', async () => {
        const h = await startHarness();
        try {
            h.app.openSection('search'); await h.settle();
            h.press('search:field');
            const kb = h.top();
            assert.strictEqual(kb.id, 'keyboard');
            ['c:с', 'c:е', 'c:в'].forEach(id => kb.press({ id: id, kind: 'char' }));
            assert.strictEqual(h.find('kbd:value').props.text, 'сев');
            kb.press({ id: 'done', kind: 'done' });
            await h.settle();
            assert.strictEqual(h.top().id, 'search');
            assert.strictEqual(h.top().model.query, 'сев');
            assert.deepStrictEqual(h.app.searchHistory, ['сев']);
            assert.strictEqual(h.host.focus.currentKey, 'search:c0', 'the knob goes on with the first result');
        } finally { await h.stop(); }
    });
});

describe('playback and the park gate (ADR-0020)', () => {
    it('parked: op 19 drawn and VIDEO sent; moving in mode «Пауза»: op 19 gone in the next frame, paused, message; parked again: picture back, still paused', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            await playMovie(h, 900002);
            const p = h.top();
            assert.strictEqual(p.id, 'player');
            assert.strictEqual(p.model.state, 'Playing');
            assert.deepStrictEqual(videoOps(h).length, 1);
            assert.ok(h.link.sent.some(m => m.type === 'video' && m.path === '/dev/shm/mgu-video-cinedrive'));
            const lines = h.lines(), vi = lines.findIndex(l => /^VIDEO /.test(l));
            assert.ok(lines.slice(vi + 1).some(l => /^GLYPHS/.test(l)), 'OSD drawn after op 19 (on top of the picture)');
            h.gate.set(false);
            assert.strictEqual(h.find('pl:video').props.active, false, 'Video node off synchronously');
            assert.strictEqual(videoOps(h).length, 0, 'no op 19 in the next frame');
            await wait(50); await h.settle();
            assert.strictEqual(p.model.state, 'Paused');
            assert.strictEqual(h.find('pl:status').props.text, 'Пауза: автомобиль в движении');
            h.gate.set(true); await h.settle();
            assert.strictEqual(videoOps(h).length, 1);
            assert.strictEqual(p.model.state, 'Paused', 'one press of «Пуск» resumes');
            h.press('pl:toggle'); await wait(50); await h.settle();
            assert.strictEqual(p.model.state, 'Playing');
        } finally { await h.stop(); }
    });
    it('mode «Только звук»: moving hides the picture (podcast view) and the sound plays on', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            h.fake.settings['playback.drivingMode'] = 'audioOnly';
            h.app.drive.update({ 'playback.drivingMode': 'audioOnly' });
            await playMovie(h, 900002);
            h.gate.set(false); await wait(50); await h.settle();
            assert.strictEqual(videoOps(h).length, 0);
            assert.ok(h.find('pl:podcast'), 'podcast view');
            assert.strictEqual(h.top().model.state, 'Playing');
            assert.strictEqual(h.find('pl:status').props.text, 'Только звук: автомобиль в движении');
        } finally { await h.stop(); }
    });
    it('mode 3 after consent, armed while parked: the picture stays in motion; switched off while moving: gone at once', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            h.app.openSection('settings'); await h.settle();
            h.press('set:cat:player');
            h.top().setMode('videoForPassengers');
            const consent = h.top();
            assert.strictEqual(consent.id, 'consent');
            consent.accept();
            assert.strictEqual(h.top().id, 'consent', 'not before the end of the text');
            const pg = h.find('consent:page'); pg.state.scroll = pg.state.max; h.clk.advance(1);
            consent.accept(); await h.settle();
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'videoForPassengers');
            assert.strictEqual(h.fake.settings['playback.vimConsent'].version, require('../settings_model').CONSENT_VERSION);
            assert.strictEqual(h.fake.settings['playback.vimArmed'], true, 'armed at once: parked');
            h.app.openSection('home'); await h.settle();
            await playMovie(h, 900002);
            h.gate.set(false); await wait(30); await h.settle();
            assert.strictEqual(videoOps(h).length, 1, 'passengers keep the picture');
            assert.strictEqual(h.top().model.state, 'Playing');
            h.app.drive.update({ 'playback.drivingMode': 'pause' });
            assert.strictEqual(videoOps(h).length, 0, 'off works at once, even while moving');
        } finally { await h.stop(); }
    });
    it('the consent page opens only while parked and closes when the car moves', async () => {
        const h = await startHarness({ parked: false });
        try {
            h.app.open('settings', { cat: 'player' }); await h.settle();
            h.top().setMode('videoForPassengers');
            assert.strictEqual(h.top().id, 'settings');
            h.gate.set(true);
            h.top().setMode('videoForPassengers');
            assert.strictEqual(h.top().id, 'consent');
            h.gate.set(false);
            assert.strictEqual(h.top().id, 'settings');
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'pause');
        } finally { await h.stop(); }
    });
    it('progress is saved when leaving the player and shows as «Продолжить» in details', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            await playMovie(h, 900003);
            assert.strictEqual(h.top().id, 'player', 'autoplay picked an "ok" source');
            await wait(150); await h.settle();
            h.top().model.posMs = 125000;
            h.host.back('test'); await h.settle();
            const r = await h.core.call('library.progress.get', { item: { tmdbType: 'movie', tmdbId: 900003 } });
            assert.strictEqual(r.found, true);
            assert.strictEqual(r.posMs, 125000);
            h.app.open('details', { tmdbType: 'movie', tmdbId: 900003 }); await h.settle();
            assert.ok(h.find('det:continue'), '«Продолжить» button');
            assert.ok(/2:05/.test(h.find('det:continue:label').props.text));
        } finally { await h.stop(); }
    });
    it('«Выбрать вручную» while Смотреть searches turns autoplay off; a manual pick still plays', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900003 }, title: 'FIXTURE movie', autoplay: true, resume: false });
            assert.strictEqual(h.top().id, 'sources');
            h.top().manual();
            await h.settle(); await wait(60); await h.settle();
            for (let i = 0; i < 20 && h.top().model.status !== 'done'; i++) { await wait(20); await h.settle(); }
            assert.strictEqual(h.top().model.status, 'done');
            await wait(60); await h.settle();
            assert.strictEqual(h.top().id, 'sources', 'nothing started by itself');
            assert.ok(!h.find('src:manual'), 'the button is gone once autoplay is off');
            assert.ok(h.top().model.byId.size > 0, 'sources listed');
            const all = Array.from(h.top().model.byId.values());
            h.top().play(all.filter(s => s.verdict.level === 'ok' && !(s.verdict.reasons || []).some(r => r.code === 'keyed_link'))[0] || all[0]); await h.settle();
            for (let i = 0; i < 40 && h.top().id === 'sources'; i++) { await wait(20); await h.settle(); }
            assert.ok(h.top().id === 'player' || h.top().id === 'files', 'manual pick opens: ' + h.top().id);
        } finally { await h.stop(); }
    });
    it('a failed prepare keeps its error visible: the toast survives the redraw that closes the dialog, and a note stays', async function () {
        const h = await startHarness();
        try {
            const call = h.app.call.bind(h.app);
            h.app.call = function (name, a, o) {
                if (name === 'playback.prepare') return new Promise((_, rej) => setTimeout(() => { const e = new Error('down'); e.code = 'player_down'; rej(e); }, 30));
                return call(name, a, o);
            };
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900003 }, title: 'FIXTURE movie', autoplay: false });
            for (let i = 0; i < 20 && !h.top().model.byId.size; i++) { await wait(20); await h.settle(); }
            h.top().play(Array.from(h.top().model.byId.values())[0]); await h.settle();
            assert.ok(h.find('src:prep'), 'dialog while preparing');
            await wait(100); await h.settle(); await wait(40); await h.settle();
            assert.ok(!h.find('src:prep'), 'dialog closed');
            const toastNode = h.host.scene.find('toast');
            assert.ok(toastNode && toastNode.props.visible, 'toast visible after the redraw (0.1.2 lost it)');
            // player_down is a fault of CINEDRIVE itself (an UNKNOWN error, the error rule): its code is named
            assert.ok(/player_down/.test(h.host.scene.find('toast:label').props.text), h.host.scene.find('toast:label').props.text);
            assert.ok(/Не удалось запустить/.test(h.find('src:status').props.text), h.find('src:status').props.text);
        } finally { await h.stop(); }
    });
    it('Смотреть shows «Выбрать вручную» while the search runs', async function () {
        const h = await startHarness();
        try {
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900003 }, title: 'FIXTURE movie', autoplay: true, resume: false });
            h.host.refresh(h.top());
            assert.ok(h.find('src:manual'), '«Выбрать вручную» during the search');
            assert.ok(/сам/.test(h.find('src:status').props.text), h.find('src:status').props.text);
        } finally { await h.stop(); }
    });
    it('Смотреть and Продолжить in details open the list of sources and start nothing by themselves', async function () {
        const h = await startHarness({ player: true });
        try {
            for (const resume of [false, true]) {
                h.app.open('details', { tmdbType: 'movie', tmdbId: 900003 }); await h.settle(); await wait(30); await h.settle();
                h.top().watch(resume); await h.settle();
                assert.strictEqual(h.top().id, 'sources');
                assert.ok(!h.find('src:manual'), 'no automatic start to turn off');
                for (let i = 0; i < 30 && h.top().model.status !== 'done'; i++) { await wait(20); await h.settle(); }
                await wait(80); await h.settle();
                assert.strictEqual(h.top().id, 'sources');
                assert.ok(h.top().model.byId.size > 0 && !h.top().model.prep);
                while (h.host.nav.depth > 1) h.host.nav.pop();
            }
        } finally { await h.stop(); }
    });
    it('a keyed tracker link asks for consent once; a two-part release shows the file picker', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            await playMovie(h, 900002, list => list.filter(s => s.verdict.reasons.some(r => r.code === 'keyed_link'))[0]);
            assert.strictEqual(h.top().id, 'sources');
            assert.ok(h.find('src:consent'), 'consent dialog');
            h.press('src:consent:allow'); await h.settle();
            for (let i = 0; i < 20 && h.top().id !== 'player' && h.top().id !== 'files'; i++) { await wait(20); await h.settle(); }
            assert.ok(h.top().id === 'player' || h.top().id === 'files', h.top().id);
            while (h.host.nav.depth > 1) h.host.nav.pop();
            await playMovie(h, 900002, list => list.filter(s => /BDRip/i.test(s.title))[0]);
            assert.strictEqual(h.top().id, 'files');
            const first = h.host.focus.focusables().filter(n => /^files:f/.test(n.key))[0];
            h.press(first.key); await h.settle();
            for (let i = 0; i < 20 && h.top().id !== 'player'; i++) { await wait(20); await h.settle(); }
            assert.strictEqual(h.top().id, 'player');
        } finally { await h.stop(); }
    });
});

describe('settings', () => {
    it('adds a parser in the editor; editing it later without retyping the key keeps the key', async () => {
        const h = await startHarness();
        try {
            h.app.open('settings', { cat: 'parsers' }); await h.settle();
            const before = h.fake.settings.parsers.length;
            h.press('set:parsers:add');
            const ed = h.top();
            ed.model.type = 'prowlarr'; ed.model.url = 'http://prowlarr.fake.invalid:9696'; ed.setSecret('FIXTURE-fake-key-2');
            ed.save(); await h.settle();
            const ps = h.fake.settings.parsers;
            assert.strictEqual(ps.length, before + 1);
            const added = ps[ps.length - 1];
            assert.strictEqual(added.apiKey, 'FIXTURE-fake-key-2');
            const read = h.app.settings.parsers.filter(p => p.entryId === added.entryId)[0];
            assert.strictEqual(read.apiKeySet, true);
            assert.strictEqual(read.apiKey, undefined, 'the UI never sees the key');
            h.app.open('editParser', { item: read });
            h.top().model.name = 'renamed'; h.top().save(); await h.settle();
            const again = h.fake.settings.parsers.filter(p => p.entryId === added.entryId)[0];
            assert.strictEqual(again.name, 'renamed');
            assert.strictEqual(again.apiKey, 'FIXTURE-fake-key-2', 'kept');
        } finally { await h.stop(); }
    });
    it('a URL with a login in it is refused before it reaches Core', async () => {
        const h = await startHarness();
        try {
            h.app.open('editTs', { item: null });
            h.top().model.url = 'http://user:pw@ts.fake.invalid';
            h.top().save(); await h.settle();
            assert.strictEqual(h.top().id, 'edit:ts');
            assert.ok(/http:\/\/ или https:\/\//.test(h.find('toast:label').props.text));
        } finally { await h.stop(); }
    });
    it('«Проверить» shows the saved entry\'s test result', async () => {
        const h = await startHarness();
        try {
            h.app.open('settings', { cat: 'torrserver' }); await h.settle();
            h.press('set:testbtn:torrserver:fake-ts'); await h.settle();
            assert.ok(/^Работает/.test(h.find('set:testres:torrserver:fake-ts').props.text));
        } finally { await h.stop(); }
    });
});
