// SPDX-License-Identifier: MIT
'use strict';
// cinedrive_app.js glue on FAKE kit objects: the kit Display is switched off the renderer, RHMI visibility
// drives the surface, back / HMI buttons, exit at the root, FrontCCU only without the controller gate,
// the twin-press filter. Core is the FAKE Core (dev/fake_core.js) on a loopback socket; and without any
// Core the app stays up and shows the "service unavailable" screen.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const app = require('../cinedrive_app');
const { FakeLink, fakeClock } = require('../../../packages/ui/test/fake_link');
const { startHarness, fakeKitCtx, fakeGate } = require('./harness');

const ccu = (k, pb, df) => ({ frontRotaryEncoderOperation: k, frontRotaryEncoderPushButton: pb || 0, frontRotaryEncoderDeflection: df || 0 });

/** The app without any Core (connect always fails): glue only. */
function runBare(kitOpts, linkOpts, env) {
    const o = kitOpts || {};
    const k = fakeKitCtx(), clk = fakeClock(), link = new FakeLink(linkOpts);
    const vis = { MAIN: o.visible !== false }, focus = {}, visH = [], focH = [];
    k.ctx.settings.values.renderer = o.renderer;
    k.ctx.display = o.display;
    k.ctx.ui.isVisible = n => !!vis[n];
    k.ctx.ui.onVisible = fn => visH.push(fn);
    k.ctx.ui.hasFocus = n => focus[n] !== false;
    k.ctx.ui.onFocus = fn => focH.push(fn);
    const watched = {};
    k.ctx.signals = { watch: (iface, inst, h) => { watched[iface] = h; return Promise.resolve({}); } };
    const connect = () => Promise.reject(Object.assign(new Error('no core'), { code: 'ENOENT' }));
    const r = app.start(k.ctx, {}, { link: link, timers: clk.timers, now: clk.now, env: env || {}, connectCore: connect, gate: fakeGate(true), platform: null });
    link.becomeReady();
    clk.advance(1);
    return {
        k: k, clk: clk, link: link, host: r.host, app: r.app, watched: watched,
        setVisible: (on, name) => { name = name || 'MAIN'; vis[name] = on; if (on) focus[name] = true; visH.forEach(fn => fn(name, on)); },
        setFocus: (on, name) => { name = name || 'MAIN'; focus[name] = on; focH.forEach(fn => fn(name, on)); }
    };
}

describe('cinedrive app glue', () => {
    it('the fallback version equals app.json; the running version comes from the manifest (ctx.spec.version)', () => {
        const manifest = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'app.json'), 'utf8'));
        assert.strictEqual(require('../cinedrive_app').APP_VERSION, manifest.version);
    });
    it('switches the kit Display to software (one renderer connection: ours)', () => {
        const a = runBare({ renderer: 'auto' });
        assert.strictEqual(a.k.ctx.settings.values.renderer, 'software');
    });
    it('the RHMI screen\'s visibility shows and hides the surface', () => {
        const a = runBare({ visible: false });
        assert.strictEqual(a.link.frames().length, 0);
        a.setVisible(true); a.clk.advance(1);
        assert.strictEqual(a.link.visible, true);
        assert.strictEqual(a.link.frames().length, 1);
        a.setVisible(false);
        assert.strictEqual(a.link.visible, false);
    });
    it('without Core the app stays up: "service unavailable" with Повторить, and keeps retrying', async () => {
        const a = runBare();
        await new Promise(r => setImmediate(r));
        a.clk.advance(1);
        assert.strictEqual(a.app.core.state, 'down');
        a.host.refresh(a.host.topScreen());
        assert.ok(a.host.scene.find('home:retry'), 'retry button');
        assert.strictEqual(a.host.scene.find('home:msg:title').props.text, 'Служба CINEDRIVE недоступна');
        a.clk.advance(600);                                // backoff 500 ms -> another attempt
        await new Promise(r => setImmediate(r));
        assert.ok(a.app.core.attempt >= 2, 'reconnect attempts ' + a.app.core.attempt);
    });
    it('an HMI popup over MAIN (options, warnings, calls) hides the surface and frees the knob', () => {
        const a = runBare();
        assert.strictEqual(a.link.visible, true);
        a.setFocus(false);
        assert.strictEqual(a.link.visible, false);
        assert.strictEqual(a.link.grabbing, false);
        const n = a.link.frames().length;
        a.host.invalidate(); a.clk.advance(3000);
        assert.strictEqual(a.link.frames().length, n);
        a.setFocus(true); a.clk.advance(1);
        assert.strictEqual(a.link.visible, true);
        assert.strictEqual(a.link.grabbing, true);
    });
    it('the HMI settings screen over MAIN hides the surface', () => {
        const a = runBare();
        a.setVisible(true, 'SETTINGS');
        assert.strictEqual(a.link.visible, false);
        a.setVisible(false, 'SETTINGS');
        assert.strictEqual(a.link.visible, true);
    });
    it('warns when MGU_RENDERER or a live kit Display client would compete with our connection', () => {
        const a = runBare({ display: { gpu: {} } }, undefined, { MGU_RENDERER: 'auto' });
        assert.ok(a.k.warns.some(m => /MGU_RENDERER=auto/.test(m)), a.k.warns.join('\n'));
        assert.ok(a.k.warns.some(m => /still holds a renderer connection/.test(m)), a.k.warns.join('\n'));
    });
    it('FrontCCU signal drives focus only when the renderer has no controller gate', () => {
        const gated = runBare();
        const before = gated.host.focus.currentKey;
        gated.watched['de.bmw.infotainment.controlelements.FrontCCU'].statusRotaryEncoderState(ccu(5));
        gated.watched['de.bmw.infotainment.controlelements.FrontCCU'].statusRotaryEncoderState(ccu(6));
        assert.strictEqual(gated.host.focus.currentKey, before, 'X_CCU is the source while the gate exists');
        const open = runBare({}, { xready: { caps: { touch: true, controller: false }, appArea: null } });
        open.host.focus.focus('rail:home');
        const w = open.watched['de.bmw.infotainment.controlelements.FrontCCU'].statusRotaryEncoderState;
        w({ frontRotaryEncoderOperation: 5, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        w({ frontRotaryEncoderOperation: 6, frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: 'MITTELSTELLUNG' });
        assert.strictEqual(open.host.focus.currentKey, 'rail:search');
    });
    it('without the controller gate, a BTN_BACK click from the same knob press is ignored', () => {
        const a = runBare({}, { xready: { caps: { touch: true, controller: false }, appArea: null } }), h = a.host;
        const w = a.watched['de.bmw.infotainment.controlelements.FrontCCU'].statusRotaryEncoderState;
        h.focus.focus('rail:library');
        w(ccu(0, 1)); a.k.clicks.BTN_BACK(); w(ccu(0, 0));             // one press: ours and the HMI's bar button
        a.clk.advance(app.BTN_SETTLE_MS + 1);
        assert.strictEqual(h.nav.depth, 2, 'library opened, not popped by the twin BTN_BACK');
        a.clk.advance(2000);
        a.k.clicks.BTN_BACK();
        assert.strictEqual(h.nav.depth, 2, 'waits for a possible twin press');
        a.clk.advance(app.BTN_SETTLE_MS + 1);
        assert.strictEqual(h.nav.depth, 1);
    });
});

