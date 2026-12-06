// SPDX-License-Identifier: MIT
'use strict';
// Core's command table for core.sock: the UI <-> Core contract v1 (docs/CORE_API.md,
// packages/core_api/schemas.js). Argument specs come from the contract (schemas.serverSchemas());
// this file adds the handlers. Old ADR-0012 names stay as aliases (progress.save/get, health).
//
// Every reply is checked against the contract before it is sent (non-strict: unknown fields are
// allowed by minor versions, but a wrong type or range is a Core bug -> `internal`, logged with the
// field name only). A reply that would not fit one line -> `too_large` (catalog.details is trimmed
// by bytes first: recommendations, crew, cast, overview).
// Nothing here depends on the park gate: Core stores and serves data whether or not the car is
// moving; consent and arming are sent by the UI only while its gate says parked (ADR-0020).

const api = require('../core_api/schemas');
const S = require('../core_api/core_api_settings');
const { ipcError } = require('../ipc/ipc_server');
const { toIpcError, isNetworkFailure } = require('./core_errors');
const M = require('../catalog/catalog_map');
const L = require('./library');

const LIB_ROWS = ['continue', 'bookmarks', 'history'];

/**
 * @param {{settings, library, catalog, images, sources, playback, imageStore, jsonCache, net, version, platform,
 *          clock, startedAt, broadcast: function(string, Object), applyCacheBudget: function(), log}} d
 */
