// SPDX-License-Identifier: MIT
'use strict';
// sources.find (docs/CORE_API.md §6): fan out to the user's enabled parsers, merge, judge every
// result with the Source Selection Engine, stream UI-safe views as `sources.partial`, end with one
// `sources.done`. Core keeps the full result (magnet / infohash / torrent URL) by sourceId for
// playback; the UI never sees a link (ADR-0016, ARCHITECTURE §9.2).
//
//   const src = createSources({ settings, catalog, http, history, caps, log });
//   src.find(args, ctx) -> reply {searchId, providers, title, year}
//   src.get(sourceId) -> record {result, view, media, want} | null
//   src.cancel(conn, searchId) -> bool;  src.closeConnection(conn)
// Records: global LRU of the last 2000 sources (they survive a UI reconnect); older ids -> expired.

const crypto = require('crypto');
const { createProviderRegistry } = require('../providers/common/provider_registry');
const { preference } = require('../providers/common/merge_results');
const { createCancelSource } = require('../networking/cancel_token');
const { ipcError } = require('../ipc/ipc_server');
const E = require('../selection/selection_engine');
const { langCode } = require('../providers/common/lang_codes');
const api = require('../core_api/schemas');
const { networkKind } = require('./core_errors');
const logSilent = require('../log/log').silent;

const MAX_RECORDS = 2000;
const ERR = { AUTH: 'auth', NETWORK: 'unreachable', HTTP: 'upstream', BAD_JSON: 'upstream', BAD_RESPONSE: 'upstream', REDIRECT: 'upstream',
    UNSUPPORTED: 'upstream', CONFIG: 'not_configured', RATE_LIMITED: 'rate_limited', TOO_BIG: 'too_large', NOT_FOUND: 'not_found' };

function text(v, n) {
    if (v === null || v === undefined) return '';
    const s = String(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
    return s.length <= n ? s : s.slice(0, n - 1) + '…';
}
function extId(internalId) { return 's' + crypto.createHash('sha1').update(String(internalId)).digest('hex').slice(0, 39); }

/** UI-safe view (no links) of a SourceResult. */
function viewOf(r, sid, entryId, providerName, verdict, rank) {
    const v = { sourceId: sid, providerId: entryId, title: text(r.title, 512) || '?', tracker: text(r.tracker, 128) || text(providerName, 128) || entryId };
    if (typeof r.size === 'number' && r.size >= 0) { v.size = r.size; if (r.sizeText) v.sizeText = text(r.sizeText, 32); }
    if (Number.isInteger(r.seeders) && r.seeders <= 100000000) v.seeders = r.seeders;
    if (Number.isInteger(r.leechers) && r.leechers <= 100000000) v.leechers = r.leechers;
    if (typeof r.publishDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.publishDate)) v.publishDate = r.publishDate.slice(0, 10);
    const q = r.quality || {};
    v.quality = { is3d: !!q.is3d };
    if (q.resolution) v.quality.resolution = text(q.resolution, 16);
    if (q.source) v.quality.source = text(q.source, 32);
    if (q.hdr) v.quality.hdr = text(q.hdr, 32);
    if (r.vcodec) v.vcodec = text(r.vcodec, 32);
    v.acodec = (r.acodec || []).slice(0, 8).map(x => text(x, 32)).filter(Boolean);
    if (typeof r.audioChannels === 'number' && r.audioChannels >= 0 && r.audioChannels <= 32) v.audioChannels = r.audioChannels;
    v.languages = (r.languages || []).slice(0, 16).map(x => text(x, 16)).filter(Boolean);
    v.voices = (r.voices || []).slice(0, 16).map(x => text(x, 128)).filter(Boolean);
    if (r.dub) {
        v.dub = { langs: r.dub.langs.slice(0, 8), kinds: r.dub.kinds.slice(), original: r.dub.original };
        if (r.dub.studio) v.dub.studio = text(r.dub.studio, 64);
    }
    v.season = (r.season || []).filter(n => Number.isInteger(n) && n >= 0 && n <= 1000).slice(0, 64);
    if (r.episode) v.episode = text(r.episode, 32);
    v.verdict = verdict;
    v.rank = rank;
    return v;
}

const said = d => !!d && (d.langs.length > 0 || d.kinds.length > 0 || d.original);
const withDub = (r, d) => (d === r.dub ? r : Object.assign({}, r, { dub: d }));
/** The dubbing a result states: the other copy's of the same torrent when this one says nothing. */
function statedDub(r, other) { return said(r.dub) || !other || !said(other.dub) ? r.dub : other.dub; }
/**
 * The stated dubbing seen with TMDB's original language (a two-letter code or null): original sound is in that language,
 * and sound in that language is the original (ENG of an English film). A Russian film whose release names no language
 * and no translation has its own, Russian sound: such releases hardly ever say so. No other language is assumed.
 */
