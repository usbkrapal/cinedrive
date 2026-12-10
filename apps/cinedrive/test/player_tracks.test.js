// SPDX-License-Identifier: MIT
'use strict';
// The player's audio list (player_tracks.js, audio_tracks.js): what it shows, choosing a track, what closes it, the off
// switch in motion, files whose default track (or all of them) the player cannot play, the «Язык озвучки» setting.
// FAKE Core, FAKE player client, FAKE clock and renderer link; desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness, assertInsideSafe } = require('./harness');
const { HIDE_MS } = require('../player_osd');
const T = require('../audio_tracks');
const SM = require('../settings_model');
const P = require('../../../packages/player_client/player_schemas');

const MOVIE = { tmdbType: 'movie', tmdbId: 900002 }, EPISODE = { tmdbType: 'tv', tmdbId: 950001, season: 1, episode: 1 };
const DUR = 6000000;
const tr = (index, lang, codec, more) => Object.assign({ index: index, lang: lang, codec: codec, channels: 2, default: false, selected: false }, more || {});
// FIXTURE files; `selected` as the real player does it: the first AAC track (docs/PLAYER.md §4.3)
const THREE = [tr(1, 'rus', 'aac', { selected: true, default: true }), tr(2, 'rus', 'ac3', { channels: 6 }), tr(3, 'eng', 'aac')];
const ONE = [tr(1, 'rus', 'aac', { selected: true, default: true })];
const NONE_OK = [tr(1, 'rus', 'ac3', { channels: 6, default: true }), tr(2, 'eng', 'dts', { channels: 6 })];

/** A film at 10:00; o: {audio, mode, parked: false (moving), item, set (settings), args (player args)} */
async function film(o, fn) {
    const h = await startHarness({});
    try {
        if (o.mode === 'videoForPassengers') await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': o.mode });
        else if (o.mode) await h.app.driveOn({ 'playback.drivingMode': o.mode });
        if (o.set) { await SM.save(h.app, o.set); await h.settle(); }
        if (o.parked === false) h.gate.set(false);
        const c = new EventEmitter(), call = h.app.call, prepared = [];
        c.opens = []; c.cmds = [];
        if (o.caps) c.hello = { caps: o.caps };
        ['video', 'stop', 'pause', 'play', 'seek'].forEach(n => { c[n] = () => { c.cmds.push(n); return Promise.resolve({}); }; });
        c.open = a => { c.opens.push(a); return Promise.resolve({}); };
        h.app.player.ensure = () => Promise.resolve(c);
        h.app.call = (name, a, x) => {
            if (name !== 'playback.prepare') return call(name, a, x);
            prepared.push(a);
            return o.refuse ? Promise.reject(Object.assign(new Error('FIXTURE'), { code: 'unreachable' })) : Promise.resolve({ status: 'ready', session: 'c'.repeat(32), startMs: a.startMs });
        };
        if (o.before) o.before(h);
        h.app.open('player', Object.assign({ session: 'b'.repeat(32), startMs: 600000, title: 'FIXTURE', sourceId: 'FIXTURE', item: o.item || MOVIE }, o.args || {}));
        await h.settle();
        c.emit('state', { state: 'Resolving' });
        c.emit('info', { durationMs: DUR, audio: o.audio, subs: [] });
        c.emit('video', { path: '/dev/shm/mgu-video-cinedrive' });
        if (o.error) { c.emit('playerError', { code: o.error, detail: o.detail }); c.emit('state', { state: 'Error' }); } else c.emit('state', { state: 'Playing' });
        c.emit('time', { posMs: 600000, durationMs: DUR, bufferedMs: 6000 });
        await h.settle();
        const t = {
            h: h, c: c, p: h.top(), prepared: prepared,
            open: () => !!h.find('pl:list'),
            text: k => h.find(k).props.text,
            focus: () => { const n = h.host.focus.current(); return n && n.key; },
            tap(x, y) { h.host.touch(1, x, y); h.clk.advance(20); h.host.touch(3, x, y); h.clk.advance(1); },
            tapKey(k) { h.host.scene.layout(); const f = h.find(k).frame; t.tap(f.x + f.w / 2, f.y + f.h / 2); },
            input(ev) { h.host.input(ev); h.clk.advance(1); },
            toast: () => (h.host._toast ? h.host._toast.text : '')
        };
        await fn(t);
    } finally { await h.stop(); }
}

