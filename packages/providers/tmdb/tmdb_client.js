// SPDX-License-Identifier: MIT
'use strict';
// TMDB v3 client (ADR-0008, FEATURE_PARITY §2 and §4).
// - The user's own credential: a v3 API key (sent as `api_key` query) or a v4 read token (sent as
//   `Authorization: Bearer`), only to the official API host over https: there is no option for another
//   address, every request passes onlyHost() (tmdb_hosts.js, ADR-0031), and redirects to another origin
//   are refused.
// - Limiter: about 20 req/s, ≤ 6 concurrent; HTTP 429 → pause all requests (Retry-After or exponential
//   backoff) and retry up to `maxRetries` times.
// - `language` on every call; `include_adult=false` and `adult: true` items removed from lists.
// - Caching is Core's job (TTL ≤ 7 days); this client has none.
const { createScopedHttp, headerValue } = require('../common/scoped_http');
const { ProviderError } = require('../common/provider_errors');
const { createRateLimiter } = require('../common/rate_limiter');
const { sleep } = require('../common/cancel');
const { createImageUrlBuilder } = require('./tmdb_images');
const { onlyHost, API_HOST, OFFICIAL_API_BASE } = require('./tmdb_hosts');

const TYPES = ['movie', 'tv'];
// discover/* filters FEATURE_PARITY §4 lists (Lampa call sites), passed through when given.
const DISCOVER_PARAMS = ['with_genres', 'page', 'with_keywords', 'watch_region', 'with_watch_providers', 'with_companies',
    'with_networks', 'sort_by', 'with_original_language', 'year', 'first_air_date_year', 'vote_average.gte',
    'release_date.lte', 'with_release_type', 'primary_release_year',
    // section «Фильтр» (API 1.3), all in TMDB's discover reference: the dates per type, the rest for both
    'primary_release_date.gte', 'primary_release_date.lte', 'first_air_date.gte', 'first_air_date.lte', 'vote_count.gte', 'with_origin_country'];

/**
 * @param {{credential: string, credentialType?: 'v3'|'v4'|'auto',
 *          language?: string, ratePerSec?: number, maxConcurrent?: number, maxRetries?: number,
 *          timeoutMs?: number, maxBytes?: number, userAgent?: string}} cfg
 * @param {{http: *, log?: Function, limiter?: Object, sleep?: function(number, *): Promise<void>, now?: function(): number}} deps
 */
