// SPDX-License-Identifier: MIT
'use strict';
// Dubbing read from release titles and provider fields (common/dubbing.js). The films, people and groups are invented;
// only the way such titles are written is real.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { detectDubbing } = require('../common/dubbing');
const { langCode } = require('../common/lang_codes');
const { makeSourceResult } = require('../common/source_result');
const { createJackettAdapter } = require('../jackett/jackett_adapter');

/** "ru,en dub,mvo orig @Studio" */
function brief(d) { return [d.langs.join(',') || '-', d.kinds.join(',') || '-'].concat(d.original ? ['orig'] : [], d.studio ? ['@' + d.studio] : []).join(' '); }
const F = 'Полярный рейс / Polar Run ';
const CASES = {
    'forum titles': [
        [F + '(Иван Примеров) [2021, США, боевик, WEB-DL 1080p] Dub (Пример) + MVO + Original (Eng) + Sub (Rus, Eng)', 'ru,en dub,mvo orig'],
        [F + '[2021, BDRip 720p] 2x Dub + DVO + AVO (Примеров)', 'ru dub,dvo,avo'],
        [F + '[2021, WEBRip 1080p] Профессиональный многоголосый', 'ru mvo'],
        [F + '[2021, WEBRip] двухголосый закадровый', 'ru dvo'],
        [F + '[2021, WEBRip] VO', 'ru vo'],
        [F + '(2021) WEB-DL 1080p Дублированный', 'ru dub']],
    'short codes as a segment of their own': [
        [F + '(2021) WEB-DL 1080p от FIXTURE | D', 'ru dub'], [F + '(2021) BDRip 720p | P2, A', 'ru dvo,avo'], [F + '(2021) BDRip 720p | P', 'ru mvo'],
        [F + '(2021) BDRip 1080p | Лицензия', 'ru license'], [F + '/ 2021 / ДБ, ПМ, СТ / WEB-DL (1080p)', 'ru dub,mvo'], [F + '/ 2021 / АП / BDRip', 'ru avo'],
        ['Зимний двор / 2019 / РУ / WEB-DL (1080p)', 'ru - orig'],
        ['Поход по реке (2020) WEB-DL 1080p', '- -'], ['План П / Plan P (2020) WEB-DL 1080p', '- -']],
    'languages': [
        ['Polar.Run.2021.1080p.WEB-DL.RUS.ENG.x264-FIXTURE', 'ru,en -'], ['Polar Run 2021 720p [RU/EN]', 'ru,en -'], ['Polar Run (2021) 1080p Русская озвучка', 'ru -'],
        ['Polar.Run.2021.iTA.ENG.1080p-FIXTURE', 'it,en -'], ['[Fixture] Star Harbor - 01 [1080p] (English Dub)', 'en dub'], ['Polar.Run.2021.HINDI.720p', 'hi -']],
    'Ukrainian is not Russian': [
        ['Полярний рейс / Polar Run (2021) WEB-DL 1080p Ukr/Eng | Sub Ukr', 'uk,en -'], ['Полярний рейс (2021) 1080p дубльований', 'uk dub'], ['Зоряна гавань і місто (2021) WEB-DL 1080p MVO', 'uk mvo'],
        [F + '(2021) WEBRip Dub Ukr', 'uk dub'], [F + '(2021) WEBRip Dub (Rus) + Dub (Ukr)', 'ru,uk dub']],
    'a Russian track beside a Ukrainian one': [
        [F + '[2021, США, WEB-DL 1080p] Dub (Red Head Sound) + Dub (Ukr) + Original (Eng)', 'ru,uk,en dub orig @Red Head Sound'], [F + '(2021) WEB-DL MVO (LostFilm) + MVO (Ukr) + Original (Eng)', 'ru,uk,en mvo orig @LostFilm'],
        [F + '(2021) WEB-DL Dub + MVO (Ukr) + Original (Eng)', 'ru,uk,en dub orig'], [F + '(2021) WEB-DL 2x Dub (Пифагор, Ukr) + 2x MVO (HDRezka, TVShows) + Original (Eng)', 'ru,uk,en mvo orig @HDRezka'],
        [F + '(2021) WEB-DL MVO + Dub (Ukr)', 'ru,uk mvo'], [F + '(2021) WEB-DL Dub, MVO (Ukr)', 'ru,uk dub'], ['Polar Run (2021) WEB-DL Dub (LostFilm) + Dub (Ukr)', 'ru,uk dub @LostFilm'],
        // still Ukrainian only
        [F + '(2021) WEBRip Dub, Ukr', 'uk dub'], [F + '(2021) WEBRip Dub (Ukr) + Original (Eng)', 'uk,en dub orig'], ['Зоряна гавань і місто (2021) WEB-DL Dub + MVO (Ukr)', 'uk dub,mvo'], ['Polar Run (2021) Dub + MVO (Ukr)', 'uk dub,mvo'], ['Полярний рейс (2021) дубльований + MVO', 'uk dub,mvo']],
    'a number of tracks before the language': [
        ['North.Wind.2022.1080p.BluRay.2xRus.Eng.x264.AAC-FIXTURE', 'ru,en -'], ['North.Wind.2022.1080p.3xRus.Ukr.Eng.x264', 'ru,uk,en -'], ['Північний вітер / North Wind (2022) WEB-DL 1080p 2xUkr/Eng | Sub Ukr', 'uk,en -'],
        ['North Wind (2022) 1080p Ukr/Eng | Sub 2xRus/Eng', 'uk,en -'], ['North Wind 2022 1080p Eng + 2xRus, Eng Sub', 'en -'], ['Star.Harbor.S01E02.2xRus.Eng.720p', 'ru,en -'], ['Star.Harbor.S01E02.The.Pilot.2xRUS.720p', 'ru -'], ['Звёздная гавань [2xRUS(int), JAP+Sub] [2021]', 'ru,ja -']],
    'original only; subtitles are no sound': [
        [F + '[2021, WEB-DL 1080p] Original Eng + Sub Rus, Eng', 'en - orig'], [F + '(2021) WEB-DL 1080p Оригинал, русские субтитры', '- - orig'],
        ['Polar.Run.2021.1080p.WEB-DL.Rus.Subs.x264-FIXTURE', '- -'], ['Polar Run 2021 1080p RUSSIAN SUBBED', '- -'], ['Polar Run 2021 1080p Eng.Sub.Rus', 'en -']],
    'not stated: never guessed': [
        ['Polar.Run.2021.1080p.WEB-DL.H264-FIXTURE', '- -'], [F + '(2021) WEB-DL 1080p', '- -'], ['Polar.Run.2021.MULTi.1080p', '- -'], ['Polar.Run.2021.DUAL.1080p.AAC', '- -'],
        ['Russian.Harbor.S01.1080p.WEB.x264-FIXTURE', '- -'], ['The Original Harbor 2018 720p BluRay x264', '- -'], ['Polar Run 2021 Dub x264', '- dub'], ['', '- -']],
    'studios that dub into Russian': [
        [F + 'S01E02 (2021) WEB-DL 1080p | LostFilm', 'ru - @LostFilm'], ['[AniLibria] Star Harbor - 01 [1080p]', 'ru - @AniLibria'], [F + '(2021) WEBRip | Кубик в Кубе | MVO', 'ru mvo @Кубик в Кубе'],
        [F + '(2021) WEBRip | Goblin', 'ru - @Goblin'], [F + '(2021) WEBRip AVO (Гоблин)', 'ru avo @Гоблин'], [F + '(2021) | RuDub', 'ru - @RuDub'], [F + '(2021) | LE-Production', 'ru - @LE-Production'], [F + '[S01] (2021) | Пифагор', 'ru - @Пифагор'],
        ['Polar Run 2021 The Goblin King 1080p', '- -'], ['Goblin (2021) 1080p', '- -']],
    'lists of codes with numbers and names': [
        [F + '/ 2021 / 2 x ДБ, 3 x ПМ, АП, СТ / BDRip (1080p)', 'ru dub,mvo,avo'], [F + '/ 2021 / ДБ, ПМ, АП (Примеров), СТ / BDRip', 'ru dub,mvo,avo'], [F + '/ 2021 / ПМ (LostFilm) / WEB-DL', 'ru mvo @LostFilm'],
        [F + '(2021) BDRip 1080p | D, P, A (Примеров)', 'ru dub,mvo,avo'], [F + '(2021) BDRip 1080p | D, P, Примеров', 'ru dub,mvo'], [F + '(2021) BDRip 1080p | Дубляж, 2xП', 'ru dub,mvo'],
        [F + '(2021) | A, Бета, Гамма', '- -'], [F + '/ по дороге, домой / 2021', '- -']],
    'a bracket of languages before the year': [
        ['Звёздная гавань / Star Harbor [TV] [1-12 из 12] [RUS(int), JAP+Sub] [2021, приключения, WEB-DL] [1080p]', 'ru,ja -'], ['Звёздная гавань [RUS(ext), ENG, JAP+Sub] [2021, WEB-DL]', 'ru,en,ja -'],
        ['Звёздная гавань [12 из 12] [JAP+Sub] [2021, WEB-DL 1080p]', 'ja -'], ['Звёздная гавань [JAP+Sub, RUS] [2021]', 'ja -'], ['Звёздная гавань [Sub Rus] [2021]', '- -'], ['Звёздная гавань [RUS, ENG Sub] [2021]', '- -']],
    'a dub in another language is not Russian': [
        [F + '(2021) 1080p English Dub', 'en dub'], [F + '(2021) 1080p Dub (Eng)', 'en dub'], [F + '(2021) 1080p MVO + English Dub', 'ru,en mvo'], [F + '(2021) 1080p Dub, Eng', 'ru,en dub'], [F + '(2021) 1080p Dub Eng, Rus', 'ru,en dub']],
    'lists of subtitles': [
        [F + '(2021) WEB-DL Original (Eng), субтитры на русском', 'en - orig'], [F + '(2021) WEB-DL Original + Rus, Eng Sub', '- - orig'], ['Star.Harbor.2021.1080p.WEB-DL.RUS.ENG.Subs.x264', '- -'], ['Star Harbor 2021 1080p RUS+Sub', 'ru -']],
    'an episode\'s name says nothing about the sound': [
        ['Star.Harbor.S01E02.The.Russian.Job.1080p.WEB.H264-FIXTURE', '- -'], ['Star.Harbor.S03E05.The.English.Teacher.1080p.WEB', '- -'], ['Star.Harbor.S03E05.Original.Sin.1080p.WEB', '- -'], ['Star.Harbor.S03E05.Licensed.To.Sail.1080p.WEB', '- -'],
        ['Star.Harbor.S03E05.The.Russian.Job', '- -'], ['Star.Harbor.S01E02.The.Pilot.GERMAN.DL.1080p.WEB', 'de -'], ['Star.Harbor.S01E02.RUS.720p', 'ru -'], ['Star Harbor S01E02 Pilot MVO LostFilm 720p', 'ru mvo @LostFilm'],
        ['Star.Harbor.S01E02.The.Russian.Job.1080p.RUS', 'ru -'], ['Star Harbor 2021 Nat GEO 1080p WEB', '- -'], ['Star.Harbor.2021.GEO.1080p', 'ka -']],
    'voice-over, short forms': [[F + '(2021) WEB-DLRip | Закадровый перевод', 'ru -'], [F + '(2021) Дубл. 1080p', 'ru dub']]
};