describe('audio list: what it shows', () => {
    it('every track: language, number, codec, channels; a mark on the one that sounds; AC3 greyed with the reason', () => film({ audio: THREE }, t => {
        assert.ok(!t.open(), 'nothing opens by itself when the default track plays');
        t.tapKey('pl:audio');
        assert.ok(t.open());
        assert.deepStrictEqual([0, 1, 2].map(i => [t.text('pl:track' + i + ':name'), t.text('pl:track' + i + ':info')]), [
            ['Русский', 'Дорожка 1 · AAC · стерео'], ['Русский', 'AC3 · 5.1 · пока не поддерживается'], ['Английский', 'Дорожка 3 · AAC · стерео']]);
        assert.deepStrictEqual([0, 1, 2].map(i => !!t.h.find('pl:track' + i + ':mark:dot')), [true, false, false]);
        assert.strictEqual(t.focus(), 'pl:track0');
        const dim = t.h.host.theme.colors.textDim;
        assert.strictEqual(t.h.find('pl:track1:name').props.color, dim);
        const info = t.h.find('pl:track1:info');
        assert.ok(t.h.host.text.measure(info.props.text, info.props.style) <= info.props.width, 'the reason is not cut');
        assertInsideSafe(t.h.lines(), t.h.host.view.safe);
        t.h.host.focus.focusables().forEach(n => assert.ok(n.frame.h >= 88, n.key));
        assert.ok(t.h.lines().some(l => /^VIDEO /.test(l)), 'the film stays on screen');
        assert.deepStrictEqual(t.c.cmds.filter(x => x !== 'video'), [], 'and plays on');
    }));
    it('a track title is shown when the player sends one; unknown languages are not guessed', () => film({ audio: [tr(1, 'rus', 'aac', { selected: true, title: 'Дубляж' }), tr(2, 'und', 'aac'), tr(3, '', 'aac', { channels: 1 }), tr(4, 'xyz', 'aac', { channels: 3 })] }, t => {
        t.h.press('pl:audio');
        assert.deepStrictEqual([0, 1, 2, 3].map(i => t.text('pl:track' + i + ':name')), ['Русский · Дубляж', 'Язык не указан', 'Язык не указан', 'XYZ']);
        assert.ok(/моно$/.test(t.text('pl:track2:info')) && /3 кан\.$/.test(t.text('pl:track3:info')));
    }));
    it('one track: the button is there, the list has it and «Найти другую озвучку»; no sound at all says so', () => film({ audio: ONE }, t => {
        assert.strictEqual(t.text('pl:audio:label'), 'RUS');
        t.h.press('pl:audio');
        assert.ok(t.h.find('pl:track0') && !t.h.find('pl:track1') && t.h.find('pl:list:find'));
        t.input({ press: 'long' });
        t.c.emit('info', { durationMs: DUR, audio: [], subs: [] }); t.h.clk.advance(1);
        assert.strictEqual(t.text('pl:audio:label'), 'Звук');
        t.h.press('pl:audio');
        assert.strictEqual(t.text('pl:list:none'), 'В этом файле нет звука');
        assert.strictEqual(t.focus(), 'pl:list:find');
    }));
    it('«Найти другую озвучку» is always in sight; a list that scrolls ends inside a row', async () => {
        for (const n of [1, 3, 4, 5, 6, 7]) for (const mode of [undefined, 'videoForPassengers']) await film({ audio: Array.from({ length: n }, (x, i) => tr(i, 'rus', 'aac', { selected: i === 0 })), mode: mode }, t => {
            t.h.press('pl:audio'); t.h.host.scene.layout();
            const s = t.h.find('pl:list:scroll').frame, f = t.h.find('pl:list:find').frame, p = t.h.find('pl:list:panel').frame, end = s.y + s.h, what = n + ' ' + mode;
            assert.ok(f.y >= end && f.y + f.h <= p.y + p.h, what);
            const rows = Array.from({ length: n }, (x, i) => t.h.find('pl:track' + i).frame), last = rows[n - 1];
            if (last.y + last.h > end) assert.ok(rows.some(r => r.y + 24 <= end && r.y + r.h - 24 >= end), what + ': cut inside a row');
        });
    });
    it('64 tracks: the knob reaches the last one, scrolled into the panel', () => film({ audio: Array.from({ length: 64 }, (x, i) => tr(i, 'rus', 'aac', { selected: i === 0 })) }, t => {
        t.h.press('pl:audio');
        t.input({ rotate: 63 });
        assert.strictEqual(t.focus(), 'pl:track63');
        const f = t.h.find('pl:track63').frame, v = t.h.find('pl:list:scroll').frame;
        assert.ok(f.y >= v.y && f.y + f.h <= v.y + v.h);
        assertInsideSafe(t.h.lines(), t.h.host.view.safe);
    }));
});

