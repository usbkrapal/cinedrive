// SPDX-License-Identifier: MIT
'use strict';
// The normalized SourceResult model (API_COMPATIBILITY §5.1) and the helpers every adapter uses to
// build one. Adapters pass raw provider fields; this module sanitizes them (control characters,
// number ranges, dates), fills title guesses where the provider gave nothing better, sets per-field
// confidence and computes the stable sourceId.
const crypto = require('crypto');
const { parseReleaseTitle, parseGroupEpisode } = require('./release_title');
const { detectDubbing } = require('./dubbing');
const { normalizeInfohash, infohashFromMagnet, magnetFromInfohash } = require('./infohash');
const U = require('./url_util');

/**
 * Confidence of a field: 'probe' (ffprobe data from the provider), 'provider' (a structured provider
 * field), 'title' (guessed from the release title), 'default' (assumed), 'none' (unknown).
 * @typedef {'probe'|'provider'|'title'|'default'|'none'} Confidence
 *
 * @typedef {{
 *   providerId: string, sourceId: string, title: string, tracker: string,
 *   size: number|null, sizeText: string, seeders: number|null, leechers: number|null,
 *   publishDate: string|null,
 *   quality: {resolution: string|null, source: string|null, hdr: string|null, is3d: boolean},
 *   vcodec: string|null, acodec: string[], audioChannels: number|null,
 *   languages: string[], voices: string[], dub: {langs: string[], kinds: string[], original: boolean, studio: string}, season: number[], episode: string|null,
 *   uri: {infohash: string|null, magnet: string|null, torrentUrl: string|null},
 *   categories: number[], detailsUrl: string|null,
 *   confidence: Object<string, Confidence>, extra: Object, rank: number, checkedAt: number
 * }} SourceResult
 * `uri.torrentUrl` is a SECRET (it may embed an API key): never log it and never send it to the UI.
 * `confidence` has the §5.1 keys `quality` and `codec` plus one key per guessed field:
 * resolution, source, hdr, vcodec, acodec, audioChannels, languages, season, episode.
 */

const MAX_TEXT = 4096;

/** Removes control characters (C0, DEL, C1) and trims; caps length at 4096 to bound memory. */
// untrusted JSON: only primitives become text/numbers ({"toString":1} would make String() throw)
function isPrim(v) { const t = typeof v; return t === 'string' || t === 'number' || t === 'boolean'; }

function cleanText(v) {
    if (!isPrim(v)) return '';
    let s = String(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (s.length > MAX_TEXT) s = s.slice(0, MAX_TEXT);
    return s;
}

/** @returns {number|null} a finite integer ≥ 0 (rounded), else null */
function toCount(v) {
    if (!isPrim(v) || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    if (!isFinite(n) || n < 0) return null;
    return Math.round(n);
}

/** @returns {number|null} bytes; finite, ≥ 0, ≤ 2^53 */
function toBytes(v) {
    const n = toCount(v);
    return n === null || n > Number.MAX_SAFE_INTEGER ? null : n;
}

/**
 * Parses display sizes like "1.4 GB", "700 MiB", "1,5 ГБ" to bytes (binary multiples).
 * @returns {number|null}
 */
function parseSizeText(s) {
    if (typeof s !== 'string') return null;
    // Anchored: the whole text must be "<number> [unit]"; an unknown unit gives null, not bytes.
    const m = /^([0-9]+(?:[.,][0-9]+)?)\s*([A-Za-zА-Яа-яЁё]+)?$/.exec(s.trim());
    if (!m) return null;
    const num = Number(m[1].replace(',', '.'));
    const unit = (m[2] || 'b').toLowerCase();
    const pow = { b: 0, kb: 1, kib: 1, 'кб': 1, mb: 2, mib: 2, 'мб': 2, gb: 3, gib: 3, 'гб': 3, tb: 4, tib: 4, 'тб': 4 }[unit];
    if (!isFinite(num) || pow === undefined) return null;
    return Math.round(num * Math.pow(1024, pow));
}

/** "8.0 GB" style text (binary units, one decimal). */
function formatSize(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = bytes, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? String(v) : v.toFixed(1)) + ' ' + units[i];
}

/** @returns {string|null} ISO date; null for invalid dates and .NET's 0001-01-01 default */
function toIsoDate(v) {
    if (!isPrim(v) || v === '') return null;
    let d;
    if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
    else {
        const s = String(v);
        if (/^0001-01-01/.test(s)) return null;
        // .NET dates without a zone are treated as UTC
        d = new Date(/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s) ? s + 'Z' : s);
    }
    const t = d.getTime();
    if (!isFinite(t) || d.getUTCFullYear() < 1990 || d.getUTCFullYear() > 2200) return null;
    return d.toISOString();
}

