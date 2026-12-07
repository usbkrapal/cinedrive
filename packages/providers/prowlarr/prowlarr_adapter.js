// SPDX-License-Identifier: MIT
'use strict';
// ProwlarrAdapter (API_COMPATIBILITY §3, §5.2, §8 decision 5; ADR-0007):
// `GET {base}/api/v1/search?query=&type=&categories=N&categories=M&limit=&offset=` with the key in the
// `X-Api-Key` header (never in the URL). camelCase JSON array of releases.
// - Only `protocol: "torrent"` is kept.
// - `downloadUrl` and `magnetUrl` are Prowlarr proxy URLs that embed the key: `downloadUrl` is kept only
//   as the secret uri.torrentUrl; the magnet is built from `infoHash`.
// - `400` carries a message (search failed); `200 []` may hide an internal error (meta.emptyMayHideError).
const { createScopedHttp } = require('../common/scoped_http');
const { ProviderError } = require('../common/provider_errors');
const { normalizeBaseUrl } = require('../common/url_util');
const { makeSourceResult, cleanText } = require('../common/source_result');

const MAX_RESULTS = 1000;     // per search, like Jackett (sec-providers-4)
const DEFAULT_TIMEOUT = 15000, MAX_TIMEOUT = 120000;

function clampTimeout(ms) {
    const n = Number(ms);
    if (!isFinite(n) || n <= 0) return DEFAULT_TIMEOUT;
    return Math.min(n, MAX_TIMEOUT);
}

/**
 * @param {{id: string, baseUrl: string, apiKey?: string, indexerIds?: number[], limit?: number,
 *          timeoutMs?: number, maxBytes?: number, rank?: number, userAgent?: string}} cfg
 * @param {{http: *, log?: Function, now?: function(): number}} deps
 */
function createProwlarrAdapter(cfg, deps) {
    if (!cfg || !cfg.id) throw new ProviderError('CONFIG', 'provider id is required');
    const baseUrl = normalizeBaseUrl(cfg.baseUrl, { label: 'Prowlarr URL' });
    const providerId = 'prowlarr:' + cfg.id;
    const key = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
    const http = createScopedHttp({ http: deps.http, baseUrl: baseUrl,
        auth: key ? { type: 'header', name: 'X-Api-Key', value: key } : { type: 'none' },
        providerId: providerId, userAgent: cfg.userAgent || 'CINEDRIVE', timeoutMs: clampTimeout(cfg.timeoutMs),
        maxBytes: cfg.maxBytes, log: deps.log });
    const now = deps.now || Date.now;
    const rank = typeof cfg.rank === 'number' ? cfg.rank : 0;
    const limit = Number.isInteger(cfg.limit) && cfg.limit > 0 ? Math.min(cfg.limit, 1000) : 100;
    const indexerIds = Array.isArray(cfg.indexerIds) ? cfg.indexerIds.filter(n => Number.isInteger(n) && n > 0) : [];

    /**
     * @param {{query?: string, title?: string, isSerial?: boolean|null, categories?: number[]}} q
     * @param {{signal?: *, timeoutMs?: number, offset?: number}} [opts]
     */
    async function search(q, opts) {
        const o = opts || {};
        const text = cleanText((q && (q.query || q.title)) || '').slice(0, 256);
        if (!text) throw new ProviderError('CONFIG', 'empty search query', { providerId: providerId });
        const cats = Array.isArray(q.categories) ? q.categories.filter(c => Number.isInteger(c) && c > 0) : [];
        let res;
        try {
            res = await http.request({ method: 'GET', path: '/api/v1/search', signal: o.signal,
                timeoutMs: o.timeoutMs ? clampTimeout(o.timeoutMs) : undefined,
                query: { query: text, type: q.isSerial === true ? 'tvsearch' : 'search', categories: cats,
                    indexerIds: indexerIds, limit: limit, offset: Number.isInteger(o.offset) && o.offset > 0 ? o.offset : 0 } });
        } catch (e) {
            if (e.code === 'HTTP' && e.status === 400) {
                throw new ProviderError('HTTP', 'Prowlarr search failed: ' + (e.bodyText || 'HTTP 400'), { status: 400, providerId: providerId });
            }
            throw e;
        }
        return parseResults(res.data, q);
    }

    function parseResults(data, q) {
        if (!Array.isArray(data)) throw new ProviderError('BAD_RESPONSE', 'response is not an array', { providerId: providerId });
        const t = now();
        const results = [];
        let dropped = 0, invalid = 0;
        (data.length > MAX_RESULTS ? data.slice(0, MAX_RESULTS) : data).forEach(it => {
            if (!it || typeof it !== 'object') return;
            if (it.protocol !== 'torrent') { dropped++; return; }
            try { mapOne(it); } catch (e) { invalid++; }
        });
        function mapOne(it) {
            const cats = Array.isArray(it.categories) ? it.categories.map(c => c && typeof c === 'object' ? c.id : c) : [];
            const r = makeSourceResult({
                providerId: providerId, rank: rank, now: t,
                title: it.title, tracker: it.indexer, size: it.size, seeders: it.seeders, leechers: it.leechers,
                publishDate: it.publishDate, infohash: it.infoHash,
                // magnetUrl is normally a proxy URL (§3.1); accept it only when it is a real magnet
                magnet: typeof it.magnetUrl === 'string' && /^magnet:\?/i.test(it.magnetUrl) ? it.magnetUrl : null,
                torrentUrl: it.downloadUrl, detailsUrl: it.infoUrl || it.commentUrl, categories: cats,
                categoryNames: Array.isArray(it.categories) ? it.categories.map(c => c && typeof c === 'object' ? c.name : null) : [],
                isSerial: !!(q && q.isSerial === true),
                extra: { kind: 'prowlarr', indexerId: Number.isInteger(it.indexerId) ? it.indexerId : null,
                    grabs: typeof it.grabs === 'number' ? it.grabs : null, files: typeof it.files === 'number' ? it.files : null,
                    imdbId: Number.isInteger(it.imdbId) && it.imdbId > 0 ? it.imdbId : null,
                    tmdbId: Number.isInteger(it.tmdbId) && it.tmdbId > 0 ? it.tmdbId : null }
            });
            if (r) results.push(r);
        }
        return { results: results, warnings: [], meta: { kind: 'prowlarr', received: data.length, droppedNonTorrent: dropped,
            truncated: data.length > MAX_RESULTS, droppedInvalid: invalid,
            emptyMayHideError: data.length === 0 } };
    }

    /** Settings validation: one small search (ADR-0007). */
    async function probe(opts) {
        const o = opts || {};
        const r = await search({ query: o.query || 'test' }, { signal: o.signal });
        return { ok: true, kind: 'prowlarr', count: r.results.length };
    }

    return { id: providerId, configId: cfg.id, type: 'prowlarr', rank: rank, search: search, probe: probe, parseResults: parseResults };
}

module.exports = { createProwlarrAdapter: createProwlarrAdapter };