function createTmdbClient(cfg, deps) {
    const c = cfg || {};
    const credential = typeof c.credential === 'string' ? c.credential.trim() : '';
    if (!credential) throw new ProviderError('CONFIG', 'TMDB key is not set');
    const kind = c.credentialType === 'v3' || c.credentialType === 'v4' ? c.credentialType
        : /^eyJ[A-Za-z0-9_\-]*\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+$/.test(credential) ? 'v4' : 'v3';
    const http = createScopedHttp({ http: onlyHost(deps.http, API_HOST), baseUrl: OFFICIAL_API_BASE,
        auth: kind === 'v4' ? { type: 'bearer', value: credential } : { type: 'query', name: 'api_key', value: credential },
        providerId: 'tmdb', userAgent: c.userAgent || 'CINEDRIVE', timeoutMs: c.timeoutMs || 10000, maxBytes: c.maxBytes, log: deps.log });
    const limiter = deps.limiter || createRateLimiter({ ratePerSec: c.ratePerSec || 20, maxConcurrent: c.maxConcurrent || 6, now: deps.now });
    const wait = deps.sleep || ((ms, signal) => sleep(ms, signal));
    const maxRetries = typeof c.maxRetries === 'number' ? c.maxRetries : 3;
    const language = typeof c.language === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(c.language) ? c.language : 'en-US';
    const images = createImageUrlBuilder();

    function retryDelay(res, attempt) {
        const raw = res ? headerValue(res.headers, 'retry-after') : null;
        const ra = raw !== null && raw !== undefined && String(raw).trim() !== '' ? Number(raw) : NaN;
        if (isFinite(ra) && ra >= 0) return Math.min(ra * 1000, 30000); // seconds form only; HTTP-date → backoff
        return Math.min(1000 * Math.pow(2, attempt), 30000);
    }

    /**
     * GET {OFFICIAL_API_BASE}{path} with language, through the limiter, with 429 retries.
     * @param {string} path @param {Object} [query] @param {{signal?: *, language?: string}} [opts]
     */
    async function get(path, query, opts) {
        const o = opts || {};
        const q = { language: o.language || language };
        if (query) Object.keys(query).forEach(k => { q[k] = query[k]; });
        for (let attempt = 0; ; attempt++) {
            let res;
            try {
                res = await limiter.schedule(() => http.request({ method: 'GET', path: path, query: q, signal: o.signal, okStatus: [429] }), o.signal);
            } catch (e) {
                if (e && e.code === 'ECANCELED') throw new ProviderError('CANCELED', 'cancelled', { providerId: 'tmdb' });
                if (e instanceof ProviderError && e.status === 404) throw new ProviderError('NOT_FOUND', 'TMDB: not found ' + path.replace(/\/\d+/g, '/<id>'), { status: 404, providerId: 'tmdb' });
                throw e;
            }
            if (res.status !== 429) {
                if (!res.data || typeof res.data !== 'object') throw new ProviderError('BAD_RESPONSE', 'TMDB returned no object', { providerId: 'tmdb' });
                return res.data;
            }
            if (attempt >= maxRetries) throw new ProviderError('RATE_LIMITED', 'TMDB rate limit (429) after retries', { status: 429, providerId: 'tmdb' });
            const delay = retryDelay(res, attempt);
            limiter.pause(delay);
            try { await wait(delay, o.signal); } catch (e) { throw new ProviderError('CANCELED', 'cancelled', { providerId: 'tmdb' }); }
        }
    }

    function type(t) {
        if (TYPES.indexOf(t) < 0) throw new ProviderError('CONFIG', 'TMDB type must be movie or tv', { providerId: 'tmdb' });
        return t;
    }
    function id(v) {
        const n = Number(v);
        if (!Number.isInteger(n) || n <= 0) throw new ProviderError('CONFIG', 'TMDB id must be a positive integer', { providerId: 'tmdb' });
        return n;
    }
    function page(p) { const n = Number(p); return Number.isInteger(n) && n >= 1 && n <= 500 ? n : 1; }

    /** Removes adult items from paged lists (FEATURE_PARITY #21). */
    function list(data) {
        if (Array.isArray(data.results)) data.results = data.results.filter(r => r && typeof r === 'object' && r.adult !== true);
        return data;
    }

    const api = {
        kind: kind,
        apiBase: OFFICIAL_API_BASE,
        images: images,
        /** Cheap call for settings validation (ADR-0008); also feeds the image size lists. */
        configuration: async function (opts) {
            const d = await get('/configuration', null, opts);
            images.setConfiguration(d);
            return d;
        },
        validate: function (opts) { return api.configuration(opts).then(() => ({ ok: true, kind: kind })); },
        genres: (t, opts) => get('/genre/' + type(t) + '/list', null, opts),
        popular: (t, p, opts) => get('/' + type(t) + '/popular', { page: page(p) }, opts).then(list),
        topRated: (t, p, opts) => get('/' + type(t) + '/top_rated', { page: page(p) }, opts).then(list),
        nowPlaying: (p, opts) => get('/movie/now_playing', { page: page(p) }, opts).then(list),
        upcoming: (p, opts) => get('/movie/upcoming', { page: page(p) }, opts).then(list),
        airingToday: (p, opts) => get('/tv/airing_today', { page: page(p) }, opts).then(list),
        onTheAir: (p, opts) => get('/tv/on_the_air', { page: page(p) }, opts).then(list),
        /** @param {'movie'|'tv'|'all'} t @param {'day'|'week'} w */
        trending: function (t, w, p, opts) {
            if (['movie', 'tv', 'all'].indexOf(t) < 0) throw new ProviderError('CONFIG', 'trending type must be movie, tv or all');
            return get('/trending/' + t + '/' + (w === 'day' ? 'day' : 'week'), { page: page(p) }, opts).then(list);
        },
        /** discover/{movie|tv} with whitelisted filters, e.g. {with_genres: '18', sort_by: 'popularity.desc', page: 2}. */
        discover: function (t, filters, opts) {
            const q = { include_adult: 'false' };
            const f = filters || {};
            DISCOVER_PARAMS.forEach(k => { if (f[k] !== undefined && f[k] !== null && f[k] !== '') q[k] = String(f[k]).slice(0, 128); });
            if (q.page) q.page = page(q.page);
            return get('/discover/' + type(t), q, opts).then(list);
        },
        byGenre: (t, genreId, p, opts) => api.discover(t, { with_genres: id(genreId), sort_by: 'popularity.desc', page: page(p) }, opts),
        searchMulti: (text, p, opts) => get('/search/multi', { query: query(text), page: page(p), include_adult: 'false' }, opts).then(list),
        searchMovie: (text, p, opts) => get('/search/movie', { query: query(text), page: page(p), include_adult: 'false' }, opts).then(list),
        searchTv: (text, p, opts) => get('/search/tv', { query: query(text), page: page(p), include_adult: 'false' }, opts).then(list),
        searchPerson: (text, p, opts) => get('/search/person', { query: query(text), page: page(p), include_adult: 'false' }, opts).then(list),
        /** Details with credits, similar and recommendations in one request (append_to_response). */
        details: function (t, v, opts) {
            const o = opts || {};
            const append = Array.isArray(o.append) ? o.append : ['credits', 'similar', 'recommendations', 'external_ids'];
            const safe = append.filter(a => /^[a-z_]{1,32}$/.test(a));
            return get('/' + type(t) + '/' + id(v), safe.length ? { append_to_response: safe.join(',') } : null, o).then(d => {
                if (d.similar) list(d.similar);
                if (d.recommendations) list(d.recommendations);
                return d;
            });
        },
        credits: (t, v, opts) => get('/' + type(t) + '/' + id(v) + '/credits', null, opts),
        similar: (t, v, p, opts) => get('/' + type(t) + '/' + id(v) + '/similar', { page: page(p) }, opts).then(list),
        recommendations: (t, v, p, opts) => get('/' + type(t) + '/' + id(v) + '/recommendations', { page: page(p) }, opts).then(list),
        season: function (tvId, n, opts) {
            const s = Number(n);
            if (!Number.isInteger(s) || s < 0 || s > 1000) throw new ProviderError('CONFIG', 'season must be an integer ≥ 0');
            return get('/tv/' + id(tvId) + '/season/' + s, null, opts);
        },
        person: (v, opts) => get('/person/' + id(v), { append_to_response: 'combined_credits' }, opts),
        imageUrl: (filePath, k, width) => images.url(filePath, k, width),
        stats: () => limiter.stats()
    };

    function query(text) {
        const s = String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 256);
        if (!s) throw new ProviderError('CONFIG', 'empty search text', { providerId: 'tmdb' });
        return s;
    }

    // Every request method returns a promise; argument errors become rejections, never sync throws.
    const SYNC = ['imageUrl', 'stats'];
    Object.keys(api).forEach(k => {
        const fn = api[k];
        if (typeof fn !== 'function' || SYNC.indexOf(k) >= 0) return;
        api[k] = function () {
            try { return Promise.resolve(fn.apply(null, arguments)); } catch (e) { return Promise.reject(e); }
        };
    });
    return api;
}

module.exports = { createTmdbClient: createTmdbClient, OFFICIAL_API_BASE: OFFICIAL_API_BASE };
