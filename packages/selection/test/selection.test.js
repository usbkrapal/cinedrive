// SPDX-License-Identifier: MIT
'use strict';
// Source Selection Engine: verdicts, modes, ranking, Russian explanations, playback history.
// Inputs are SourceResults built by the provider normalizer from synthetic FIXTURE release titles.
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const E = require('../selection_engine');
const X = require('../selection_reasons');
const { createSelectionHistory, groupOf } = require('../selection_history');
const { makeSourceResult } = require('../../providers/common/source_result');
const T = require('../../core_api/core_api_types');
const { checkValue } = require('../../ipc/ipc_schema');

const GiB = 1024 * 1024 * 1024;
function src(title, extra) {
    return makeSourceResult(Object.assign({ providerId: 'jackett:fx', title: title, tracker: 'Fixture Tracker', infohash: '2'.repeat(40), size: 2 * GiB, seeders: 50, now: 0 }, extra || {}));
}
const movie = { tmdbType: 'movie' };
function ev(r, o) {
    return E.evaluate(r, Object.assign({ mode: 'auto', prefs: { maxResolution: '1080p', allowHevc: false, audioLang: 'auto', uiLanguage: 'ru' }, caps: { hevc: false }, want: movie, now: Date.parse('2026-12-01') }, o || {}));
}
const codes = v => v.reasons.map(r => r.code);
// a 0.1.5 player: AAC only, no `audio_transcode` in its hello (ADR-0004 rev 2)
const OLD = { caps: { hevc: false, audioTranscode: false } };

