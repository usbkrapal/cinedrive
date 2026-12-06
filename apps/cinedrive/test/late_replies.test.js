// SPDX-License-Identifier: MIT
'use strict';
// Regression tests on the FAKE Core (desk only): a revoked mode-3 agreement leaves the UI settings and
// the drive lock at once (Core's public view omits null keys), a playback.prepare answer that arrives
// after Back / after the sources screen left never opens the player, and the player error
// `source_refused` has its own text.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const SM = require('../settings_model');
const strings = require('../cd_strings');

const wait = ms => new Promise(r => setTimeout(r, ms));

describe('revoked consent (settings.set reply and settings.changed omit null keys)', () => {
    it('withCleared: a changed key missing from the values is null; other keys untouched', () => {
        assert.deepStrictEqual(SM.withCleared({ a: 1 }, ['playback.vimConsent', 'unknown.key']), { a: 1, 'playback.vimConsent': null });
        const all = SM.withCleared({}, 'all');
        assert.ok(Object.keys(SM.SETTINGS).every(k => all[k] === null));
    });
    it('revoking through settings.set: app.settings and the drive lock drop the consent; the revoke row goes', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            assert.ok(await SM.save(h.app, { 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' }, { quiet: true }));
            assert.strictEqual(h.app.settings['playback.vimConsent'].version, SM.CONSENT_VERSION);
            assert.strictEqual(h.app.drive.lockState().consentOk, true);
            assert.ok(await SM.save(h.app, { 'playback.vimConsent': { version: 0 } }, { quiet: true }));
            await h.settle();
            assert.strictEqual(h.app.settings['playback.vimConsent'], null, 'consent gone from the UI copy');
            assert.strictEqual(h.app.settings['playback.drivingMode'], 'pause');
            assert.strictEqual(h.app.drive.lockState().consentOk, false, 'drive lock forgot the consent');
            h.app.open('settings', { cat: 'player' }); await h.settle();
            assert.ok(!h.find('set:drive:revoke'), 'no «Отозвать согласие» row after the revoke');
        } finally { await h.stop(); }
    });
    it('revoking from another Core client: the settings.changed event clears it too', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            assert.ok(await SM.save(h.app, { 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' }, { quiet: true }));
            await h.core.call('settings.set', { values: { 'playback.vimConsent': { version: 0 } } });   // not through SM.save
            for (let i = 0; i < 20 && h.app.settings['playback.vimConsent']; i++) { await wait(10); await h.settle(1); }
            assert.strictEqual(h.app.settings['playback.vimConsent'], null);
            assert.strictEqual(h.app.drive.lockState().consentOk, false);
        } finally { await h.stop(); }
    });
});

describe('playback.prepare answering after the user left', () => {
    async function sourcesWithDeferredPrepare(h) {
        h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900002 }, title: 'FIXTURE movie', autoplay: false, resume: false });
        await h.settle(); await wait(30); await h.settle();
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
        return { scr: scr, d: d };
    }
    it('Back cancels; a "ready" already on its way does not open the player', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await sourcesWithDeferredPrepare(h);
            h.host.back('test'); await h.settle();
            assert.ok(t.d.signal.aborted, 'Back canceled the request');
            assert.strictEqual(h.top().id, 'sources', 'Back first only cancels');
            t.d.resolve(t.d.ready); await h.settle();
            assert.strictEqual(h.top().id, 'sources', 'no player over the sources');
            assert.strictEqual(t.scr.model.prep, null, 'progress line cleared');
            assert.ok(!h.host.nav.entries.some(e => e.screen && e.screen.id === 'player'));
        } finally { await h.stop(); }
    });
    it('the sources screen left the stack: a late "ready" or "choose_file" opens nothing', async function () {
        this.timeout && this.timeout(20000);
        const h = await startHarness({});
        try {
            const t = await sourcesWithDeferredPrepare(h);
            h.app.openSection('home'); await h.settle();
            const top = h.top().id;
            assert.notStrictEqual(top, 'sources');
            t.d.resolve(t.d.ready); await h.settle();
            assert.strictEqual(h.top().id, top, 'no player pushed over ' + top);
            const t2 = await sourcesWithDeferredPrepare(h);
            h.app.openSection('home'); await h.settle();
            t2.d.resolve({ status: 'choose_file', files: [] }); await h.settle();
            assert.strictEqual(h.top().id, top, 'no file list pushed over ' + top);
        } finally { await h.stop(); }
    });
});

describe('player error source_refused', () => {
    it('has its own RU/EN text (TorrServer MaxSize), not the generic code text', () => {
        ['ru', 'en'].forEach(lang => {
            const t = strings.translator(lang);
            const s = t('err.source_refused');
            assert.ok(s !== 'err.source_refused' && /MaxSize/.test(s), lang + ': ' + s);
        });
        assert.ok(/MaxSize/.test(strings.RU['player.errorCode.source_refused']));
    });
});
