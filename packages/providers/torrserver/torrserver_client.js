// SPDX-License-Identifier: MIT
'use strict';
// TorrServer MatriX control client (API_COMPATIBILITY §1, §6, §8 decisions 2, 3, 4, 7; ADR-0007).
// - Probe: `GET /echo` (version text), then `POST /settings {"action":"get"}` must contain `CacheSize`
//   (MatriX only; a 401 means the credentials are needed or wrong). No version gating on numbers.
// - Torrents: `POST /torrents` actions add/get/list/drop/rem. `wipe` is never sent. drop/rem only for
//   torrents CINEDRIVE added (ownership set, or our `data` marker on the torrent).
// - Basic auth on every request when configured, only to the configured origin (scoped_http refuses
//   cross-origin redirects). No Origin/Referer headers are sent.
// - Stream URL: `{base}/stream/<basename>?link=<infohash>&index=<id>&play|preload|stat`. Credentials are
//   never put in the URL; streamRequest() returns the URL and the Authorization header separately.
const { createScopedHttp } = require('../common/scoped_http');
const { ProviderError } = require('../common/provider_errors');
const { normalizeBaseUrl, buildUrl, hasSecretParams } = require('../common/url_util');
const { normalizeInfohash, infohashFromMagnet } = require('../common/infohash');
const { sleep } = require('../common/cancel');
const { cleanText } = require('../common/source_result');

const DATA_MARKER = 'cinedrive';
const CATEGORIES = ['', 'movie', 'tv', 'music', 'other'];
const MAX_POSTER = 2048;

/**
 * In-memory ownership set. Core should pass a persistent one (same interface) so ownership survives
 * restarts: {has(hash): boolean, add(hash): void, delete(hash): void, list(): string[]}, optionally
 * {isForeign(hash): boolean, addForeign(hash): void}: hashes seen on the server before CINEDRIVE added
 * them and not ours. A foreign hash is never treated as ours because of the `data` marker alone
 * (a server may have copied our marker into it; spec-1). add(hash) clears the foreign flag.
 */
function memoryOwnership() {
    const set = {}, foreign = {};
    return {
        has: h => !!set[h],
        add: h => { set[h] = true; delete foreign[h]; },
        delete: h => { delete set[h]; },
        list: () => Object.keys(set),
        isForeign: h => !!foreign[h],
        addForeign: h => { if (!set[h]) foreign[h] = true; }
    };
}

/**
 * @typedef {{title?: string, category?: string, poster?: string, data?: string, timestamp?: number, name?: string,
 *            hash: string, stat?: number, stat_string?: string, loaded_size?: number, torrent_size?: number,
 *            preloaded_bytes?: number, preload_size?: number, download_speed?: number, total_peers?: number,
 *            active_peers?: number, connected_seeders?: number,
 *            file_stats?: Array<{id: number, path: string, length: number}>}} TorrentStatus  (§1.3)
 */

/**
 * @param {{id: string, baseUrl: string, user?: string, password?: string, saveToDb?: boolean, userAgent?: string}} cfg
 * @param {{http: *, log?: Function, ownership?: Object, sleep?: function(number, *): Promise<void>}} deps
 */
