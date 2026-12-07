// SPDX-License-Identifier: MIT
'use strict';
// TMDB catalogue for Core (docs/CORE_API.md §5; ARCHITECTURE §5.1; ADR-0008; FEATURE_PARITY §2).
//
//   const cat = createCatalog({ settings, http, cache, net, log, clock });
//   cat.home({hasContinue, hasBookmarks, hasHistory})   descriptors only (no network): every row
//                                                        is fetched on its own with cat.row(), so
//                                                        one failing row never blocks the others
//   cat.row(rowId, page, signal) / search / details / season / person / genres / discover
//   cat.titleInfo(tmdbType, tmdbId, signal) -> {title, originalTitle, originalLanguage, year}   (for sources.find)
// - The build's built-in key, else a stored `tmdb.key` (settings.tmdbKey(), ADR-0026); official
//   hosts only (ADR-0031); no key -> not_configured "tmdb".
// - Rate limiting: the TMDB client's limiter (≈20 req/s, ≤ 6 concurrent, 429 -> pause + retry).
// - Cache: mapped answers (not raw TMDB JSON) in a disk cache, fresh for 1 h (search) / 6 h (lists)
//   / 3 days (details, seasons, persons, genres), kept ≤ 7 days. When TMDB cannot be reached (network,
//   timeout, 429 after retries, 5xx) an older cached answer is served and net.state says offline or
//   degraded; without one the error goes to the UI.
// - Localized text from `tmdb.language`; an empty overview falls back to en-US (R-6a).

const crypto = require('crypto');
const { createTmdbClient } = require('../providers/tmdb/tmdb_client');
const { ProviderError } = require('../providers/common/provider_errors');
const { ipcError } = require('../ipc/ipc_server');
const { toIpcError, isNetworkFailure } = require('../core/core_errors');
const { BUILD_FLOOR } = require('../core/clock_floor');
const { discoverProblem } = require('../core_api/schemas');
const M = require('./catalog_map');
const logSilent = require('../log/log').silent;

const H = 3600 * 1000;
const TTL = { search: 1 * H, list: 6 * H, details: 72 * H, season: 72 * H, person: 72 * H, genres: 72 * H };

const TMDB_ROWS = {
    trending_week: { ru: 'Популярное за неделю', en: 'Trending this week', kind: 'backdrop', tmdbType: 'mixed', call: (c, p, o) => c.trending('all', 'week', p, o), filter: true },
    now_playing: { ru: 'Сейчас в кино', en: 'Now playing', tmdbType: 'movie', call: (c, p, o) => c.nowPlaying(p, o) },
    popular_movie: { ru: 'Популярные фильмы', en: 'Popular movies', tmdbType: 'movie', call: (c, p, o) => c.popular('movie', p, o) },
    popular_tv: { ru: 'Популярные сериалы', en: 'Popular TV', tmdbType: 'tv', call: (c, p, o) => c.popular('tv', p, o) },
    top_rated_movie: { ru: 'Лучшие фильмы', en: 'Top rated movies', tmdbType: 'movie', call: (c, p, o) => c.topRated('movie', p, o) },
    top_rated_tv: { ru: 'Лучшие сериалы', en: 'Top rated TV', tmdbType: 'tv', call: (c, p, o) => c.topRated('tv', p, o) },
    upcoming: { ru: 'Скоро', en: 'Upcoming', tmdbType: 'movie', call: (c, p, o) => c.upcoming(p, o) },
    airing_today: { ru: 'В эфире сегодня', en: 'Airing today', tmdbType: 'tv', call: (c, p, o) => c.airingToday(p, o) }
};
const HOME_TMDB = ['trending_week', 'popular_movie', 'popular_tv', 'now_playing', 'top_rated_movie', 'top_rated_tv', 'upcoming', 'airing_today'];
// TMDB's stable public genre ids (movie): 28 Action, 35 Comedy, 18 Drama, 16 Animation.
const HOME_GENRES = [['movie', 28, 'Боевики', 'Action'], ['movie', 35, 'Комедии', 'Comedy'], ['movie', 16, 'Мультфильмы', 'Animation'], ['movie', 18, 'Драмы', 'Drama']];
const SORT = {
    movie: { popularity: 'popularity.desc', rating: 'vote_average.desc', release: 'primary_release_date.desc', votes: 'vote_count.desc' },
    tv: { popularity: 'popularity.desc', rating: 'vote_average.desc', release: 'first_air_date.desc', votes: 'vote_count.desc' }
};

