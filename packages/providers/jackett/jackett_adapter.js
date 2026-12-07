// SPDX-License-Identifier: MIT
'use strict';
// JackettJsonAdapter (API_COMPATIBILITY §2.1, §4.3, §5.2; ADR-0007): Jackett's JSON manual-search API
// `GET {base}/api/v2.0/indexers/{indexer}/results`, also used for JacRed's Jackett-compatible endpoint.
// - Jackett: key only as query `apikey` (exact, case-sensitive); `Query`, `Category[]` comma list.
// - JacRed (type 'jacred', or auto-detected by `"jacred": true` in the response): key as `X-Api-Key`
//   header, `query`, `title`, `title_original`, `year`, `is_serial` (always sent), `category`.
// Result `Link` is a proxy URL that embeds the API key: it is kept only in uri.torrentUrl (secret).
const { createScopedHttp } = require('../common/scoped_http');
const { ProviderError } = require('../common/provider_errors');
const { normalizeBaseUrl } = require('../common/url_util');
const { makeSourceResult, cleanText } = require('../common/source_result');

const MAX_RESULTS = 1000;     // per provider and search (sec-providers-4); meta.truncated when cut
const DEFAULT_TIMEOUT = 15000, MAX_TIMEOUT = 120000; // §6: parser search default 15 s, max 120 s
const INDEXER_RE = /^(all|[A-Za-z0-9_.\-]{1,64}|status:(healthy|failing|unknown)|(tag|lang|type|test):[A-Za-z0-9_.\-]{1,64})$/;

/**
 * @typedef {{query?: string, title?: string, titleOriginal?: string, year?: number, isSerial?: boolean|null,
 *            categories?: number[], season?: number}} SearchQuery
 * @typedef {{id: string, type?: 'jackett'|'jacred', baseUrl: string, apiKey?: string, indexer?: string,
 *            timeoutMs?: number, maxBytes?: number, rank?: number, userAgent?: string}} JackettConfig
 */

function clampTimeout(ms) {
    const n = Number(ms);
    if (!isFinite(n) || n <= 0) return DEFAULT_TIMEOUT;
    return Math.min(n, MAX_TIMEOUT);
}

/**
 * @param {JackettConfig} cfg
 * @param {{http: *, log?: Function, now?: function(): number}} deps
 */
