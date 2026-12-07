// SPDX-License-Identifier: MIT
'use strict';
// A lost link and a Core restart during a film (0.1.5, the weak-link test with a real https TorrServer): what is shown
// while the film plays from its buffer and when it runs out, and the same release opened again by itself.
// FAKE Core, FAKE player client, FAKE clock; the restart is FAKE too (another runId). Desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const { STALL_MS } = require('../screen_player');
const { LOW_MS, RETRY_MS } = require('../player_outage');

const MOVIE = { tmdbType: 'movie', tmdbId: 900002 }, AT = 1234567, DUR = 6000000;
const RELEASE = { infohash: 'a'.repeat(40), title: 'FIXTURE' }, RUN1 = '1'.repeat(16), RUN2 = '2'.repeat(16);
const fail = code => Promise.reject(Object.assign(new Error(code), { code: code }));

/** An https film playing with 100 s in the buffer. */
async function film(o, fn) {
    const h = await startHarness({});
    try {
        const c = new EventEmitter(), call = h.app.call;
        if (o.caps) c.hello = { caps: o.caps };
        const t = { h: h, c: c, opens: [], cmds: [], prepares: [], run: RUN1 };
        ['video', 'stop', 'pause', 'play', 'seek'].forEach(n => { c[n] = () => { t.cmds.push(n); return Promise.resolve({}); }; });
        c.open = a => { t.opens.push(a); return Promise.resolve({}); };
        h.app.player.ensure = () => Promise.resolve(c);
        t.answer = a => Promise.resolve({ status: 'ready', session: 'c'.repeat(32), startMs: a.startMs, release: RELEASE, relayRun: t.run });
        h.app.call = (name, a, x) => {
            if (name === 'diag.status') return Promise.resolve({ runId: t.run });
            if (name !== 'playback.prepare') return call(name, a, x);
            t.prepares.push(a);
            return t.answer(a, x);
        };
        h.app.open('player', { session: 'b'.repeat(32), startMs: 0, title: 'FIXTURE', sourceId: 'FIXTURE', item: MOVIE, file: { fileIndex: 3 }, release: RELEASE, relayRun: o.http ? undefined : RUN1 });
        await h.settle();
        t.p = h.top(); t.m = t.p.model;
        t.state = s => c.emit('state', { state: s });
        t.time = (pos, buf) => c.emit('time', { posMs: pos, durationMs: DUR, bufferedMs: buf });
        t.away = (ms, n) => c.emit('progress', { stage: 'reconnecting', attempt: n || 2, waitedMs: ms, bytes: 0 });
        t.error = code => { c.emit('playerError', { code: code }); c.emit('state', { state: 'Error', reason: code }); };
        t.restart = async () => { h.app.emit('core', 'down'); t.run = RUN2; h.app.emit('core', 'up'); await h.settle(); };
        t.status = () => h.find('pl:status').props.text;
        t.toast = () => { const n = h.host.scene.find('toast:label'); return n ? n.props.text : ''; };
        c.emit('video', { path: '/dev/shm/mgu-video-cinedrive' });
        t.state('Resolving'); t.state('Playing'); t.time(AT, 100000);
        await h.settle();
        t.cmds.length = 0;
        await fn(t);
    } finally { await h.stop(); }
}

