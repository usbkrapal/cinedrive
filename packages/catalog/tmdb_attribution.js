// SPDX-License-Identifier: MIT
'use strict';
// TMDB attribution (FEATURE_PARITY §2 row "Attribution"; TMDB API Terms wording, the stricter one).
// The About/Credits screen shows this notice next to the TMDB logo (less prominent than our own
// branding). Pure data: the UI may require this file (flat-bundle safe, unique basename).

const TMDB_ATTRIBUTION = {
    en: 'This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.',
    ru: 'Этот продукт использует TMDB и API TMDB, но не одобрен, не сертифицирован и никак иначе не утверждён TMDB.'
};
const TMDB_TERMS_URL = 'https://www.themoviedb.org/api-terms-of-use';

/** @param {'ru'|'en'} [lang] @returns {string} */
function attribution(lang) { return lang === 'en' ? TMDB_ATTRIBUTION.en : TMDB_ATTRIBUTION.ru; }

module.exports = { TMDB_ATTRIBUTION: TMDB_ATTRIBUTION, TMDB_TERMS_URL: TMDB_TERMS_URL, attribution: attribution };
