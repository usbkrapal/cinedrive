// SPDX-License-Identifier: MIT
'use strict';
// The player's error and stall states (0.1.3 review): every control inside the 1790 px layer, feedback while
// «Повторить» runs; the report screen after an expired preview in motion; the host's error frame in the UI
// language. FAKE Core, FAKE player client, FAKE clock; desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness, assertInsideSafe, compact } = require('./harness');
const { STALL_MS } = require('../screen_player');
const SM = require('../settings_model');

const XREADY = { appArea: { x: 108, y: 82, w: 1790, h: 638 }, caps: { touch: true, controller: true, video: true } };
function fakeClient() {
    const c = new EventEmitter();
    c.cmds = [];
    ['video', 'stop', 'pause', 'play', 'seek', 'open'].forEach(n => { c[n] = () => { c.cmds.push(n); return Promise.resolve({}); }; });
    return c;
}
async function openPlayer(h, item) {
    const c = fakeClient();
    h.app.player.ensure = () => Promise.resolve(c);
    h.app.open('player', { session: 'b'.repeat(32), startMs: 0, title: 'FIXTURE', sourceId: 'FIXTURE', item: item || { tmdbType: 'movie', tmdbId: 900002 } });
    await h.settle();
    return { c: c, p: h.top() };
}
const TRACKS = { audio: [{ index: 1, lang: 'rus', codec: 'eac3', selected: true }, { index: 2, lang: 'eng', codec: 'ac3' }], subs: [{ index: 3, lang: 'rus' }] };

describe('player playing, error and stall: every control inside the 1790 px layer', () => {
    ['ru', 'en'].forEach(lang => ['movie', 'tv'].forEach(type => ['pause', 'videoForPassengers'].forEach(mode => {
        it([lang, type, mode].join(' '), async () => {
            const h = await startHarness({ linkOpts: { xready: XREADY } });
            try {
                if (mode !== 'pause') await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': mode });
                await SM.save(h.app, { 'ui.language': lang }); await h.settle();
                assert.strictEqual(h.app.lang, lang);
                const safe = h.host.view.safe;
                assert.strictEqual(safe.w, 1790);
                const t = await openPlayer(h, type === 'tv' ? { tmdbType: 'tv', tmdbId: 950001, season: 1, episode: 1 } : null);
                const check = (what, keys) => {
                    const ops = h.lines();
                    assertInsideSafe(ops, safe);
                    if (process.env.CINEDRIVE_OPS_DUMP === [lang, type, mode, what].join(':')) console.log(compact(ops).join('\n'));
                    keys.forEach(k => assert.ok(h.find(k), what + ': no ' + k));
                    assert.ok(!h.find('pl:vimOff'), what + ': no off button (ADR-0020 rev 6)');
                    h.find('pl:ctl').children.forEach(n => {
                        const f = n.frame;
                        assert.ok(f.x >= safe.x && f.x + f.w <= safe.x + safe.w, what + ': ' + n.key + ' ' + f.x + '..' + (f.x + f.w));
                    });
                };
                [null, TRACKS].forEach(info => {
                    t.p.model.info = info;
                    t.p.model.error = null; t.c.emit('state', { state: 'Playing' });
                    check('playing', ['pl:back', 'pl:rew2', 'pl:rew', 'pl:toggle', 'pl:fwd', 'pl:fwd2'].concat(info ? ['pl:audio'] : [], type === 'tv' ? ['pl:next'] : []));
                    t.p.model.gotMedia = false; t.c.emit('state', { state: 'Connecting' }); h.clk.advance(STALL_MS + 2000); h.host.refresh(t.p);
                    check('stall', ['pl:back', 'pl:retry', 'pl:toggle']);
                    // an UNKNOWN error (the error rule): «Сообщить разработчику» beside «Повторить»
                    t.p.model.error = { code: 'decoder_init' }; h.host.refresh(t.p);
                    check('error', ['pl:back', 'pl:retry', 'pl:report']);
                    // a KNOWN one (network): the status line names it, no report button
                    t.p.model.error = { code: 'network' }; h.host.refresh(t.p);
                    assert.ok(!h.find('pl:report'), 'known error: no pl:report');
                });
            } finally { await h.stop(); }
        });
    })));
});

