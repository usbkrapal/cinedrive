// SPDX-License-Identifier: MIT
'use strict';
// Audio language codes as they come from files (ISO 639-2 tags: "rus"), providers ("ru", "Russian") and TMDB
// (ISO 639-1: "ru") -> one two-letter code. Anything else is unknown (null), never guessed.
const NAMES = {
    ru: ['rus', 'russian'], uk: ['ukr', 'ukrainian', 'ua'], en: ['eng', 'english'], be: ['bel', 'belarusian'], kk: ['kaz', 'kazakh'],
    ka: ['geo', 'kat', 'georgian'], de: ['ger', 'deu', 'german'], fr: ['fre', 'fra', 'french'], it: ['ita', 'italian'],
    es: ['spa', 'spanish'], pt: ['por', 'portuguese'], pl: ['pol', 'polish'], tr: ['tur', 'turkish'], ja: ['jpn', 'jap', 'japanese'],
    ko: ['kor', 'korean'], zh: ['chi', 'zho', 'chinese', 'cn'], hi: ['hin', 'hindi'], cs: ['cze', 'ces', 'czech']
};
const BY_NAME = {};
Object.keys(NAMES).forEach(k => { BY_NAME[k] = k; NAMES[k].forEach(n => { BY_NAME[n] = k; }); });

/** "rus" / "Russian" / "ru-RU" -> "ru"; unknown -> null. */
function langCode(v) {
    const s = String(v === null || v === undefined ? '' : v).trim().toLowerCase().replace(/^([a-z]{2,3})[-_][a-z0-9]+$/, '$1');
    return Object.prototype.hasOwnProperty.call(BY_NAME, s) ? BY_NAME[s] : null;
}

module.exports = { langCode: langCode, LANGS: Object.keys(NAMES) };
