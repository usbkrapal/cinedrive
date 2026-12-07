// SPDX-License-Identifier: MIT
'use strict';
// The section «Фильтр» without its screen: the choices, the ready presets, the catalog.discover arguments and
// the saved form (setting catalog.filter, docs/CORE_API.md §4). Pure functions, no UI.
//   - Cartoons = the animation genre; anime = the animation genre and original language Japanese (TMDB has no anime
//     genre). TMDB joins genres either with "all" or with "any", never both, so the animation types always use "all".
//   - Titles need a minimum of votes when the rating decides (chosen or sorted by it), else films with two votes lead;
//     fewer for one country or language, whose films are seen by fewer people. Sorted by date a few votes are asked, or
//     the list starts with today's unknown uploads.
//   - Only titles already released (Core knows the date).

const TYPES = {
    movies: { tmdbType: 'movie' },
    series: { tmdbType: 'tv' },
    cartoons: { tmdbType: 'movie', animation: true },
    cartoonSeries: { tmdbType: 'tv', animation: true },
    animeMovies: { tmdbType: 'movie', animation: true, language: 'ja' },
    animeSeries: { tmdbType: 'tv', animation: true, language: 'ja' }
};
const RATINGS = [0, 5, 6, 7, 8];
const SORTS = ['popularity', 'rating', 'release', 'votes'];
const COUNTRIES = ['US', 'RU', 'SU', 'GB', 'FR', 'DE', 'IT', 'ES', 'JP', 'KR', 'CN', 'HK', 'IN', 'TR', 'GE', 'UA', 'KZ', 'PL', 'SE', 'DK', 'NO', 'CA', 'AU', 'BR', 'MX'];
const LANGUAGES = ['en', 'ru', 'fr', 'de', 'it', 'es', 'ja', 'ko', 'zh', 'cn', 'hi', 'tr', 'ka', 'uk', 'kk', 'pl', 'sv', 'da', 'no', 'pt'];   // cn: TMDB's code for Cantonese
const MAX_GENRES = 7;                         // with the animation genre the 8 catalog.discover takes
const MIN_YEAR = 1900;
const FLOOR_YEAR = 2026;                      // a car clock behind this release does not take years away
const VOTES = { rating: { movie: 200, tv: 100 }, narrow: { movie: 50, tv: 20 }, release: { movie: 10, tv: 5 } };

const DEFAULT = Object.freeze({ type: 'movies', genreIds: [], genreMatch: 'all', period: 'any', minRating: 0, sortBy: 'popularity' });
// family: TMDB's genre id, the same for movies and TV; the id of another catalogue is found by name (genreRole)
const GENRE_ROLES = { animation: { id: 16, re: /анимац|мульт|animation/i }, family: { id: 10751, re: /семейн|family/i } };
const PRESETS = [
    { id: 'new', patch: { period: 'this' } },
    { id: 'top', patch: { minRating: 8, sortBy: 'votes' } },
    { id: 'family', patch: {}, role: 'family' },
    { id: 'anime', patch: { type: 'animeSeries' } }
];

function make(patch) { return Object.assign({}, DEFAULT, { genreIds: [] }, patch || {}); }

/** The genre id of a role in a genre list (TMDB's own id when the list is missing or has no such name). */
function genreRole(role, genres) {
    const r = GENRE_ROLES[role], hit = (genres || []).filter(g => r.re.test(g.name))[0];
    return hit ? hit.id : r.id;
}
function preset(id, genres) {
    const p = PRESETS.filter(x => x.id === id)[0];
    return make(Object.assign({}, p.patch, p.role ? { genreIds: [genreRole(p.role, genres)] } : {}));
}

/** The saved setting as a filter; anything missing or unknown (another version) becomes its default. */
function fromSaved(v) {
    const s = v && typeof v === 'object' ? v : {}, f = make();
    const pick = (k, list) => { if (list.indexOf(s[k]) >= 0) f[k] = s[k]; };
    pick('type', Object.keys(TYPES)); pick('genreMatch', ['all', 'any']); pick('minRating', RATINGS); pick('sortBy', SORTS);
    if (Array.isArray(s.genreIds)) f.genreIds = s.genreIds.filter(n => Number.isInteger(n) && n > 0).slice(0, MAX_GENRES);
    if (s.period === 'this' || s.period === 'last') f.period = s.period;
    else if (s.period === 'range' && Number.isInteger(s.yearFrom) && s.yearFrom <= s.yearTo) Object.assign(f, { period: 'range', yearFrom: s.yearFrom, yearTo: s.yearTo });
    if (COUNTRIES.indexOf(s.country) >= 0) f.country = s.country;
    if (!TYPES[f.type].language && LANGUAGES.indexOf(s.language) >= 0) f.language = s.language;
    return f;
}
/** Same choices (the order of the genres does not matter). */
function same(a, b) {
    const k = f => JSON.stringify([f.type, f.genreIds.slice().sort((x, y) => x - y), f.genreIds.length > 1 ? f.genreMatch : '', f.period, f.yearFrom, f.yearTo, f.minRating, f.country, f.language, f.sortBy]);
    return k(a) === k(b);
}