describe('audio list: choosing and closing', () => {
    it('a track: the same file and film position, the track by its place; the mark moves', () => film({ audio: THREE }, async t => {
        t.c.emit('time', { posMs: 754000, durationMs: DUR });
        t.tapKey('pl:audio'); t.tapKey('pl:track2'); await t.h.settle();
        assert.ok(!t.open());
        assert.deepStrictEqual([t.prepared.length, t.prepared[0].startMs, t.c.opens[1].startMs, t.c.opens[1].audioTrack], [1, 754000, 754000, 2]);
        t.c.emit('state', { state: 'Playing' });
        t.h.press('pl:audio');
        assert.ok(t.h.find('pl:track2:mark:dot') && !t.h.find('pl:track0:mark:dot'));
    }));
    it('the track that sounds only closes the list; one the player cannot play says why and changes nothing', () => film({ audio: THREE }, async t => {
        t.h.press('pl:audio'); t.input({ rotate: 1 }); t.input({ press: 'short' }); await t.h.settle();
        assert.ok(t.open());
        assert.strictEqual(t.toast(), 'Звук AC3 пока не поддерживается');
        t.input({ rotate: -1 }); t.input({ press: 'short' }); await t.h.settle();
        assert.ok(!t.open());
        assert.strictEqual(t.prepared.length, 0);
    }));
    it('closed by Back, a long press, a tilt to the left, the cross and a tap outside; never by a tap on the panel', () => film({ audio: THREE }, t => {
        const closes = { back: () => t.h.host.back('hmi-button'), long: () => t.input({ press: 'long' }), tilt: () => t.input({ tilt: 'left' }), cross: () => t.tapKey('pl:list:close'), outside: () => t.tap(600, 400), 'over a control': () => t.tapKey('pl:toggle') };
        Object.keys(closes).forEach(k => {
            t.h.press('pl:audio');
            t.tapKey('pl:list:title');
            assert.ok(t.open(), k);
            closes[k](); t.h.clk.advance(1);
            assert.ok(!t.open(), k);
            assert.strictEqual(t.h.top(), t.p, k + ' stays in the player');
            assert.strictEqual(t.focus(), 'pl:audio', k);
        });
        assert.deepStrictEqual(t.c.cmds.filter(x => x !== 'video'), []);
    }));
    it('the panels stay while it is open and hide ' + HIDE_MS / 1000 + ' s after it closed', () => film({ audio: THREE }, t => {
        t.h.press('pl:audio'); t.h.clk.advance(5 * HIDE_MS);
        assert.ok(t.open() && t.h.find('pl:osd').isShown());
        t.input({ press: 'long' }); t.h.clk.advance(HIDE_MS - 100);
        assert.ok(t.h.find('pl:osd').isShown());
        t.h.clk.advance(200);
        assert.ok(!t.h.find('pl:osd').isShown());
    }));
    it('at the end of an episode the next one waits until the list is closed', () => film({ audio: THREE, item: EPISODE }, t => {
        t.h.press('pl:audio'); t.c.emit('state', { state: 'Ended' }); t.h.clk.advance(10000);
        assert.ok(t.open() && t.h.top() === t.p);
        t.input({ press: 'long' }); t.h.clk.advance(1600);
        assert.notStrictEqual(t.h.top(), t.p);
    }));
});