describe('player «Повторить»', () => {
    async function failed(h) {
        const t = await openPlayer(h), call = h.app.call, d = {};
        h.app.call = (name, a, o) => {
            if (name !== 'playback.prepare') return call(name, a, o);
            d.signal = o && o.signal; d.n = (d.n || 0) + 1;
            return new Promise((res, rej) => { d.resolve = res; d.reject = rej; });
        };
        t.c.emit('playerError', { code: 'network' }); t.c.emit('state', { state: 'Error' }); await h.settle();
        return Object.assign(t, { d: d });
    }
    it('shows ticking seconds and a disabled button while it runs; a failure brings the error and the button back', async () => {
        const h = await startHarness({});
        try {
            const t = await failed(h);
            assert.strictEqual(h.host.focus.current().key, 'pl:retry', 'focus on «Повторить»');
            h.press('pl:retry'); await h.settle();
            h.clk.advance(20000);
            assert.ok(/^Открываем снова… 20 с$/.test(h.find('pl:status').props.text), h.find('pl:status').props.text);
            assert.strictEqual(h.find('pl:retry').props.disabled, true);
            assert.ok(!h.find('pl:report'));
            t.d.reject(Object.assign(new Error('x'), { code: 'timeout' })); await h.settle();
            assert.ok(/^Ошибка воспроизведения/.test(h.find('pl:status').props.text));
            assert.ok(!h.find('pl:retry').props.disabled);
            assert.strictEqual(h.host.focus.current().key, 'pl:retry', 'focus back on «Повторить»');
        } finally { await h.stop(); }
    });
    it('leaving the player cancels the request; a late answer opens nothing', async () => {
        const h = await startHarness({});
        try {
            const t = await failed(h);
            h.press('pl:retry'); await h.settle();
            h.host.back('test'); await h.settle();
            assert.ok(t.d.signal.aborted);
            const n = t.c.cmds.length;
            t.d.resolve({ status: 'ready', session: 'c'.repeat(32), startMs: 0 }); await h.settle();
            assert.strictEqual(t.c.cmds.length, n);
        } finally { await h.stop(); }
    });
    it('a failed audio-track switch leaves the old session playing: it still pauses when the car starts', async () => {
        const h = await startHarness({});
        try {
            const t = await openPlayer(h), call = h.app.call;
            t.c.emit('state', { state: 'Playing' }); await h.settle();
            h.app.call = (name, a, o) => (name === 'playback.prepare' ? Promise.reject(Object.assign(new Error('x'), { code: 'timeout' })) : call(name, a, o));
            t.p.reopen(2); await h.settle();
            assert.strictEqual(t.p.model.phase, 'error');
            h.gate.set(false); await h.settle();
            assert.ok(t.c.cmds.indexOf('pause') >= 0, t.c.cmds.join());
        } finally { await h.stop(); }
    });
});

describe('report screen and host error frame', () => {
    it('an expired report answered in motion is composed again at the next stop', async () => {
        const h = await startHarness({});
        try {
            h.app.openReport({}); await h.settle();
            const r = h.top(), first = r.model.preview.reportId, call = h.app.core.call;
            let rej = null;
            h.app.core.call = function (name) { return name === 'report.send' ? new Promise((a, b) => { rej = b; }) : call.apply(h.app.core, arguments); };
            h.press('rep:send');
            h.gate.set(false);
            rej(Object.assign(new Error('expired'), { code: 'expired' })); await h.settle();
            h.gate.set(true); await h.settle();
            assert.strictEqual(r.model.phase, 'preview');
            assert.notStrictEqual(r.model.preview.reportId, first);
            assert.ok(h.find('rep:send') && !h.find('rep:send').props.disabled);
        } finally { await h.stop(); }
    });
    it('the host error frame follows the UI language', async () => {
        const h = await startHarness({});
        try {
            h.app.setLanguage('en');
            h.host.push({ id: 'bad', build() { throw new Error('FIXTURE boom'); } }); await h.settle();
            // no raw exception text on screen (the error rule): it is in the log and in the report's detail
            assert.strictEqual(h.find('ui:err:bad:text').props.text, 'Unknown error: the screen did not open (ui_build)');
            assert.strictEqual(h.find('ui:err:bad:back').props.label, 'Back');
        } finally { await h.stop(); }
    });
});
