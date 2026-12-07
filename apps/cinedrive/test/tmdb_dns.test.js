// SPDX-License-Identifier: MIT
'use strict';
// «Другой DNS для TMDB» (ADR-0031) in the UI: the switch, the offer on Home (also after the first-run wizard) and in
// Settings → TMDB, what the test row and Diagnostics say. FAKE Core; nothing is asked at Quad9.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const strings = require('../cd_strings');
const SM = require('../settings_model');
const diag = require('../screen_diag');
const { startHarness, assertInsideSafe } = require('./harness');

const inside = (f, s) => f.x >= s.x - 0.5 && f.y >= s.y - 0.5 && f.x + f.w <= s.x + s.w + 0.5 && f.y + f.h <= s.y + s.h + 0.5;

describe('another DNS for TMDB: when it is offered', () => {
    const app = v => ({ settings: v === undefined ? {} : { 'tmdb.dns': v } });
    it('for dns, refused, reset, timeout, sinkhole and a foreign certificate; not for other causes, not when on, not with an older Core', () => {
        [['dns', 'ENOTFOUND'], ['dns', 'EDNSBLOCK'], ['unreachable', 'ECONNREFUSED'], ['unreachable', 'ECONNRESET'], ['timeout'], ['tls', 'ERR_TLS_CERT_ALTNAME_INVALID']].forEach(x => assert.strictEqual(SM.dnsMayHelp(app('auto'), x[0], x[1]), true, x.join(' ')));
        [['unreachable', 'ENETUNREACH'], ['unreachable', 'EHOSTUNREACH'], ['tls', 'CERT_NOT_YET_VALID'], ['auth'], ['rate_limited'], ['upstream'], ['not_configured'], [undefined]].forEach(x => assert.strictEqual(SM.dnsMayHelp(app('auto'), x[0], x[1]), false, x.join(' ')));
        assert.strictEqual(SM.dnsMayHelp(app('quad9'), 'dns'), false);
        assert.strictEqual(SM.dnsMayHelp(app(), 'dns'), false);
    });
    it('Home: the offer turns the switch on and the catalogue loads; nothing switches by itself', async () => {
        const h = await startHarness({ netFault: 'refused' });
        try {
            assert.strictEqual(h.fake.settings['tmdb.dns'], 'auto');
            assert.ok(inside(h.find('home:dns:try').frame, h.host.view.safe));
            assertInsideSafe(h.lines(), h.host.view.safe);
            h.press('home:dns:try'); await h.settle();
            assert.strictEqual(h.fake.settings['tmdb.dns'], 'quad9');
            assert.ok(!h.find('home:dns') && !h.find('row:trending_week:errText'));
            assert.ok(h.find('row:trending_week:0'), 'cards');
            assert.strictEqual(h.find('banner').props.visible, false);
        } finally { await h.stop(); }
    });
    it('Home: no offer when the catalogue works, with a clock problem, or with saved data on screen', async () => {
        for (const f of [undefined, 'clock', 'cached']) {
            const h = await startHarness({ netFault: f });
            try { assert.ok(!h.find('home:dns'), String(f)); } finally { await h.stop(); }
        }
    });
    it('first run: the wizard ends, the catalogue does not load, the same offer is there', async () => {
        const h = await startHarness({ profile: 'empty', netFault: 'dns' });
        try {
            assert.strictEqual(h.top().id, 'wizard');
            h.top().go('how'); await h.settle();
            h.press('wz:later'); await h.settle();
            assert.strictEqual(h.top().id, 'home');
            assert.strictEqual(h.find('home:dns:text').props.text, 'Каталог TMDB не загрузился. Можно попробовать другой DNS.');
            h.press('home:dns:try'); await h.settle();
            assert.ok(h.find('row:trending_week:0'));
        } finally { await h.stop(); }
    });
    it('while moving the offer changes nothing (settings are locked, ADR-0020)', async () => {
        const h = await startHarness({ netFault: 'dns' });
        try {
            h.gate.set(false); await h.settle();
            h.press('home:dns:try'); await h.settle();
            assert.strictEqual(h.fake.settings['tmdb.dns'], 'auto');
        } finally { await h.stop(); }
    });
});