describe('audio list in motion (ADR-0020)', () => {
    it('mode 3: the off switch stays above the list, acts on the first touch, and is one tilt away', () => film({ audio: THREE, mode: 'videoForPassengers' }, async t => {
        t.h.press('pl:audio'); t.h.gate.set(false); t.h.clk.advance(1);
        t.h.host.scene.layout();
        const off = t.h.find('pl:vimOff').frame, panel = t.h.find('pl:list:panel').frame;
        assert.ok(t.open() && t.h.find('pl:vimOff').isShown() && off.y + off.h <= panel.y, JSON.stringify([off, panel]));
        t.input({ rotate: 2 }); t.input({ tilt: 'up' });
        assert.strictEqual(t.focus(), 'pl:vimOff');
        t.tapKey('pl:vimOff'); await t.h.settle();
        assert.strictEqual(t.h.app.settings['playback.drivingMode'], 'pause');
        assert.ok(!t.h.lines().some(l => /^VIDEO /.test(l)), 'no picture');
    }));
    ['pause', 'audioOnly'].forEach(mode => it(mode + ': works like the audio button did; looking for another source does not', () => film({ audio: THREE, mode: mode, parked: false }, async t => {
        t.h.press('pl:audio');
        t.h.press('pl:list:find');
        assert.strictEqual(t.h.top(), t.p);
        assert.strictEqual(t.toast(), 'Недоступно в движении');
        t.h.press('pl:track2'); await t.h.settle();
        assert.strictEqual(t.c.opens[1].autoplay, mode === 'audioOnly');
    })));
    it('nothing opens by itself while moving', () => film({ audio: [tr(1, 'rus', 'ac3', { default: true }), tr(2, 'eng', 'aac', { selected: true })], mode: 'videoForPassengers', parked: false }, t => {
        assert.ok(!t.open());
        assert.ok(/^Основная дорожка \(Русский, AC3\)/.test(t.toast()), t.toast());
    }));
});

describe('tracks the player cannot play', () => {
    it('the default track: the message names it and what plays instead, with the list', () => film({ audio: [tr(1, 'rus', 'ac3', { default: true }), tr(2, 'eng', 'aac', { selected: true })] }, t => {
        assert.ok(t.open());
        assert.strictEqual(t.text('pl:list:msg'), 'Основная дорожка (Русский, AC3) пока не поддерживается. Играет: Английский.');
        assert.strictEqual(t.focus(), 'pl:track1');
        t.input({ press: 'long' });
        assert.strictEqual(t.focus(), 'pl:toggle');
        t.c.emit('info', { durationMs: DUR, audio: t.p.model.info.audio, subs: [] });
        assert.ok(!t.open(), 'told once');
    }));
    it('none: the message, the greyed list and «Найти другую озвучку» in focus; no error card over it', () => film({ audio: NONE_OK, error: 'unsupported_audio_codec' }, t => {
        assert.ok(t.open());
        assert.strictEqual(t.text('pl:list:msg'), 'Этот файл не воспроизвести: звук AC3, DTS пока не поддерживается. Найдите другую озвучку.');
        assert.strictEqual(t.focus(), 'pl:list:find');
        assert.ok(!t.h.find('pl:statusBox').isShown());
        t.h.clk.advance(3000);
        assert.ok(!t.h.find('pl:statusBox').isShown(), 'also after the waiting tick');
        assertInsideSafe(t.h.lines(), t.h.host.view.safe);
        t.input({ press: 'long' });
        assert.ok(t.h.find('pl:statusBox').isShown() && t.h.find('pl:audio'), 'the error card is back, with the way to the list');
    }));
    it('«Найти другую озвучку» goes back to the list the film came from and goes on from the same place', () => film({ audio: ONE, before: h => h.app.open('sources', { item: MOVIE, title: 'FIXTURE', autoplay: false }) }, async t => {
        const list = t.h.host.nav.entries[t.h.host.nav.depth - 2].screen;
        t.c.emit('time', { posMs: 754000, durationMs: DUR });
        t.h.press('pl:audio'); t.h.press('pl:list:find'); await t.h.settle();
        assert.strictEqual(t.h.top(), list);
        assert.ok(t.c.cmds.indexOf('stop') >= 0);
        assert.ok(/12:34/.test(t.text('src:status')), t.text('src:status'));
        t.h.press('src:0'); await t.h.settle();
        assert.strictEqual(t.prepared[0].startMs, 754000);
    }));
    it('... after the end it starts from the beginning', () => film({ audio: ONE, before: h => h.app.open('sources', { item: MOVIE, title: 'FIXTURE', autoplay: false }) }, async t => {
        t.c.emit('time', { posMs: DUR - 1000, durationMs: DUR }); t.c.emit('state', { state: 'Ended' });
        t.h.press('pl:audio'); t.h.press('pl:list:find'); await t.h.settle();
        t.h.press('src:0'); await t.h.settle();
        assert.strictEqual(t.prepared[0].startMs, 0);
    }));
    it('... without one it opens the sources of the film and starts nothing', () => film({ audio: ONE }, async t => {
        t.h.press('pl:audio'); t.h.press('pl:list:find'); await t.h.settle();
        assert.strictEqual(t.h.top().id, 'sources');
        assert.strictEqual(t.prepared.length, 0);
        t.h.press('src:0'); await t.h.settle();
        assert.strictEqual(t.prepared[0].startMs, 600000);
    }));
});