function toIntList(v) {
    if (!Array.isArray(v)) return [];
    const out = [];
    v.forEach(x => { const n = toCount(x); if (n !== null && out.indexOf(n) < 0) out.push(n); });
    return out;
}

function toStringList(v, maxLen) {
    if (!Array.isArray(v)) return [];
    const out = [];
    v.forEach(x => {
        if (typeof x !== 'string' && typeof x !== 'number') return;
        const s = cleanText(x).slice(0, maxLen || 64);
        if (s && out.indexOf(s) < 0) out.push(s);
    });
    return out;
}

function sha1(s) { return crypto.createHash('sha1').update(String(s), 'utf8').digest('hex'); }

/** http(s) URL check for URLs we keep (detailsUrl, torrentUrl). */
function httpUrlOrNull(v) {
    if (typeof v !== 'string' || v.length > 8192) return null;
    return /^https?:\/\//i.test(v) ? v : null;
}

/**
 * Builds a SourceResult. Probe/provider-derived fields win over title guesses.
 * @param {{
 *   providerId: string, rank?: number, now?: number,
 *   title: *, tracker?: *, size?: *, sizeText?: *, seeders?: *, leechers?: *, publishDate?: *,
 *   infohash?: *, magnet?: *, torrentUrl?: *, detailsUrl?: *, categories?: *, categoryNames?: *, languages?: *, voices?: *,
 *   provided?: {resolution?: string|null, vcodec?: string|null, acodec?: string[], audioChannels?: number|null,
 *               season?: number[]|null, source?: 'probe'|'provider', conf?: Object<string, string>},
 *   isSerial?: boolean, extra?: Object
 * }} f
 * @returns {SourceResult|null} null when the result has no usable title or no usable link
 */