function knownDub(d, originalLang) {
    if (!d || !originalLang) return d;
    const ru = originalLang === 'ru', quiet = ru && !d.langs.length && !d.kinds.length, has = d.langs.indexOf(originalLang) >= 0;
    if (!quiet && !d.original && (!has || (d.langs[0] === originalLang && d.kinds.length))) return d;
    let langs = has ? d.langs.slice() : ru ? ['ru'].concat(d.langs) : d.langs.concat(originalLang);
    // «Немецкий + оригинал»: without a translation the original comes after the other language (Russian, Ukrainian stay first)
    if (!d.kinds.length && ['ru', 'uk'].indexOf(langs[0]) < 0) langs = langs.filter(l => l !== originalLang).concat(originalLang);
    return Object.assign({}, d, { langs: langs, original: true });
}

function createSources(opts) {
    const settings = opts.settings, catalog = opts.catalog, http = opts.http;
    const log = opts.log || logSilent;
    const history = opts.history || null;
    const caps = typeof opts.caps === 'function' ? opts.caps : () => ({ hevc: false });
    const records = new Map();
    const clock = opts.clock || Date.now;

    // provider lines (redacted URLs only, scoped_http) into Core's log
    const providerLog = (lvl, msg, f) => { const fn = log[lvl] || log.debug; fn.call(log, msg, f); };

    function mode() {
        // `sources.mode` is not in contract v1 (requested); until then the engine runs in 'auto'
        const m = Object.prototype.hasOwnProperty.call(api.SETTINGS, 'sources.mode') ? settings.value('sources.mode') : 'auto';
        return E.MODES.indexOf(m) >= 0 ? m : 'auto';
    }

    function remember(sid, rec) {
        records.delete(sid);
        records.set(sid, rec);
        while (records.size > MAX_RECORDS) records.delete(records.keys().next().value);
    }

    function statusOf(st, s) {
        st.ms = Math.max(0, Math.min(3600000, Math.round(s.ms || 0)));
        if (s.ok) { st.status = s.count > 0 ? 'ok' : 'empty'; delete st.error; return; }
        if (s.code === 'TIMEOUT') st.status = 'timeout';
        else if (s.code === 'CANCELED') st.status = 'canceled';
        else { st.status = 'error'; st.error = s.code === 'NETWORK' ? networkKind(s) : (ERR[s.code] || 'upstream'); }
    }

    async function find(a, ctx) {
        if (!settings.tmdbKey()) throw ipcError('not_configured', 'tmdb');
        const parsers = settings.parsers().filter(p => p.enabled).sort((x, y) => x.priority - y.priority).slice(0, 8);
        if (!parsers.length) throw ipcError('not_configured', 'parsers');
        const info = await catalog.titleInfo(a.tmdbType, a.tmdbId, ctx.signal);
        const timeoutMs = (settings.value('parser.timeoutS') || 15) * 1000;
        const registry = createProviderRegistry({ http: http, log: providerLog });
        try {
            registry.configure(parsers.map(p => ({ id: p.entryId, type: p.type, baseUrl: p.url, apiKey: p.apiKey || '', enabled: true, priority: p.priority, timeoutMs: timeoutMs })));
        } catch (e) { throw ipcError('not_configured', 'parsers'); }

        const searchId = ctx.id, conn = ctx.conn;
        const st = parsers.map(p => { const o = { providerId: p.entryId, type: p.type, status: 'pending', count: 0 }; if (p.name) o.name = text(p.name, 64); return o; });
        const byEntry = {};
        parsers.forEach((p, i) => { byEntry[p.entryId] = { st: st[i], p: p }; });
        const media = { tmdbType: a.tmdbType, tmdbId: a.tmdbId, title: info.title, originalTitle: info.originalTitle, year: info.year };
        const want = { tmdbType: a.tmdbType, season: a.season, episode: a.episode };
        if (a.tmdbType === 'tv' && want.season === undefined && want.episode !== undefined) want.season = 1;
        const m = mode();
        const ectx = {
            mode: m, want: want, caps: caps(), now: clock(),
            prefs: { maxResolution: settings.value('player.maxResolution'), allowHevc: settings.value('player.allowHevc'), audioLang: settings.value('player.audioLang'), uiLanguage: settings.value('ui.language') },
            historyBonus: history ? r => history.bonus(r) : null
        };
        const seen = new Map();          // internal sourceId -> ext id (this search)
        const cancelSrc = createCancelSource();
        let finished = false, total = 0;
        conn.data.searches = conn.data.searches || {};

        const finish = canceled => {
            if (finished) return;
            finished = true;
            delete conn.data.searches[searchId];
            st.forEach(s => { if (s.status === 'pending') s.status = canceled ? 'canceled' : 'timeout'; });
            conn.event('sources.done', { searchId: searchId, canceled: canceled, total: total, providers: st.map(s => Object.assign({}, s)) });
            log.info('sources search done', { searchId: searchId, total: total, canceled: canceled, providers: st.map(s => s.status) });
        };
        conn.data.searches[searchId] = { cancel: () => { cancelSrc.cancel('canceled'); finish(true); }, abort: () => { finished = true; cancelSrc.cancel('closed'); } };

        const onPartial = part => {
            if (finished) return;
            const s = part.status;
            const e = byEntry[s.configId];
            if (!e) return;
            statusOf(e.st, s);
            const batch = new Map();       // sid -> view (one per source in a partial)
            (part.results || []).forEach(r => {
                if (total >= api.LIMITS.sourcesPerSearch && !seen.has(r.sourceId)) return;
                const sid = seen.get(r.sourceId) || extId(r.sourceId + '|' + a.tmdbType + ':' + a.tmdbId);
                const prev = records.get(sid);
                // same torrent seen twice: keep the copy with the better link (magnet over a torrent
                // URL, then the provider priority), then the one with more seeders
                let keep = r, other = null, kp = e.p;     // the kept copy and the parser it came from (shown as its provider)
                if (prev && seen.has(r.sourceId)) {
                    other = prev.result;
                    const p = preference(prev.result, r);
                    if (p < 0 || (p === 0 && (prev.result.seeders || 0) > (r.seeders || 0))) {
                        keep = prev.result;
                        other = r;
                        kp = (byEntry[prev.entryId] && byEntry[prev.entryId].p) || e.p;
                    }
                }
                keep = withDub(keep, statedDub(keep, other));          // remembered as stated: a third copy may say more
                const judged = withDub(keep, knownDub(keep.dub, langCode(info.originalLanguage)));
                const verdict = E.evaluate(judged, ectx);
                const view = viewOf(judged, sid, kp.entryId, kp.name || kp.type, verdict, E.rankOf(verdict, judged, m));
                if (!seen.has(r.sourceId)) { seen.set(r.sourceId, sid); total++; }
                remember(sid, { result: keep, view: view, media: media, want: want, entryId: kp.entryId });
                batch.delete(sid);
                batch.set(sid, view);
            });
            const views = Array.from(batch.values());
            e.st.count = Math.max(0, Math.min(100000, s.count || 0));
            views.sort((x, y) => x.rank - y.rank);
            const per = api.LIMITS.sourcesPerEvent;
            for (let k = 0; k === 0 || k < views.length; k += per) {
                conn.event('sources.partial', { searchId: searchId, providerId: e.p.entryId, results: views.slice(k, k + per), provider: Object.assign({}, e.st) });
            }
        };

        const query = { query: info.title, title: info.title, titleOriginal: info.originalTitle, year: info.year, isSerial: a.tmdbType === 'tv' };
        setImmediate(() => {
            if (finished) return;
            registry.search(query, { signal: cancelSrc.token, onPartial: onPartial }).then(() => finish(cancelSrc.token.aborted), err => {
                log.warn('sources search failed', { searchId: searchId, code: String(err && err.code || 'error').slice(0, 24) });
                st.forEach(s => { if (s.status === 'pending') { s.status = 'error'; s.error = 'internal'; } });
                finish(false);
            });
        });
        const reply = { searchId: searchId, providers: st.map(s => Object.assign({}, s)), title: info.title };
        if (info.year) reply.year = info.year;
        return reply;
    }

    return {
        find: find,
        get: sid => {
            const r = records.get(sid);
            if (r) { records.delete(sid); records.set(sid, r); }
            return r || null;
        },
        cancel: (conn, searchId) => {
            const s = conn.data.searches && conn.data.searches[searchId];
            if (!s) return false;
            s.cancel();
            return true;
        },
        closeConnection: conn => {
            const s = conn.data.searches || {};
            Object.keys(s).forEach(k => s[k].abort());
        },
        /** settings.test kind parser */
        probe: async (entry, signal) => {
            const registry = createProviderRegistry({ http: http, log: providerLog });
            registry.configure([{ id: entry.entryId, type: entry.type, baseUrl: entry.url, apiKey: entry.apiKey || '', enabled: true, timeoutMs: 15000 }]);
            const started = clock();
            const r = await registry.probe(entry.entryId, { signal: signal });
            return { latencyMs: clock() - started, version: r && (r.version || r.kind) };
        },
        size: () => records.size
    };
}

module.exports = { createSources: createSources, viewOf: viewOf, extId: extId, statedDub: statedDub, knownDub: knownDub };