describe('a 0.1.5 player: titles, and the track picked at open (audioLangs)', () => {
    const caps = ['sw', 'audio_cut', 'audio_langs'];
    // a real `info` line of the 0.1.5 player for native/player/test/gen_media.sh's fixture_tracks.mkv
    const real = () => { const v = P.validateEvent('info', JSON.parse(JSON.stringify(require('./fixtures/player_info_tracks.json')))); assert.ok(v.ok, v.field + ' ' + v.reason); return v.value.audio; };
    it('the real event: language names with titles; a long one is cut inside its row', () => film({ audio: real(), caps: caps }, t => {
        // its default track is AC3: the list is open with the message
        assert.deepStrictEqual([0, 1, 2, 4, 5, 6].map(i => t.text('pl:track' + i + ':name')), ['Английский · Original', 'Русский · Дубляж 5.1', 'Русский · Комментарии режиссёра', 'Русский · Дубляж [FIXTURE]', 'Немецкий', 'Язык не указан · Без языка']);
        assert.ok(/^Русский · Профессиональный многоголосый/.test(t.text('pl:track3:name')));
        t.input({ rotate: 3 }); t.h.host.scene.layout();
        const panel = t.h.find('pl:list:panel').frame;
        for (let i = 0; i < 7; i++) {
            const n = t.h.find('pl:track' + i + ':name'), row = t.h.find('pl:track' + i).frame;
            assert.ok(n.frame.w <= n.props.width && n.frame.x + n.frame.w <= panel.x + panel.w && row.h === t.h.find('pl:track0').frame.h, 'row ' + i);
        }
        assert.ok(t.h.host.text.ellipsize(t.text('pl:track3:name'), t.h.find('pl:track3:name').props.style, t.h.find('pl:track3:name').props.width).length > 'Русский · Профессиональный'.length);
        assertInsideSafe(t.h.lines(), t.h.host.view.safe);
    }));
    it('the wanted language goes with open; the file is opened once, whatever `info` says', async () => {
        const langs = (o, want) => film(Object.assign({ audio: real(), caps: caps }, o), t => {
            assert.deepStrictEqual(t.c.opens.map(x => [x.audioLangs, x.audioTrack]), [[want, undefined]]);
            assert.strictEqual(t.prepared.length, 0);
        });
        await langs({}, ['ru']);
        await langs({ set: { 'player.audioLang': 'any' } }, []);
        await langs({ set: { 'player.audioLang': 'original' } }, []);
        await langs({ set: { 'player.audioLang': 'original' }, args: { details: { originalLanguage: 'ja' } } }, ['ja']);
        await langs({ args: { trackLang: 'uk' } }, ['uk']);
    });
    it('a track from the list goes by its place; a retry without one asks by language again', async () => {
        await film({ audio: THREE, caps: caps }, async t => {
            t.h.press('pl:audio'); t.h.press('pl:track2'); await t.h.settle();
            assert.deepStrictEqual([t.c.opens[1].audioTrack, t.c.opens[1].audioLangs], [2, undefined]);
        });
        await film({ audio: ONE, caps: caps, error: 'network' }, async t => {
            t.h.press('pl:retry'); await t.h.settle();
            assert.deepStrictEqual([t.c.opens[1].audioTrack, t.c.opens[1].audioLangs], [undefined, ['ru']]);
        });
    });
    it('only a commentary can be played: the list says so, nothing is marked, the user may choose it', () => film({ audio: [tr(1, 'eng', 'ac3', { default: true }), tr(2, 'eng', 'aac', { title: 'Commentary' })], caps: caps, error: 'unsupported_audio_codec' }, async t => {
        assert.ok(t.open());
        assert.ok(/только дорожку с комментариями/.test(t.text('pl:list:msg')), t.text('pl:list:msg'));
        assert.ok(!t.h.find('pl:track1:mark:dot'));
        assert.strictEqual(t.focus(), 'pl:list:find');
        t.h.press('pl:track1'); await t.h.settle();
        assert.deepStrictEqual(t.c.opens.map(x => x.audioTrack), [undefined, 1]);
    }));
    it('a player without the capability gets no audioLangs', () => film({ audio: THREE, caps: ['sw', 'audio_cut'] }, t => assert.ok(!('audioLangs' in t.c.opens[0]))));
});

