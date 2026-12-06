// SPDX-License-Identifier: MIT
'use strict';
// The app's dialogs (kit.dialog: prepare, keyed-link consent, «Только звук» warning) own the input: a tap on
// anything behind the scrim does nothing, their buttons and Back work. FAKE Core, link and clock; desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const { onAbort } = require('../../../packages/networking/cancel_token');

const wait = ms => new Promise(r => setTimeout(r, ms));

function tapAt(h, x, y) { h.host.touch(1, x, y); h.host.touch(3, x, y); h.clk.advance(1); }
function tapKey(h, key) {
    h.host.scene.layout();
    const n = h.find(key);
    assert.ok(n, 'no node ' + key);
    tapAt(h, n.frame.x + n.frame.w / 2, n.frame.y + n.frame.h / 2);
}

/** Taps the whole safe area in a grid, except the dialog's buttons; no button may run, no screen may change. */
function tapEverywhereBeside(h, dlgKey) {
    h.host.scene.layout();
    const s = h.host.view.safe, top = h.top(), depth = h.host.nav.depth, ran = [], behind = new Set();
    const own = h.find(dlgKey + ':buttons').children.map(n => n.frame);
    const inOwn = (x, y) => own.some(f => x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h);
    const buttons = [];
    h.host.scene.root.walk(n => { if (n.props.onPress && n.isShown() && !n.closest(a => a.key === dlgKey)) buttons.push(n); });
    const activate = h.host.focus.activate;
    h.host.focus.activate = function (n) { ran.push(n && n.key); return activate.apply(h.host.focus, arguments); };
    try {
        for (let x = s.x + 10; x < s.x + s.w; x += 40) {
            for (let y = s.y + 10; y < s.y + s.h; y += 30) {
                if (inOwn(x, y)) continue;
                buttons.forEach(n => { const f = n.frame; if (x >= f.x && x < f.x + f.w && y >= f.y && y < f.y + f.h) behind.add(n.key); });
                tapAt(h, x, y);
            }
        }
    } finally { delete h.host.focus.activate; }
    assert.ok(behind.size > 5, 'the taps did cover buttons behind the dialog: ' + behind.size);
    assert.deepStrictEqual(ran, []);
    assert.strictEqual(h.top(), top);
    assert.strictEqual(h.host.nav.depth, depth);
    assert.ok(h.find(dlgKey), 'dialog still open');
}

async function openSources(h) {
    h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: false });
    for (let i = 0; i < 40 && (!h.top().model.byId.size || h.top().model.status === 'searching'); i++) { await wait(20); await h.settle(); }
    return Array.from(h.top().model.byId.values());
}
const keyed = s => s.verdict.reasons.some(r => r.code === 'keyed_link');

describe('dialogs: touch beside them presses nothing', () => {
    it('prepare: only «Отмена» and Back cancel it', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const call = h.app.call.bind(h.app), signals = [];
            h.app.call = function (name, a, o) {
                if (name !== 'playback.prepare') return call(name, a, o);
                signals.push(o.signal);
                // no answer until canceled, then Core's 'canceled' error
                return new Promise((_, rej) => onAbort(o.signal, () => { const e = new Error('canceled'); e.code = 'canceled'; rej(e); }));
            };
            const src = (await openSources(h)).filter(s => !keyed(s))[0], scr = h.top();
            const open = async () => { scr.play(src); await h.settle(); assert.ok(h.find('src:prep'), 'prepare dialog'); };
            await open();
            tapEverywhereBeside(h, 'src:prep');
            assert.strictEqual(signals.length, 1, 'no second source started');
            assert.strictEqual(signals[0].aborted, false, 'not canceled by the taps');
            tapKey(h, 'src:prep:cancel'); await h.settle();
            assert.strictEqual(signals[0].aborted, true);
            assert.ok(!h.find('src:prep'), '«Отмена» closed the dialog');
            await open();
            assert.strictEqual(h.host.back('hmi'), 'handled'); await h.settle();
            assert.strictEqual(signals[1].aborted, true);
            assert.ok(!h.find('src:prep'), 'Back closed the dialog');
            assert.strictEqual(h.top(), scr, 'and stayed on the screen');
        } finally { await h.stop(); }
    });
    it('keyed-link consent: a tap beside it neither consents nor plays; Back and «Отмена» close it', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const src = (await openSources(h)).filter(keyed)[0], scr = h.top();
            const open = async () => {
                scr.play(src);
                for (let i = 0; i < 20 && !h.find('src:consent'); i++) { await wait(20); await h.settle(); }
                assert.ok(h.find('src:consent'), 'consent dialog');
            };
            await open();
            tapEverywhereBeside(h, 'src:consent');
            assert.strictEqual(h.host.back('hmi'), 'handled');
            assert.ok(!h.find('src:consent'), 'Back closed the dialog');
            assert.strictEqual(h.top(), scr);
            await open();
            tapKey(h, 'src:consent:cancel');
            assert.ok(!h.find('src:consent'));
        } finally { await h.stop(); }
    });
    it('«Только звук» warning: a tap beside it changes nothing; Back closes it, its button confirms', async () => {
        const h = await startHarness({});
        try {
            h.app.open('settings', { cat: 'player' }); await h.settle();
            const scr = h.top(), before = JSON.stringify(h.fake.settings);
            scr.setMode('audioOnly'); await h.settle();
            tapEverywhereBeside(h, 'set:dlg');
            await h.settle();
            assert.strictEqual(JSON.stringify(h.fake.settings), before);
            h.host.input({ press: 'long' });
            assert.ok(!h.find('set:dlg'), 'Back (long press) closed the dialog');
            assert.strictEqual(h.top(), scr);
            scr.setMode('audioOnly'); await h.settle();
            tapKey(h, 'set:dlg:ok'); await h.settle();
            assert.strictEqual(h.fake.settings['playback.drivingMode'], 'audioOnly');
        } finally { await h.stop(); }
    });
});