describe('another DNS for TMDB: Settings → TMDB and Diagnostics', () => {
    it('no address rows; the switch with its text inside the layer, RU and EN; off again', async () => {
        const h = await startHarness({});
        try {
            for (const lang of ['ru', 'en']) {
                h.app.setLanguage(lang);
                h.app.open('settings', { cat: 'tmdb' }); await h.settle();
                assert.ok(!h.find('set:tmdb.apiBase') && !h.find('set:tmdb.imageBase'));
                ['set:tmdb:dns', 'set:tmdb:dnsHint'].forEach(k => assert.ok(inside(h.find(k).frame, h.host.view.safe), k));
                const hint = h.find('set:tmdb:dnsHint').props.text;
                assert.ok(/Quad9/.test(hint));
                assertInsideSafe(h.lines(), h.host.view.safe);
                h.host.nav.pop(); h.clk.advance(1);
            }
            h.app.setLanguage('ru');
            h.app.open('settings', { cat: 'tmdb' }); await h.settle();
            assert.strictEqual(h.find('set:tmdb:dns:value').props.text, 'Выкл.');
            h.press('set:tmdb:dns'); await h.settle();
            assert.strictEqual(h.find('set:tmdb:dns:value').props.text, 'Вкл.');
            assert.strictEqual(h.fake.settings['tmdb.dns'], 'quad9');
            h.press('set:testbtn:tmdb:'); await h.settle();
            assert.strictEqual(h.find('set:testres:tmdb:').props.text, 'Работает (12 мс) · DNS: Quad9 (шифрованный)');
            h.press('set:tmdb:dns'); await h.settle();
            assert.strictEqual(h.fake.settings['tmdb.dns'], 'auto');
        } finally { await h.stop(); }
    });
    it('the TMDB row offers it after a failure; pressing it switches and tests again', async () => {
        const h = await startHarness({ netFault: 'refused' });
        try {
            h.app.open('settings', { cat: 'tmdb' }); await h.settle();
            h.press('set:testbtn:tmdb:'); await h.settle();
            assert.ok(inside(h.find('set:tmdb:tryDns').frame, h.host.view.safe));
            h.press('set:tmdb:tryDns'); await h.settle();
            assert.ok(/^Работает/.test(h.find('set:testres:tmdb:').props.text));
            assert.ok(!h.find('set:tmdb:tryDns'));
        } finally { await h.stop(); }
    });
    it('Quad9 does not answer: the row, the switch and Diagnostics say so with the code', async () => {
        const h = await startHarness({ netFault: 'dns', quad9Fails: true });
        try {
            h.app.open('settings', { cat: 'tmdb' }); await h.settle();
            h.press('set:tmdb:tryDns'); await h.settle();
            const fail = 'Quad9 не дал адрес (ETIMEOUT), взят обычный DNS';
            assert.strictEqual(h.find('set:testres:tmdb:').props.text, 'Проверка: Не найден адрес сервера (DNS) · код ENOTFOUND · ' + fail);
            assert.strictEqual(h.find('set:tmdb:dnsFail').props.text, fail);
            h.app.open('diag'); await h.settle();
            h.press('diag:nettest'); await h.settle();
            h.clk.advance(1);
            const lines = h.top().lines();
            assert.ok(lines.some(l => l[1].indexOf('TMDB: ' + fail) > 0), lines.map(l => l[1]).join('\n'));
            lines.forEach((l, i) => assert.ok(inside(h.find('diag:l' + i).frame, h.host.view.safe), l[1]));
        } finally { await h.stop(); }
    });
    it('the diag.net line names Quad9 and its failure; a filtered address has its own words', () => {
        const ru = { t: strings.translator('ru') };
        const r = diag.netTestText(ru, { dns: { ok: true, ms: 9, source: 'system', addresses: 2, quad9Cause: 'ETIMEOUT' }, https: { ok: true, ms: 80, status: 401 } });
        assert.strictEqual(r.text, 'DNS: OK (system, 2 адр., 9 мс) · HTTPS: OK 401 (80 мс) · Quad9 не дал адрес (ETIMEOUT), взят обычный DNS');
        assert.strictEqual(SM.testText(ru, { status: 'dns', cause: 'EDNSBLOCK', dns: { mode: 'auto', used: 'lease' } }), 'Проверка: DNS даёт неверный адрес TMDB · код EDNSBLOCK · DNS: mgu-uplink');
    });
});