describe('the language setting picks the track', () => {
    const ENG_FIRST = [tr(1, 'eng', 'aac', { selected: true, default: true }), tr(2, 'rus', 'ac3'), tr(3, 'rus', 'aac')];
    it('Russian by default: the playable Russian track, from the same place', () => film({ audio: ENG_FIRST }, t => {
        assert.deepStrictEqual([t.c.opens.length, t.c.opens[1].audioTrack, t.c.opens[1].startMs], [2, 2, 600000]);
        assert.ok(!t.open());
    }));
    it('original: the language TMDB names; any, or no such track: the player\'s own pick', async () => {
        const details = { originalLanguage: 'ja' };
        await film({ audio: ENG_FIRST.concat(tr(4, 'jpn', 'aac')), set: { 'player.audioLang': 'original' }, args: { details: details } }, t => assert.strictEqual(t.c.opens[1].audioTrack, 3));
        await film({ audio: ENG_FIRST, set: { 'player.audioLang': 'original' } }, t => assert.strictEqual(t.c.opens.length, 1));
        await film({ audio: ENG_FIRST, set: { 'player.audioLang': 'any' } }, t => assert.strictEqual(t.c.opens.length, 1));
        await film({ audio: [tr(1, 'eng', 'aac', { selected: true }), tr(2, 'rus', 'dts')] }, t => assert.strictEqual(t.c.opens.length, 1));
    });
    it('the switch fails: the film goes on as it is, no error card', () => film({ audio: ENG_FIRST, refuse: true }, t => {
        assert.strictEqual(t.p.model.error, null);
        assert.strictEqual(t.toast(), 'Не удалось включить дорожку на нужном языке');
        assert.strictEqual(t.c.opens.length, 1);
    }));
    /** The second session as the player reports it: `info`, then refused or on its way. */
    const second = (t, audio) => { t.c.emit('state', { state: 'Resolving' }); t.c.emit('info', { durationMs: DUR, audio: audio, subs: [] }); t.c.emit('state', { state: 'Connecting' }); t.c.emit('state', { state: 'Buffering' }); };
    const refused = t => { t.c.emit('playerError', { code: 'unsupported_audio_codec' }); t.c.emit('state', { state: 'Error' }); };
    it('the player refuses that track: the one before it plays again, once, without an error card', () => film({ audio: ENG_FIRST }, async t => {
        second(t, ENG_FIRST); refused(t); await t.h.settle();
        assert.deepStrictEqual(t.c.opens.map(x => [x.audioTrack, x.autoplay]), [[undefined, true], [2, true], [undefined, true]]);
        assert.strictEqual(t.toast(), 'Не удалось включить дорожку на нужном языке');
        assert.strictEqual(t.p.model.error, null);
        second(t, ENG_FIRST); await t.h.settle();
        assert.strictEqual(t.c.opens.length, 3, 'not tried again');
        refused(t); await t.h.settle();
        assert.strictEqual(t.c.opens.length, 3, 'no loop');
        assert.ok(t.h.find('pl:statusBox').isShown());
    }));
    it('a track picked in the list while paused, then refused: back to the one before, still paused', () => film({ audio: THREE }, async t => {
        t.c.emit('state', { state: 'Paused' });
        t.h.press('pl:audio'); t.h.press('pl:track2'); await t.h.settle();
        assert.deepStrictEqual([t.c.opens[1].audioTrack, t.c.opens[1].autoplay], [2, false]);
        second(t, THREE); refused(t); await t.h.settle();
        assert.deepStrictEqual([t.c.opens[2].audioTrack, t.c.opens[2].autoplay], [undefined, false]);
        assert.strictEqual(t.p.model.picked, null);
    }));
    it('a pause pressed while the other track is prepared is kept, also before the player reports it', async () => {
        for (const told of [true, false]) await film({ audio: THREE }, async t => {
            let go;
            const call = t.h.app.call;
            t.h.app.call = (name, a, x) => (name === 'playback.prepare' ? new Promise(r => { go = () => r({ status: 'ready', session: 'c'.repeat(32), startMs: a.startMs }); }) : call(name, a, x));
            t.h.press('pl:audio'); t.h.press('pl:track2'); t.h.press('pl:toggle');
            if (told) t.c.emit('state', { state: 'Paused' });
            go(); for (let i = 0; i < 20; i++) await new Promise(setImmediate);
            assert.strictEqual(t.c.opens[1].autoplay, false, 'told: ' + told);
        });
    });
    it('«Повторить» after an error plays', () => film({ audio: ONE, error: 'network' }, async t => {
        t.h.press('pl:retry'); await t.h.settle();
        assert.strictEqual(t.c.opens[1].autoplay, true);
    }));
    it('a refused picture: the error card, no list, no second open; with an unplayable file the list says the error', async () => {
        for (const audio of [ENG_FIRST, [tr(1, 'rus', 'ac3', { default: true }), tr(2, 'eng', 'aac', { selected: true })]]) await film({ audio: audio, error: 'unsupported_video_codec' }, t => {
            assert.ok(!t.open() && t.h.find('pl:statusBox').isShown());
            assert.strictEqual(t.c.opens.length, 1);
        });
        await film({ audio: NONE_OK, error: 'unsupported_video_codec' }, t => assert.ok(/кодек видео/.test(t.text('pl:list:msg')), t.text('pl:list:msg')));
    });
    it('pure: names, choose, wantedLang', () => {
        assert.strictEqual(T.choose(THREE, 'ru'), null);
        assert.strictEqual(T.choose(THREE, 'en').index, 3);
        assert.strictEqual(T.choose(THREE, null), null);
        assert.deepStrictEqual(['ru', 'en'].map(l => T.wantedLang({ 'ui.language': l })), ['ru', 'en']);
        assert.deepStrictEqual(['any', 'original', 'ru'].map(v => T.wantedLang({ 'ui.language': 'en', 'player.audioLang': v })), [null, 'original', 'ru']);
    });
});