function createJackettAdapter(cfg, deps) {
    if (!cfg || !cfg.id) throw new ProviderError('CONFIG', 'provider id is required');
    const type = cfg.type === 'jacred' ? 'jacred' : 'jackett';
    const baseUrl = normalizeBaseUrl(cfg.baseUrl, { label: type + ' URL' });
    const indexer = cfg.indexer || 'all';
    if (!INDEXER_RE.test(indexer)) throw new ProviderError('CONFIG', 'invalid indexer filter');
    const providerId = type + ':' + cfg.id;
    const key = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
    const auth = !key ? { type: 'none' } : type === 'jacred'
        ? { type: 'header', name: 'X-Api-Key', value: key }
        : { type: 'query', name: 'apikey', value: key };
    const http = createScopedHttp({ http: deps.http, baseUrl: baseUrl, auth: auth, providerId: providerId,
        userAgent: cfg.userAgent || 'CINEDRIVE', timeoutMs: clampTimeout(cfg.timeoutMs), maxBytes: cfg.maxBytes, log: deps.log });
    const now = deps.now || Date.now;
    const rank = typeof cfg.rank === 'number' ? cfg.rank : 0;
    const searchPath = '/api/v2.0/indexers/' + encodeURIComponent(indexer).replace(/%3A/gi, ':') + '/results';

    function buildQuery(q) {
        const text = cleanText(q.query || q.title || '').slice(0, 256);
        const cats = Array.isArray(q.categories) ? q.categories.filter(c => Number.isInteger(c) && c > 0) : [];
        if (type === 'jacred') {
            return {
                query: text,
                title: q.title ? cleanText(q.title).slice(0, 256) : null,
                title_original: q.titleOriginal ? cleanText(q.titleOriginal).slice(0, 256) : null,
                year: Number.isInteger(q.year) ? q.year : null,
                // always present: avoids JacRed's "rqnum" mode (§4.3, §7.3)
                is_serial: q.isSerial === true ? 2 : q.isSerial === false ? 1 : -1,
                category: cats.length ? cats.join(',') : null
            };
        }
        const out = { Query: text };
        if (cats.length) out['Category[]'] = cats.join(',');
        return out;
    }

    /**
     * @param {SearchQuery} q @param {{signal?: *, timeoutMs?: number}} [opts]
     * @returns {Promise<{results: Array, warnings: Array<{indexer: string, error: string}>, meta: Object}>}
     */
    async function search(q, opts) {
        const o = opts || {};
        if (!q || !(q.query || q.title)) throw new ProviderError('CONFIG', 'empty search query', { providerId: providerId });
        const res = await http.request({ method: 'GET', path: searchPath, query: buildQuery(q), signal: o.signal,
            timeoutMs: o.timeoutMs ? clampTimeout(o.timeoutMs) : undefined });
        return parseResults(res.data, q);
    }

    function parseResults(data, q) {
        if (!data || typeof data !== 'object' || !Array.isArray(data.Results)) {
            throw new ProviderError('BAD_RESPONSE', 'response has no Results array', { providerId: providerId });
        }
        const isJacred = type === 'jacred' || data.jacred === true;
        const t = now();
        const results = [];
        let invalid = 0;
        // one crafted item must not discard the whole list (sec-providers-3); at most MAX_RESULTS
        // items are mapped (sec-providers-4: only the 8 MiB transport cap bounded it before)
        const items = data.Results.length > MAX_RESULTS ? data.Results.slice(0, MAX_RESULTS) : data.Results;
        items.forEach(item => {
            if (!item || typeof item !== 'object') return;
            let r = null;
            try { r = isJacred ? mapJacred(item, q, t) : mapJackett(item, q, t); } catch (e) { invalid++; return; }
            if (r) results.push(r);
        });
        const warnings = [];
        if (Array.isArray(data.Indexers)) {
            data.Indexers.forEach(ix => {
                if (ix && (ix.Status === 1 || ix.Status === 'error' || ix.Status === 'Error')) {
                    if (warnings.length < 100) warnings.push({ indexer: cleanText(ix.Name || ix.ID).slice(0, 128), error: cleanText(ix.Error).slice(0, 256) });
                }
            });
        }
        return { results: results, warnings: warnings, meta: { kind: isJacred ? 'jacred' : 'jackett', jacred: data.jacred === true, received: data.Results.length,
            truncated: data.Results.length > MAX_RESULTS, droppedInvalid: invalid } };
    }

    function mapJackett(it, q, t) {
        return makeSourceResult({
            providerId: providerId, rank: rank, now: t,
            title: it.Title, tracker: it.Tracker, size: it.Size, seeders: it.Seeders,
            leechers: it.Peers, // Jackett already subtracts seeders (§2.1)
            publishDate: it.PublishDate, infohash: it.InfoHash, magnet: it.MagnetUri, torrentUrl: it.Link,
            detailsUrl: it.Details, categories: it.Category, categoryNames: [it.CategoryDesc], languages: it.Languages,
            isSerial: q.isSerial === true,
            extra: { kind: 'jackett', trackerId: cleanText(it.TrackerId).slice(0, 64) || null,
                trackerType: cleanText(it.TrackerType).slice(0, 32) || null,
                grabs: typeof it.Grabs === 'number' ? it.Grabs : null, files: typeof it.Files === 'number' ? it.Files : null,
                year: typeof it.Year === 'number' ? it.Year : null }
        });
    }

    function mapJacred(it, q, t) {
        const probe = fromFfprobe(it.ffprobe);
        const info = it.info && typeof it.info === 'object' ? it.info : {};
        const provided = { conf: {} };
        const qres = resolutionFromInt(info.quality);
        if (qres) { provided.resolution = qres; provided.conf.resolution = 'provider'; }
        else if (probe.resolution) { provided.resolution = probe.resolution; provided.conf.resolution = 'probe'; }
        if (probe.vcodec) { provided.vcodec = probe.vcodec; provided.conf.vcodec = 'probe'; }
        if (probe.acodec.length) { provided.acodec = probe.acodec; provided.conf.acodec = 'probe'; }
        if (probe.channels) { provided.audioChannels = probe.channels; provided.conf.audioChannels = 'probe'; }
        if (Array.isArray(info.seasons) && info.seasons.length) {
            provided.season = info.seasons.filter(s => Number.isInteger(s) && s >= 0 && s < 1000).sort((a, b) => a - b);
            provided.conf.season = 'provider';
        }
        const langs = Array.isArray(it.languages) ? it.languages : Array.isArray(it.Languages) ? it.Languages : [];
        return makeSourceResult({
            providerId: providerId, rank: rank, now: t,
            title: it.Title, tracker: it.Tracker, size: it.Size, seeders: it.Seeders, leechers: it.Peers,
            publishDate: it.PublishDate, infohash: it.InfoHash, magnet: it.MagnetUri, torrentUrl: it.Link,
            detailsUrl: it.Details, categories: it.Category, categoryNames: [it.CategoryDesc],
            languages: langs.concat(probe.languages.filter(l => langs.indexOf(l) < 0)),
            voices: info.voices, provided: provided, isSerial: q.isSerial === true,
            extra: { kind: 'jacred', videotype: cleanText(info.videotype).slice(0, 16) || null,
                year: Number.isInteger(info.relased) ? info.relased : null }
        });
    }

    /**
     * Settings validation (ADR-0007). JacRed: public `/api/v1.0/conf` probe; Jackett: one small search.
     * @param {{signal?: *, query?: string}} [opts]
     */
    async function probe(opts) {
        const o = opts || {};
        if (type === 'jacred') {
            // §8 decision 5: prefer the X-Api-Key header (sent by scoped_http). §4.1 documents the probe
            // with the key as query parameter (`/api/v1.0/conf?apikey=`); that form is used only when the
            // header-only probe says the key is not valid, so a server that reads only the query still
            // works, while a header-reading server never sees the key in a URL (ADR-0016).
            const conf = withQueryKey => http.request({ method: 'GET', path: '/api/v1.0/conf',
                query: withQueryKey ? { apikey: key } : null, signal: o.signal, timeoutMs: 5000 }).then(res => res.data);
            // A current JacRed answers {"jacred": true, "configured", "apikey", "version"}; a classic one
            // (still common on public instances) only {"apikey": bool}. Either is JacRed; anything else is not.
            const isConf = d => !!d && typeof d === 'object' && (d.jacred === true || typeof d.apikey === 'boolean');
            let d = await conf(false);
            if (!isConf(d)) throw new ProviderError('UNSUPPORTED', 'not a JacRed server (no "jacred": true or "apikey")', { providerId: providerId });
            if (d.apikey === false && key) {
                d = await conf(true);
                if (!isConf(d)) throw new ProviderError('UNSUPPORTED', 'not a JacRed server (no "jacred": true or "apikey")', { providerId: providerId });
            }
            if (d.apikey === false) throw new ProviderError('AUTH', 'JacRed rejected the API key', { providerId: providerId });
            return { ok: true, kind: 'jacred', configured: d.jacred === true ? d.configured === true : null, version: cleanText(d.version).slice(0, 64) || null };
        }
        const r = await search({ query: o.query || 'test' }, { signal: o.signal });
        return { ok: true, kind: r.meta.kind, count: r.results.length, warnings: r.warnings.length };
    }

    return { id: providerId, configId: cfg.id, type: type, rank: rank, search: search, probe: probe, parseResults: parseResults };
}