describe('cinedrive app on the FAKE Core', () => {
    it('Home loads every row; a card opens details; BTN_BACK returns with focus restored; back at the root closes MAIN', async function () {
        this.timeout(20000);
        const h = await startHarness();
        try {
            const home = h.top();
            assert.strictEqual(home.id, 'home');
            assert.ok(home.model.rows.length >= 5);
            home.model.rows.forEach(r => assert.ok(['ok', 'empty'].indexOf(home.model.rowState[r.rowId].status) >= 0, r.rowId + ' ' + home.model.rowState[r.rowId].status));
            assert.strictEqual(h.host.focus.currentKey, 'hero:watch', 'the hero gets focus once it is built');
            h.press('row:popular_movie:2');
            await h.settle();
            assert.ok(/^details:movie:/.test(h.top().id));
            assert.strictEqual(h.top().model.d.status, 'ok');
            h.k.clicks.BTN_BACK();
            assert.strictEqual(h.host.nav.depth, 1);
            assert.strictEqual(h.host.focus.currentKey, 'row:popular_movie:2');
            h.k.clicks.BTN_BACK();
            assert.deepStrictEqual(h.k.closed, ['MAIN']);
            assert.deepStrictEqual(h.k.errors, []);
        } finally { await h.stop(); }
    });
    it('rail sections replace each other above Home; BTN_HOME returns to Home', async function () {
        this.timeout(20000);
        const h = await startHarness();
        try {
            h.press('rail:movies'); await h.settle();
            h.press('rail:series'); await h.settle();
            assert.deepStrictEqual(h.host.nav.entries.map(e => e.screen.id), ['home', 'browse:series']);
            assert.ok(h.top().model.items.length > 0);
            h.k.clicks.BTN_HOME();
            assert.strictEqual(h.host.nav.depth, 1);
        } finally { await h.stop(); }
    });
    it('first run (nothing configured) opens the wizard; the "two addresses" path saves a JacRed and a TorrServer', async function () {
        this.timeout(20000);
        const h = await startHarness({ profile: 'empty' });
        try {
            assert.strictEqual(h.top().id, 'wizard');
            h.press('wz:lang:ru'); await h.settle();
            assert.strictEqual(h.top().model.step, 'how');
            h.press('wz:two'); await h.settle();
            h.press('wz:two:p');
            const kb = h.top();
            assert.strictEqual(kb.id, 'keyboard');
            'http://jacred.fake.invalid'.split('').forEach(c => kb.osk.press('c:' + c));
            kb.press({ id: 'done', kind: 'done' });
            h.top().model.tsUrl = 'http://ts.fake.invalid:8090';
            h.top().saveTwo();
            await h.settle();
            assert.strictEqual(h.top().model.step, 'finish');
            const s = h.fake.settings;
            assert.strictEqual(s.parsers.length, 1);
            assert.strictEqual(s.parsers[0].type, 'jacred');
            assert.strictEqual(s.parsers[0].url, 'http://jacred.fake.invalid');
            assert.strictEqual(s.torrservers[0].primary, true);
            h.press('wz:go'); await h.settle();
            assert.strictEqual(h.top().id, 'home');
        } finally { await h.stop(); }
    });
});