// ADR-0033: the 0.1.6 player sends playable + transcode with every track and turns AC-3, DTS ... into AAC itself
describe('a 0.1.6 player: AC3, E-AC3, DTS tracks play', () => {
    const made = (index, lang, codec, more) => tr(index, lang, codec, Object.assign({ playable: true, transcode: true, channels: 6 }, more || {}));
    const MIXED = [made(1, 'rus', 'ac3', { selected: true, default: true }), made(2, 'eng', 'dts'), tr(3, 'eng', 'aac', { playable: true, transcode: false }), made(4, 'ukr', 'eac3', { channels: 8 })];
    const caps = ['sw', 'audio_cut', 'audio_langs', 'audio_transcode'];
    it('the list: not greyed, a number, codec and channels plainly, a mark; «Найти другую озвучку» stays', () => film({ audio: MIXED, caps: caps }, t => {
        assert.ok(!t.open(), 'a Russian AC-3 that plays is no news');
        t.tapKey('pl:audio');
        assert.deepStrictEqual([0, 1, 2, 3].map(i => [t.text('pl:track' + i + ':name'), t.text('pl:track' + i + ':info')]), [
            ['Русский', 'Дорожка 1 · AC3 · 5.1'], ['Английский', 'Дорожка 2 · DTS · 5.1'], ['Английский', 'Дорожка 3 · AAC · стерео'], ['Украинский', 'Дорожка 4 · E-AC3 · 7.1']]);
        const text = t.h.host.theme.colors.text;
        [0, 1, 2, 3].forEach(i => assert.strictEqual(t.h.find('pl:track' + i + ':name').props.color, text, 'not greyed: ' + i));
        assert.deepStrictEqual([0, 1, 2, 3].map(i => !!t.h.find('pl:track' + i + ':mark:dot')), [true, false, false, false]);
        assert.strictEqual(t.focus(), 'pl:track0');
        assert.ok(t.h.find('pl:list:find'));
    }));
    it('a DTS track from the list: the same file from the same place, by its place', () => film({ audio: MIXED, caps: caps }, async t => {
        t.tapKey('pl:audio'); t.tapKey('pl:track1'); await t.h.settle();
        assert.strictEqual(t.toast(), '');
        assert.deepStrictEqual([t.prepared.length, t.c.opens[1].audioTrack, t.c.opens[1].startMs], [1, 1, 600000]);
    }));
    it('«Язык озвучки»: a player without audio_langs gets the Russian AC-3 by the app\'s own choice', () => film({ audio: [tr(1, 'eng', 'aac', { selected: true, default: true, playable: true }), made(2, 'rus', 'ac3')], caps: ['sw', 'audio_cut'] }, t => {
        assert.deepStrictEqual([t.c.opens.length, t.c.opens[1].audioTrack], [2, 1]);
        assert.ok(!t.open());
    }));
    it('a codec still not supported: greyed, the message and the error name it in Russian and in English', async () => {
        const WMA = [tr(1, 'rus', 'wmav2', { default: true, playable: false, transcode: false }), tr(2, 'eng', 'cook', { playable: false })];
        await film({ audio: WMA, caps: caps, error: 'unsupported_audio_codec', detail: 'wmav2' }, t => {
            assert.strictEqual(t.text('pl:list:msg'), 'Этот файл не воспроизвести: звук WMA, RealAudio пока не поддерживается. Найдите другую озвучку.');
            assert.strictEqual(t.text('pl:track0:info'), 'WMA · стерео · пока не поддерживается');
            t.input({ press: 'long' });
            assert.strictEqual(t.text('pl:status'), 'Ошибка воспроизведения: плеер не умеет воспроизводить звук WMA');
        });
        await film({ audio: WMA, caps: caps, error: 'unsupported_audio_codec', detail: 'wmav2', set: { 'ui.language': 'en' } }, t => {
            t.input({ press: 'long' });
            assert.strictEqual(t.text('pl:status'), 'Playback error: the player cannot play WMA sound');
        });
        // a fault of a codec the player knows is no "cannot play"
        await film({ audio: [made(1, 'rus', 'ac3', { default: true })], caps: caps, error: 'unsupported_audio_codec', detail: 'ac3 decoder_init' }, t => {
            if (t.open()) t.input({ press: 'long' });
            assert.strictEqual(t.text('pl:status'), 'Ошибка воспроизведения: кодек звука не поддерживается');
        });
    });
    it('pure: playable from the player when it says so, else AAC only; codec names', () => {
        assert.deepStrictEqual([{ codec: 'ac3', playable: true }, { codec: 'ac3' }, { codec: 'aac', playable: false }, { codec: 'aac' }, {}].map(T.playable), [true, false, false, true, true]);
        assert.deepStrictEqual(['ac3', 'eac3', 'dts', 'truehd', 'pcm_s24le', 'wmav2', 'xyz'].map(c => T.codecName({ codec: c })), ['AC3', 'E-AC3', 'DTS', 'TrueHD', 'PCM', 'WMA', 'XYZ']);
        assert.strictEqual(T.choose(MIXED.map(x => Object.assign({}, x, { selected: x.index === 3 })), 'ru').index, 1);
        assert.ok(P.validateEvent('info', { audio: MIXED }).value.audio.every(x => x.playable === true), 'the client keeps the fields');
    });
});