describe('selection/engine verdicts', () => {
    it('720p H.264 AAC is ok and beats 1080p and 480p in auto', () => {
        const a = ev(src('Fixture.Movie.2020.720p.WEB-DL.x264.AAC-FXG'));
        const b = ev(src('Fixture.Movie.2020.1080p.WEB-DL.x264.AAC-FXG'));
        const c = ev(src('Fixture.Movie.2020.480p.WEB-DL.x264.AAC-FXG'));
        assert.strictEqual(a.level, 'ok');
        assert.ok(codes(a).indexOf('h264_ok') >= 0 && codes(a).indexOf('aac_ok') >= 0);
        assert.ok(a.score > b.score && b.score > c.score, [a.score, b.score, c.score].join(' '));
        assert.ok(checkValue(T.VERDICT, a).ok, 'verdict fits the contract');
    });
    it('never auto 4K/HDR: 2160p unsupported unless maxResolution 2160p AND max_quality (then warn)', () => {
        const uhd = src('Fixture.Movie.2020.2160p.WEB-DL.x264.AAC-FXG');
        assert.strictEqual(ev(uhd).level, 'unsupported');
        assert.strictEqual(ev(uhd, { mode: 'max_quality', prefs: { maxResolution: '2160p' } }).level, 'warn');
        assert.strictEqual(ev(src('Fixture.Movie.2020.1080p.WEB-DL.HDR10.x264.AAC-FXG')).level, 'unsupported');
        assert.ok(codes(ev(src('Fixture.Movie.2020.1080p.DV.x264.AAC-FXG'))).indexOf('dolby_vision') >= 0);
        assert.strictEqual(ev(src('Fixture.Movie.2020.1080p.3D.HSBS.x264.AAC-FXG')).level, 'unsupported');
    });
    it('HEVC only when the user allows it AND the player caps say so', () => {
        const h = src('Fixture.Movie.2020.1080p.WEB-DL.HEVC.AAC-FXG');
        assert.strictEqual(ev(h).level, 'unsupported');
        assert.strictEqual(ev(h, { prefs: { allowHevc: true } }).reasons[0].detail, 'player');
        assert.strictEqual(ev(h, { prefs: { allowHevc: true } }).level, 'unsupported');
        const ok = ev(h, { prefs: { allowHevc: true, maxResolution: '1080p' }, caps: { hevc: true } });
        assert.notStrictEqual(ok.level, 'unsupported');
        assert.ok(ok.reasons.some(r => r.code === 'hevc_gated' && r.detail === 'allowed'));
        assert.strictEqual(ev(src('Fixture.Movie.2020.1080p.x264.10bit.AAC-FXG')).level, 'unsupported');
    });
    it('AV1 / Xvid / unknown codec; non-AAC audio warns with a player that takes AAC only', () => {
        assert.strictEqual(ev(src('Fixture.Movie.2020.1080p.AV1.AAC-FXG')).level, 'unsupported');
        assert.strictEqual(ev(src('Fixture.Movie.2003.DVDRip.XviD.AC3-FXG')).level, 'unsupported');
        const dts = ev(src('Fixture.Movie.2020.1080p.BluRay.x264.DTS-FXG'), OLD);
        assert.strictEqual(dts.level, 'warn');
        assert.ok(codes(dts).indexOf('audio_dts') >= 0);
        const unk = ev(src('Fixture Movie 2020'));
        assert.strictEqual(unk.level, 'unknown');
    });
    it('compat mode blocks non-AAC audio (an AAC-only player) and punishes unknowns; data_saver prefers small files', () => {
        assert.strictEqual(ev(src('Fixture.Movie.2020.720p.x264.AC3-FXG'), Object.assign({ mode: 'compat' }, OLD)).level, 'unsupported');
        const small = src('Fixture.Movie.2020.720p.x264.AAC-FXG', { size: 1 * GiB });
        const big = src('Fixture.Movie.2020.720p.x264.AAC-FXG', { size: 9 * GiB, infohash: '3'.repeat(40) });
        assert.ok(ev(small, { mode: 'data_saver' }).score > ev(big, { mode: 'data_saver' }).score);
        assert.ok(ev(src('Fixture.Movie.2020.1080p.x264.AAC-FXG'), { mode: 'max_quality' }).score > ev(src('Fixture.Movie.2020.720p.x264.AAC-FXG'), { mode: 'max_quality' }).score);
        const huge = ev(src('Fixture.Movie.2020.1080p.BluRay.REMUX.x264.AAC-FXG', { size: 30 * GiB }));
        assert.ok(codes(huge).indexOf('remux_huge') >= 0);
    });
    it('availability and episodes: no seeders, season/episode match and mismatch', () => {
        assert.ok(codes(ev(src('Fixture.Movie.2020.720p.x264.AAC-FXG', { seeders: 0 }))).indexOf('no_seeders') >= 0);
        const tv = { tmdbType: 'tv', season: 1, episode: 2 };
        assert.ok(codes(ev(src('Fixture.Show.S01E02.720p.x264.AAC-FXG'), { want: tv })).indexOf('episode_match') >= 0);
        assert.ok(codes(ev(src('Fixture.Show.S01E05.720p.x264.AAC-FXG'), { want: tv })).indexOf('episode_mismatch') >= 0);
        assert.ok(codes(ev(src('Fixture.Show.S02.720p.x264.AAC-FXG'), { want: tv })).indexOf('season_mismatch') >= 0);
        assert.ok(codes(ev(src('Fixture.Show.S01.720p.x264.AAC-FXG'), { want: tv })).indexOf('season_pack') >= 0);
        // a fan group's numbering, only when a series was asked for
        const fan = (t, serial) => src(t, { isSerial: serial }).episode;
        assert.ok(codes(ev(src('[FixtureGroup] Star Harbor - 01 [720p] x264 AAC', { isSerial: true }), { want: tv })).indexOf('episode_mismatch') >= 0);
        assert.deepStrictEqual([fan('[FixtureGroup] Star Harbor - 02v2 [720p]', true), fan('[FixtureGroup] Star Harbor - 01-12 [720p]', true), fan('[FixtureGroup] Star Harbor - 2021 [720p]', true), fan('[FixtureGroup] Star Harbor [720p]', true), fan('[FixtureGroup] Star Harbor - 02 [720p]', false), fan('Star - 11 (2021)', true)], ['2', '1-12', null, null, null, null]);
    });
    it('language match from title or provider languages; keyed torrent links flagged', () => {
        // owner's decision (0.1.5): a title written in Russian says nothing about the sound
        assert.ok(codes(ev(src('Фикстура / Fixture.Movie.2020.720p.x264.AAC'))).indexOf('lang_unknown') >= 0);
        assert.ok(codes(ev(src('Фикстура / Fixture.Movie.2020.720p.x264.AAC | D'))).indexOf('lang_match') >= 0);
        assert.ok(codes(ev(src('Fixture.Movie.2020.720p.x264.AAC-FXG', { languages: ['rus'] }))).indexOf('lang_match') >= 0);
        assert.ok(codes(ev(src('Fixture.Movie.2020.720p.ENG.x264.AAC-FXG'))).indexOf('lang_other') >= 0);
        assert.ok(codes(ev(src('Fixture.Movie.2020.720p.x264.AAC-FXG', { languages: ['eng'] }), { prefs: { audioLang: 'en' } })).indexOf('lang_match') >= 0);
        const keyed = makeSourceResult({ providerId: 'jackett:fx', title: 'Fixture.Movie.720p.x264.AAC', torrentUrl: 'http://192.0.2.1/dl/?jackett_apikey=FIXTURE-key&path=x' });
        assert.ok(E.needsKeyedConsent(keyed));
        assert.ok(codes(ev(keyed)).indexOf('keyed_link') >= 0);
        assert.ok(!E.needsKeyedConsent(src('Fixture.Movie.720p')));
    });
    it('the wanted dubbing with playable sound comes first, whatever the score; then the rest (an AAC-only player)', () => {
        const T2 = { dub: 'Фикстура (2020) 480p x264 AAC | D', quiet: 'Фикстура (2020) 1080p x264 | MVO', none: 'Fixture.Movie.2020.720p.WEB-DL.x264.AAC-FXG', eng: 'Fixture.Movie.2020.720p.ENG.x264.AAC-FXG',
            orig: 'Фикстура / Fixture (2020) 720p x264 AAC Original Eng + Sub Rus', ac3: 'Фикстура (2020) 720p x264 AC3 | D', dead: 'Фикстура (2020) 720p x264 AAC | D ', hevc: 'Фикстура (2020) 720p HEVC AAC | D' };
        const order = audioLang => Object.keys(T2).map(k => {
            const r = src(T2[k], { seeders: k === 'dead' ? 0 : 50 }), v = ev(r, Object.assign({ prefs: { maxResolution: '1080p', audioLang: audioLang, uiLanguage: 'ru' } }, OLD));
            assert.ok(checkValue(T.VERDICT, v).ok);
            return { k: k, rank: E.rankOf(v, r, 'auto') };
        }).sort((a, b) => a.rank - b.rank).map(x => x.k);
        const ru = order('auto');
        assert.deepStrictEqual(ru.slice(0, 2).sort(), ['dub', 'quiet'], ru.join(' '));
        assert.ok(ru.indexOf('none') < ru.indexOf('eng'), 'not stated before another language: ' + ru.join(' '));
        assert.strictEqual(ru[7], 'hevc', 'unsupported video stays last');
        assert.strictEqual(order('original')[0], 'orig');
        assert.ok(order('any').slice(0, 5).indexOf('ac3') < 0 && order('any').slice(0, 5).indexOf('dead') < 0, 'any language: playable sound first');
    });
    it('the wanted dubbing does not lift a poor copy over a good one: few seeders, a huge remux, CAM, TS', () => {
        const rank = (t, o) => { const r = src(t, o), v = ev(r); return E.rankOf(v, r, 'auto'); };
        const web = rank('Фикстура (2020) WEB-DL 720p x264 AAC', { seeders: 900 }), good = rank('Фикстура (2020) WEB-DL 720p x264 AAC | D', { seeders: 20 });
        assert.ok(good < web);
        [rank('Фикстура (2020) 720p x264 AAC | D', { seeders: 1 }), rank('Фикстура (2020) 1080p REMUX x264 | D', { size: 64 * GiB }), rank('Фикстура (2020) CAMRip | D'), rank('Фикстура (2020) HDTS 720p x264 AAC | D'), rank('Фикстура (2020) экранка 720p x264 AAC | D')]
            .forEach((x, i) => assert.ok(web < x, i + ': ' + web + ' < ' + x));
        // what nobody lifted stays in its place: another language with the same seeders is still behind
        assert.ok(rank('Фикстура (2020) 720p x264 AAC | D', { seeders: 3 }) < rank('Fixture 2020 720p x264 AAC ENG', { seeders: 3 }));
    });
    it('rank: playable before unsupported, better score first, stable across batches; manual = by seeders, never picks', () => {
        const good = src('Fixture.Movie.2020.720p.x264.AAC-FXG', { seeders: 3 });
        const bad = src('Fixture.Movie.2020.2160p.HEVC.HDR-FXG', { seeders: 900 });
        const vg = ev(good), vb = ev(bad);
        assert.ok(E.rankOf(vg, good, 'auto') < E.rankOf(vb, bad, 'auto'));
        assert.ok(E.rankOf(vb, bad, 'manual') < E.rankOf(vg, good, 'manual'));
        const list = [{ verdict: vb, rank: E.rankOf(vb, bad, 'auto') }, { verdict: vg, rank: E.rankOf(vg, good, 'auto') }];
        assert.strictEqual(E.pickAuto(list, 'auto').verdict, vg);
        assert.strictEqual(E.pickAuto(list, 'manual'), null);
        [vg, vb].forEach(v => assert.ok(E.rankOf(v, good, 'auto') <= 100000 && E.rankOf(v, good, 'auto') >= 0));
    });
});