function makeSourceResult(f) {
    const title = cleanText(f.title);
    if (!title) return null;
    const magnetIn = typeof f.magnet === 'string' && /^magnet:\?/i.test(f.magnet) && f.magnet.length <= 8192 ? f.magnet : null;
    // When the provider's InfoHash and its magnet name different torrents, the magnet wins: it is
    // what TorrServer will fetch (add prefers the magnet), so identity, dedupe and playback agree.
    // The conflict is kept in `extra.infohashConflict` (the provider's InfoHash).
    const providedHash = normalizeInfohash(f.infohash), magnetHash = infohashFromMagnet(magnetIn);
    const infohash = magnetHash || providedHash;
    const conflict = !!(providedHash && magnetHash && providedHash !== magnetHash);
    const magnet = magnetIn || (infohash ? magnetFromInfohash(infohash) : null);
    const torrentUrl = httpUrlOrNull(f.torrentUrl);
    if (!infohash && !magnet && !torrentUrl) return null;

    const guess = parseReleaseTitle(title);
    if (!guess.episode && f.isSerial) guess.episode = parseGroupEpisode(title);
    const p = f.provided || {};
    const pc = p.source || 'provider';
    const conf = {};
    const pick = (key, providedVal, guessVal, isEmpty) => {
        if (!isEmpty(providedVal)) { conf[key] = (p.conf && p.conf[key]) || pc; return providedVal; }
        if (!isEmpty(guessVal)) { conf[key] = 'title'; return guessVal; }
        conf[key] = 'none';
        return isEmpty === emptyList ? [] : null;
    };
    const nul = v => v === null || v === undefined;
    const emptyList = v => !Array.isArray(v) || v.length === 0;

    const resolution = pick('resolution', p.resolution, guess.resolution, nul);
    const vcodec = pick('vcodec', p.vcodec, guess.vcodec, nul);
    const acodec = pick('acodec', p.acodec, guess.acodec, emptyList);
    const audioChannels = pick('audioChannels', p.audioChannels, guess.audioChannels, nul);
    let season = pick('season', p.season, guess.season, emptyList);
    if (season.length === 0 && f.isSerial) { season = [1]; conf.season = 'default'; } // §5.3 default 1
    conf.source = guess.source ? 'title' : 'none';
    conf.hdr = guess.hdr ? 'title' : 'none';
    conf.episode = guess.episode ? 'title' : 'none';
    const languages = toStringList(f.languages, 16);
    conf.languages = languages.length ? 'provider' : 'none';
    // §5.1 summary keys
    conf.quality = conf.resolution;
    conf.codec = conf.vcodec === 'provider' ? 'probe' : conf.vcodec; // §5.1 enum: probe|title|none

    const size = toBytes(f.size) !== null ? toBytes(f.size) : parseSizeText(f.sizeText);
    const tracker = cleanText(f.tracker).slice(0, 512);
    const r = {
        providerId: String(f.providerId),
        sourceId: '',
        title: title,
        tracker: tracker,
        size: size,
        sizeText: size !== null ? formatSize(size) : '',
        seeders: toCount(f.seeders),
        leechers: toCount(f.leechers),
        publishDate: toIsoDate(f.publishDate),
        quality: { resolution: resolution, source: guess.source, hdr: guess.hdr, is3d: guess.is3d },
        vcodec: vcodec,
        acodec: acodec,
        audioChannels: audioChannels,
        languages: languages,
        voices: toStringList(f.voices, 64),
        dub: detectDubbing({ title: title, languages: languages, voices: toStringList(f.voices, 64).slice(0, 32), categories: toStringList(f.categoryNames, 128).slice(0, 16) }),
        season: season,
        episode: guess.episode,
        uri: { infohash: infohash, magnet: magnet, torrentUrl: torrentUrl },
        categories: toIntList(f.categories),
        detailsUrl: httpUrlOrNull(f.detailsUrl),
        confidence: conf,
        extra: extraOf(f.extra, conflict ? providedHash : null, guess.atmos),
        rank: typeof f.rank === 'number' ? f.rank : 0,
        checkedAt: typeof f.now === 'number' ? f.now : Date.now()
    };
    r.sourceId = sourceIdOf(r);
    return r;
}

// Provider extras plus our own notes: `infohashConflict` (provider InfoHash that disagreed with its
// magnet) and `atmos: true` (title mentions Dolby Atmos; ADR-0016: a flag, not a codec).
function extraOf(given, conflictHash, atmos) {
    const out = Object.assign({}, given && typeof given === 'object' ? given : {});
    if (conflictHash) out.infohashConflict = conflictHash;
    if (atmos) out.atmos = true;
    return out;
}

/** btih:<hex> → url:<sha1 of URL without secrets> → t:<sha1(title|size|tracker)> (§5.1, §5.4). */
function sourceIdOf(r) {
    if (r.uri.infohash) return 'btih:' + r.uri.infohash;
    if (r.uri.torrentUrl) return 'url:' + sha1(U.stripSecretParams(r.uri.torrentUrl));
    return 't:' + sha1(r.title + '|' + (r.size === null ? '' : r.size) + '|' + r.tracker);
}

/**
 * Copy safe to send to the UI or to log: drops uri.torrentUrl (secret) but says whether one exists.
 * @param {SourceResult} r
 */
function publicView(r) {
    const out = JSON.parse(JSON.stringify(r));
    out.uri.hasTorrentUrl = !!r.uri.torrentUrl;
    out.uri.torrentUrl = null;
    return out;
}

module.exports = { makeSourceResult: makeSourceResult, sourceIdOf: sourceIdOf, publicView: publicView, cleanText: cleanText,
    toCount: toCount, toBytes: toBytes, parseSizeText: parseSizeText, formatSize: formatSize, toIsoDate: toIsoDate };
