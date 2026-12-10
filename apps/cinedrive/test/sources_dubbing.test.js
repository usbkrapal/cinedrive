// SPDX-License-Identifier: MIT
'use strict';
// The dubbing in the list of sources (dub_text.js, screen_sources.js): badges, sound format, «Русские» with the hidden
// count, «Язык озвучки», and which source the next episode may start by itself. FAKE Core, FIXTURE titles; desk only.
const assert = require('assert');
const { EventEmitter } = require('events');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const D = require('../dub_text');
const { sortSources } = require('../screen_sources');
const strings = require('../cd_strings');
const { detectDubbing } = require('../../../packages/providers/common/dubbing');

const EP = { tmdbType: 'tv', tmdbId: 950001, season: 1, episode: 1 };
let n = 0;
/** A source as Core sends it, from a FIXTURE title. */
function source(title, o) {
    const x = o || {};
    return { sourceId: x.id || 'fixture-' + (++n), providerId: 'p', title: title, tracker: x.tracker || 'fixture', seeders: 9, quality: { is3d: false }, acodec: x.acodec || ['aac'], languages: [], voices: [], season: [], dub: detectDubbing({ title: title }),
        verdict: { level: x.level || 'ok', score: 0, reasons: (x.reasons || []).map(c => ({ code: c, severity: 'minus' })) }, rank: x.rank || 0 };
}
async function harness(fn) { const h = await startHarness({}); try { await fn(h); } finally { await h.stop(); } }
/** The sources screen with these results of a finished search. */
async function shown(h, list, args) {
    h.app.core.findSources = (a, cb) => {
        const p = { providerId: 'p', type: 'jacred', status: 'ok', count: list.length };
        setImmediate(() => { cb.onPartial({ results: list, provider: p }); cb.onDone({ providers: [p], canceled: false }); });
        return { started: Promise.resolve({ providers: [p] }), done: Promise.resolve(), cancel() {} };
    };
    h.app.open('sources', Object.assign({ item: EP, title: 'FIXTURE', autoplay: false }, args || {}));
    await h.settle();
    return h.top();
}

describe('dubbing in words', () => {
    const text = (lang, title) => D.dubText({ t: strings.translator(lang) }, detectDubbing({ title: title }));
    it('ru and en, for every kind; not stated is said so', () => {
        const F = 'Фикстура / Fixture (2021) 1080p ';
        [[F + '| D', 'Русский · Дубляж'], [F + '| P', 'Русский · многоголосый'], [F + '| Лицензия', 'Русский · Лицензия'], [F + 'Dub + Original (Eng)', 'Русский · Дубляж + оригинал'], [F + 'Original (Eng) + Sub (Rus)', 'Оригинал · Английский'],
            [F + 'Original', 'Оригинал'], ['Фикстура / 2021 / РУ / BDRip', 'Русский · оригинал'], [F + 'Dub Ukr', 'Украинский · Дубляж'], [F + '| LostFilm', 'Русский · LostFilm'], ['Fixture 2021 RUS 1080p', 'Русский'],
            ['Fixture 2021 Dub 1080p', 'Дубляж · язык не указан'], [F, 'Озвучка не указана']].forEach(x => assert.strictEqual(text('ru', x[0]), x[1], x[0]));
        assert.strictEqual(text('en', F + '| D'), 'Russian · dubbed');
        assert.strictEqual(D.dubText({ t: strings.translator('ru') }, { langs: ['uk', 'en'], kinds: [], original: true }), 'Украинский + оригинал', 'the first language is not the original');
        assert.strictEqual(D.dubText({ t: strings.translator('ru') }, undefined), 'Озвучка не указана', 'a Core without the field');
    });
});