describe('a lost link while the film plays from its buffer', () => {
    it('no message, no card, the line works; one small toast when the buffer gets low', () => film({}, async t => {
        for (let s = 0; s < 90; s++) {
            t.away(s * 1000, 1 + (s >> 4)); t.time(AT + s * 1000, 100000 - s * 1000); t.h.clk.advance(1000);
            assert.ok(!t.h.find('pl:retry') && !t.h.find('pl:statusBox').isShown() && !t.m.wait, s + ' s');
            assert.strictEqual(/в запасе/.test(t.toast()), 100 - s < LOW_MS / 1000 && 100 - s >= LOW_MS / 1000 - 5, s + ' s: ' + t.toast());
        }
        assert.strictEqual(t.status(), ' ');
        t.h.host.refresh(t.p); t.h.clk.advance(1);
        assert.ok(t.h.find('pl:seek'), 'the progress line takes input');
    }));
    it('then the buffer runs out: «Повторить» is there at once, the seconds count from the stop', () => film({}, async t => {
        t.away(90000, 6);
        t.state('Buffering'); t.h.clk.advance(1);
        assert.ok(t.h.find('pl:retry') && t.h.find('pl:statusBox').isShown());
        t.away(90500, 6); t.h.clk.advance(1);
        assert.strictEqual(t.status(), 'Переподключение (попытка 6)… 0 с');
        t.h.clk.advance(STALL_MS);
        assert.strictEqual(t.status(), 'TorrServer не отдаёт данные 45 с');
        assert.ok(t.h.find('pl:retry'));
        t.c.emit('flags', { flags: { reconnecting: false } }); t.state('Playing'); t.h.clk.advance(1);
        assert.ok(!t.h.find('pl:retry'));
    }));
    it('a short outage: the card comes 45 s after the stop, with its button whatever rebuilt the screen before', () => film({}, async t => {
        t.away(20000);
        t.state('Reconnecting'); t.h.clk.advance(STALL_MS - 1000);
        assert.ok(!t.h.find('pl:retry'));
        t.h.clk.advance(2000); t.h.host.refresh(t.p); t.state('Buffering'); t.away(67000); t.h.clk.advance(1);
        assert.ok(/не отдаёт данные 46 с/.test(t.status()) && t.h.find('pl:retry'), t.status());
    }));
    it('paused by the user: nothing over the film either', () => film({}, async t => {
        t.state('Paused'); t.away(50000); t.h.clk.advance(60000); t.away(110000); t.h.clk.advance(1);
        assert.ok(!t.h.find('pl:retry') && t.status() === ' ');
    }));
    it('one jump is one count: the player\'s own new counts do not start it again', () => film({}, async t => {
        t.state('Seeking'); t.h.clk.advance(3000);
        t.state('Buffering'); t.c.emit('progress', { stage: 'buffering', attempt: 1, waitedMs: 0, bytes: 1, percent: 14 }); t.h.clk.advance(1);
        assert.strictEqual(t.status(), 'Буферизация 14% · 3 с');
        assert.ok(t.h.find('pl:statusBox').isShown(), 'the message does not go away in between');
        t.state('Reconnecting'); t.away(100, 1); t.h.clk.advance(2000);
        assert.strictEqual(t.status(), 'Переподключение (попытка 1)… 5 с');
    }));
});