function createTorrServerClient(cfg, deps) {
    if (!cfg || !cfg.id) throw new ProviderError('CONFIG', 'TorrServer id is required');
    const baseUrl = normalizeBaseUrl(cfg.baseUrl, { label: 'TorrServer URL' });
    const providerId = 'torrserver:' + cfg.id;
    const hasCreds = !!(cfg.user || cfg.password);
    const http = createScopedHttp({ http: deps.http, baseUrl: baseUrl,
        auth: hasCreds ? { type: 'basic', user: cfg.user || '', pass: cfg.password || '' } : { type: 'none' },
        providerId: providerId, userAgent: cfg.userAgent || 'CINEDRIVE', log: deps.log });
    const owned = deps.ownership || memoryOwnership();
    const wait = deps.sleep || ((ms, signal) => sleep(ms, signal));

    function torrents(body, opts, extra) {
        const o = opts || {};
        return http.request({ method: 'POST', path: '/torrents', json: body, signal: o.signal,
            timeoutMs: o.timeoutMs || (extra && extra.timeoutMs) || 30000, okStatus: extra && extra.okStatus, expect: extra && extra.expect,
            secrets: extra && extra.secrets });
    }

    function requireHash(h) {
        const hash = normalizeInfohash(h);
        if (!hash) throw new ProviderError('CONFIG', 'invalid infohash', { providerId: providerId });
        return hash;
    }

    /**
     * Probe sequence (§1.6). Resolves {version, matrix: true, cacheSize}; rejects AUTH / UNSUPPORTED / transport errors.
     * @param {{signal?: *}} [opts]
     */
    async function probe(opts) {
        const o = opts || {};
        const echo = await http.request({ method: 'GET', path: '/echo', expect: 'text', signal: o.signal, timeoutMs: 5000 });
        const version = cleanText(echo.data).slice(0, 64);
        const s = await http.request({ method: 'POST', path: '/settings', json: { action: 'get' }, signal: o.signal, timeoutMs: 5000 });
        if (!s.data || typeof s.data !== 'object' || !('CacheSize' in s.data)) {
            throw new ProviderError('UNSUPPORTED', 'unsupported TorrServer version (not MatriX)', { providerId: providerId });
        }
        return { version: version || null, matrix: true, cacheSize: typeof s.data.CacheSize === 'number' ? s.data.CacheSize : null };
    }

    /**
     * Adds a torrent. Link precedence (§5.2): magnet → infohash → torrentUrl.
     *
     * Ownership (ADR-0015 §4, ADR-0016): the torrent is claimed (ownership set) only when it was not
     * on the server before, or was already ours. The check is a `get` before the add (magnet/infohash)
     * or a `list` before the add (torrent URL). MatriX `AddTorrent` fills a known torrent's EMPTY
     * title/poster/data from the request (and saves it with save_to_db), so our marker must never
     * travel with an add that may hit someone else's torrent:
     * - known hash already on the server and not ours: the add is sent with empty title, poster, data
     *   and category and save_to_db false (it only loads the torrent); the hash is remembered as
     *   foreign, so even a marker copied into it later never makes drop/rem possible;
     * - torrent URL (hash known only afterwards): the add carries no marker/metadata either; when the
     *   hash turns out to be new, the marker, title, poster and category follow with `set`
     *   (best effort: the ownership set is the primary record).
     * The result has `preexisting: true, cinedrive: false` for a foreign torrent.
     *
     * A torrent URL that carries a key (Jackett/Prowlarr proxy link) is handed to TorrServer, a
     * different host, only with `allowKeyedTorrentUrl: true`, which Core sets after the user agreed
     * (ADR-0016); otherwise CONSENT_REQUIRED.
     * @param {{magnet?: string, infohash?: string, torrentUrl?: string, title?: string, poster?: string,
     *          category?: 'movie'|'tv'|'music'|'other', data?: Object, saveToDb?: boolean,
     *          allowKeyedTorrentUrl?: boolean}} src
     * @param {{signal?: *}} [opts]
     * @returns {Promise<TorrentStatus & {cinedrive: boolean, preexisting: boolean}>}
     */
    async function add(src, opts) {
        const s = src || {};
        let link = null, isHttp = false, knownHash = null;
        if (typeof s.magnet === 'string' && infohashFromMagnet(s.magnet)) { link = s.magnet; knownHash = infohashFromMagnet(s.magnet); }
        else if (normalizeInfohash(s.infohash)) { link = normalizeInfohash(s.infohash); knownHash = link; }
        else if (typeof s.torrentUrl === 'string' && s.torrentUrl.length <= 8192 && /^https?:\/\//i.test(s.torrentUrl)) { link = s.torrentUrl; isHttp = true; }
        if (!link) throw new ProviderError('CONFIG', 'nothing to add: need a magnet, infohash or torrent URL', { providerId: providerId });
        if (isHttp && hasSecretParams(link) && s.allowKeyedTorrentUrl !== true) {
            throw new ProviderError('CONSENT_REQUIRED', 'this torrent link contains the indexer key; sending it to TorrServer needs the user\'s consent',
                { providerId: providerId });
        }
        const category = s.category === undefined || s.category === null ? '' : s.category;
        if (CATEGORIES.indexOf(category) < 0) throw new ProviderError('CONFIG', 'category must be movie, tv, music or other', { providerId: providerId });
        const poster = s.poster === undefined || s.poster === null ? '' : s.poster;
        if (poster !== '' && !(typeof poster === 'string' && poster.length <= MAX_POSTER && /^https?:\/\/[^\s]+$/i.test(poster))) {
            throw new ProviderError('CONFIG', 'poster must be an http(s) URL of at most ' + MAX_POSTER + ' characters', { providerId: providerId });
        }
        const data = {};
        data[DATA_MARKER] = 1;
        if (s.data && typeof s.data === 'object') Object.keys(s.data).forEach(k => { if (k !== DATA_MARKER) data[k] = s.data[k]; });
        const meta = { title: cleanText(s.title || '').slice(0, 512), poster: poster, data: JSON.stringify(data), category: category };
        const saveToDb = typeof s.saveToDb === 'boolean' ? s.saveToDb : !!cfg.saveToDb;
        // an add that cannot write anything into an existing torrent (empty fields are what MatriX fills)
        const bareBody = { action: 'add', link: link, title: '', poster: '', data: '', category: '', save_to_db: false };

        // What was on the server before? (errors here abort the add: without the answer we cannot
        // tell our torrent from someone else's)
        let before = null;   // hash → TorrentStatus of torrents present before the add
        if (knownHash) {
            const pre = await get(knownHash, opts);
            before = {};
            if (pre) before[knownHash] = pre;
        } else {
            before = {};
            (await list(opts)).forEach(t => { const h = normalizeInfohash(t.hash); if (h) before[h] = t; });
        }
        const foreignBefore = !!(knownHash && before[knownHash] && !isOurs(before[knownHash]));
        if (foreignBefore) markForeign(knownHash);
        let body;
        if (foreignBefore || isHttp) body = bareBody;
        else body = Object.assign({ action: 'add', link: link }, meta, { save_to_db: saveToDb });

        // TorrServer fetches http links itself with a 60 s timeout, so allow 65 s (§6). The link is
        // redacted from any error text the server returns (it may quote it with the indexer key).
        const res = await torrents(body, opts, { timeoutMs: isHttp ? 65000 : 30000, secrets: isHttp ? [link] : [] });
        const st = res.data;
        const hash = st && normalizeInfohash(st.hash);
        if (!hash) throw new ProviderError('BAD_RESPONSE', 'add returned no hash', { providerId: providerId });
        let mine;
        const preexisting = Object.prototype.hasOwnProperty.call(before, hash);
        if (knownHash && hash !== knownHash) mine = false;              // server answered for another torrent: claim nothing
        else if (!preexisting) mine = true;                             // new on the server: we added it
        else mine = isOurs(before[hash]);                               // re-add of our own torrent stays ours
        if (mine) owned.add(hash);
        else if (preexisting) markForeign(hash);
        if (mine && isHttp && !preexisting) {
            // the URL add went out without our marker: label the new torrent now (documented `set`)
            // Each step is best effort on its own: a refused `set` must not skip the hash re-add, which
            // both saves the torrent to the DB (when asked) and, on MatriX, fills the empty fields with
            // our marker. The torrent is already playable, so both use short timeouts.
            const note = (what, e) => {
                if (e && e.code === 'CANCELED') throw e;
                if (deps.log) { try { deps.log('debug', what, { code: String(e && e.code || '').slice(0, 20) }); } catch (e2) { /* ignore */ } }
            };
            try {
                await torrents(Object.assign({ action: 'set', hash: hash }, meta), opts, { timeoutMs: 5000, expect: 'none' });
                st.title = meta.title; st.poster = meta.poster; st.data = meta.data; st.category = meta.category;
            } catch (e) { note('torrent label not set', e); }
            try {
                // a hash add is answered from the torrent already on the server (no fetch), so 10 s is ample
                if (saveToDb) await torrents({ action: 'add', link: hash, title: meta.title, poster: meta.poster, data: meta.data, category: meta.category, save_to_db: true }, opts, { timeoutMs: 10000 });
            } catch (e) { note('torrent not saved to db', e); }
        }
        st.cinedrive = mine;
        st.preexisting = preexisting;
        return st;
    }

    function markForeign(h) {
        if (typeof owned.addForeign === 'function') { try { owned.addForeign(h); } catch (e) { /* best effort */ } }
    }
    function knownForeign(h) {
        if (typeof owned.isForeign !== 'function') return false;
        try { return !!owned.isForeign(h); } catch (e) { return false; }
    }

    /** @returns {Promise<TorrentStatus|null>} null when the server answers 404 */
    async function get(hash, opts) {
        const h = requireHash(hash);
        const res = await torrents({ action: 'get', hash: h }, opts, { okStatus: [404], timeoutMs: 5000 });
        if (res.status === 404) return null;
        if (!res.data || typeof res.data !== 'object') throw new ProviderError('BAD_RESPONSE', 'get returned no status', { providerId: providerId });
        return res.data;
    }

    /** @returns {Promise<Array<TorrentStatus & {cinedrive: boolean}>>} every torrent, flagged when CINEDRIVE added it */
    async function list(opts) {
        const res = await torrents({ action: 'list' }, opts, { timeoutMs: 10000 });
        const arr = res.data === null ? [] : res.data;
        if (!Array.isArray(arr)) throw new ProviderError('BAD_RESPONSE', 'list is not an array', { providerId: providerId });
        return arr.filter(t => t && typeof t === 'object').map(t => {
            t.cinedrive = isOurs(t);
            return t;
        });
    }

    function hasMarker(t) {
        if (!t || typeof t.data !== 'string') return false;
        try { const d = JSON.parse(t.data); return !!(d && d[DATA_MARKER]); } catch (e) { return false; }
    }

    // the marker counts only for hashes not known to be someone else's
    function isOurs(t) {
        const h = t && normalizeInfohash(t.hash);
        return !!h && (owned.has(h) || (hasMarker(t) && !knownForeign(h)));
    }

    async function ensureOwned(h, opts) {
        if (owned.has(h)) return;
        if (knownForeign(h)) throw new ProviderError('NOT_OWNED', 'refusing to change a torrent CINEDRIVE did not add', { providerId: providerId });
        const st = await get(h, opts);
        if (st && hasMarker(st)) return;
        throw new ProviderError('NOT_OWNED', 'refusing to change a torrent CINEDRIVE did not add', { providerId: providerId });
    }

    /** Drops a torrent from memory (keeps the server's DB entry). Only for our torrents. */
    async function drop(hash, opts) {
        const h = requireHash(hash);
        await ensureOwned(h, opts);
        await torrents({ action: 'drop', hash: h }, opts, { timeoutMs: 10000, expect: 'none' });
    }

    /** Removes a torrent from the server's DB. Only for our torrents. */
    async function rem(hash, opts) {
        const h = requireHash(hash);
        await ensureOwned(h, opts);
        await torrents({ action: 'rem', hash: h }, opts, { timeoutMs: 10000, expect: 'none' });
        owned.delete(h);
    }

    /** `POST /cache {"action":"get","hash"}` → CacheState (PascalCase keys), or null for 404 / `{}`. */
    async function cache(hash, opts) {
        const h = requireHash(hash);
        const o = opts || {};
        const res = await http.request({ method: 'POST', path: '/cache', json: { action: 'get', hash: h }, okStatus: [404],
            signal: o.signal, timeoutMs: 5000 });
        if (res.status === 404 || !res.data || typeof res.data !== 'object' || !Object.keys(res.data).length) return null;
        return res.data;
    }

    /**
     * Polls `get` until `file_stats` exists (§1.5, §6: every 2 s, 45 tries). On give-up drops the
     * torrent if it is ours and rejects with TIMEOUT. Rejects NOT_FOUND at once when the server says
     * the torrent is gone (404): waiting cannot help then.
     * `deadline` (ms on `now`, default Date.now): no new poll starts after it (TIMEOUT), so a caller with
     * its own request timeout can stop in time.
     * @param {string} hash @param {{signal?: *, intervalMs?: number, tries?: number, onStatus?: Function, deadline?: number, now?: Function}} [opts]
     * @returns {Promise<TorrentStatus>}
     */
    async function waitForFiles(hash, opts) {
        const h = requireHash(hash);
        const o = opts || {};
        const now = o.now || Date.now;
        const deadline = typeof o.deadline === 'number' ? o.deadline : Infinity;
        const tries = o.tries || 45, interval = o.intervalMs === undefined ? 2000 : o.intervalMs;
        for (let i = 0; i < tries; i++) {
            let st = null, gone = false;
            try {
                st = await get(h, { signal: o.signal, timeoutMs: 2000 });
                gone = st === null;
            } catch (e) {
                if (e.code === 'CANCELED' || e.code === 'AUTH') throw e;
                // a single slow/failed poll does not end the wait
            }
            if (gone) {
                owned.delete(h);
                throw new ProviderError('NOT_FOUND', 'torrent is no longer on the server', { providerId: providerId });
            }
            if (st && typeof o.onStatus === 'function') { try { o.onStatus(st); } catch (e) { /* ignore */ } }
            if (st && Array.isArray(st.file_stats) && st.file_stats.length) return st;
            if (i + 1 < tries) {
                if (now() + interval >= deadline) break;          // out of time: same end as running out of tries
                try { await wait(interval, o.signal); } catch (e) { throw new ProviderError('CANCELED', 'cancelled', { providerId: providerId }); }
            }
        }
        if (owned.has(h)) { try { await drop(h, {}); } catch (e) { /* best effort */ } }
        throw new ProviderError('TIMEOUT', 'torrent metadata did not arrive', { providerId: providerId });
    }

    /**
     * URL for TorrServer's byte endpoint (§1.4, §8 decision 2) plus the headers the player must send.
     * The Authorization header is a secret: hand it to the player over player-ctl.sock only.
     * @param {string} hash @param {number} fileId 1-based file id from file_stats
     * @param {{mode?: 'play'|'preload'|'stat', fileName?: string}} [opts]
     * @returns {{url: string, headers: Object<string, string>}}
     */
    function streamRequest(hash, fileId, opts) {
        const h = requireHash(hash);
        if (!Number.isInteger(fileId) || fileId < 1) throw new ProviderError('CONFIG', 'file id must be a 1-based integer', { providerId: providerId });
        const o = opts || {};
        const mode = o.mode === 'preload' || o.mode === 'stat' ? o.mode : 'play';
        const base = cleanText(o.fileName || '').split('/').pop() || 'video';
        const url = buildUrl(baseUrl, '/stream/' + encodeURIComponent(base), { link: h, index: fileId }) + '&' + mode;
        return { url: url, headers: http.authHeaders() };
    }

    /** `GET /stream...&stat` → TorrentStatus (preload progress). */
    async function streamStat(hash, fileId, opts) {
        const o = opts || {};
        const r = streamRequest(hash, fileId, { mode: 'stat', fileName: o.fileName });
        const res = await http.request({ method: 'GET', path: r.url.slice(baseUrl.length), signal: o.signal, timeoutMs: 2000 });
        return res.data;
    }

    /**
     * Preload loop (§1.5, §6): one `&preload` request (not awaited for completion), then `&stat` every 1 s
     * (2 s timeout each). Resolves when preloaded_bytes/preload_size ≥ 95 %, or when preload_size is
     * 0/absent (Lampa's "NaN = ready", API_COMPATIBILITY §1.5) and either bytes already arrived or two
     * stats in a row (five while the &preload request is still open) report the torrent Working
     * (stat 3) with no preload in progress: a TorrServer
     * whose preload cache is set to 0 never preloads (spec-2). Also resolves when TorrServer finished
     * below 95 %: the &preload request has returned and a later stat says Working (3; 2 = preloading)
     * with the same byte count as the stat before. MatriX reports its full preload_size for a smaller file and
     * stops early (0.1.3, tests/e2e/real_chain). Rejects TIMEOUT after 30 s without
     * progress, and TIMEOUT at `deadline` (ms on `now`) however slowly bytes still trickle in.
     * @param {{signal?: *, fileName?: string, intervalMs?: number, stallMs?: number, deadline?: number, onProgress?: Function, now?: Function}} [opts]
     */
    async function preload(hash, fileId, opts) {
        const o = opts || {};
        const now = o.now || Date.now;
        const interval = o.intervalMs === undefined ? 1000 : o.intervalMs, stallMs = o.stallMs || 30000;
        const deadline = typeof o.deadline === 'number' ? o.deadline : Infinity;
        const r = streamRequest(hash, fileId, { mode: 'preload', fileName: o.fileName });
        // Fire the preload request; its outcome is observed through `stat`.
        let preloadSettled = false;
        http.request({ method: 'GET', path: r.url.slice(baseUrl.length), signal: o.signal, timeoutMs: stallMs + 5000, expect: 'none' })
            .then(() => { preloadSettled = true; }, () => { preloadSettled = true; });
        let last = -1, lastChange = now(), idleWorking = 0;
        for (;;) {
            if (o.signal && o.signal.aborted) throw new ProviderError('CANCELED', 'cancelled', { providerId: providerId });
            let st = null;
            const returned = preloadSettled;          // before this stat was asked
            try { st = await streamStat(hash, fileId, { signal: o.signal, fileName: o.fileName }); } catch (e) {
                if (e.code === 'CANCELED' || e.code === 'AUTH') throw e;
            }
            if (st) {
                const done = Number(st.preloaded_bytes) || 0, size = Number(st.preload_size) || 0;
                const ratio = size > 0 ? done / size : null;
                if (typeof o.onProgress === 'function') { try { o.onProgress({ ratio: ratio, bytes: done, size: size, status: st }); } catch (e) { /* ignore */ } }
                if (ratio !== null && ratio >= 0.95) return st;
                if (size === 0 && done > 0) return st; // nothing more to wait for (Lampa treats NaN as ready)
                // preload disabled on the server: Working, nothing to preload. Two such stats end the wait
                // once our &preload request has returned (a disabled preload answers at once); while it is
                // still open (it may not have started preloading yet) five are needed (QA defect 9)
                idleWorking = size === 0 && Number(st.stat) === 3 ? idleWorking + 1 : 0;
                if (idleWorking >= (preloadSettled ? 2 : 5)) return st;
                // finished below 95 %: &preload returned, not preloading any more, no new bytes since the last stat
                if (returned && done > 0 && done === last && Number(st.stat) === 3) return st;
                if (done !== last) { last = done; lastChange = now(); }
            }
            if (now() - lastChange >= stallMs) throw new ProviderError('TIMEOUT', 'preload made no progress', { providerId: providerId });
            if (now() + interval >= deadline) throw new ProviderError('TIMEOUT', 'preload out of time', { providerId: providerId });
            try { await wait(interval, o.signal); } catch (e) { throw new ProviderError('CANCELED', 'cancelled', { providerId: providerId }); }
        }
    }

    return { id: providerId, baseUrl: baseUrl, probe: probe, add: add, get: get, list: list, drop: drop, rem: rem, cache: cache,
        waitForFiles: waitForFiles, streamRequest: streamRequest, streamStat: streamStat, preload: preload, isOurs: isOurs, ownership: owned };
}

module.exports = { createTorrServerClient: createTorrServerClient, memoryOwnership: memoryOwnership, DATA_MARKER: DATA_MARKER };