describe('selection/engine: series releases for a movie request (screenshot 06)', () => {
    it('SxxEyy and season packs rank below movie matches, even with more seeders and better quality', () => {
        const ep = src('Fixture.Show.S01E02.720p.WEB-DL.x264.AAC-FXG', { seeders: 5000 });
        const pack = src('Fixture.Show.S01.720p.WEB-DL.x264.AAC-FXG', { seeders: 5000 });
        const ruEp = src('Фикстура (Сезон 2, Серия 5) 720p x264 AAC', { seeders: 5000 });
        const film = src('Fixture.Movie.2020.1080p.WEB-DL.x264.AC3-FXG', { seeders: 3 });
        const list = [ep, pack, ruEp, film].map(r => { const v = ev(r); return { r: r, verdict: v, rank: E.rankOf(v, r, 'auto') }; });
        list.sort((a, b) => a.rank - b.rank);
        assert.strictEqual(list[0].r.title, film.title, list.map(x => x.r.title + ' ' + x.verdict.score).join(' | '));
        assert.strictEqual(E.pickAuto(list, 'auto').r.title, film.title);
        const v = ev(ep);
        assert.ok(v.reasons.some(x => x.code === 'episode_mismatch' && x.detail === 'S1E2'), JSON.stringify(v.reasons));
        assert.strictEqual(v.level, 'warn');
        assert.ok(checkValue(T.VERDICT, v).ok, 'verdict fits the contract');
        assert.ok(ev(pack).reasons.some(x => x.code === 'season_mismatch'));
        // a TV request is not affected, and a plain movie title gets no such reason
        assert.ok(!ev(ep, { want: { tmdbType: 'tv', season: 1, episode: 2 } }).reasons.some(x => x.code === 'episode_mismatch'));
        assert.ok(!ev(film).reasons.some(x => /mismatch/.test(x.code)));
    });

    it('a heavily penalised movie match still ranks above an episode; pickAuto never picks a series release (QA defect 3)', () => {
        const ep = src('Fixture.Show.S01E02.720p.WEB-DL.x264.AAC-FXG', { seeders: 5000 });
        const remux = src('Fixture.Movie.2020.1080p.BluRay.REMUX.x264.DTS-FXG', { seeders: 3, size: 30 * GiB });
        const hevc = src('Fixture.Movie.2020.1080p.WEB-DL.HEVC.AAC-FXG', { seeders: 500 });
        const list = [ep, remux, hevc].map(r => { const v = ev(r, OLD); return { r: r, verdict: v, rank: E.rankOf(v, r, 'auto') }; });
        const by = t => list.filter(x => x.r === t)[0];
        assert.ok(by(remux).verdict.score < by(ep).verdict.score, 'the case QA found: the movie scores lower');
        assert.ok(by(remux).rank < by(ep).rank, 'still ranks first');
        assert.ok(by(ep).rank < by(hevc).rank, 'a mismatch is still above unsupported');
        assert.strictEqual(E.pickAuto(list, 'auto').r, remux);
        assert.strictEqual(E.pickAuto([by(ep), by(hevc)], 'auto'), null, 'only a series release: nothing auto-picked');
        list.forEach(x => assert.ok(x.rank >= 0 && x.rank <= 100000));
        // extremes stay in their tier
        const tierTop = E.rankOf({ level: 'warn', score: 1000, reasons: [{ code: 'episode_mismatch', severity: 'minus' }] }, { seeders: 1e6 }, 'auto');
        const matchBottom = E.rankOf({ level: 'warn', score: -1000, reasons: [] }, { seeders: 0 }, 'auto');
        const unsupTop = E.rankOf({ level: 'unsupported', score: 1000, reasons: [] }, { seeders: 1e6 }, 'auto');
        const mismatchBottom = E.rankOf({ level: 'warn', score: -1000, reasons: [{ code: 'season_mismatch', severity: 'minus' }] }, { seeders: 0 }, 'auto');
        assert.ok(matchBottom < tierTop && mismatchBottom < unsupTop, [matchBottom, tierTop, mismatchBottom, unsupTop].join(' '));
    });

    it('movie titles with a bare "Сезон N" / "Season N" are not season packs (QA defect 4)', () => {
        const film = src('Сезон охоты 2 / Open Season 2 (2008) BDRip 720p x264 AAC', { seeders: 40 });
        const v = ev(film);
        assert.ok(!v.reasons.some(x => /mismatch/.test(x.code)), JSON.stringify(v.reasons));
        assert.strictEqual(v.level, 'ok');
        // with real series evidence it is still a pack
        ['Фикстура / Fixture / Сезон: 2 / Серии: 1-10 из 10 (2020) WEB-DL 720p',
            'Fixture.Show.S02.720p.WEB-DL.x264.AAC-FXG', 'Fixture Show Season 2 Complete 720p x264',
            'Фикстура (1-3 сезон) WEB-DL 720p'].forEach(t => {
            assert.ok(ev(src(t)).reasons.some(x => /mismatch/.test(x.code)), t);
        });
    });
});

