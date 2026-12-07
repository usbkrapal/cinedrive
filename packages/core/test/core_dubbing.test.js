// SPDX-License-Identifier: MIT
'use strict';
// The dubbing Core shows (core_sources.js): what a release states, seen with TMDB's original language. FIXTURE titles.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { statedDub, knownDub } = require('../core_sources');
const { detectDubbing } = require('../../providers/common/dubbing');
const E = require('../../selection/selection_engine');

const dub = title => detectDubbing({ title: title });
const brief = d => d.langs.join(',') + (d.kinds.length ? ' ' + d.kinds.join(',') : '') + (d.original ? ' orig' : '');

describe('core: dubbing and the original language', () => {
    it('a Russian film whose release names no sound is Russian; nothing else is assumed', () => {
        ['Зимний двор (2019) WEB-DL 1080p', 'Зимний двор (1 сезон: 1-8 серии из 8) / 2019 / WEB-DLRip', 'Zimniy.Dvor.2019.1080p.WEB-DL'].forEach(t => assert.strictEqual(brief(knownDub(dub(t), 'ru')), 'ru orig', t));
        assert.strictEqual(brief(knownDub(dub('Зимний двор (2019) 1080p Dub Ukr'), 'ru')), 'uk dub');
        assert.strictEqual(brief(knownDub(dub('Winter.Yard.2019.1080p.ENG'), 'ru')), 'en');
        assert.strictEqual(brief(knownDub(dub('Winter.Yard.2019.1080p.Dub'), 'ru')), ' dub', 'a dub in a language nobody names');
        ['en', 'ja', null].forEach(l => assert.strictEqual(brief(knownDub(dub('Polar.Run.2021.1080p'), l)), '', String(l)));
    });
    it('sound in the original language is the original, also without the word', () => {
        assert.strictEqual(brief(knownDub(dub('Polar.Run.2021.ENG.1080p'), 'en')), 'en orig');
        assert.strictEqual(brief(knownDub(dub('Polar.Run.2021.HINDI.1080p'), 'en')), 'hi');
        assert.strictEqual(brief(knownDub(dub('Полярный рейс (2021) Dub, Eng'), 'en')), 'ru,en dub orig');
        assert.strictEqual(brief(knownDub(dub('Полярный рейс (2021) MVO + Original'), 'en')), 'ru,en mvo orig');
        assert.strictEqual(brief(knownDub(dub('Polar.Run.2021.ENG.GERMAN.1080p'), 'en')), 'de,en orig');
        assert.strictEqual(brief(knownDub(dub('Зимний двор (2019) | D'), 'ru')), 'ru dub');
        // so «Язык озвучки: Оригинал» finds it
        const rate = t => E.evaluate({ title: t, dub: knownDub(dub(t), 'en') }, { prefs: { audioLang: 'original' } }).reasons.map(r => r.code);
        assert.ok(rate('Polar.Run.2021.ENG.1080p').indexOf('lang_match') >= 0);
        assert.ok(rate('Polar.Run.2021.HINDI.1080p').indexOf('lang_other') >= 0);
    });
    it('one torrent from two parsers: the copy that says something', () => {
        const quiet = { dub: dub('Polar.Run.2021.1080p') }, says = { dub: dub('Полярный рейс (2021) | D') };
        assert.strictEqual(statedDub(quiet, says), says.dub);
        assert.strictEqual(statedDub(says, quiet), says.dub);
        assert.strictEqual(statedDub(quiet, null), quiet.dub);
    });
});
