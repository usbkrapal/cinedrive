// SPDX-License-Identifier: MIT
'use strict';
// Waiting is never silent (0.1.3, the car's «Открытие…» → «Сервер ответил ошибкой» report): the prepare
// dialog shows the stage and its seconds, the 'opening' watchdog cancels after OPEN_WATCHDOG_MS with a note, a hand-off
// that cannot open the next screen leaves a note instead of a frozen dialog, and the player status names
// the stage and its seconds with the «TorrServer не отдаёт данные» notice after 45 s. FAKE Core, FAKE
// player client, FAKE clock; desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const { OPEN_WATCHDOG_MS } = require('../screen_sources');
const { STALL_MS } = require('../screen_player');

const wait = ms => new Promise(r => setTimeout(r, ms));

/** The sources screen with one FIXTURE source and playback.prepare replaced by a deferred reply. */
async function deferredPrepare(h) {
    h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: false, resume: false });
    for (let i = 0; i < 20 && !h.top().model.byId.size; i++) { await wait(20); await h.settle(); }
    const scr = h.top();
    assert.strictEqual(scr.id, 'sources');
    const src = Array.from(scr.model.byId.values())[0];
    assert.ok(src, 'a FIXTURE source is listed');
    const d = {};
    const call = h.app.call;
    h.app.call = (name, args, o) => {
        if (name !== 'playback.prepare') return call(name, args, o);
        d.signal = o && o.signal;
        return new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
    };
    scr.play(src);
    await h.settle();
    assert.ok(d.resolve && scr.model.prep, 'prepare running');
    d.ready = { status: 'ready', session: 'a'.repeat(32), expiresInMs: 60000, startMs: 0, file: { fileIndex: 1, name: 'FIXTURE.mkv', size: 1, isVideo: true } };
    d.progress = ev => h.app.core.emit('playback.progress', Object.assign({ sourceId: src.sourceId }, ev));
    return { scr: scr, src: src, d: d };
}
const prepText = h => h.find('src:prep:text').props.text;

describe('prepare dialog: stage and seconds, the session.open watchdog', () => {
    it('the seconds tick once a second per stage; percent and peers keep their place', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await deferredPrepare(h);
            const at = t.scr.model.prep.stageAt;
            h.clk.advance(4000 - (h.clk.now() - at)); h.clk.advance(1);
            assert.strictEqual(prepText(h), 'Добавление в TorrServer… 4 с');
            t.d.progress({ stage: 'preloading', percent: 10, peers: 457 });
            h.clk.advance(12000); h.clk.advance(1);
            assert.strictEqual(prepText(h), 'Предзагрузка… 10% · пиры: 457 · 12 с');
            t.d.progress({ stage: 'opening' });
            h.clk.advance(4000); h.clk.advance(1);
            assert.strictEqual(prepText(h), 'Открытие… 4 с');
            assert.ok(!t.d.signal.aborted, 'not canceled before the watchdog');
        } finally { await h.stop(); }
    });
    it("'opening' without a reply for OPEN_WATCHDOG_MS: canceled, note «Плеер не ответил (session.open)», a late reply opens nothing", async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await deferredPrepare(h);
            t.d.progress({ stage: 'preloading', percent: 50 });
            h.clk.advance(30000);                      // a long preload is not the watchdog's business
            assert.ok(t.scr.model.prep && !t.d.signal.aborted);
            t.d.progress({ stage: 'opening' });
            h.clk.advance(OPEN_WATCHDOG_MS - 1500);
            assert.ok(t.scr.model.prep, 'still waiting at ' + (OPEN_WATCHDOG_MS - 1500) + ' ms');
            h.clk.advance(1500);
            assert.strictEqual(t.scr.model.prep, null, 'dialog closed by the watchdog');
            assert.ok(t.d.signal.aborted, 'the request was canceled');
            await h.settle();
            assert.ok(!h.find('src:prep'));
            assert.ok(/Плеер не ответил \(session\.open\)/.test(h.find('src:status').props.text), h.find('src:status').props.text);
            assert.strictEqual(t.scr.model.failure.code, 'sources.playFailed:player_timeout');
            t.d.resolve(t.d.ready); await h.settle();
            assert.strictEqual(h.top().id, 'sources', 'no player after the watchdog');
        } finally { await h.stop(); }
    });
});

