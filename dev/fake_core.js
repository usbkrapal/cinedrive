#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// FAKE Core: the whole UI <-> Core contract (docs/CORE_API.md, packages/core_api/schemas.js) over a
// Unix socket, answered from a synthetic FIXTURE catalogue (dev/fake_core/fixture_catalog.js) with
// generated RGBA posters. No network, no TMDB, no parsers, no TorrServer. Development and tests only.
//
//   node dev/fake_core.js [--sock PATH] [--img-dir DIR] [--player-ctl PATH] [--profile demo|empty]
//                         [--latency-ms N] [--quiet]
//   sock      default $CINEDRIVE_CORE_SOCK, else <os tmp>/cinedrive-fake/core.sock (Unix socket paths
//             are limited to ~104 bytes on macOS: keep them short)
//   img-dir   default <os tmp>/cinedrive-fake/img
//   player-ctl  the FAKE (or real) player's player-ctl.sock; without it playback.prepare -> player_down
//   profile   demo (default): FIXTURE settings filled in (parsers and TorrServer on .invalid hosts
//             that are never contacted); empty: first-run state, nothing configured
//   no-builtin-key  model a build without the built-in TMDB key (ADR-0026); by default the FAKE Core
//             behaves like a release build that has one (tmdbKeySource 'builtin')
//   latency-ms  artificial delay of catalog/sources answers (default 0; the emulator uses 120)
//   net-fault  simulate a network failure for UI work (contract 1.1; also $CINEDRIVE_FAKE_NET):
//             none (default) | dns (no uplink lease / DNS not answering: ENOTFOUND) | cached (TMDB
//             unreachable but answers come from the cache) | tls (UNABLE_TO_VERIFY_LEAF_SIGNATURE) |
//             clock (CERT_NOT_YET_VALID, clock behind the build) | refused (ECONNREFUSED).
//             TMDB and parsers fail that way; TorrServer keeps working (an IP address in practice).
//   report-relay  error reports (API 1.2, ADR-0028; also $CINEDRIVE_FAKE_REPORT): configured (default:
//             report.send answers sent with a FAKE relay id) | none (a build without the relay) |
//             offline (queued, kept in memory; deliverReports() test hook) | reject (rejected).
//             Nothing leaves the process: there is no relay behind it.
//
// Behaviour knobs for UI work: search query "fake:error" -> err unreachable; "fake:slow" -> 5 s
// (try cancel); tmdbId divisible by 7 -> no sources; a parser without an API key reports auth;
// one source per provider needs the keyed-link consent (ADR-0016) before playback.files.
// Every reply and event is checked against the contract before it is sent (a fake bug -> internal).

const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');
const api = require('../packages/core_api/schemas');
const S = api.settings;
const { createFakeServer, fakeError } = require('./lib/fake_jsonl_server');
const catalog = require('./fake_core/fixture_catalog');
const { sourcesFor } = require('./fake_core/fixture_sources');
const images = require('./fake_core/fake_images');
const { connectPlayerCtl, newSessionToken } = require('../packages/player_client/player_ctl_client');

const VERSION = '0.1.5-fake';
const NET_FAULTS = {
    none: null,
    dns: { kind: 'dns', cause: 'ENOTFOUND' },
    cached: { kind: 'dns', cause: 'ENOTFOUND', cached: true },
    tls: { kind: 'tls', cause: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
    clock: { kind: 'tls', cause: 'CERT_NOT_YET_VALID', clockSuspect: true },
    refused: { kind: 'unreachable', cause: 'ECONNREFUSED' }
};

function demoSettings() {
    // FIXTURE values only; the hosts use the reserved .invalid TLD and are never contacted.
    return {
        parsers: [
            { entryId: 'fake-jackett', type: 'jackett', name: 'FAKE Jackett', url: 'http://fake-jackett.invalid:9117', apiKey: 'FIXTURE-fake-key', enabled: true, priority: 0 },
            { entryId: 'fake-jacred', type: 'jacred', name: 'FAKE JacRed', url: 'http://fake-jacred.invalid', enabled: true, priority: 1 },
            { entryId: 'fake-prowlarr', type: 'prowlarr', name: 'FAKE Prowlarr', url: 'http://fake-prowlarr.invalid:9696', enabled: false, priority: 2 }
        ],
        torrservers: [{ entryId: 'fake-ts', name: 'FAKE TorrServer', url: 'http://fake-torrserver.invalid:8090', user: 'fixture', password: 'FIXTURE-fake-password', primary: true }]
    };
}

function mkdirp(dir) {
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (!(ms > 0)) { resolve(); return; }
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(fakeError('canceled')); });
});
function cut(s, n) { if (typeof s !== 'string') return undefined; return s.length <= n ? s : s.slice(0, n - 1) + '…'; }
function itemKey(it) {
    let k = it.tmdbType + ':' + it.tmdbId;
    if (it.season !== undefined || it.episode !== undefined) k += ':s' + (it.season || 0) + 'e' + (it.episode || 0);
    return k;
}
const titleKey = it => it.tmdbType + ':' + it.tmdbId;
const isWatched = (pos, dur) => dur > 0 && pos >= 0.9 * dur;

/**
 * @param {{socketPath: string, imgDir?: string, playerCtlPath?: string, profile?: 'demo'|'empty',
 *          latencyMs?: number, clock?: function(): number, log?: function(string): void, seed?: number,
 *          builtinTmdbKey?: boolean, builtinTmdbKeyError?: string}} opts  builtinTmdbKey (default true): ADR-0026
 *          built-in key present; builtinTmdbKeyError ('invalid'|'unreadable'): a damaged key file (no built-in key)
 */
const REPORT_MODES = ['configured', 'none', 'offline', 'reject'];

