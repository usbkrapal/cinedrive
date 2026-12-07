// SPDX-License-Identifier: MIT
'use strict';
// 0.1.5: Home without a TMDB key or an answer says so; «Только звук» keeps the focus on its row. FAKE Core; desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness, assertInsideSafe } = require('./harness');

async function harness(o, fn) { const h = await startHarness(o); try { await fn(h); } finally { await h.stop(); } }
const text = (h, k) => h.find(k) && h.find(k).props.text;

describe('Home without titles', () => {
    it('no answer from TMDB: the reason and «Повторить» in place of the empty box; the titles come back with it', () => harness({}, async h => {
        const call = h.app.call, home = h.top();
        home.model.hero = null; home.model.rowState = {}; h.app.rowCache.clear();
        h.app.call = (name, a, o) => (name === 'catalog.row' ? Promise.reject(Object.assign(new Error('FIXTURE'), { code: 'unreachable' })) : call(name, a, o));
        await home.load(); await h.settle();
        assert.deepStrictEqual([text(h, 'hero:none:title'), text(h, 'hero:none:why')], ['Каталог TMDB недоступен', 'Сервер недоступен']);
        assertInsideSafe(h.lines(), h.host.view.safe);
        h.app.call = call;
        h.press('hero:retry'); await h.settle();
        assert.ok(h.find('hero:watch') && !h.find('hero:none'));
    }));
    it('no TMDB key: Core lists no catalogue rows at all', () => harness({}, async h => {
        const call = h.app.call, home = h.top();
        home.model.hero = null; home.model.rowState = {};
        h.app.call = (name, a, o) => (name === 'catalog.home' ? Promise.resolve({ rows: [] }) : call(name, a, o));
        await home.load(); await h.settle();
        assert.strictEqual(text(h, 'hero:none:why'), 'Каталог TMDB недоступен: в этой сборке нет ключа TMDB');
        assert.ok(h.find('hero:retry'));
    }));
    it('while it loads the box says so', () => harness({}, async h => {
        const call = h.app.call, home = h.top();
        home.model.hero = null; home.model.rows = []; home.model.rowState = {};
        h.app.call = (name, a, o) => (name === 'catalog.home' ? new Promise(() => {}) : call(name, a, o));
        home.load(); h.host.refresh(home);
        assert.strictEqual(text(h, 'hero:none:title'), 'Загружаем каталог TMDB…');
        assert.ok(!h.find('hero:retry'));
    }));
});

describe('Settings: the «Только звук» warning', () => {
    ['ok', 'cancel', 'back', 'the car starts'].forEach(how => it(how + ': the focus stays on that row', () => harness({}, async h => {
        h.app.openSection('settings'); await h.settle();
        h.press('set:cat:player'); h.press('set:drive:audioOnly');
        assert.ok(h.find('set:dlg'));
        if (how === 'back') h.host.back('hmi-button'); else if (how === 'the car starts') h.gate.set(false); else h.press('set:dlg:' + how);
        await h.settle();
        assert.ok(!h.find('set:dlg'));
        assert.strictEqual(h.host.focus.current().key, 'set:drive:audioOnly');
        assert.strictEqual(h.app.settings['playback.drivingMode'], how === 'ok' ? 'audioOnly' : 'pause');
    })));
});
