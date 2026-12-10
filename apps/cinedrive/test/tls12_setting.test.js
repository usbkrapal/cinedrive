// SPDX-License-Identifier: MIT
'use strict';
// ADR-0034: Settings → TorrServer «TLS 1.2 для TorrServer» (off by default) with its hint, RU and EN.
// FAKE Core, desk only.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');

describe('Settings → TorrServer: TLS 1.2 for TorrServer (ADR-0034)', () => {
    it('off by default, with a hint in both languages; pressing turns it on and off', async () => {
        const h = await startHarness({});
        try {
            for (const lang of ['ru', 'en']) {
                h.app.setLanguage(lang);
                h.app.open('settings', { cat: 'torrserver' }); await h.settle();
                assert.ok(h.find('set:ts:tls12'), 'the row');
                const hint = h.find('set:ts:tls12Hint').props.text;
                assert.ok(lang === 'ru' ? /https/.test(hint) && /останавливается/.test(hint) : /stops every few seconds/.test(hint), hint);
                h.host.nav.pop(); h.clk.advance(1);
            }
            h.app.setLanguage('ru');
            h.app.open('settings', { cat: 'torrserver' }); await h.settle();
            assert.strictEqual(h.find('set:ts:tls12:value').props.text, 'Выкл.');
            assert.notStrictEqual(h.fake.settings['torrserver.tls12'], true);
            h.press('set:ts:tls12'); await h.settle();
            assert.strictEqual(h.fake.settings['torrserver.tls12'], true);
            assert.strictEqual(h.find('set:ts:tls12:value').props.text, 'Вкл.');
            h.press('set:ts:tls12'); await h.settle();
            assert.strictEqual(h.fake.settings['torrserver.tls12'], false);
        } finally { await h.stop(); }
    });
});