function createFakeCore(opts) {
    opts = opts || {};
    const log = opts.log || (() => {});
    const clock = opts.clock || Date.now;
    const latency = opts.latencyMs > 0 ? opts.latencyMs : 0;
    const imgDir = opts.imgDir || path.join(os.tmpdir(), 'cinedrive-fake', 'img');
    const cat = catalog.build(opts.seed);
    const byKey = new Map();
    cat.movies.concat(cat.shows).forEach(m => byKey.set(m.tmdbType + ':' + m.tmdbId, m));
    const persons = new Map(cat.persons.map(p => [p.personId, p]));
    const startedAt = clock();
    const builtinKey = opts.builtinTmdbKey !== false;
    const builtinKeyError = !builtinKey && (opts.builtinTmdbKeyError === 'invalid' || opts.builtinTmdbKeyError === 'unreadable') ? opts.builtinTmdbKeyError : null;

    // stored settings: secrets in clear (memory only), public view derived
    let stored = {};
    Object.keys(S.SETTINGS).forEach(k => { stored[k] = clone(S.SETTINGS[k].default); });
    if ((opts.profile || 'demo') === 'demo') Object.assign(stored, demoSettings());

    const bookmarks = new Map();        // titleKey -> {v, t}
    const progress = new Map();         // itemKey -> {posMs, durationMs, t}
    const history = new Map();          // titleKey -> entry
    const sources = new Map();          // sourceId -> record
    let ctl = null, server = null, netSince = clock();
    const fault = NET_FAULTS[opts.netFault || 'none'] || null;
    // 1.3 «Другой DNS для TMDB» (ADR-0031): with quad9 a dns / unreachable fault is gone for TMDB; opts.quad9Fails: Quad9
    // does not answer. Nothing is asked anywhere.
    const onQuad9 = () => stored['tmdb.dns'] === 'quad9';
    const tmdbFault = () => (fault && onQuad9() && !opts.quad9Fails && (fault.kind === 'dns' || fault.kind === 'unreachable') ? null : fault);
    const tmdbDns = () => (!onQuad9() ? null : opts.quad9Fails ? { mode: 'quad9', used: 'system', cause: 'ETIMEOUT' } : { mode: 'quad9', used: 'quad9_doh' });
    // error reports (1.2): previews by reportId (15 min, last 4), results of report.send, the offline queue
    const reportMode = REPORT_MODES.indexOf(opts.reportRelay) >= 0 ? opts.reportRelay : 'configured';
    const reports = { previews: new Map(), results: new Map(), queue: [], seq: 0 };
    /** net.state body (contract 1.1 fields included). */
    function netView() {
        const fault = tmdbFault();
        if (!fault || !tmdbOn()) return { state: tmdbOn() ? 'ok' : 'unknown', tmdb: tmdbOn() ? 'ok' : 'unknown', since: netSince, cached: false };
        const v = { state: 'offline', tmdb: 'offline', since: netSince, cached: !!fault.cached, reason: fault.kind, cause: fault.cause };
        if (fault.clockSuspect) v.clockSuspect = true;
        return v;
    }
    const failsNow = () => !!(tmdbFault() && !tmdbFault().cached);

    function publicView(v) {
        const out = {};
        Object.keys(S.SETTINGS).forEach(k => {
            const spec = S.SETTINGS[k];
            if (spec.secret) out[k] = { set: !!v[k] };
            else if (k === 'parsers' || k === 'torrservers') {
                out[k] = (v[k] || []).map(it => {
                    const o = {};
                    Object.keys(it).forEach(f => {
                        if (spec.of.fields[f] && spec.of.fields[f].secret) return;
                        o[f] = it[f];
                    });
                    Object.keys(spec.of.fields).forEach(f => { if (spec.of.fields[f].secret) o[f + 'Set'] = !!it[f]; });
                    return o;
                });
            } else if (v[k] !== null && v[k] !== undefined) out[k] = clone(v[k]);
        });
        return out;
    }
    const lang = () => stored['ui.language'] === 'en' ? 'en' : 'ru';
    const tmdbOn = () => builtinKey || !!stored['tmdb.key'];
    const keySource = () => builtinKey ? 'builtin' : stored['tmdb.key'] ? 'user' : 'none';
    const needTmdb = () => {
        if (!tmdbOn()) throw fakeError('not_configured', 'tmdb');
        if (failsNow()) throw fakeError(fault.kind, 'tmdb');
    };
    const enabledParsers = () => (stored.parsers || []).filter(p => p.enabled).sort((a, b) => a.priority - b.priority);
    const primaryTs = () => (stored.torrservers || []).filter(t => t.primary)[0] || null;

    function card(m) {
        return {
            tmdbType: m.tmdbType, tmdbId: m.tmdbId, title: lang() === 'en' ? m.originalTitle : m.title, originalTitle: m.originalTitle,
            year: m.year, posterPath: m.posterPath, backdropPath: m.backdropPath, rating: m.rating, genreIds: m.genreIds.slice(),
            overview: cut(m.overview, 300)
        };
    }
    function personCard(p) { return { tmdbType: 'person', tmdbId: p.personId, title: p.name, profilePath: p.profilePath, knownFor: p.knownFor }; }
    function paged(list, page, mapFn) {
        const total = list.length, pages = Math.min(500, Math.ceil(total / api.LIMITS.pageItems));
        const items = list.slice((page - 1) * 20, page * 20).map(mapFn || card);
        return { page: page, totalPages: pages, totalResults: total, items: items };
    }
    function sorted(list, salt) {
        const r = catalog.rng(salt);
        return list.map(m => ({ m: m, k: r() })).sort((a, b) => a.k - b.k).map(x => x.m);
    }

    const TMDB_ROWS = {
        trending_week: ['Популярное за неделю', 'Trending this week', 'mixed', () => sorted(cat.movies.concat(cat.shows), 1)],
        now_playing: ['Сейчас в кино', 'Now playing', 'movie', () => cat.movies.filter(m => m.year >= 2000)],
        popular_movie: ['Популярные фильмы', 'Popular movies', 'movie', () => cat.movies.slice().sort((a, b) => b.popularity - a.popularity)],
        popular_tv: ['Популярные сериалы', 'Popular TV', 'tv', () => cat.shows.slice().sort((a, b) => b.popularity - a.popularity)],
        top_rated_movie: ['Лучшие фильмы', 'Top rated movies', 'movie', () => cat.movies.slice().sort((a, b) => b.rating - a.rating)],
        top_rated_tv: ['Лучшие сериалы', 'Top rated TV', 'tv', () => cat.shows.slice().sort((a, b) => b.rating - a.rating)],
        upcoming: ['Скоро', 'Upcoming', 'movie', () => sorted(cat.movies, 2).slice(0, 25)],
        airing_today: ['В эфире сегодня', 'Airing today', 'tv', () => sorted(cat.shows, 3).slice(0, 10)]
    };

    function historyList() {
        return Array.from(history.values()).sort((a, b) => b.watchedAt - a.watchedAt);
    }
    function historyView(h) {
        const p = progress.get(itemKey(h.last)) || { posMs: 0, durationMs: 0 };
        const out = { key: titleKey(h.item), item: clone(h.item), last: clone(h.last), title: h.title, posMs: p.posMs, durationMs: p.durationMs, watched: isWatched(p.posMs, p.durationMs), watchedAt: h.watchedAt };
        if (h.posterPath) out.posterPath = h.posterPath;
        if (h.year) out.year = h.year;
        return out;
    }
    function continueList(limit) {
        return historyList().map(historyView).filter(h => !h.watched && h.posMs >= 30000).slice(0, limit);
    }
    function libraryCards(rowId) {
        if (rowId === 'bookmarks') return Array.from(bookmarks.values()).reverse().map(b => byKey.get(titleKey(b.v))).filter(Boolean);
        if (rowId === 'history') return historyList().map(h => byKey.get(titleKey(h.item))).filter(Boolean);
        return continueList(50).map(h => byKey.get(titleKey(h.item))).filter(Boolean);
    }
    function progressOf(it) {
        const p = progress.get(itemKey(it));
        return p ? { posMs: p.posMs, durationMs: p.durationMs, watched: isWatched(p.posMs, p.durationMs), updatedAt: p.t } : undefined;
    }
    function changed(what, key) { if (server) server.broadcast('library.changed', key ? { what: what, key: key } : { what: what }); }

    async function getCtl() {
        if (ctl && !ctl.closed) return ctl;
        if (!opts.playerCtlPath) throw fakeError('player_down', 'no player-ctl socket configured');
        try { ctl = await connectPlayerCtl({ path: opts.playerCtlPath, version: VERSION, timeoutMs: 3000 }); } catch (e) { throw fakeError('player_down'); }
        return ctl;
    }
    function sourceRecord(sourceId) {
        const r = sources.get(sourceId);
        if (!r) throw fakeError('expired', 'run sources.find again');
        return r;
    }
    function checkTorrent(rec, a) {
        if (!primaryTs()) throw fakeError('not_configured', 'torrserver');
        if (rec.keyed && !a.consentKeyedLink && !stored['torrserver.keyedLinkConsent']) throw fakeError('consent_required', 'keyed_link');
    }
    function suggestedFile(rec, item) {
        const vids = rec.files.filter(f => f.isVideo && !/(^|\/)sample/i.test(f.name));
        if (item && item.episode !== undefined) {
            const m = vids.filter(f => f.episode === item.episode && (f.season === undefined || f.season === item.season));
            if (m.length === 1) return m[0];
        }
        return vids.length === 1 ? vids[0] : null;
    }

    const H = {
        'settings.get': () => ({ values: publicView(stored), schemaVersion: 1 }),
        'settings.schema': () => ({ schemaVersion: 1, consentVersion: S.CONSENT_VERSION, keys: S.describe() }),
        'settings.set': (a) => {
            const merged = clone(stored), keys = Object.keys(a.values);
            keys.forEach(k => {
                const v = a.values[k], spec = S.SETTINGS[k];
                if (k === 'playback.vimConsent') merged[k] = v.version > 0 ? { version: v.version, acceptedAt: clock() } : null;
                else if (k === 'parsers' || k === 'torrservers') {
                    const old = new Map((stored[k] || []).map(it => [it.entryId, it]));
                    merged[k] = v.map(it => {
                        const o = clone(it), prev = old.get(it.entryId);
                        Object.keys(spec.of.fields).forEach(f => {
                            if (!spec.of.fields[f].secret) return;
                            if (o[f] === undefined && prev && prev[f]) o[f] = prev[f];
                            if (o[f] === '') delete o[f];
                        });
                        return o;
                    });
                } else merged[k] = clone(v);
            });
            S.normalize(merged, keys);
            const bad = S.crossCheck(merged);
            if (bad) throw fakeError(bad.code, bad.field + ': ' + bad.reason);
            const before = publicView(stored);
            stored = merged;
            const after = publicView(stored);
            const diff = Object.keys(S.SETTINGS).filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]) || (S.SETTINGS[k].secret && keys.indexOf(k) >= 0));
            if (diff.length && server) server.broadcast('settings.changed', { keys: diff, values: after });
            if (fault && diff.indexOf('tmdb.dns') >= 0) { netSince = clock(); if (server) server.broadcast('net.state', netView()); }
            return { values: after, changed: diff };
        },
        'settings.test': async (a, ctx) => {
            await sleep(latency, ctx.signal);
            const out = { kind: a.kind, status: 'ok', latencyMs: 12 + latency };
            const failTest = () => {
                out.status = fault.kind; out.cause = fault.cause; out.detail = fault.cause; delete out.latencyMs;
                if (fault.clockSuspect) out.clockSuspect = true;
                return out;
            };
            if (a.kind === 'tmdb') {
                if (!tmdbOn()) { out.status = 'not_configured'; delete out.latencyMs; return out; }
                if (tmdbDns()) out.dns = tmdbDns();
                return tmdbFault() ? failTest() : out;
            }
            const list = a.kind === 'parser' ? stored.parsers : stored.torrservers;
            const e = (list || []).filter(x => x.entryId === a.entryId)[0];
            if (a.entryId !== undefined) out.entryId = a.entryId;
            if (!e) { out.status = 'not_found'; delete out.latencyMs; return out; }
            if (a.kind === 'parser' && fault) return failTest();
            if (a.kind === 'parser' && e.type !== 'jacred' && !e.apiKey) { out.status = 'auth'; out.detail = 'api key missing'; }
            if (a.kind === 'torrserver') out.version = 'MatriX.FAKE';
            return out;
        },
        'catalog.home': () => {
            const L = lang() === 'en' ? 1 : 0, rows = [];
            if (continueList(1).length) rows.push({ rowId: 'continue', title: ['Продолжить просмотр', 'Continue watching'][L], kind: 'continue', source: 'library', tmdbType: 'mixed' });
            ['trending_week', 'now_playing', 'popular_movie', 'popular_tv', 'top_rated_movie', 'top_rated_tv', 'upcoming'].forEach(id => {
                const r = TMDB_ROWS[id];
                rows.push({ rowId: id, title: r[L], kind: id === 'trending_week' ? 'backdrop' : 'poster', source: 'tmdb', tmdbType: r[2] });
            });
            [cat.genres[2], cat.genres[1]].forEach(g => rows.push({ rowId: 'genre:movie:' + g[0], title: g[1 + L], kind: 'poster', source: 'tmdb', tmdbType: 'movie' }));
            if (bookmarks.size) rows.push({ rowId: 'bookmarks', title: ['Закладки', 'Bookmarks'][L], kind: 'poster', source: 'library', tmdbType: 'mixed' });
            return { rows: rows };
        },
        'catalog.row': async (a, ctx) => {
            if (a.rowId === 'continue' || a.rowId === 'bookmarks' || a.rowId === 'history') return paged(libraryCards(a.rowId), a.page);
            needTmdb();
            await sleep(latency, ctx.signal);
            const g = /^genre:(movie|tv):(\d+)$/.exec(a.rowId);
            if (g) {
                const pool = g[1] === 'movie' ? cat.movies : cat.shows, id = Number(g[2]);
                return paged(pool.filter(m => m.genreIds.indexOf(id) >= 0), a.page);
            }
            if (!TMDB_ROWS[a.rowId]) throw fakeError('not_found', 'rowId');
            return paged(TMDB_ROWS[a.rowId][3](), a.page);
        },
        'catalog.search': async (a, ctx) => {
            needTmdb();
            if (a.query === 'fake:error') throw fakeError('unreachable', 'tmdb');
            await sleep(a.query === 'fake:slow' ? 5000 : latency, ctx.signal);
            const q = a.query.toLowerCase();
            const hit = s => typeof s === 'string' && s.toLowerCase().indexOf(q) >= 0;
            let list = [];
            if (a.kind === 'multi' || a.kind === 'movie') list = list.concat(cat.movies.filter(m => hit(m.title) || hit(m.originalTitle)).map(card));
            if (a.kind === 'multi' || a.kind === 'tv') list = list.concat(cat.shows.filter(m => hit(m.title) || hit(m.originalTitle)).map(card));
            if (a.kind === 'multi' || a.kind === 'person') list = list.concat(cat.persons.filter(p => hit(p.name)).map(personCard));
            return paged(list, a.page, x => x);
        },
        'catalog.details': async (a, ctx) => {
            needTmdb();
            await sleep(latency, ctx.signal);
            const m = byKey.get(a.tmdbType + ':' + a.tmdbId);
            if (!m) throw fakeError('not_found', 'tmdbId');
            const pool = m.tmdbType === 'movie' ? cat.movies : cat.shows;
            const d = {
                tmdbType: m.tmdbType, tmdbId: m.tmdbId, title: lang() === 'en' ? m.originalTitle : m.title, originalTitle: m.originalTitle,
                originalLanguage: m.originalLanguage, year: m.year, releaseDate: m.releaseDate, runtimeMin: m.runtimeMin,
                genres: m.genreIds.map(id => { const g = cat.genres.filter(x => x[0] === id)[0]; return { id: id, name: g[lang() === 'en' ? 2 : 1] }; }),
                overview: cut(m.overview, 2000), rating: m.rating, voteCount: m.voteCount, certification: m.certification, status: m.status,
                posterPath: m.posterPath, backdropPath: m.backdropPath, cast: clone(m.cast).slice(0, 20), crew: clone(m.crew),
                recommendations: pool.filter(x => x !== m && x.genreIds.some(g => m.genreIds.indexOf(g) >= 0)).slice(0, 12).map(card),
                bookmarked: bookmarks.has(titleKey(m))
            };
            if (m.tagline) d.tagline = m.tagline;
            if (m.collection) d.collection = clone(m.collection);
            if (m.tmdbType === 'tv') {
                d.seasons = m.seasons.map(s => ({ season: s.season, name: s.name, episodeCount: s.episodes.length, airDate: s.airDate, posterPath: s.posterPath }));
                d.numberOfSeasons = m.seasons.length;
                d.numberOfEpisodes = m.seasons.reduce((n, s) => n + s.episodes.length, 0);
                const h = history.get(titleKey(m));
                if (h && h.last.season !== undefined) {
                    const p = progress.get(itemKey(h.last)) || { posMs: 0, durationMs: 0 };
                    d.lastEpisode = { season: h.last.season, episode: h.last.episode || 0, posMs: p.posMs, durationMs: p.durationMs, watched: isWatched(p.posMs, p.durationMs) };
                }
            } else {
                const p = progressOf({ tmdbType: 'movie', tmdbId: m.tmdbId });
                if (p) d.progress = p;
            }
            return d;
        },
        'catalog.season': async (a, ctx) => {
            needTmdb();
            await sleep(latency, ctx.signal);
            const m = byKey.get('tv:' + a.tmdbId);
            const s = m && m.seasons.filter(x => x.season === a.season)[0];
            if (!s) throw fakeError('not_found', 'season');
            return {
                tmdbId: a.tmdbId, season: a.season, name: s.name, overview: cut(s.overview, 1000), airDate: s.airDate, posterPath: s.posterPath,
                totalEpisodes: s.episodes.length, offset: a.offset,
                episodes: s.episodes.slice(a.offset, a.offset + a.limit).map(e => {
                    const o = { episode: e.episode, name: e.name, overview: cut(e.overview, 300), airDate: e.airDate, runtimeMin: e.runtimeMin, stillPath: e.stillPath, rating: e.rating };
                    const p = progressOf({ tmdbType: 'tv', tmdbId: a.tmdbId, season: a.season, episode: e.episode });
                    if (p) o.progress = p;
                    return o;
                })
            };
        },
        'catalog.person': async (a, ctx) => {
            needTmdb();
            await sleep(latency, ctx.signal);
            const p = persons.get(a.personId);
            if (!p) throw fakeError('not_found', 'personId');
            return {
                personId: p.personId, name: p.name, biography: cut(p.biography, 2000), birthday: p.birthday, placeOfBirth: p.placeOfBirth,
                profilePath: p.profilePath, knownFor: p.knownFor,
                credits: p.credits.map(c => { const m = byKey.get(c.tmdbType + ':' + c.tmdbId); return Object.assign(card(m), { character: c.character }); })
            };
        },
        'catalog.genres': (a) => { needTmdb(); return { tmdbType: a.tmdbType, genres: cat.genres.map(g => ({ id: g[0], name: g[lang() === 'en' ? 2 : 1] })) }; },
        'catalog.discover': async (a, ctx) => {
            needTmdb();
            const problem = api.discoverProblem(a);
            if (problem) throw fakeError('bad_args', problem);
            await sleep(latency, ctx.signal);
            const today = new Date(clock()).toISOString().slice(0, 10), has = m => g => m.genreIds.indexOf(g) >= 0;
            let list = (a.tmdbType === 'movie' ? cat.movies : cat.shows).filter(m =>
                (!a.genreIds || !a.genreIds.length || (a.genreMatch === 'any' ? a.genreIds.some(has(m)) : a.genreIds.every(has(m)))) &&
                (a.yearFrom === undefined || m.year >= a.yearFrom) && (a.yearTo === undefined || m.year <= a.yearTo) && m.voteCount >= (a.minVotes || 0) &&
                (a.originCountry === undefined || m.originCountry === a.originCountry) && (!a.releasedOnly || m.releaseDate <= today) && (a.year === undefined || m.year === a.year) &&
                (a.minRating === undefined || m.rating >= a.minRating) && (a.originalLanguage === undefined || m.originalLanguage === a.originalLanguage));
            const by = { popularity: (x, y) => y.popularity - x.popularity, rating: (x, y) => y.rating - x.rating, release: (x, y) => y.releaseDate < x.releaseDate ? -1 : 1, votes: (x, y) => y.voteCount - x.voteCount }[a.sortBy];
            list = list.slice().sort(by);
            return paged(list, a.page);
        },
        'image.get': async (a, ctx) => {
            await sleep(latency, ctx.signal);
            mkdirp(imgDir);
            return images.getImage(imgDir, a);
        },
        'sources.find': (a, ctx) => {
            needTmdb();
            const m = byKey.get(a.tmdbType + ':' + a.tmdbId);
            if (!m) throw fakeError('not_found', 'tmdbId');
            const parsers = enabledParsers();
            if (!parsers.length) throw fakeError('not_configured', 'parsers');
            const searchId = ctx.id;
            const st = parsers.map(p => ({ providerId: p.entryId, type: p.type, name: p.name, status: 'pending', count: 0 }));
            const prefs = { allowHevc: stored['player.allowHevc'], maxResolution: stored['player.maxResolution'], audioLang: stored['player.audioLang'] === 'auto' ? stored['ui.language'] : stored['player.audioLang'] };
            const all = m.tmdbId % 7 === 0 ? {} : sourcesFor(m, a, parsers, prefs);
            const timers = [];
            let finished = false, total = 0;
            const conn = ctx.conn;
            const finish = canceled => {
                if (finished) return;
                finished = true;
                timers.forEach(clearTimeout);
                delete conn.data.searches[searchId];
                st.forEach(s => { if (s.status === 'pending') s.status = canceled ? 'canceled' : 'timeout'; });
                conn.event('sources.done', { searchId: searchId, canceled: canceled, total: total, providers: clone(st) });
            };
            conn.data.searches = conn.data.searches || {};
            conn.data.searches[searchId] = { cancel: () => finish(true) };
            parsers.forEach((p, i) => {
                timers.push(setTimeout(() => {
                    if (finished) return;
                    const s = st[i];
                    s.ms = latency * (i + 1) + 5;
                    const list = (all[p.entryId] || []);
                    if (p.type !== 'jacred' && !p.apiKey) { s.status = 'error'; s.error = 'auth'; }
                    else s.status = list.length ? 'ok' : 'empty';
                    const recs = s.status === 'ok' ? list : [];
                    recs.forEach(r => { r.view.rank = 0; sources.set(r.view.sourceId, r); });
                    while (sources.size > 2000) sources.delete(sources.keys().next().value);
                    s.count = recs.length;
                    total += recs.length;
                    const views = recs.map(r => r.view).sort((x, y) => y.verdict.score - x.verdict.score);
                    views.forEach((v, k) => { v.rank = k; });
                    for (let k = 0; k === 0 || k < views.length; k += api.LIMITS.sourcesPerEvent) {
                        conn.event('sources.partial', { searchId: searchId, providerId: p.entryId, results: clone(views.slice(k, k + api.LIMITS.sourcesPerEvent)), provider: clone(s) });
                    }
                    if (st.every(x => x.status !== 'pending')) finish(false);
                }, latency * (i + 1) + 5));
            });
            return { searchId: searchId, providers: clone(st), title: lang() === 'en' ? m.originalTitle : m.title, year: m.year };
        },
        'playback.files': async (a, ctx) => {
            const rec = sourceRecord(a.sourceId);
            checkTorrent(rec, a);
            ctx.event('playback.progress', { sourceId: a.sourceId, stage: 'adding' });
            await sleep(latency, ctx.signal);
            ctx.event('playback.progress', { sourceId: a.sourceId, stage: 'metadata', peers: 12 });
            const sug = suggestedFile(rec, null);
            const out = { sourceId: a.sourceId, files: clone(rec.files) };
            if (sug) out.suggested = sug.fileIndex;
            return out;
        },
        'playback.prepare': async (a, ctx) => {
            const rec = sourceRecord(a.sourceId);
            checkTorrent(rec, a);
            const infohash = crypto.createHash('sha1').update('FIXTURE ' + a.sourceId).digest('hex');
            if (a.release && a.release.infohash !== infohash) throw fakeError('expired', 'release');
            ctx.event('playback.progress', { sourceId: a.sourceId, stage: 'adding' });
            await sleep(latency, ctx.signal);
            let file;
            if (a.fileIndex !== undefined) {
                file = rec.files.filter(f => f.fileIndex === a.fileIndex)[0];
                if (!file) throw fakeError('not_found', 'fileIndex');
                if (!file.isVideo) throw fakeError('no_video', 'fileIndex');
            } else {
                file = suggestedFile(rec, a.item);
                if (!file) return { status: 'choose_file', files: clone(rec.files) };
            }
            [0, 50, 100].forEach(pc => ctx.event('playback.progress', { sourceId: a.sourceId, stage: 'preloading', percent: pc, peers: 12, speedBps: 4000000 }));
            let startMs = a.startMs;
            if (startMs === undefined) {
                const p = progress.get(itemKey(a.item));
                startMs = stored['player.resume'] && p && !isWatched(p.posMs, p.durationMs) ? p.posMs : 0;
            }
            const session = newSessionToken();
            const ts = primaryTs();
            const c = await getCtl();
            ctx.event('playback.progress', { sourceId: a.sourceId, stage: 'opening' });
            const so = { session: session, url: 'http://fake-torrserver.invalid:8090/stream/fake?index=' + file.fileIndex + '&play', title: a.title || rec.media.originalTitle, ttlMs: api.LIMITS.sessionTtlMs };
            if (ts.user || ts.password) so.auth = { user: ts.user || '', password: ts.password || '' };
            try { await c.openSession(so); } catch (e) { throw fakeError('player_down', e.code); }
            return { status: 'ready', session: session, expiresInMs: api.LIMITS.sessionTtlMs, startMs: startMs, file: clone(file), release: { infohash: infohash, title: a.title || rec.media.originalTitle } };
        },
        'library.bookmark.add': (a) => {
            const k = titleKey(a.item), v = { tmdbType: a.item.tmdbType, tmdbId: a.item.tmdbId, title: a.title };
            if (a.posterPath) v.posterPath = a.posterPath;
            if (a.year) v.year = a.year;
            bookmarks.delete(k);
            bookmarks.set(k, { v: v, t: clock() });
            changed('bookmarks', k);
            return { key: k, count: bookmarks.size, evicted: 0 };
        },
        'library.bookmark.remove': (a) => { const k = titleKey(a.item), r = bookmarks.delete(k); if (r) changed('bookmarks', k); return { removed: r }; },
        'library.bookmark.list': (a) => {
            const all = Array.from(bookmarks.entries()).reverse();
            return {
                total: all.length,
                items: all.slice(a.offset, a.offset + a.limit).map(e => {
                    const o = { key: e[0], item: { tmdbType: e[1].v.tmdbType, tmdbId: e[1].v.tmdbId }, title: e[1].v.title, addedAt: e[1].t };
                    if (e[1].v.posterPath) o.posterPath = e[1].v.posterPath;
                    if (e[1].v.year) o.year = e[1].v.year;
                    return o;
                })
            };
        },
        'library.progress.save': (a) => {
            const k = itemKey(a.item), tk = titleKey(a.item), m = byKey.get(tk);
            progress.set(k, { posMs: a.posMs, durationMs: a.durationMs, t: clock() });
            const prev = history.get(tk) || {};
            const kept = a.posMs < 30000 && prev.last && itemKey(prev.last) !== k && (progress.get(itemKey(prev.last)) || { posMs: 0 }).posMs >= 30000;       // as packages/core/library.js
            const h = { item: { tmdbType: a.item.tmdbType, tmdbId: a.item.tmdbId }, last: kept ? prev.last : clone(a.item), title: a.title || prev.title || (m ? m.title : tk), watchedAt: clock() };
            const poster = a.posterPath || prev.posterPath || (m && m.posterPath), year = a.year || prev.year || (m && m.year);
            if (poster) h.posterPath = poster;
            if (year) h.year = year;
            history.delete(tk);
            history.set(tk, h);
            changed('history', tk);
            return { key: k, watched: isWatched(a.posMs, a.durationMs) };
        },
        'library.progress.get': (a) => {
            const k = itemKey(a.item), p = progress.get(k);
            if (!p) return { key: k, found: false };
            return { key: k, found: true, posMs: p.posMs, durationMs: p.durationMs, watched: isWatched(p.posMs, p.durationMs), updatedAt: p.t };
        },
        'library.history.list': (a) => { const all = historyList(); return { total: all.length, items: all.slice(a.offset, a.offset + a.limit).map(historyView) }; },
        'library.history.remove': (a) => { const k = titleKey(a.item), r = history.delete(k); if (r) changed('history', k); return { removed: r }; },
        'library.continue.list': (a) => ({ items: continueList(a.limit) }),
        'diag.status': () => {
            let imageBytes = 0;
            try { fs.readdirSync(imgDir).forEach(n => { if (/\.rgba$/.test(n)) imageBytes += fs.statSync(path.join(imgDir, n)).size; }); } catch (e) { /* none yet */ }
            return {
                ok: true, version: VERSION, proto: api.PROTO, api: api.API_VERSION, uptimeS: Math.floor((clock() - startedAt) / 1000), platform: 'fake',
                net: (() => {
                    const n = netView(), o = { state: n.state, tmdb: n.tmdb, cached: n.cached, lease: false, dnsServers: 0, dnsSource: 'system', errors: {},
                        clock: new Date(clock()).toISOString(), clockBehind: !!(fault && fault.clockSuspect), buildFloor: '2026-12-06' };
                    if (n.reason) { o.reason = n.reason; o.cause = n.cause; o.errors.tmdb = { kind: n.reason, cause: n.cause, at: netSince }; }
                    if (n.clockSuspect) o.clockSuspect = true;
                    if (tmdbDns()) o.tmdbDns = tmdbDns();
                    return o;
                })(),
                runtime: { node: process.version.slice(0, 32), openssl: String(process.versions.openssl || '').slice(0, 32) },
                settings: Object.assign({ loaded: true, tmdbKey: tmdbOn(), tmdbKeySource: keySource(), parsers: (stored.parsers || []).length, torrservers: (stored.torrservers || []).length }, builtinKeyError ? { tmdbKeyError: builtinKeyError } : {}),
                storage: { readOnly: false, bookmarks: bookmarks.size, history: history.size, progress: progress.size },
                cache: { imageBytes: imageBytes, jsonBytes: 0, maxBytes: stored['cache.maxMB'] * 1048576 },
                player: { ctl: ctl && !ctl.closed ? 'connected' : (opts.playerCtlPath ? 'unknown' : 'down') },
                reportRelay: reportMode === 'none' ? 'none' : 'configured', reportsPending: reports.queue.length
            };
        },
        'diag.net': async (a, ctx) => {
            await sleep(latency, ctx.signal);
            const fault = tmdbFault(), q = tmdbDns();
            if (fault && fault.kind === 'dns') return { target: a.target, dns: { ok: false, ms: 5, source: 'system', addresses: 0, cause: fault.cause }, https: { ok: false, ms: 0 } };
            const out = { target: a.target, dns: { ok: true, ms: 5, source: 'system', addresses: 4 }, https: { ok: true, ms: 40, status: 401 } };
            if (q) { out.dns.source = q.used; if (q.cause) out.dns.quad9Cause = q.cause; }
            if (fault) {
                out.https = { ok: false, ms: 40, cause: fault.cause };
                if (fault.kind === 'tls') out.https.tls = true;
                if (fault.clockSuspect) out.clockSuspect = true;
            }
            return out;
        },
        'report.preview': (a) => {
            const id = (Math.floor(clock()).toString(16) + (++reports.seq % 65536).toString(16).padStart(4, '0')).slice(-16).padStart(16, '0');
            const body = {
                schema: 1, kind: 'cinedrive-report', reportId: id, createdAt: new Date(clock()).toISOString(), origin: a.origin,
                versions: { core: VERSION, app: a.app && a.app.version || null, player: null, platform: 'fake', node: 'FAKE', openssl: 'FAKE' },     // fixed: snapshots are the same on every Node
                error: a.error ? { code: a.error.code, cause: a.error.cause || null, message: a.error.message || null, screen: a.error.screen || null, operation: a.error.op || null,
                    at: a.error.at ? new Date(a.error.at).toISOString() : null, title: a.error.title ? a.error.title.slice(0, 200) : null } : null,
                status: { reportKind: a.kind, api: api.API_VERSION, proto: api.PROTO, ok: true, settings: { parsers: (stored.parsers || []).length, torrservers: (stored.torrservers || []).length } },
                net: { state: netView().state, tmdb: netView().tmdb },
                lastErrors: {},
                drive: { park: a.app && a.app.park || 'unknown', drivingMode: a.app && a.app.drivingMode || null, screen: a.app && a.app.screen || null },
                logs: { core: ['FAKE core log line 1', 'FAKE core log line 2'], ui: (a.uiLog || []).slice(-80) },
                truncated: false
            };
            const text = JSON.stringify(body);
            reports.previews.set(id, { text: text, until: clock() + 15 * 60000 });
            while (reports.previews.size > 4) reports.previews.delete(reports.previews.keys().next().value);
            return { reportId: id, relay: reportMode === 'none' ? 'none' : 'configured', text: text, bytes: Buffer.byteLength(text), truncated: false,
                logLines: body.logs.core.length, uiLines: body.logs.ui.length, expiresInMs: 15 * 60000 };
        },
        'report.send': (a) => {
            if (reportMode === 'none') throw fakeError('not_configured', 'report');
            if (reports.results.has(a.reportId)) return reports.results.get(a.reportId);
            const pv = reports.previews.get(a.reportId);
            if (!pv || pv.until < clock()) throw fakeError('expired');
            let r;
            if (reportMode === 'offline') {
                if (reports.queue.length >= 5) reports.queue.shift();
                reports.queue.push(a.reportId);
                r = { reportId: a.reportId, status: 'queued', pending: reports.queue.length };
                if (server) server.broadcast('report.changed', { pending: reports.queue.length, delivered: 0 });
            } else if (reportMode === 'reject') r = { reportId: a.reportId, status: 'rejected', pending: reports.queue.length };
            else r = { reportId: a.reportId, status: 'sent', relayId: 'FAKE-' + a.reportId.slice(-6), pending: reports.queue.length };
            reports.results.set(a.reportId, r);
            return r;
        },
        'report.pending': () => ({ relay: reportMode === 'none' ? 'none' : 'configured', pending: reports.queue.length }),
        'cache.clear': (a) => {
            let freed = 0;
            if (a.what !== 'tmdb') {
                try {
                    fs.readdirSync(imgDir).forEach(n => {
                        if (!/\.rgba$/.test(n)) return;
                        const f = path.join(imgDir, n);
                        freed += fs.statSync(f).size;
                        fs.unlinkSync(f);
                    });
                } catch (e) { /* no dir */ }
            }
            return { freedBytes: freed };
        },
        'cancel': (a, ctx) => {
            const conn = ctx.conn;
            if (a.target !== ctx.id && conn.inflight.has(a.target)) { conn.inflight.get(a.target).cancel('canceled'); return { canceled: true }; }
            const s = conn.data.searches && conn.data.searches[a.target];
            if (s) { s.cancel(); return { canceled: true }; }
            return { canceled: false };
        }
    };

    async function handle(cmd, args, ctx) {
        const name = api.ALIASES[cmd] || cmd;
        if (!H[name]) throw fakeError('unknown_cmd');
        const v = api.validateArgs(name, args);
        if (!v.ok) throw fakeError(v.reason === 'unknown method' ? 'unknown_cmd' : 'bad_args', v.field + ': ' + v.reason);
        const data = await H[name](v.value, ctx);
        const r = api.validateReply(name, data, { strict: true });
        if (!r.ok) { log('FAKE CORE BUG: reply ' + name + ' ' + r.field + ': ' + r.reason); throw fakeError('internal'); }
        if (!api.fitsLine({ ev: 'reply', id: ctx.id, ok: true, data: data })) throw fakeError('too_large');
        return data;
    }

    async function start() {
        mkdirp(imgDir);
        server = createFakeServer({
            path: opts.socketPath, proto: api.PROTO, version: VERSION, caps: api.CAPS, helloMode: 'close', log: log,
            handle: handle,
            onReady: conn => {
                // wrap conn.event so every event (also from timers) is checked against the contract
                const raw = conn.event;
                conn.event = (n, body) => {
                    const r = api.validateEvent(n, body, { strict: true });
                    if (!r.ok) { log('FAKE CORE BUG: event ' + n + ' ' + r.field + ': ' + r.reason); return false; }
                    return raw(n, body);
                };
                conn.event('net.state', netView());
            },
            onClose: conn => { const s = conn.data.searches || {}; Object.keys(s).forEach(k => s[k].cancel()); }
        });
        await server.listen();
        log('fake core: listening (' + (opts.profile || 'demo') + ' profile)');
    }
    async function stop() {
        if (ctl) { try { ctl.close(); } catch (e) { /* ignore */ } ctl = null; }
        if (server) await server.close();
        server = null;
    }
    /** Test hook: change the network state and broadcast net.state (extra: cached, reason, cause, clockSuspect). */
    function setNet(state, tmdb, extra) {
        netSince = clock();
        if (server) server.broadcast('net.state', Object.assign({ state: state, tmdb: tmdb || state, since: netSince }, extra || {}));
    }

    /** Test hook: the queued reports reach the (FAKE) relay; report.changed {pending: 0, delivered: n}. */
    function deliverReports() {
        const n = reports.queue.length;
        reports.queue = [];
        if (n && server) server.broadcast('report.changed', { pending: 0, delivered: Math.min(5, n) });
        return n;
    }

    return { start: start, stop: stop, setNet: setNet, deliverReports: deliverReports, catalog: cat, imgDir: imgDir, get settings() { return stored; } };
}