function resolutionFromInt(v) {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return null;
    if (n >= 2160) return '2160p';
    if (n >= 1080) return '1080p';
    if (n >= 720) return '720p';
    if (n >= 480) return '480p';
    return '360p';
}

const VCODEC_MAP = { hevc: 'hevc', h265: 'hevc', h264: 'h264', avc: 'h264', av1: 'av1', vc1: 'vc1', mpeg2video: 'mpeg2', mpeg4: 'mpeg4' };
const ACODEC_MAP = { ac3: 'ac3', eac3: 'eac3', dts: 'dts', truehd: 'truehd', aac: 'aac', flac: 'flac', mp3: 'mp3', mp2: 'mp2', opus: 'opus', vorbis: 'vorbis' };

/** JacRed `ffprobe[]` (§4.3): first video stream codec + size, audio codecs, max channels, languages. */
function fromFfprobe(list) {
    const out = { vcodec: null, resolution: null, acodec: [], channels: null, languages: [] };
    if (!Array.isArray(list)) return out;
    list.forEach(s => {
        if (!s || typeof s !== 'object') return;
        const name = typeof s.codec_name === 'string' ? s.codec_name.toLowerCase() : '';
        if (s.codec_type === 'video' && !out.vcodec && VCODEC_MAP[name]) {
            out.vcodec = VCODEC_MAP[name];
            const w = Number(s.width) || 0, h = Number(s.height) || 0;
            out.resolution = w >= 3000 || h >= 2000 ? '2160p' : w >= 1800 || h >= 1000 ? '1080p' : w >= 1200 || h >= 700 ? '720p' : h > 0 ? '480p' : null;
        } else if (s.codec_type === 'audio') {
            const a = ACODEC_MAP[name];
            if (a && out.acodec.indexOf(a) < 0) out.acodec.push(a);
            const ch = Number(s.channels);
            if (isFinite(ch) && ch > 0 && ch <= 32 && (out.channels === null || ch > out.channels)) out.channels = ch;
            const lang = s.tags && typeof s.tags.language === 'string' ? s.tags.language.toLowerCase() : '';
            if (/^[a-z]{2,3}$/.test(lang) && out.languages.indexOf(lang) < 0) out.languages.push(lang);
        }
    });
    return out;
}

module.exports = { createJackettAdapter: createJackettAdapter, fromFfprobe: fromFfprobe, resolutionFromInt: resolutionFromInt };