describe('sources list: badges and the «Русские» filter', () => {
    const LIST = [source('Фикстура (2021) 1080p | D', { rank: 1 }), source('Фикстура (2021) 720p | P', { rank: 2, acodec: ['ac3'] }), source('Fixture.2021.1080p', { rank: 3, acodec: [] }), source('Fixture.2021.ENG.1080p', { rank: 4, acodec: ['dts', 'aac'] })];
    it('the dubbing comes first in every row; the sound format only when the title states it', () => harness(async h => {
        await shown(h, LIST);
        assert.deepStrictEqual([0, 1, 2, 3].map(i => h.find('src:' + i + ':badges').children[0].key), [0, 1, 2, 3].map(i => 'src:' + i + ':dub'));
        assert.deepStrictEqual([0, 1, 2, 3].map(i => h.find('src:' + i + ':dub:t').props.text), ['Русский · Дубляж', 'Русский · многоголосый', 'Озвучка не указана', 'Английский']);
        assert.deepStrictEqual([0, 1, 2, 3].map(i => h.find('src:' + i + ':ac:t') && h.find('src:' + i + ':ac:t').props.text), ['Звук AAC', 'Звук AC3', null, 'Звук AAC']);
    }));
    it('the sound badge (ADR-0033): AC3, DTS ... play; an AAC-only player (Core says minus) and an unknown codec do not', () => {
        const app = { t: strings.translator('ru') }, en = { t: strings.translator('en') }, v = (code, severity, detail) => ({ reasons: [{ code: code, severity: severity, detail: detail }] });
        assert.deepStrictEqual(D.soundText(app, ['ac3'], v('audio_ac3', 'info', 'transcode')), { ok: true, text: 'Звук AC3' });
        assert.deepStrictEqual(D.soundText(app, ['ac3'], v('audio_ac3', 'minus', 'transcode')), { ok: true, text: 'Звук AC3' }, 'compat');
        assert.deepStrictEqual(D.soundText(app, ['dts', 'aac'], v('aac_ok', 'plus')), { ok: true, text: 'Звук AAC' });
        assert.deepStrictEqual(D.soundText(en, ['eac3'], null), { ok: true, text: 'E-AC3 sound' });
        assert.deepStrictEqual(D.soundText(app, ['flac'], { reasons: [] }), { ok: true, text: 'Звук FLAC' });
        assert.deepStrictEqual(D.soundText(app, ['ac3'], v('audio_ac3', 'minus')), { ok: false, text: 'Звук AC3 не играет' }, 'a 0.1.5 player');
        assert.deepStrictEqual(D.soundText(en, ['truehd'], v('audio_truehd', 'block')), { ok: false, text: 'TrueHD sound does not play' });
        assert.deepStrictEqual(D.soundText(app, ['wmav2'], v('audio_unknown', 'minus', 'wmav2')), { ok: false, text: 'Звук WMA не играет' });
        assert.strictEqual(D.soundText(app, [], null), null);
    });
    it('the row of a release in AC3 with compat sorting says what the player does', () => harness(async h => {
        await shown(h, [Object.assign(source('Фикстура (2021) 720p AC3 | D', { acodec: ['ac3'], level: 'warn' }), { verdict: { level: 'warn', score: 0, reasons: [{ code: 'audio_ac3', severity: 'minus', detail: 'transcode' }] } })]);
        assert.strictEqual(h.find('src:0:reason').props.text, 'Звук AC3: плеер переводит в AAC');
        assert.strictEqual(h.find('src:0:ac:t').props.text, 'Звук AC3');
    }));
    it('«Русские» hides the rest and says how many; it stays on for the next film; off shows all again', () => harness(async h => {
        const status = () => h.find('src:status').props.text;
        await shown(h, LIST);
        assert.strictEqual(status(), 'Найдено: 4');
        h.press('src:ru');
        assert.ok(h.find('src:1') && !h.find('src:2'));
        assert.strictEqual(status(), 'Найдено: 4 · скрыто 2: русская озвучка не указана');
        assert.strictEqual(h.host.focus.current().key, 'src:ru');
        h.host.back('test');
        await shown(h, LIST.slice(2));
        assert.ok(!h.find('src:0'));
        assert.strictEqual(status(), 'Найдено: 2 · скрыто 2: русская озвучка не указана', 'never an empty list without a reason');
        h.press('src:ru');
        assert.ok(h.find('src:1'));
    }));
    ['ru', 'en'].forEach(lang => it('everything fits the row and the status line, ' + lang, () => harness(async h => {
        await h.app.call('settings.set', { values: { 'ui.language': lang } }); await h.settle();
        const row = (dub, acodec, resolution, hdr, vcodec, level) => Object.assign(source('Fixture 2021'), { dub: dub, acodec: [acodec], quality: { is3d: false, resolution: resolution, hdr: hdr }, vcodec: vcodec, sizeText: '114.2 GB', seeders: 12394, verdict: { level: level, score: 0, reasons: [{ code: 'res_over_1080', severity: 'block', detail: '2160p' }] } });
        const both = { langs: ['ru', 'en'], kinds: ['mvo'], original: true }, list = [row(both, 'eac3', '1080p', null, 'h264', 'warn'), row(both, 'truehd', '2160p', 'Dolby Vision', 'hevc', 'unsupported'),
            row({ langs: ['ru'], kinds: [], original: true, studio: 'Fixture Studio With A Very Long Name For A Voice' }, 'eac3', '1080p', 'HDR10', 'h264', 'warn')];
        const scr = await shown(h, list.concat(Array.from({ length: 150 }, () => source('Фикстура (2021) | D')), Array.from({ length: 40 }, () => source('Fixture 2021'))).map((x, i) => Object.assign(x, { rank: i })));      // Node 8 does not keep the order of equal ranks
        scr.continueAt(3754000); h.press('src:ru'); h.host.scene.layout();
        [0, 1, 2].forEach(i => {
            const b = h.find('src:' + i), right = b.frame.x + b.frame.w, seen = [];
            b.walk(n => { if (/:(dub|ac|verdict|res|vc|hdr|size|seed|reason|tracker)$/.test(n.key)) { seen.push(n.key); assert.ok(n.frame.x + n.frame.w <= right && n.frame.y + n.frame.h <= b.frame.y + b.frame.h, n.key + ' ' + (n.frame.x + n.frame.w) + ' > ' + right); } });
            assert.ok(seen.length >= 8, seen.join());
        });
        assert.ok(!h.find('src:0:badges2'), 'an ordinary row keeps one line of badges');
        const st = h.find('src:status'), lines = h.host.text.wrap(st.props.text, st.props.style, st.frame.w, 99);
        assert.ok(lines.length <= st.props.maxLines && /120$/.test(lines[lines.length - 1]), lines.join(' / '));
        if (lang === 'en') assert.ok(!/[а-яё]/i.test(st.props.text), st.props.text);
    })));
    it('equal sources keep their order in every mode, also on Node 8 (more than 10 rows)', () => {
        const list = Array.from({ length: 60 }, () => source('Fixture.2021.1080p')), ids = l => l.map(x => x.sourceId);
        ['rank', 'seeders', 'size', 'quality'].forEach(mode => assert.deepStrictEqual(ids(sortSources(list, mode)), ids(list), mode));
    });
    it('more than 120 rows: the rest is counted too', () => harness(async h => {
        await shown(h, Array.from({ length: 130 }, () => source('Fixture.2021.1080p')));
        assert.ok(/скрыто ещё 10: показаны первые 120$/.test(h.find('src:status').props.text), h.find('src:status').props.text);
    }));
    it('«Язык озвучки»: Русский → Любой → Оригинал; English interface: English first', () => harness(async h => {
        const value = () => h.find('set:pl:alang:value').props.text, seen = [];
        h.app.openSection('settings'); await h.settle();
        h.press('set:cat:player');
        for (let i = 0; i < 4; i++) { seen.push(value()); h.press('set:pl:alang'); await h.settle(); }
        assert.deepStrictEqual(seen, ['Русский', 'Любой', 'Оригинал', 'Русский']);
        await h.app.call('settings.set', { values: { 'ui.language': 'en', 'player.audioLang': 'auto' } }); await h.settle();
        assert.strictEqual(value(), 'English');
    }));
});

