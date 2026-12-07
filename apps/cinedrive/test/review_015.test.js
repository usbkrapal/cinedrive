// SPDX-License-Identifier: MIT
'use strict';
// Findings of the 0.1.5 release review, with the real screens on the FAKE Core and a FAKE player client: the watched
// place is kept, the knob stays in the content, a start of the car while a film is prepared. Desk only.
const assert = require('assert'), { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const SM = require('../settings_model'), strings = require('../cd_strings');
const { detectDubbing } = require('../../../packages/providers/common/dubbing');

const MOVIE = { tmdbType: 'movie', tmdbId: 900002 }, SHOW = 950001, HOUR = 3600000;
const source = (id, rank, reasons) => ({ sourceId: id, providerId: 'p', title: 'Фикстура ' + id + ' 1080p | D', tracker: 'fixture', seeders: 9, quality: { is3d: false }, acodec: ['aac'], languages: [], voices: [], season: [], dub: detectDubbing({ title: 'Фикстура 2021 | D' }), verdict: { level: 'ok', score: 0, reasons: reasons || [] }, rank: rank });
const LIST = [source('a', 1), source('b', 2), source('c', 3)];

async function harness(fn, o) {
    const h = await startHarness(o || {});
    try {
        const c = h.c = new EventEmitter(), call = h.app.call;
        c.opens = []; c.cmds = [];
        ['video', 'stop', 'pause', 'play', 'seek'].forEach(k => { c[k] = () => { c.cmds.push(k); return Promise.resolve({}); }; });
        c.open = a => { c.opens.push(a); return Promise.resolve({}); };
        h.app.player.ensure = () => Promise.resolve(c);
        h.prepares = []; h.hold = false;
        h.app.call = (name, a, x) => {
            if (name !== 'playback.prepare') return call(name, a, x);
            h.prepares.push(a);
            const ready = { status: 'ready', session: 'c'.repeat(32), startMs: a.startMs || 0, file: { fileIndex: h.prepares.length } };
            return new Promise((res, rej) => {
                h.ready = () => res(ready);
                if (x && x.signal) x.signal.onCancel ? x.signal.onCancel(() => rej(Object.assign(new Error('canceled'), { code: 'canceled' }))) : x.signal.addEventListener('abort', () => rej(Object.assign(new Error('canceled'), { code: 'canceled' })));
                if (!h.hold) h.ready();
            });
        };
        h.app.core.findSources = (a, cb) => {
            const p = { providerId: 'p', type: 'jacred', status: 'ok', count: LIST.length };
            h.searches = (h.searches || 0) + 1;
            h.found = () => { cb.onPartial({ results: h.list || LIST, provider: p }); cb.onDone({ providers: [p], canceled: false }); };
            if (!h.holdSearch) setImmediate(h.found);
            return { started: Promise.resolve({ providers: [p] }), done: Promise.resolve(), cancel() {} };
        };
        h.focus = () => h.host.focus.currentKey;
        h.knob = ev => { h.host.input(ev); h.clk.advance(1); };
        /** Like app.idle() without waiting for a held prepare. */
        h.turn = async () => { for (let i = 0; i < 8; i++) { await new Promise(r => setImmediate(r)); h.clk.advance(20); } };
        /** The open film plays and has reached ms. */
        h.plays = async ms => { ['Resolving', 'Buffering', 'Playing'].forEach(s => c.emit('state', { state: s })); c.emit('time', { posMs: ms, durationMs: HOUR, bufferedMs: 6000 }); await h.turn(); };
        h.sources = async a => { h.app.open('sources', Object.assign({ item: MOVIE, title: 'FIXTURE', autoplay: false, resume: false }, a || {})); await h.turn(); return h.top(); };
        await fn(h);
        assert.deepStrictEqual(h.k.errors, []);
    } finally { await h.stop(); }
}

describe('review 0.1.5: the watched place is kept', () => {
    it('«Смотреть», Back, another source: goes on from the place; then from the newer one; the note says it', () => harness(async h => {
        await h.sources();
        h.press('src:0'); await h.turn();
        assert.strictEqual(h.prepares[0].startMs, 0);
        await h.plays(688000);
        h.host.back('test'); await h.turn();
        assert.ok(/продолжится с 11:28/.test(h.find('src:status').props.text), h.find('src:status').props.text);
        h.press('src:1'); await h.turn();
        assert.strictEqual(h.prepares[1].startMs, 688000);
        await h.plays(900000);
        h.press('pl:back'); await h.turn();
        assert.ok(/продолжится с 15:00/.test(h.find('src:status').props.text));
        h.press('src:2'); await h.turn();
        assert.strictEqual(h.prepares[2].startMs, 900000);
        await h.plays(HOUR - 1000);
        h.host.back('test'); await h.turn();
        assert.ok(!/продолжится/.test(h.find('src:status').props.text), 'watched to the end');
        h.press('src:0'); await h.turn();
        assert.strictEqual(h.prepares[3].startMs, 0);
    }));
    it('a source that does not play keeps the place for the next one; «Продолжать с места остановки» off: from the start', () => harness(async h => {
        (await h.sources()).continueAt(600000);
        h.press('src:0'); await h.turn();
        h.c.emit('state', { state: 'Resolving' }); h.c.emit('state', { state: 'Error', reason: 'unsupported_video_codec' }); await h.turn();
        h.host.back('test'); await h.turn();
        h.press('src:1'); await h.turn();
        assert.strictEqual(h.prepares[1].startMs, 600000);
        await h.app.call('settings.set', { values: { 'player.resume': false } }); await h.turn();
        await h.plays(700000);
        h.host.back('test'); await h.turn();
        h.press('src:2'); await h.turn();
        assert.strictEqual(h.prepares[2].startMs, 0);
    }));
    it('series: a half-watched episode goes on from its place; another one opened for seconds does not take «Продолжить» away', () => harness(async h => {
        const save = (episode, posMs) => h.app.call('library.progress.save', { item: { tmdbType: 'tv', tmdbId: SHOW, season: 1, episode: episode }, posMs: posMs, durationMs: 900000, title: 'FIXTURE' });
        await save(2, 700000); await save(1, 5000);
        h.app.open('details', { tmdbType: 'tv', tmdbId: SHOW }); await h.settle();
        assert.strictEqual(h.find('det:continue').props.label, 'Продолжить S1E2');
        assert.strictEqual(h.focus(), 'det:continue');
        for (const x of [[2, undefined], [1, 0], [3, 0]]) {
            const n = h.prepares.length;
            h.press('det:ep' + x[0]); await h.turn();
            h.press('src:0'); await h.turn();
            assert.strictEqual(h.prepares[n].item.episode, x[0]);
            assert.strictEqual(h.prepares[n].startMs, x[1], 'episode ' + x[0]);
            h.host.back('test'); h.host.back('test'); await h.settle();
        }
    }));
});

describe('review 0.1.5: the knob stays in the content', () => {
    it('Sources: after the film, a cancel and a failure the focus is on the row that was pressed, also when the rows moved', () => harness(async h => {
        const s = await h.sources();
        h.press('src:1'); await h.turn(); await h.plays(5000);
        s.model.byId.set('new', source('new', 0));                    // found while the film played
        h.host.refresh(s);
        h.host.back('test'); await h.turn();
        assert.strictEqual(h.focus(), 'src:2');
        assert.strictEqual(h.find('src:2:played:t').props.text, 'Сейчас смотрели');
        h.hold = true;
        h.press('src:1'); await h.turn();
        assert.strictEqual(h.focus(), 'src:prep:cancel');
        h.knob({ press: 'short' }); await h.turn();
        assert.deepStrictEqual([h.focus(), !!h.find('src:prep')], ['src:1', false]);
        const call = h.app.call;
        h.app.call = (n, a, x) => (n === 'playback.prepare' ? Promise.reject(Object.assign(new Error('x'), { code: 'timeout' })) : call(n, a, x));
        h.press('src:3'); await h.turn();
        assert.strictEqual(h.focus(), 'src:3');
    }));
    it('Sources: «Найти другую озвучку» goes to the row below the one just watched', () => harness(async h => {
        await h.sources();
        h.press('src:0'); await h.turn(); await h.plays(60000);
        h.c.emit('info', { audio: [{ index: 1, codec: 'aac', lang: 'rus', selected: true }] }); await h.turn();
        h.press('pl:audio'); h.press('pl:list:find'); await h.turn();
        assert.deepStrictEqual([h.top().id, h.focus()], ['sources', 'src:1']);
    }));
    it('Sources: a tilt down from every button of the head leads to the first source, up and down never to the rail', () => harness(async h => {
        await h.sources();
        ['src:sort', 'src:ru', 'src:again'].forEach(key => {
            h.host.focus.memory.delete('src:list');
            h.host.focus.focus(key, 'test'); h.knob({ tilt: 'down' });
            assert.strictEqual(h.focus(), 'src:0', key);
        });
        h.host.focus.focus('src:2', 'test'); h.knob({ tilt: 'down' });
        assert.strictEqual(h.focus(), 'src:2');
        for (let i = 0; i < 6; i++) h.knob({ tilt: 'up' });
        assert.strictEqual(h.focus(), 'hdr:back');
        h.knob({ tilt: 'left' });
        assert.ok(/^rail:/.test(h.focus()), 'left still leads there');
        h.knob({ tilt: 'up' });
        assert.ok(/^rail:/.test(h.focus()), 'and inside it up and down work');
    }));
    it('Search: results get the focus; from the field down: chips, posters, «Показать ещё»; a turn does not jump there', () => harness(async h => {
        const call = h.app.call;
        h.app.call = (n, a, x) => (n !== 'catalog.search' ? call(n, a, x) : Promise.resolve({ page: a.page, totalPages: 3, totalResults: 45, items: Array.from({ length: 20 }, (_, i) => ({ tmdbType: 'movie', tmdbId: 1000 * a.page + i, title: 'FIXTURE ' + i })) }));
        h.app.openSection('search'); await h.turn();
        h.press('search:field'); h.top().press({ id: 'c:с', kind: 'char' }); h.top().press({ id: 'done', kind: 'done' }); await h.turn();
        assert.strictEqual(h.focus(), 'search:c0');
        h.host.focus.focus('search:field', 'test'); h.knob({ rotate: 1 });
        assert.strictEqual(h.focus(), 'search:field');
        h.knob({ tilt: 'down' }); assert.ok(/^search:kind:/.test(h.focus()), h.focus());
        h.knob({ tilt: 'down' }); assert.ok(/^search:c\d+$/.test(h.focus()), h.focus());
        for (let i = 0; i < 8 && h.focus() !== 'search:more'; i++) h.knob({ tilt: 'down' });
        assert.strictEqual(h.focus(), 'search:more');
        h.knob({ tilt: 'down' }); assert.strictEqual(h.focus(), 'search:more', 'nothing below');
        h.knob({ tilt: 'up' }); assert.ok(/^search:c\d+$/.test(h.focus()), h.focus());
    }));
    it('a section opened from the rail: focus in its content; the same section again: to the top', () => harness(async h => {
        await h.settle();
        assert.strictEqual(h.focus(), 'hero:watch');
        h.press('rail:movies'); await h.settle();
        assert.ok(/^browse:/.test(h.focus()), h.focus());
        h.press('rail:home'); await h.settle();
        assert.strictEqual(h.focus(), 'hero:watch');
        const pg = h.find('home:page');
        h.host.scene.layout(); h.host.touch(1, 900, 600); h.host.touch(2, 900, 300); h.host.touch(3, 900, 300); h.clk.advance(1);
        assert.ok(pg.state.scroll > 0);
        h.press('rail:home'); await h.settle();
        assert.strictEqual(h.find('home:page').state.scroll, 0);
    }));
    it('after the first-run wizard and on error pages the focus is in the content', async () => {
        await harness(async h => {
            assert.strictEqual(h.top().id, 'wizard');
            h.top().go('finish'); h.press('wz:go'); await h.settle();
            assert.strictEqual(h.top().id, 'home');
            assert.ok(!/^rail:/.test(h.focus()), h.focus());
        }, { profile: 'empty' });
        await harness(async h => {
            h.app.open('person', { personId: 1, name: 'FIXTURE' }); await h.settle();
            assert.strictEqual(h.focus(), 'person:retry');
            h.app.open('details', { tmdbType: 'movie', tmdbId: 1 }); await h.settle();
            assert.strictEqual(h.focus(), 'det:retry');
        });
    });
});

describe('review 0.1.5: the English interface', () => {
    it('every Russian string has an English one without Russian letters', () => {
        const same = ['app.name', 'details.episode', 'settings.lang.ru', 'settings.lang.en', 'about.tmdbEn', 'diag.err', 'consent.en'];      // names and patterns; the last one is the English summary under the Russian agreement
        assert.deepStrictEqual(Object.keys(strings.RU).filter(k => !(k in strings.EN) && same.indexOf(k) < 0), []);
        assert.deepStrictEqual(Object.keys(strings.EN).filter(k => /[а-яё]/i.test(strings.EN[k]) && !/^kbd\./.test(k)), []);
        const vars = s => (s.match(/\{\w+\}/g) || []).sort().join();
        assert.deepStrictEqual(Object.keys(strings.EN).filter(k => strings.RU[k] !== undefined && vars(strings.EN[k]) !== vars(strings.RU[k])), []);
        assert.strictEqual(strings.formatSize(1.5 * 1073741824, 'en'), '1.5 GB');
    });
    it('the wizard: English also sets the catalogue; an empty address is named', () => harness(async h => {
        h.press('wz:lang:en'); await h.settle();
        assert.deepStrictEqual([h.app.settings['tmdb.language'], h.find('wz:h').props.text], ['en-US', 'How to set up?']);
        h.press('wz:two'); h.press('wz:save');
        assert.strictEqual(h.find('toast:label').props.text, 'Enter the JacRed address');
    }, { profile: 'empty' }));
    it('withdrawing the agreement leaves the focus on «Пауза»', () => harness(async h => {
        assert.ok(await h.app.driveOn({ 'playback.vimConsent': { version: SM.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' }));
        h.app.openSection('settings'); await h.settle(); h.press('set:cat:player');
        h.press('set:drive:revoke'); await h.settle();
        assert.deepStrictEqual([h.focus(), h.find('set:drive:revoke')], ['set:drive:pause', null]);
    }));
});

describe('review 0.1.5: HEVC reasons in words', () => {
    it('never the engine\'s own word', () => harness(async h => {
        h.list = ['setting', 'player', 'allowed'].map((d, i) => source('h' + i, i, [{ code: 'hevc_gated', severity: 'minus', detail: d }]));
        await h.sources();
        assert.deepStrictEqual([0, 1, 2].map(i => h.find('src:' + i + ':reason').props.text), ['HEVC: отключено в настройках', 'HEVC: плеер его не поддерживает', 'HEVC: может не воспроизвестись']);
    }));
});

describe('review 0.1.5: the car drives in «Пауза» while a film is prepared (ADR-0020)', () => {
    const drive = async (h, on) => { h.gate.set(!on); await h.turn(); };
    /** Parked, the film opened paused, and it waits for «Пуск». */
    const waits = h => {
        assert.strictEqual(h.top().id, 'player');
        assert.strictEqual(h.c.opens[h.c.opens.length - 1].autoplay, false);
        ['Resolving', 'Buffering', 'Ready', 'Paused'].forEach(s => h.c.emit('state', { state: s }));
        assert.ok(h.top().model.movingPaused);
        h.c.cmds.length = 0; h.press('pl:toggle');
        assert.deepStrictEqual(h.c.cmds, ['play']);
    };
    it('picked while parked, the car starts and stops, then the session is ready', () => harness(async h => {
        await h.sources(); h.hold = true;
        h.press('src:0'); await h.turn();
        await drive(h, true); await drive(h, false);
        h.ready(); await h.turn();
        waits(h);
    }));
    it('picked in motion, ready after the stop', () => harness(async h => {
        await h.sources(); h.hold = true;
        await drive(h, true); h.press('src:0'); await h.turn(); await drive(h, false);
        h.ready(); await h.turn();
        waits(h);
    }));
    it('a pick after the drive plays; so does one in «Только звук»', () => harness(async h => {
        await h.sources(); await drive(h, true); await drive(h, false);
        h.press('src:0'); await h.turn();
        assert.strictEqual(h.c.opens[0].autoplay, true);
        h.host.back('test');
        assert.ok(await h.app.driveOn({ 'playback.drivingMode': 'audioOnly' }));
        h.hold = true; h.press('src:1'); await h.turn(); await drive(h, true); await drive(h, false); h.ready(); await h.turn();
        assert.strictEqual(h.c.opens[1].autoplay, true);
    }));
    ['after the end', 'during the search', 'while it is prepared', 'never'].forEach(when => it('the next episode by itself, the car drives: ' + when, () => harness(async h => {
        const like = { item: { tmdbType: 'tv', tmdbId: SHOW, season: 1, episode: 1 } };
        h.list = [source('pack S01', 1, [{ code: 'episode_match', severity: 'plus' }])];
        await h.sources(like);
        h.press('src:0'); await h.turn(); await h.plays(HOUR - 1000);
        const go = async () => { await drive(h, true); await drive(h, false); };
        h.hold = h.holdSearch = true;
        h.c.emit('state', { state: 'Ended' });
        if (when === 'after the end') await go();
        h.clk.advance(1600); await h.turn();
        assert.strictEqual(h.top().id, 'sources');
        if (when === 'during the search') await go();
        h.found(); await h.turn();
        assert.strictEqual(h.prepares.length, 2);
        if (when === 'while it is prepared') await go();
        h.ready(); await h.turn();
        if (when === 'never') assert.strictEqual(h.c.opens[1].autoplay, true); else waits(h);
    })));
    it('«Фильтр»: the genre list answers after the start: nothing is searched until the stop', () => harness(async h => {
        const call = h.app.call, sent = [];
        let genres = null;
        h.app.call = (n, a, x) => { if (/^catalog\.(genres|discover)$/.test(n)) sent.push(n); return n === 'catalog.genres' ? new Promise(res => { genres = () => call(n, a, x).then(res); }) : call(n, a, x); };
        h.app.openSection('filter'); await h.turn();
        h.gate.set(false); genres(); await h.settle();
        assert.deepStrictEqual(sent, ['catalog.genres']);
        h.gate.set(true); await h.settle();
        assert.deepStrictEqual(sent, ['catalog.genres', 'catalog.discover']);
        assert.ok(h.find('flt:c0'));
    }));
});