describe('providers/dubbing: titles', () => {
    Object.keys(CASES).forEach(group => it(group, () => CASES[group].forEach(c => assert.strictEqual(brief(detectDubbing({ title: c[0] })), c[1], c[0]))));
    it('a hostile title costs little time', () => {
        ['рус', 'rus ', 'sub рус', '([', '| D ', 'проф. ', 'RU/', 'sub rus,', 'rus, ', '[RUS,', '[RUS(int)]', ' S01E01 ', 'dub (eng ', 'eng dub', '| 2 x D, ', ' rus.eng.subs'].forEach(u => {
            const at = Date.now();
            detectDubbing({ title: 'Я 2020 sub ' + u.repeat(2000) + 'x' });
            assert.ok(Date.now() - at < 500, u);
        });
    });
});

describe('providers/dubbing: provider fields', () => {
    const plain = 'Polar.Run.2021.1080p.WEB-DL.H264-FIXTURE';
    it('languages (tags, names), voices, category names', () => {
        assert.strictEqual(brief(detectDubbing({ title: plain, languages: ['eng', 'rus', 'und'] })), 'ru,en -');
        assert.strictEqual(brief(detectDubbing({ title: plain, voices: ['Дубляж', 'Примерная студия'] })), 'ru dub @Примерная студия');
        assert.strictEqual(brief(detectDubbing({ title: F + '(2021) 1080p', voices: ['Дубляж'] })), 'ru dub');
        assert.strictEqual(brief(detectDubbing({ title: plain, voices: ['FIXTURE Voice'] })), '- - @FIXTURE Voice');
        assert.strictEqual(brief(detectDubbing({ title: F + '(2021) 1080p', voices: ['FIXTURE Voice'] })), 'ru - @FIXTURE Voice', 'a voice in a Russian title, like a kind');
        assert.strictEqual(brief(detectDubbing({ title: F + '(2021) 1080p', voices: ['FIXTURE Voice'], languages: ['eng'] })), 'en - @FIXTURE Voice', 'the provider states the language');
        assert.strictEqual(brief(detectDubbing({ title: plain, voices: ['Goblin'] })), 'ru - @Goblin');
        assert.strictEqual(brief(detectDubbing({ title: 'Зимний двор (2019) 1080p', categories: ['Русские сериалы'] })), 'ru - orig');
        assert.strictEqual(brief(detectDubbing({ title: plain, categories: ['Movies/HD', 'Фильмы с русскими субтитрами'] })), '- -');
        assert.deepStrictEqual(['rus', 'Russian', 'ru-RU', 'UKR', 'und', '', null, 'constructor'].map(langCode), ['ru', 'ru', 'ru', 'uk', null, null, null, null]);
    });
    it('a normalized result carries it; Jackett\'s category description is read; odd fields do not throw', () => {
        assert.strictEqual(brief(makeSourceResult({ providerId: 'p', title: F + '(2021) | D', infohash: '2'.repeat(40) }).dub), 'ru dub');
        const a = createJackettAdapter({ id: 'fx', baseUrl: 'http://192.0.2.1:9117' }, { http: { request: () => Promise.resolve({}) } });
        const item = d => ({ Title: 'Зимний двор (2019) 1080p', InfoHash: '3'.repeat(40), CategoryDesc: d });
        const r = a.parseResults({ Results: [item('Наше кино'), item({ toString: 1 }), item(null)] }, {}).results;
        assert.deepStrictEqual(r.map(x => brief(x.dub)), ['ru - orig', '- -', '- -']);
    });
});