describe('the next episode keeps the dubbing', () => {
    const was = source('Фикстура.S01E01.1080p | D'), like = (s, lang) => ({ sourceId: s.sourceId, title: s.title, tracker: s.tracker, dub: s.dub, lang: lang || null });
    const best = l => l.slice().sort((a, b) => a.rank - b.rank)[0] || null, pick = (list, s, lang) => D.pickLike(list, like(s || was, lang), best);
    it('the same torrent, then the same release, then the same language and kind', () => {
        const pack = source('Фикстура.S01.1080p', { id: was.sourceId, rank: 9, level: 'warn' }), rel = source('Фикстура.S01E02.1080p | D', { rank: 8, level: 'unknown' });
        const voice = source('Фикстура (2021) S01E02 720p Dub', { rank: 7 }), mvo = source('Фикстура.S01E02.1080p | P', { rank: 1 });
        assert.strictEqual(pick([mvo, voice, rel, pack]), pack);
        assert.strictEqual(pick([mvo, voice, rel]), rel);
        assert.strictEqual(pick([mvo, voice]), voice);
        assert.strictEqual(pick([mvo]), null, 'another kind never starts');
    });
    it('never: a kind nobody states, another language, another episode, a source rated worse than ok', () => {
        assert.strictEqual(pick([source('Fixture.S01E02.720p.WEB')], source('Fixture.S01E01.1080p.WEB')), null);
        assert.strictEqual(pick([source('Fixture.S01E02.RUS.720p')], source('Fixture.S01E01.RUS.1080p.WEB')), null);
        assert.strictEqual(pick([source('Фикстура S01E02 720p Dub Ukr')]), null);
        assert.strictEqual(pick([source('Фикстура S01E02 720p Dub', { level: 'warn' })]), null);
        assert.strictEqual(pick([source('Фикстура S01E02 720p | D', { id: was.sourceId, reasons: ['episode_mismatch'] })]), null);
        assert.strictEqual(pick([source('Фикстура.S01E02.1080p | D', { tracker: 'another', level: 'warn' })]), null);
    });
    it('the original track was heard: the next source must have the original too', () => {
        const both = source('Фикстура S01E01 1080p Dub + Original (Eng)');
        assert.strictEqual(pick([source('Фикстура S01E02 720p Dub')], both, 'en'), null);
        const o = source('Фикстура S01E02 720p Original (Eng)');
        assert.strictEqual(pick([o], both, 'en'), o);
        assert.strictEqual(pick([o], both, 'ru'), null);
    });
    it('a torrent with one episode does not go first, nor does another studio of the same kind', () => {
        const one = source('Фикстура 01 1080p | D'), next = source('Фикстура 01 1080p | D', { rank: 3 });
        assert.strictEqual(pick([one, next], one), next);
        assert.strictEqual(pick([one], one), one, 'it may be a pack: Core and the screen look at its files');
        assert.strictEqual(D.pickLike([one, next], Object.assign(like(one), { again: true }), best), one, 'the same episode again: the same torrent');
        const lost = source('Фикстура S01E01 1080p | LostFilm MVO');
        assert.strictEqual(pick([source('Фикстура S01E02 720p | TVShows MVO')], lost), null);
        const same = source('Фикстура S01E02 720p | LostFilm MVO'), quiet = source('Фикстура S01E02 720p | MVO');
        assert.strictEqual(pick([same], lost), same);
        assert.strictEqual(pick([quiet], lost), quiet);
    });
    it('releaseKey: two episodes of one series of uploads are equal, two releases are not', () => {
        const k = D.releaseKey;
        [['Fixture.S01E01.1080p-FXG', 'Fixture.S01E02.1080p-FXG'], ['Fixture 1x01 720p', 'Fixture 1x02 720p'], ['Фикстура (1 серия) 720p', 'Фикстура (2 серия) 720p'], ['Фикстура [1-3 из 8]', 'Фикстура [1-4 из 8]'],
            ['Fixture.S01E01.Pilot.1080p.WEB.H264-FXG', 'Fixture.S01E02.The.Second.1080p.WEB.H264-FXG'], ['[FixtureGroup] Star - 01 [1080p]', '[FixtureGroup] Star - 02 [1080p]']].forEach(x => assert.strictEqual(k(x[0]), k(x[1]), x[0]));
        assert.notStrictEqual(k('Fixture.S01E01.1080p-FXG'), k('Fixture.S01E01.720p-FXG'));
        assert.notStrictEqual(k('Fixture.S01E01.1080p'), k('Fixture.S02E01.1080p'));
        assert.notStrictEqual(k('Fixture.S01E01.Pilot.RUS.1080p'), k('Fixture.S01E02.Second.ENG.1080p'));
    });

    /** Plays `first` from the list, ends the episode with `second` as the next one's sources. */
    async function ended(h, first, second, o) {
        const c = new EventEmitter(), call = h.app.call, prepared = [], reply = o && o.reply;
        ['video', 'stop', 'pause', 'play', 'seek', 'open'].forEach(k => { c[k] = () => Promise.resolve({}); });
        h.app.player.ensure = () => Promise.resolve(c);
        h.app.call = (name, a, o) => { if (name !== 'playback.prepare') return call(name, a, o); prepared.push(a); return Promise.resolve(reply && prepared.length > 1 ? reply : { status: 'ready', session: 'c'.repeat(32), startMs: 0, file: { fileIndex: prepared.length } }); };
        c.opens = []; c.open = a => { c.opens.push(a); return Promise.resolve({}); };
        await shown(h, [first]);
        h.press('src:0'); await h.settle();
        c.emit('state', { state: 'Resolving' });
        c.emit('info', { audio: (o && o.audio) || [{ index: 1, codec: 'aac', lang: 'rus', selected: true }] });
        c.emit('state', { state: 'Playing' });
        if (o && o.during) await o.during(c);
        const next = h.app.core.findSources;
        h.app.core.findSources = (a, cb) => { const list = second; const p = { providerId: 'p', type: 'jacred', status: 'ok', count: list.length }; assert.strictEqual(a.episode, 2); setImmediate(() => { cb.onPartial({ results: list, provider: p }); cb.onDone({ providers: [p], canceled: false }); }); return next ? { started: Promise.resolve({ providers: [p] }), done: Promise.resolve(), cancel() {} } : null; };
        c.emit('state', { state: 'Ended' }); h.clk.advance(1600); await h.settle();
        prepared.client = c;
        return prepared;
    }
    const AC3_RU = [{ index: 1, codec: 'ac3', lang: 'rus', default: true }, { index: 2, codec: 'aac', lang: 'eng', selected: true }], BOTH = [{ index: 1, codec: 'aac', lang: 'rus', default: true, selected: true }, { index: 2, codec: 'aac', lang: 'eng' }];
    const start = c => { c.emit('state', { state: 'Resolving' }); c.emit('info', { audio: BOTH }); c.emit('state', { state: 'Buffering' }); };
    it('in the app: a language that only played because the wanted track could not is not carried over', () => harness(async h => {
        const c = (await ended(h, was, [source('Фикстура.S01E02.1080p | D')], { audio: AC3_RU, during: () => { h.host.back('test'); } })).client;
        assert.strictEqual(h.top().id, 'player');
        const opens = c.opens.length;
        start(c); await h.settle();
        assert.strictEqual(c.opens.length, opens, 'the Russian track stays');
    }));
    it('in the app: a language chosen in the list is; a source picked by hand goes by the setting', () => harness(async h => {
        const next = source('Фикстура.S01E02.1080p | D');
        const c = (await ended(h, was, [next], { audio: BOTH, during: async cl => { h.press('pl:audio'); h.press('pl:track1'); await h.settle(); cl.emit('state', { state: 'Resolving' }); cl.emit('state', { state: 'Playing' }); } })).client;
        assert.strictEqual(h.top().id, 'player');
        start(c); await h.settle();
        assert.strictEqual(c.opens[c.opens.length - 1].audioTrack, 1);
        start(c); c.emit('state', { state: 'Playing' });
        h.press('pl:audio'); h.press('pl:list:find'); await h.settle();
        h.press('src:0'); await h.settle();
        const opens = c.opens.length;
        start(c); await h.settle();
        assert.strictEqual(c.opens.length, opens);
    }));
    it('in the app: the file just watched never starts as the next episode', async () => {
        const ready = { status: 'ready', session: 'd'.repeat(32), startMs: 0, file: { fileIndex: 1 } }, ask = { status: 'choose_file', files: [{ fileIndex: 1, name: 'FIXTURE 01.mkv', size: 1, isVideo: true }] };
        for (const reply of [ready, ask]) await harness(async h => {
            const prepared = await ended(h, was, [source('Фикстура 1080p | D', { id: was.sourceId })], { reply: reply });
            assert.strictEqual(prepared.length, 2);
            assert.strictEqual(h.top().id, 'sources');
            assert.strictEqual(prepared.client.opens.length, 1);
            assert.ok(/^В этой раздаче нет следующей серии/.test(h.find('src:status').props.text));
        });
    });
    it('in the app: the same dubbing starts by itself, and its player keeps the language', () => harness(async h => {
        const good = source('Фикстура (2021) S01E02 720p Dub', { rank: 5 });
        const prepared = await ended(h, was, [source('Фикстура S01E02 1080p | P', { rank: 1 }), good]);
        assert.strictEqual(prepared[1].sourceId, good.sourceId);
        assert.strictEqual(h.top().id, 'player');
    }));
    it('in the app: otherwise the list opens, says why and starts nothing', () => harness(async h => {
        const prepared = await ended(h, was, [source('Фикстура S01E02 1080p | P', { rank: 1 })]);
        assert.strictEqual(prepared.length, 1);
        assert.strictEqual(h.top().id, 'sources');
        assert.ok(/^Той же озвучки нет/.test(h.find('src:status').props.text), h.find('src:status').props.text);
    }));
});