function createCatalog(opts) {
    const settings = opts.settings, cache = opts.cache, net = opts.net;
    const log = opts.log || logSilent;
    const http = opts.http;
    const clock = opts.clock || Date.now;
    let client = null, clientSig = null;

    const lang = () => settings.value('tmdb.language') || 'ru-RU';
    const uiLang = () => settings.value('ui.language') === 'en' ? 'en' : 'ru';

    function getClient() {
        const key = settings.tmdbKey();
        if (!key) throw ipcError('not_configured', 'tmdb');
        const sig = JSON.stringify([key.length, crypto.createHash('sha1').update(key).digest('hex')]);
        if (client && clientSig === sig) return client;
        try {
            client = createTmdbClient({ credential: key, language: 'en-US' },
                { http: http, log: (lvl, msg, f) => { const fn = log[lvl] || log.debug; fn.call(log, msg, f); } });
        } catch (e) {
            client = null;
            throw ipcError('not_configured', 'tmdb');
        }
        clientSig = sig;
        return client;
    }

    /**
     * Cached TMDB call with stale fallback.
     * @param {string} name cache name @param {*} args JSON-able key part @param {number} ttl
     * @param {function(Object, Object): Promise} call (client, {signal, language}) -> raw TMDB JSON
     * @param {function(*): *} map raw -> stored contract value
     */
    async function cached(name, args, ttl, call, map, signal, language) {
        const lg = language || lang();
        // versions before ADR-0031 put a hash of a user-set API address before the first '|': answers from
        // such a server are never served
        const key = '|' + lg + '|' + name + '|' + JSON.stringify(args);
        const hit = cache ? cache.get(key) : null;
        if (hit && hit.fresh(ttl)) return hit.value;
        const c = getClient();
        let raw;
        try {
            raw = await call(c, { signal: signal, language: lg });
        } catch (e) {
            if (e && (e.code === 'CANCELED' || (signal && signal.aborted))) throw ipcError('canceled');
            if (isNetworkFailure(e)) {
                if (net) net.tmdb(e.code === 'RATE_LIMITED' || e.code === 'HTTP' ? 'degraded' : 'offline', e);
                if (hit) {
                    log.info('tmdb unreachable, cached answer served', { what: name, ageS: Math.round(hit.ageMs / 1000) });
                    if (net && net.servedFromCache) net.servedFromCache();
                    return hit.value;
                }
            } else if (net && e && e.code === 'AUTH') net.tmdb('ok');
            throw toIpcError(e, 'tmdb');
        }
        if (net) net.tmdb('ok');
        const v = map(raw);
        if (v === null || v === undefined) throw ipcError('upstream', 'tmdb');
        if (cache) cache.put(key, v);
        return v;
    }

    function home(lib) {
        const L = uiLang();
        const rows = [];
        if (lib && lib.hasContinue) rows.push({ rowId: 'continue', title: L === 'en' ? 'Continue watching' : 'Продолжить просмотр', kind: 'continue', source: 'library', tmdbType: 'mixed' });
        if (settings.tmdbKey()) {
            HOME_TMDB.forEach(id => {
                const r = TMDB_ROWS[id];
                rows.push({ rowId: id, title: r[L], kind: r.kind || 'poster', source: 'tmdb', tmdbType: r.tmdbType });
            });
            HOME_GENRES.forEach(g => rows.push({ rowId: 'genre:' + g[0] + ':' + g[1], title: L === 'en' ? g[3] : g[2], kind: 'poster', source: 'tmdb', tmdbType: g[0] }));
        }
        if (lib && lib.hasBookmarks) rows.push({ rowId: 'bookmarks', title: L === 'en' ? 'Bookmarks' : 'Закладки', kind: 'poster', source: 'library', tmdbType: 'mixed' });
        if (lib && lib.hasHistory) rows.push({ rowId: 'history', title: L === 'en' ? 'History' : 'История', kind: 'poster', source: 'library', tmdbType: 'mixed' });
        return { rows: rows.slice(0, 24) };
    }

    function row(rowId, page, signal) {
        const g = /^genre:(movie|tv):(\d{1,10})$/.exec(rowId);
        if (g) {
            const t = g[1], id = Number(g[2]);
            if (!(id >= 1 && id <= 2147483647)) return Promise.reject(ipcError('not_found', 'rowId'));
            return cached('genre_row', [t, id, page], TTL.list, (c, o) => c.byGenre(t, id, page, o), d => M.page(d, page, t), signal);
        }
        const r = Object.prototype.hasOwnProperty.call(TMDB_ROWS, rowId) ? TMDB_ROWS[rowId] : null;
        if (!r) return Promise.reject(ipcError('not_found', 'rowId'));
        const type = r.tmdbType === 'mixed' ? undefined : r.tmdbType;
        return cached('row', [rowId, page], TTL.list, (c, o) => r.call(c, page, o),
            d => M.page(d, page, type, r.filter ? x => x.tmdbType !== 'person' : null), signal);
    }

    function search(a, signal) {
        const q = a.query.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
        if (!q) return Promise.reject(ipcError('bad_args', 'query: empty'));
        const fn = { multi: 'searchMulti', movie: 'searchMovie', tv: 'searchTv', person: 'searchPerson' }[a.kind];
        const type = a.kind === 'multi' ? undefined : a.kind;
        return cached('search', [a.kind, q.toLowerCase(), a.page], TTL.search, (c, o) => c[fn](q, a.page, o), d => M.page(d, a.page, type), signal);
    }

    async function details(type, id, signal) {
        const d = await cached('details', [type, id], TTL.details, (c, o) => c.details(type, id, o), x => M.details(x, type), signal);
        if (!d.overview && lang() !== 'en-US') {
            try {
                const en = await cached('details', [type, id], TTL.details, (c, o) => c.details(type, id, o), x => M.details(x, type), signal, 'en-US');
                if (en && en.overview) d.overview = en.overview;
            } catch (e) { /* the localized answer stays */ }
        }
        return d;
    }

    function season(tvId, n, signal) {
        return cached('season', [tvId, n], TTL.season, (c, o) => c.season(tvId, n, o), s => M.season(s, tvId, n), signal);
    }

    function person(id, signal) {
        return cached('person', [id], TTL.person, (c, o) => c.person(id, o), M.person, signal);
    }

    function genres(type, signal) {
        return cached('genres', [type], TTL.genres, (c, o) => c.genres(type, o), g => ({ tmdbType: type, genres: M.genres(g) }), signal);
    }

    /** Today as YYYY-MM-DD; a clock behind this build (a car without time) counts as the build's date. */
    function today() { return new Date(Math.max(clock(), Date.parse(BUILD_FLOOR))).toISOString().slice(0, 10); }

    function discover(a, signal) {
        const problem = discoverProblem(a);
        if (problem) return Promise.reject(ipcError('bad_args', problem));
        const f = { page: a.page, sort_by: SORT[a.tmdbType][a.sortBy] || 'popularity.desc' };
        // TMDB: a comma means all of them, a pipe any of them
        if (a.genreIds && a.genreIds.length) f.with_genres = a.genreIds.join(a.genreMatch === 'any' ? '|' : ',');
        if (a.year !== undefined) f[a.tmdbType === 'movie' ? 'primary_release_year' : 'first_air_date_year'] = a.year;
        if (a.minRating !== undefined) f['vote_average.gte'] = a.minRating;
        if (a.originalLanguage) f.with_original_language = a.originalLanguage;
        if (a.originCountry) f.with_origin_country = a.originCountry;
        if (a.minVotes) f['vote_count.gte'] = a.minVotes;
        const date = a.tmdbType === 'movie' ? 'primary_release_date' : 'first_air_date';
        if (a.yearFrom !== undefined) f[date + '.gte'] = a.yearFrom + '-01-01';
        if (a.yearTo !== undefined) f[date + '.lte'] = a.yearTo + '-12-31';
        // the cache key says "released", not today's date: yesterday's answer still helps when offline
        const key = a.releasedOnly ? [a.tmdbType, f, 'released'] : [a.tmdbType, f];
        const q = Object.assign({}, f);
        if (a.releasedOnly && !(q[date + '.lte'] < today())) q[date + '.lte'] = today();
        return cached('discover', key, TTL.list, (c, o) => c.discover(a.tmdbType, q, o), d => M.page(d, a.page, a.tmdbType), signal);
    }

    async function titleInfo(type, id, signal) {
        const d = await details(type, id, signal);
        let original = d.originalTitle;
        if (!original && lang() !== 'en-US') {
            // an English title helps international trackers; the localized one helps Russian ones
            try {
                const en = await cached('details', [type, id], TTL.details, (c, o) => c.details(type, id, o), x => M.details(x, type), signal, 'en-US');
                if (en.title && en.title !== d.title) original = en.title;
            } catch (e) { /* not needed */ }
        }
        return { title: d.title, originalTitle: original, originalLanguage: d.originalLanguage, year: d.year };
    }

    return {
        home: home, row: row, search: search, details: details, season: season, person: person, genres: genres, discover: discover, titleInfo: titleInfo,
        /** settings.test kind tmdb: GET /configuration with the saved key */
        probe: async signal => {
            const c = getClient();
            const started = Date.now();
            try { await c.configuration({ signal: signal }); } catch (e) {
                if (net && isNetworkFailure(e)) net.tmdb(e.code === 'RATE_LIMITED' || e.code === 'HTTP' ? 'degraded' : 'offline', e);
                throw e;
            }
            if (net) net.tmdb('ok');
            return { latencyMs: Date.now() - started, kind: c.kind };
        },
        reset: () => { client = null; clientSig = null; },
        ProviderError: ProviderError
    };
}

module.exports = { createCatalog: createCatalog, TMDB_ROWS: TMDB_ROWS, TTL: TTL };