/** @param {number} now wall clock, ms */
function currentYear(now) { return Math.max(FLOOR_YEAR, new Date(now).getFullYear()); }
/** @returns {null|{from: number, to: number}} null: any year */
function years(f, thisYear) {
    if (f.period === 'this') return { from: thisYear, to: thisYear };
    if (f.period === 'last') return { from: thisYear - 1, to: thisYear - 1 };
    return f.period === 'range' ? { from: f.yearFrom, to: f.yearTo } : null;
}
/** The choices for a span of years, with the calendar words where they fit. */
function period(from, to, thisYear) {
    if (from === to && from === thisYear) return { period: 'this', yearFrom: undefined, yearTo: undefined };
    if (from === to && from === thisYear - 1) return { period: 'last', yearFrom: undefined, yearTo: undefined };
    return { period: 'range', yearFrom: from, yearTo: to };
}
/** One tap of the own range: side 'from' | 'to' moved by d years; the other end is pushed along. */
function stepYears(f, side, d, thisYear) {
    const y = years(f, thisYear) || { from: thisYear - 10, to: thisYear }, clamp = n => Math.max(MIN_YEAR, Math.min(thisYear, n));
    let from = clamp(y.from), to = clamp(y.to);
    if (side === 'from') { from = clamp(from + d); to = Math.max(from, to); } else { to = clamp(to + d); from = Math.min(from, to); }
    return period(from, to, thisYear);
}
/** The quick choices: the last seven years one by one, five decades, older. */
function yearChoices(thisYear) {
    const out = [], decade = Math.floor(thisYear / 10) * 10;
    for (let i = 0; i < 7; i++) out.push({ from: thisYear - i, to: thisYear - i });
    for (let i = 0; i < 5; i++) out.push({ from: decade - i * 10, to: decade - i * 10 + 9 });
    out.push({ from: MIN_YEAR, to: decade - 41 });
    return out;
}

function anyMatch(f) { return f.genreMatch === 'any' && !TYPES[f.type].animation; }
/** The minimum number of votes this filter asks for, 0: none. */
function minVotes(f) {
    const t = TYPES[f.type].tmdbType;
    if (f.minRating || f.sortBy === 'rating') return (f.country || f.language ? VOTES.narrow : VOTES.rating)[t];
    return f.sortBy === 'release' ? VOTES.release[t] : 0;
}
/** catalog.discover arguments. genres: the genre list of the filter's kind (for the animation genre). */
function discoverArgs(f, page, genres, thisYear) {
    const t = TYPES[f.type], a = { tmdbType: t.tmdbType, page: page, sortBy: f.sortBy, releasedOnly: true };
    const ids = (t.animation ? [genreRole('animation', genres)] : []).concat(f.genreIds).filter((n, i, l) => l.indexOf(n) === i);
    if (ids.length) a.genreIds = ids;
    if (ids.length > 1 && anyMatch(f)) a.genreMatch = 'any';
    const y = years(f, thisYear), votes = minVotes(f), lang = t.language || f.language;
    if (y) { a.yearFrom = y.from; a.yearTo = y.to; }
    if (f.minRating) a.minRating = f.minRating;
    if (votes) a.minVotes = votes;
    if (f.country) a.originCountry = f.country;
    if (lang) a.originalLanguage = lang;
    return a;
}
/** What could be given up when nothing was found, the narrowest first: [{id, patch}]. */
function loosen(f) {
    const out = [];
    if (f.genreIds.length > 1 && f.genreMatch === 'all' && !TYPES[f.type].animation) out.push({ id: 'match', patch: { genreMatch: 'any' } });
    if (f.language) out.push({ id: 'language', patch: { language: undefined } });
    if (f.country) out.push({ id: 'country', patch: { country: undefined } });
    if (f.minRating) out.push({ id: 'rating', patch: { minRating: 0 } });
    if (f.period !== 'any') out.push({ id: 'years', patch: { period: 'any', yearFrom: undefined, yearTo: undefined } });
    if (f.genreIds.length) out.push({ id: 'genres', patch: { genreIds: [] } });
    return out;
}

module.exports = {
    TYPES: TYPES, RATINGS: RATINGS, SORTS: SORTS, COUNTRIES: COUNTRIES, LANGUAGES: LANGUAGES, PRESETS: PRESETS, MAX_GENRES: MAX_GENRES, MIN_YEAR: MIN_YEAR, VOTES: VOTES,
    make: make, preset: preset, genreRole: genreRole, fromSaved: fromSaved, same: same, currentYear: currentYear, years: years, period: period,
    stepYears: stepYears, yearChoices: yearChoices, anyMatch: anyMatch, minVotes: minVotes, discoverArgs: discoverArgs, loosen: loosen
};