describe('hand-off after prepare can never freeze', () => {
    it('the player screen cannot be created: the dialog closes, note + toast ui_build, sources stay on top', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await deferredPrepare(h);
            const depth = h.host.nav.depth;
            h.app.screens.player = () => { throw new Error('FIXTURE build failure'); };
            t.d.resolve(t.d.ready); await h.settle();
            assert.strictEqual(h.top().id, 'sources');
            assert.strictEqual(h.host.nav.depth, depth);
            assert.strictEqual(t.scr.model.prep, null);
            assert.ok(!h.find('src:prep'), 'no dialog left');
            assert.ok(/Неизвестная ошибка: ui_build/.test(h.find('src:status').props.text), h.find('src:status').props.text);
            assert.ok(/Неизвестная ошибка: ui_build/.test(h.host.scene.find('toast:label').props.text));
            assert.strictEqual(t.scr.model.failure.code, 'sources.playFailed:ui_build');
        } finally { await h.stop(); }
    });
    it('a player screen whose mount throws: the push is undone and the sources screen is shown again', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await deferredPrepare(h);
            const depth = h.host.nav.depth, popped = [];
            h.app.screens.player = () => ({ id: 'player', build() { throw new Error('FIXTURE build'); }, onPop: () => popped.push('player') });
            h.host._errorFrame = () => { throw new Error('FIXTURE no error frame'); };      // nothing can be drawn
            t.d.resolve(t.d.ready); await h.settle();
            assert.strictEqual(h.top().id, 'sources');
            assert.strictEqual(h.host.nav.depth, depth);
            assert.deepStrictEqual(popped, ['player'], 'the half-pushed screen got onPop');
            assert.ok(h.find('src:sort'), 'the sources tree is mounted again');
            assert.ok(/Неизвестная ошибка: ui_build/.test(h.find('src:status').props.text));
        } finally { await h.stop(); }
    });
    it('a player screen whose build throws (no buildError): the host error frame with «Назад»', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await deferredPrepare(h);
            h.app.screens.player = () => ({ id: 'player', build() { throw new Error('FIXTURE boom'); } });
            t.d.resolve(t.d.ready); await h.settle();
            assert.strictEqual(h.top().id, 'player');
            assert.strictEqual(h.find('ui:err:player:text').props.text, 'Неизвестная ошибка: экран не открылся (ui_build)', 'no raw exception text');
            assert.ok(h.find('ui:err:player:report'), 'an UNKNOWN error: «Сообщить разработчику» beside «Назад»');
            h.press('ui:err:player:back'); await h.settle();
            assert.strictEqual(h.top().id, 'sources');
        } finally { await h.stop(); }
    });
});

/** A FAKE player client: records commands, the test emits the player's events. */
function fakeClient() {
    const c = new EventEmitter();
    c.cmds = [];
    ['video', 'stop', 'pause', 'play', 'seek'].forEach(n => { c[n] = a => { c.cmds.push(n); return Promise.resolve({}); }; });
    c.open = a => { c.cmds.push('open'); c.openArgs = a; return Promise.resolve({}); };
    return c;
}
async function playerWithFakeClient(h) {
    const c = fakeClient();
    h.app.player.ensure = () => Promise.resolve(c);
    h.app.open('player', { session: 'b'.repeat(32), startMs: 0, title: 'FIXTURE movie', item: { tmdbType: 'movie', tmdbId: 900002 } });
    await h.settle();
    const p = h.top();
    assert.strictEqual(p.id, 'player');
    assert.strictEqual(p.model.phase, 'open');
    return { c: c, p: p };
}
const status = h => h.find('pl:status').props.text;
const secsSinceOpen = (h, p) => Math.floor((h.clk.now() - p.model.openAt) / 1000);