function parseArgs(argv, env) {
    env = env || process.env;
    const base = path.join(os.tmpdir(), 'cinedrive-fake');
    const o = { socketPath: env.CINEDRIVE_CORE_SOCK || path.join(base, 'core.sock'), imgDir: path.join(base, 'img'), playerCtlPath: env.CINEDRIVE_PLAYER_CTL_SOCK || null, profile: 'demo', latencyMs: 0, quiet: false, builtinTmdbKey: true,
        netFault: env.CINEDRIVE_FAKE_NET || 'none', reportRelay: env.CINEDRIVE_FAKE_REPORT || 'configured' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], v = () => { if (i + 1 >= argv.length) throw new Error(a + ' needs a value'); return argv[++i]; };
        if (a === '--sock') o.socketPath = path.resolve(v());
        else if (a === '--img-dir') o.imgDir = path.resolve(v());
        else if (a === '--player-ctl') o.playerCtlPath = path.resolve(v());
        else if (a === '--profile') { o.profile = v(); if (o.profile !== 'demo' && o.profile !== 'empty') throw new Error('--profile demo|empty'); }
        else if (a === '--latency-ms') { o.latencyMs = Number(v()); if (!(o.latencyMs >= 0 && o.latencyMs <= 10000)) throw new Error('--latency-ms 0..10000'); }
        else if (a === '--quiet') o.quiet = true;
        else if (a === '--no-builtin-key') o.builtinTmdbKey = false;
        else if (a === '--net-fault') o.netFault = v();
        else if (a === '--report-relay') o.reportRelay = v();
        else throw new Error('unknown option ' + a + '\nusage: node dev/fake_core.js [--sock PATH] [--img-dir DIR] [--player-ctl PATH] [--profile demo|empty] [--latency-ms N] [--quiet] [--no-builtin-key] [--net-fault none|dns|cached|tls|clock|refused] [--report-relay configured|none|offline|reject]');
    }
    if (!Object.prototype.hasOwnProperty.call(NET_FAULTS, o.netFault)) throw new Error('--net-fault none|dns|cached|tls|clock|refused');
    if (REPORT_MODES.indexOf(o.reportRelay) < 0) throw new Error('--report-relay ' + REPORT_MODES.join('|'));
    if (Buffer.byteLength(o.socketPath) > 100) throw new Error('socket path too long for a Unix socket (> 100 bytes): ' + o.socketPath);
    return o;
}

module.exports = { createFakeCore: createFakeCore, parseArgs: parseArgs, VERSION: VERSION, NET_FAULTS: NET_FAULTS, REPORT_MODES: REPORT_MODES };

if (require.main === module) {
    let o;
    try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error('fake_core: ' + e.message); process.exit(2); }
    mkdirp(path.dirname(o.socketPath));
    o.log = o.quiet ? null : s => console.log(s);
    const core = createFakeCore(o);
    core.start().then(() => { if (!o.quiet) console.log('fake core: ' + o.socketPath + ' img ' + o.imgDir + (o.playerCtlPath ? ' player-ctl ' + o.playerCtlPath : '')); },
        e => { console.error('fake_core: ' + e.message); process.exit(1); });
    const stop = () => core.stop().then(() => process.exit(0));
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