describe('selection/reasons (ru/en)', () => {
    it('every contract reason code has Russian and English text; details are filled in', () => {
        T.REASON_CODES.forEach(c => {
            assert.ok(X.TEXT[c], c);
            assert.ok(/[а-яё]/i.test(X.explain({ code: c }, 'ru')), c);
            assert.ok(X.explain({ code: c }, 'en').length > 3, c);
            assert.ok(X.explain({ code: c, detail: '1080p' }, 'ru').indexOf('{') < 0, c);
        });
        assert.strictEqual(X.explain({ code: 'hevc_gated', detail: 'setting' }, 'ru'), 'Видео HEVC (H.265): выключено в настройках');
        assert.strictEqual(X.explain({ code: 'res_ok', detail: '720p' }, 'en'), 'Resolution 720p');
        assert.strictEqual(X.explain({ code: 'audio_unknown' }, 'ru'), 'Аудиокодек неизвестен');
        assert.deepStrictEqual(Object.keys(X.LEVEL_TEXT.ru).sort(), T.VERDICT_LEVELS.slice().sort());
        const v = ev(src('Fixture.Movie.2020.720p.WEB-DL.x264.AAC-FXG'));
        assert.ok(X.explainVerdict(v, 'ru').some(s => /H\.264/.test(s)));
    });
});