describe('player status: stage, seconds, the stall notice', () => {
    it('without progress events (older player): «Подключение к TorrServer… N с» from the states, ticking', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await playerWithFakeClient(h);
            t.c.emit('state', { state: 'Connecting' }); await h.settle();
            h.clk.advance(25000);
            assert.strictEqual(status(h), 'Подключение к TorrServer… ' + secsSinceOpen(h, t.p) + ' с');
            t.c.emit('state', { state: 'Buffering' }); await h.settle();
            h.clk.advance(3000);
            assert.ok(/^Буферизация… [3-4] с$/.test(status(h)), status(h));
            t.c.emit('state', { state: 'Playing' }); await h.settle();
            assert.strictEqual(status(h), ' ', 'nothing while playing');
            assert.ok(!h.find('pl:retry'));
        } finally { await h.stop(); }
    });
    it('progress events: reconnecting with its attempt, buffering with its percent', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await playerWithFakeClient(h);
            t.c.emit('state', { state: 'Playing' }); await h.settle();
            t.c.emit('state', { state: 'Reconnecting' }); h.clk.advance(4000);          // the seconds count from where the film stopped
            t.c.emit('progress', { stage: 'reconnecting', attempt: 3, waitedMs: 4000, bytes: 0 }); await h.settle();
            assert.ok(/^Переподключение \(попытка 3\)… 4 с$/.test(status(h)), status(h));
            t.c.emit('state', { state: 'Buffering' });
            t.c.emit('progress', { stage: 'buffering', attempt: 1, waitedMs: 0, bytes: 1000, percent: 40 }); await h.settle();
            assert.ok(/^Буферизация 40% · 4 с$/.test(status(h)), 'one wait, no new count: ' + status(h));
            t.c.emit('state', { state: 'Playing' }); await h.settle();
            t.c.emit('progress', { stage: 'buffering', attempt: 1, waitedMs: 0, bytes: 1000, percent: 90 }); await h.settle();
            assert.strictEqual(status(h), ' ', 'a late progress after Playing is ignored');
        } finally { await h.stop(); }
    });
    it('45 s without media: «TorrServer не отдаёт данные N с» with Повторить / Назад, not canceled; same line in the podcast view', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await playerWithFakeClient(h);
            t.c.emit('state', { state: 'Connecting' }); await h.settle();
            h.clk.advance(STALL_MS - (h.clk.now() - t.p.model.openAt) - 2000);
            assert.ok(!h.find('pl:retry'), 'no notice before ' + STALL_MS + ' ms');
            t.c.emit('state', { state: 'Buffering' }); await h.settle();
            h.clk.advance(3000); await h.settle();
            assert.strictEqual(status(h), 'TorrServer не отдаёт данные ' + secsSinceOpen(h, t.p) + ' с');
            assert.ok(h.find('pl:retry') && h.find('pl:back'), 'Повторить and Назад');
            assert.ok(t.c.cmds.indexOf('stop') < 0, 'the session is not canceled');
            assert.strictEqual(h.top().id, 'player');
            h.clk.advance(2000);
            assert.strictEqual(status(h), 'TorrServer не отдаёт данные ' + secsSinceOpen(h, t.p) + ' с', 'the seconds keep ticking');
            h.gate.set(false); await h.settle();                 // «Пауза» while moving: the podcast view
            assert.ok(h.find('pl:podcast'));
            assert.ok(/^TorrServer не отдаёт данные \d+ с$/.test(h.find('pl:podcast:status').props.text), h.find('pl:podcast:status').props.text);
            h.gate.set(true); await h.settle();
            t.c.emit('state', { state: 'Playing' }); await h.settle();
            assert.ok(!h.find('pl:retry'), 'media arrived: the notice is gone');
        } finally { await h.stop(); }
    });
});