describe('a Core restart during an https film', () => {
    it('the same file of the same release goes on at the current position, without a word before', () => film({}, async t => {
        let reply = null;
        t.answer = () => new Promise(r => { reply = r; });
        t.h.app.emit('core', 'down'); t.run = RUN2; t.h.app.emit('core', 'up');
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        assert.deepStrictEqual(t.prepares, [{ sourceId: 'FIXTURE', item: MOVIE, title: 'FIXTURE', startMs: AT, consentKeyedLink: false, fileIndex: 3, release: RELEASE }]);
        t.time(AT + 4000, 96000); t.h.clk.advance(4000);
        assert.ok(!t.m.reopening && !t.h.find('pl:statusBox').isShown() && !t.h.find('pl:retry'), 'the film plays on meanwhile');
        reply({ status: 'ready', session: 'c'.repeat(32), startMs: AT, release: RELEASE, relayRun: RUN2 }); await t.h.settle();
        assert.deepStrictEqual(t.opens[1], { session: 'c'.repeat(32), startMs: AT + 4000, autoplay: true }, 'from where the film is now');
        t.state('Resolving'); t.state('Playing'); await t.restart();
        assert.strictEqual(t.prepares.length, 1, 'the new session belongs to this run');
    }));
    it('the recovered session gets the same open arguments: the language, or the track chosen in the list', () => film({ caps: ['audio_langs'] }, async t => {
        t.c.emit('info', { durationMs: DUR, audio: [{ index: 1, lang: 'rus', codec: 'aac', selected: true }, { index: 2, lang: 'eng', codec: 'aac' }], subs: [] });
        await t.restart();
        assert.deepStrictEqual(t.opens[1], { session: 'c'.repeat(32), startMs: AT, autoplay: true, audioLangs: ['ru'] });
        t.state('Resolving'); t.state('Playing'); await t.h.settle();
        t.h.press('pl:audio'); t.h.press('pl:track1'); await t.h.settle();
        t.state('Resolving'); t.state('Playing'); t.run = RUN1; t.h.app.emit('core', 'down'); t.h.app.emit('core', 'up'); await t.h.settle();
        assert.deepStrictEqual(t.opens.slice(2).map(x => [x.audioTrack, x.audioLangs]), [[1, undefined], [1, undefined]]);
    }));
    it('nothing happens: Core only reconnected, a plain http film, or all of the film is in the buffer', async () => {
        await film({}, async t => { t.h.app.emit('core', 'down'); t.h.app.emit('core', 'up'); await t.h.settle(); assert.strictEqual(t.prepares.length, 0); });
        await film({ http: true }, async t => { await t.restart(); assert.strictEqual(t.prepares.length, 0); });
        await film({}, async t => {
            t.time(DUR - 60000, 60000); await t.restart();
            assert.strictEqual(t.prepares.length, 0);
            t.time(AT, 0); t.state('Seeking'); await t.h.settle();
            assert.strictEqual(t.prepares.length, 1, 'a jump back needs it');
        });
    });
    it('a paused film stays paused, also after the dead relay ended it with an error, and while a call has the sound', async () => {
        await film({}, async t => { t.state('Paused'); await t.restart(); assert.deepStrictEqual(t.opens.slice(1).map(x => x.autoplay), [false]); });
        await film({}, async t => { t.state('Paused'); t.error('network'); await t.restart(); assert.deepStrictEqual(t.opens.slice(1).map(x => x.autoplay), [false]); });
        await film({}, async t => { t.m.routePaused = true; t.state('Buffering'); await t.restart(); assert.deepStrictEqual(t.opens.slice(1).map(x => x.autoplay), [false]); });
        await film({}, async t => { t.error('network'); await t.restart(); assert.deepStrictEqual(t.opens.slice(1).map(x => x.autoplay), [true], 'it was playing'); });
        await film({}, async t => { t.error('unsupported_video_codec'); await t.restart(); assert.strictEqual(t.opens.length, 1, 'no cure for that'); });
    });
    it('«Пауза» in motion: nothing is prepared, not even after the stop; «Пуск» does it', () => film({}, async t => {
        t.h.gate.set(false); t.state('Paused'); await t.h.settle();
        await t.restart();
        t.h.gate.set(true); await t.h.settle(); t.h.clk.advance(60000); await t.h.settle();
        assert.deepStrictEqual([t.prepares.length, t.opens.length], [0, 1]);
        t.h.press('pl:toggle'); await t.h.settle();
        assert.deepStrictEqual(t.opens.slice(1).map(x => x.autoplay), [true]);
    }));
    it('the car starts while it is prepared: that session is not opened', () => film({}, async t => {
        let reply = null;
        t.answer = () => new Promise(r => { reply = r; });
        t.h.app.emit('core', 'down'); t.run = RUN2; t.h.app.emit('core', 'up');
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
        t.h.gate.set(false); t.state('Paused');
        reply({ status: 'ready', session: 'c'.repeat(32), startMs: AT, release: RELEASE, relayRun: RUN2 }); await t.h.settle();
        assert.strictEqual(t.opens.length, 1);
        assert.ok(t.cmds.indexOf('pause') >= 0 && t.cmds.indexOf('play') < 0);
    }));
    it('«Только звук» in motion: the sound goes on, no picture', () => film({}, async t => {
        t.h.app.drive.update({ 'playback.drivingMode': 'audioOnly' }); t.h.gate.set(false); await t.h.settle();
        t.cmds.length = 0;
        await t.restart();
        assert.deepStrictEqual(t.opens.slice(1).map(x => x.autoplay), [true]);
        assert.strictEqual(t.h.find('pl:video').props.active, false);
        assert.ok(t.cmds.indexOf('video') >= 0, 'the new session is told');
    }));
    it('the link is away too: tries again; the release is gone: the film plays on, no list opens by itself', () => film({}, async t => {
        const ok = t.answer;
        t.answer = () => fail('unreachable');
        await t.restart();
        assert.deepStrictEqual([t.prepares.length, t.opens.length, t.m.error], [1, 1, null]);
        t.answer = () => fail('expired');
        t.h.clk.advance(RETRY_MS[0]); await t.h.settle();
        t.h.clk.advance(120000); await t.h.settle();
        assert.deepStrictEqual([t.prepares.length, t.opens.length, t.m.error, t.h.top()], [2, 1, null, t.p]);
        t.answer = ok;
    }));
    it('«Повторить» names the release too, takes over from the quiet try, and one pressed while Core is away is not lost', async () => {
        await film({}, async t => {
            const ok = t.answer, signals = [];
            t.answer = (a, x) => { signals.push(x.signal); return new Promise(() => {}); };
            t.away(90000); t.state('Reconnecting');
            t.h.app.emit('core', 'down'); t.run = RUN2; t.h.app.emit('core', 'up');
            for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
            assert.strictEqual(t.prepares.length, 1);
            t.answer = ok; t.h.clk.advance(1);
            t.h.press('pl:retry'); await t.h.settle();
            assert.ok(signals[0].aborted);
            assert.deepStrictEqual([t.prepares.length, t.prepares[1].release, t.opens.length], [2, RELEASE, 2]);
        });
        await film({}, async t => {
            const ok = t.answer;
            t.state('Paused'); t.error('network'); t.answer = () => fail('ECLOSED');
            t.h.press('pl:retry'); await t.h.settle();
            assert.strictEqual(t.m.error.code, 'ECLOSED');
            t.answer = ok; await t.restart();
            assert.deepStrictEqual(t.opens.slice(1).map(x => x.autoplay), [true], 'the user asked for the film');
        });
    });
});
