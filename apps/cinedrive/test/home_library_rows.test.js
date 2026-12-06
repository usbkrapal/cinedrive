// SPDX-License-Identifier: MIT
'use strict';
// Home gets library rows that did not exist at its first load (E2E finding, tests/e2e): after the first watch
// the «Продолжить» row appears when the user comes back to Home, without restarting the app. FAKE Core +
// FAKE player; desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');

const wait = ms => new Promise(r => setTimeout(r, ms));

describe('home: library rows added after the first load', () => {
    it('first watch past 30 s -> back on Home: the «Продолжить» row is there', async function () {
        this.timeout && this.timeout(30000);
        const h = await startHarness({ player: true });
        try {
            const home = h.top();
            assert.strictEqual(home.id, 'home');
            assert.ok(!home.model.rows.some(r => r.rowId === 'continue'), 'no «Продолжить» row at first (empty FIXTURE library)');
            h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900003 }, title: 'FIXTURE movie', autoplay: true, resume: false });
            for (let i = 0; i < 60 && !(h.top().id === 'player' && h.top().model.state === 'Playing'); i++) { await wait(20); await h.settle(); }
            assert.strictEqual(h.top().id, 'player');
            h.top().model.posMs = 125000;
            while (h.host.nav.depth > 1) { h.host.back('test'); await h.settle(); }
            for (let i = 0; i < 40 && !home.model.rows.some(r => r.rowId === 'continue'); i++) { await wait(20); await h.settle(); }
            assert.ok(home.model.rows.some(r => r.rowId === 'continue'), 'catalog.home asked again: «Продолжить» row added');
            for (let i = 0; i < 40 && !h.host.focus.focusables().some(n => /^row:continue:/.test(n.key)); i++) { await wait(20); await h.settle(); }
            assert.ok(h.host.focus.focusables().some(n => /^row:continue:/.test(n.key)), 'a «Продолжить» card is drawn');
        } finally { await h.stop(); }
    });
});