function buildCommands(d) {
    const clock = d.clock || Date.now;
    const startedAt = d.startedAt || clock();
    const log = d.log;
    const H = {};

    // --- settings
    H['settings.get'] = () => ({ values: d.settings.publicView(), schemaVersion: 1 });
    H['settings.schema'] = () => ({ schemaVersion: 1, consentVersion: S.CONSENT_VERSION, keys: S.describe() });
    H['settings.set'] = a => {
        const r = d.settings.set(a.values);
        if (r.changed.length) {
            d.broadcast('settings.changed', { keys: r.changed, values: r.values });
            if (r.changed.some(k => /^tmdb\./.test(k))) d.catalog.reset();
            if (r.changed.indexOf('cache.maxMB') >= 0) d.applyCacheBudget();
        }
        return r;
    };
    H['settings.test'] = async (a, ctx) => {
        const out = { kind: a.kind };
        if (a.entryId !== undefined) out.entryId = a.entryId;
        const started = clock();
        let entry = null;
        if (a.kind === 'tmdb') {
            if (!d.settings.tmdbKey()) { out.status = 'not_configured'; return out; }
        } else {
            const list = a.kind === 'parser' ? d.settings.parsers() : d.settings.torrservers();
            if (!list.length) { out.status = 'not_configured'; return out; }
            entry = list.filter(x => x.entryId === a.entryId)[0];
            if (!entry) { out.status = 'not_found'; return out; }
        }
        try {
            const r = a.kind === 'tmdb' ? await d.catalog.probe(ctx.signal) : a.kind === 'parser' ? await d.sources.probe(entry, ctx.signal) : await d.playback.probe(entry, ctx.signal);
            out.status = 'ok';
            out.latencyMs = Math.max(0, Math.min(600000, r && r.latencyMs !== undefined ? r.latencyMs : clock() - started));
            if (r && r.version) out.version = M.text(r.version, 64);
        } catch (e) {
            if (e && e.ipcCode === 'not_configured') { out.status = 'not_configured'; return out; }
            const code = e && e.code;
            out.status = code === 'AUTH' || (code === 'HTTP' && e.status === 403) ? 'auth' : code === 'TIMEOUT' ? 'timeout' : code === 'RATE_LIMITED' ? 'rate_limited'
                : code === 'NETWORK' ? 'unreachable' : code === 'CANCELED' ? 'timeout' : 'bad_response';
            if (code === 'UNSUPPORTED') out.detail = a.kind === 'torrserver' ? 'not TorrServer MatriX' : 'unsupported server';
            if (code === 'REDIRECT') out.detail = 'redirect to another host';
        }
        return out;
    };

    // --- catalog
    H['catalog.home'] = () => d.catalog.home({ hasContinue: d.library.hasContinue(), hasBookmarks: d.library.counts().bookmarks > 0, hasHistory: d.library.counts().history > 0 });
    H['catalog.row'] = (a, ctx) => {
        if (LIB_ROWS.indexOf(a.rowId) >= 0) {
            const all = d.library.rowCards(a.rowId);
            return { page: a.page, totalPages: Math.min(500, Math.ceil(all.length / 20)), totalResults: all.length, items: all.slice((a.page - 1) * 20, a.page * 20) };
        }
        return d.catalog.row(a.rowId, a.page, ctx.signal);
    };
    H['catalog.search'] = (a, ctx) => d.catalog.search(a, ctx.signal);
    H['catalog.details'] = async (a, ctx) => {
        const det = await d.catalog.details(a.tmdbType, a.tmdbId, ctx.signal);
        const item = { tmdbType: a.tmdbType, tmdbId: a.tmdbId };
        det.bookmarked = d.library.isBookmarked(item);
        delete det.progress; delete det.lastEpisode;
        if (a.tmdbType === 'movie') { const p = d.library.progressOf(item); if (p) det.progress = p; }
        else { const le = d.library.lastEpisode(a.tmdbId); if (le) det.lastEpisode = le; }
        return M.fitDetails(det, api.LIMITS.replyBudgetBytes);
    };
    H['catalog.season'] = async (a, ctx) => {
        const s = await d.catalog.season(a.tmdbId, a.season, ctx.signal);
        const eps = s.episodes || [];
        const out = Object.assign({}, s, { totalEpisodes: eps.length, offset: a.offset });
        out.episodes = eps.slice(a.offset, a.offset + a.limit).map(e => {
            const p = d.library.progressOf({ tmdbType: 'tv', tmdbId: a.tmdbId, season: a.season, episode: e.episode });
            return p ? Object.assign({}, e, { progress: p }) : e;
        });
        return out;
    };
    H['catalog.person'] = (a, ctx) => d.catalog.person(a.personId, ctx.signal);
    H['catalog.genres'] = (a, ctx) => d.catalog.genres(a.tmdbType, ctx.signal);
    H['catalog.discover'] = (a, ctx) => d.catalog.discover(a, ctx.signal);
    H['image.get'] = (a, ctx) => d.images.get(a, ctx.signal);

    // --- sources / playback
    H['sources.find'] = (a, ctx) => { d.playback.warmup(); return d.sources.find(a, ctx); };
    H['playback.files'] = (a, ctx) => d.playback.files(a, ctx);
    H['playback.prepare'] = (a, ctx) => d.playback.prepare(a, ctx);

    // --- library
    const libChange = (what, key) => d.broadcast('library.changed', key ? { what: what, key: key } : { what: what });
    H['library.bookmark.add'] = a => d.library.bookmarkAdd(a);
    H['library.bookmark.remove'] = a => d.library.bookmarkRemove(a);
    H['library.bookmark.list'] = a => d.library.bookmarkList(a);
    H['library.progress.save'] = a => {
        if ((a.item.season !== undefined || a.item.episode !== undefined) && a.item.tmdbType !== 'tv') throw ipcError('bad_args', 'item: season/episode only for tv');
        const r = d.library.progressSave(a);
        d.playback.onProgressSaved(a.item, a.posMs);
        return r;
    };
    H['library.progress.get'] = a => d.library.progressGet(a);
    H['library.history.list'] = a => d.library.historyList(a);
    H['library.history.remove'] = a => d.library.historyRemove(a);
    H['library.continue.list'] = a => d.library.continueList(a);

    // --- misc
    H['diag.status'] = () => {
        const st = d.settings.status, counts = d.library.counts(), net = d.net.view();
        const out = {
            ok: !d.library.readOnly() && !st.error, version: d.version, proto: api.PROTO, api: api.API_VERSION,
            uptimeS: Math.max(0, Math.floor((clock() - startedAt) / 1000)), platform: d.platform === 'mgu' ? 'mgu' : 'emu',
            net: { state: net.state, tmdb: net.tmdb },
            settings: { loaded: st.loaded, tmdbKey: !!d.settings.tmdbKey(), tmdbKeySource: d.settings.tmdbKeySource(), parsers: d.settings.parsers().length, torrservers: d.settings.torrservers().length },
            storage: { readOnly: d.library.readOnly(), bookmarks: counts.bookmarks, history: counts.history, progress: counts.progress },
            cache: { imageBytes: d.imageStore.bytes(), jsonBytes: d.jsonCache.bytes(), maxBytes: (d.settings.value('cache.maxMB') || 128) * 1048576 },
            player: { ctl: d.playback.ctlState() }
        };
        if (st.error) out.settings.error = st.error;
        if (d.settings.tmdbKeyError && d.settings.tmdbKeyError()) out.settings.tmdbKeyError = d.settings.tmdbKeyError();
        return out;
    };
    H['cache.clear'] = a => {
        let freed = 0;
        if (a.what !== 'images') freed += d.jsonCache.clear();
        if (a.what !== 'tmdb') freed += d.imageStore.clear();
        log.info('cache cleared', { what: a.what, freedBytes: freed });
        return { freedBytes: freed };
    };
    H['cancel'] = (a, ctx) => {
        if (a.target !== ctx.id && ctx.conn.cancelRequest(a.target, 'canceled')) return { canceled: true };
        return { canceled: d.sources.cancel(ctx.conn, a.target) };
    };

    const skeleton = api.serverSchemas();
    const commands = {};
    Object.keys(skeleton).forEach(name => {
        if (!H[name]) throw new Error('core: no handler for ' + name);
        commands[name] = { schema: skeleton[name].schema, timeoutMs: skeleton[name].timeoutMs, handle: guard(name, H[name], log) };
    });
    Object.keys(api.ALIASES).forEach(old => { commands[old] = commands[api.ALIASES[old]]; });
    return { commands: commands, libChange: libChange };
}

/** Reply check against the contract + size; handler errors from providers become contract codes. */
function guard(name, fn, log) {
    return function (args, ctx) {
        return Promise.resolve().then(() => fn(args, ctx)).then(data => {
            const r = api.validateReply(name, data);
            if (!r.ok) {
                log.error('core reply broke the contract', { cmd: name, field: String(r.field).slice(0, 80), reason: r.reason });
                throw ipcError('internal');
            }
            if (!api.fitsLine({ ev: 'reply', id: 4294967295, ok: true, data: data })) throw ipcError('too_large');
            return data;
        }, e => {
            if (e && e.ipcCode) throw e;
            if (e && (e.code === 'EROFS' || e.code === 'ENOSPC')) throw ipcError('read_only', 'storage');
            if (e && e.name === 'ProviderError') throw toIpcError(e, 'provider');
            if (e && isNetworkFailure(e)) throw toIpcError(e, 'network');
            throw e;
        });
    };
}

module.exports = { buildCommands: buildCommands, itemKey: L.itemKey, validators: L.validators };