describe('selection/history', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cd-sel-'); });
    after(() => tmp.rmrf(dir));
    it('records tracker and release group, gives a bounded bonus that survives a restart', () => {
        const r = src('Fixture.Movie.2020.720p.x264.AAC-FXGRP');
        assert.strictEqual(groupOf(r.title), 'fxgrp');
        let h = createSelectionHistory({ dir: dir });
        h.open();
        assert.strictEqual(h.bonus(r), 0);
        h.record(r); h.record(r); h.record(r); h.record(r);
        assert.strictEqual(h.bonus(r), 3 * 10 + 3 * 20);
        h.close();
        h = createSelectionHistory({ dir: dir });
        h.open();
        assert.strictEqual(h.bonus(r), 90);
        const withH = ev(r, { historyBonus: x => h.bonus(x) }), without = ev(r);
        assert.ok(withH.score > without.score);
        h.close();
    });
});

describe('selection/engine: sound the player turns into AAC (ADR-0033, cap audio_transcode)', () => {
    const rank = (t, o, c) => { const r = src(t, o), v = ev(r, c); return { v: v, rank: E.rankOf(v, r, 'auto') }; };
    it('AC-3, E-AC-3, DTS, TrueHD: playable, an `info` reason with detail "transcode", no warn; FLAC and MP3 no reason at all', () => {
        [['AC3', 'audio_ac3'], ['DDP5.1', 'audio_eac3'], ['DTS-HD.MA', 'audio_dts'], ['TrueHD', 'audio_truehd']].forEach(c => {
            const v = ev(src('Fixture.Movie.2020.1080p.BluRay.x264.' + c[0] + '-FXG'));
            assert.strictEqual(v.level, 'ok', c[0]);
            assert.deepStrictEqual(v.reasons.filter(r => /^audio_(ac3|eac3|dts|truehd|unknown)$/.test(r.code)).map(r => [r.code, r.severity, r.detail]), [[c[1], 'info', 'transcode']], c[0]);
            assert.ok(checkValue(T.VERDICT, v).ok, 'fits contract v1: no new code');
        });
        ['FLAC', 'MP3'].forEach(c => {
            const v = ev(src('Fixture.Movie.2020.720p.WEB-DL.x264.' + c + '-FXG'));
            assert.strictEqual(v.level, 'ok', c);
            assert.ok(!v.reasons.some(r => /^audio_(unknown|ac3|eac3|dts|truehd)$/.test(r.code)), c);
        });
        // a release that does not say caps (Core before the player's first hello): the player of this package
        assert.strictEqual(E.evaluate(src('Fixture.Movie.2020.720p.x264.AC3-FXG'), { mode: 'auto', prefs: {}, want: movie }).level, 'ok');
    });
    it('compat: a minus, no longer a block; an old player (no cap) keeps the 0.1.5 rules', () => {
        const c = ev(src('Fixture.Movie.2020.720p.x264.AC3-FXG'), { mode: 'compat' });
        assert.strictEqual(c.level, 'warn');
        assert.ok(c.reasons.some(r => r.code === 'audio_ac3' && r.severity === 'minus' && r.detail === 'transcode'));
        const old = ev(src('Fixture.Movie.2020.720p.x264.AC3-FXG'), OLD);
        assert.ok(old.reasons.some(r => r.code === 'audio_ac3' && r.severity === 'minus' && !r.detail));
    });
    it('the Russian dubbing in AC-3 is in the first tier; AAC stays ahead of the same release in AC-3 or DTS', () => {
        const ac3 = rank('Фикстура (2020) 720p x264 AC3 | D'), aac = rank('Фикстура (2020) 720p x264 AAC | D'), dts = rank('Фикстура (2020) 720p x264 DTS | D');
        const eng = rank('Fixture.Movie.2020.720p.ENG.x264.AAC-FXG');
        assert.ok(aac.rank < ac3.rank && ac3.rank < dts.rank, [aac.rank, ac3.rank, dts.rank].join(' '));
        assert.ok(ac3.rank < eng.rank, 'the language counts more than the codec');
        assert.ok(ac3.rank < 25000 && dts.rank < 25000, 'first tier');
        assert.ok(rank('Фикстура (2020) 720p x264 AC3 | D', null, OLD).rank > 25000, 'an AAC-only player: not in the first tier');
        assert.strictEqual(E.pickAuto([ac3, eng].map(x => ({ verdict: x.v, rank: x.rank })), 'auto').rank, ac3.rank);
    });
    it('reason texts: what the player does, in Russian and English', () => {
        assert.strictEqual(X.explain({ code: 'audio_ac3', severity: 'info', detail: 'transcode' }, 'ru'), 'Звук AC-3 (Dolby Digital): плеер переводит в AAC');
        assert.strictEqual(X.explain({ code: 'audio_dts', severity: 'info', detail: 'transcode' }, 'en'), 'DTS audio: the player turns it into AAC');
        assert.strictEqual(X.explain({ code: 'audio_dts', severity: 'minus' }, 'en'), 'DTS audio: may play without sound');
    });
});
