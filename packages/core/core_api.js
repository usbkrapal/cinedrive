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

const URL = require('url').URL;
const api = require('../core_api/schemas');
const S = require('../core_api/core_api_settings');
const { ipcError } = require('../ipc/ipc_server');
const { toIpcError, isNetworkFailure, networkKind, causeOf } = require('./core_errors');
const { clockBehind, clockSuspect, BUILD_FLOOR } = require('./clock_floor');
const { onlyHost, API_HOST, OFFICIAL_API_BASE } = require('../providers/tmdb/tmdb_hosts');
const { timeoutSource, anySignal } = require('../networking/cancel_token');
const M = require('../catalog/catalog_map');
const L = require('./library');
const { composeReport } = require('./report_compose');

const LIB_ROWS = ['continue', 'bookmarks', 'history'];
// diag.net time budget (its contract timeout is 20 s): lookup <= 10 s (lease DNS <= 8 s + the 1.5 s
// system fallback), then one HTTPS try <= 8 s, everything inside 18.5 s.
const DIAG_DNS_MS = 10000, DIAG_HTTPS_MS = 8000, DIAG_BUDGET_MS = 18500;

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
            if (r.changed.indexOf('tmdb.dns') >= 0) d.tmdbDns.changed();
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
            testFailure(out, e, a.kind);
            log.info('settings.test failed', { kind: a.kind, status: out.status, cause: out.cause || null });
        }
        if (a.kind === 'tmdb') tmdbDnsTo(out, 'dns');
        return out;
    };

    /**
     * settings.test failure -> status + detail. Contract 1.1: `dns` (name not resolved) besides
     * `tls` and `unreachable`; `cause` = the low-level code (ENOTFOUND, CERT_NOT_YET_VALID, ...),
     * also the detail when nothing more specific applies; `clockSuspect` when a certificate date
     * error and the clock is behind this build (or "not yet valid").
     */
    function testFailure(out, e, kind) {
        const code = e && e.code;
        const net = code === 'NETWORK' || code === 'ENET';
        out.status = code === 'AUTH' || (code === 'HTTP' && e.status === 403) ? 'auth'
            : code === 'TIMEOUT' || code === 'ETIMEDOUT' || code === 'CANCELED' ? 'timeout'
            : code === 'RATE_LIMITED' ? 'rate_limited'
            : net ? networkKind(e) : 'bad_response';
        const cause = causeOf(e);
        if (cause && cause !== 'ENET') out.cause = cause;
        if (code === 'UNSUPPORTED') out.detail = kind === 'torrserver' ? 'not TorrServer MatriX' : 'unsupported server';
        else if (code === 'REDIRECT') out.detail = 'redirect to another host';
        else if (code === 'HTTP' && typeof e.status === 'number') out.detail = 'HTTP ' + e.status + (out.cause && out.cause !== 'EHTTP' ? ' ' + out.cause : '');
        else if (out.cause) out.detail = out.cause;
        if (out.cause && clockSuspect(out.cause, clock())) out.clockSuspect = true;
    }

    /** 1.3: which DNS the TMDB requests use and why Quad9 failed; left out before the first lookup in auto mode. */
    function tmdbDnsTo(out, key) {
        const st = d.tmdbDns.status();
        if (st.used || st.mode !== 'auto') out[key] = st;
    }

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
        // ADR-0034: the periodic save while playing ({durable: false}) is not fsynced on Core's loop
        if (d.activity) { if (a.durable === false) d.activity.periodicSave(); else d.activity.durableSave(); }
        const t0 = process.hrtime();
        const r = d.library.progressSave(a);
        d.playback.onProgressSaved(a.item, a.posMs, a.durable !== false);
        // timed with the selection-history record it may write: all of it runs on Core's loop
        if (d.saveTook) { const t = process.hrtime(t0); d.saveTook(t[0] * 1000 + t[1] / 1e6, a.durable !== false); }
        return r;
    };
    H['library.progress.get'] = a => d.library.progressGet(a);
    H['library.history.list'] = a => d.library.historyList(a);
    H['library.history.remove'] = a => d.library.historyRemove(a);
    H['library.continue.list'] = a => {
        const r = d.library.continueList(a);
        while (r.items.length > 1 && Buffer.byteLength(JSON.stringify(r), 'utf8') > api.LIMITS.replyBudgetBytes) r.items.pop();      // 50 very long titles
        return r;
    };

    // --- misc
    H['diag.status'] = () => {
        const st = d.settings.status, counts = d.library.counts(), net = d.net.view();
        const out = {
            ok: !d.library.readOnly() && !st.error, version: d.version, proto: api.PROTO, api: api.API_VERSION,
            uptimeS: Math.max(0, Math.floor((clock() - startedAt) / 1000)), platform: d.platform === 'mgu' ? 'mgu' : 'emu',
            net: netDiag(net),
            settings: { loaded: st.loaded, tmdbKey: !!d.settings.tmdbKey(), tmdbKeySource: d.settings.tmdbKeySource(), parsers: d.settings.parsers().length, torrservers: d.settings.torrservers().length },
            storage: { readOnly: d.library.readOnly(), bookmarks: counts.bookmarks, history: counts.history, progress: counts.progress },
            cache: { imageBytes: d.imageStore.bytes(), jsonBytes: d.jsonCache.bytes(), maxBytes: (d.settings.value('cache.maxMB') || 128) * 1048576 },
            // 1.2 (CORE_API §12): + version, hw, lastPrepare, lastPlayerError when the playback module has them
            player: typeof d.playback.diag === 'function' ? d.playback.diag() : { ctl: d.playback.ctlState() }
        };
        if (d.playback.runId) out.runId = d.playback.runId;
        out.runtime = { node: M.text(process.version, 32), openssl: M.text((process.versions && process.versions.openssl) || '', 32) };
        if (st.error) out.settings.error = st.error;
        if (d.settings.tmdbKeyError && d.settings.tmdbKeyError()) out.settings.tmdbKeyError = d.settings.tmdbKeyError();
        if (d.reports) { out.reportRelay = d.reports.relay(); out.reportsPending = d.reports.pending(); }
        if (d.relayDiag) { try { out.relay = d.relayDiag(); } catch (e) { /* diagnostics only */ } }      // 1.4 (ADR-0034)
        return out;
    };

    // --- error reports (1.2, ADR-0028). report.preview composes and holds; only report.send sends,
    // and it sends exactly the held text the UI showed. The park gate lives in the UI (the screens
    // that offer «Сообщить разработчику» are not available while driving).
    H['report.preview'] = a => {
        if (!d.reports) throw ipcError('not_configured', 'report');
        const reportId = d.reports.newId();
        const r = composeReport({
            reportId: reportId, kind: a.kind, origin: a.origin, error: a.error, app: a.app, uiLog: a.uiLog,
            version: d.version, api: api.API_VERSION, proto: api.PROTO, now: clock(),
            diag: H['diag.status'](), settings: d.settings, settingSpecs: S.SETTINGS,
            logLines: d.logRing ? d.logRing.lines() : [],
            player: typeof d.playback.info === 'function' ? d.playback.info() : { ctl: d.playback.ctlState() },
            relay: d.reports.relay(), secrets: d.reportSecrets || [],
            // the reply carries the body as a JSON string: keep the whole reply line under the limit
            maxEncodedBytes: api.LIMITS.replyBudgetBytes - 1024
        });
        const h = d.reports.hold(reportId, r.body);
        log.info('report preview', { reportId: reportId, kind: a.kind, bytes: r.bytes, truncated: r.truncated });
        return { reportId: reportId, relay: d.reports.relay(), text: r.body, bytes: r.bytes, truncated: r.truncated, logLines: r.logLines, uiLines: r.uiLines, expiresInMs: h.expiresInMs };
    };
    H['report.send'] = async a => {
        if (!d.reports) throw ipcError('not_configured', 'report');
        if (d.reports.relay() !== 'configured') throw ipcError('not_configured', 'report');
        const r = await d.reports.send(a.reportId);
        if (!r) throw ipcError('expired', 'report.preview again');
        return r;
    };
    H['report.pending'] = () => ({ relay: d.reports ? d.reports.relay() : 'none', pending: d.reports ? d.reports.pending() : 0 });
    /** diag.status `net`: TMDB state + where names come from + last failure per service + clock. */
    function netDiag(net) {
        const o = { state: net.state, tmdb: net.tmdb, cached: !!net.cached };
        if (net.reason) o.reason = net.reason;
        if (net.cause) o.cause = net.cause;
        if (net.clockSuspect) o.clockSuspect = true;
        let ds = null;
        try { ds = typeof d.dnsStatus === 'function' ? d.dnsStatus() : null; } catch (e) { ds = null; }
        if (ds) {
            o.lease = !!ds.lease;
            o.dnsServers = Math.max(0, Math.min(8, ds.dnsServers | 0));
            o.dnsSource = ds.source === 'lease' ? 'lease' : 'system';
            if (ds.updated) o.leaseUpdated = M.text(ds.updated, 40);
            if (ds.lastError && /^[A-Z0-9_]{1,40}$/.test(String(ds.lastError.code))) o.dnsError = { cause: ds.lastError.code, at: ds.lastError.at };
        }
        tmdbDnsTo(o, 'tmdbDns');
        const errs = d.net.errors ? d.net.errors() : {};
        o.errors = {};
        Object.keys(errs).forEach(k => {
            const r = errs[k], x = { kind: r.kind, at: r.at };
            if (r.cause) x.cause = r.cause;
            if (r.okAt) x.okAt = r.okAt;
            o.errors[k] = x;
        });
        const now = clock();
        o.clock = new Date(now).toISOString();
        o.clockBehind = clockBehind(now);
        o.buildFloor = BUILD_FLOOR.slice(0, 10);
        return o;
    }

    // diag.net: resolve the TMDB API host the way every TMDB request does (uplink lease, system or Quad9) and
    // make one HTTPS request without a key: any HTTP answer (401 expected) proves DNS, routing and
    // TLS. Never sends the key, never returns the host or a URL.
    // Time budget: the whole method stays under its 20 s contract timeout so the UI always gets the
    // per-step result: the lookup gets at most DIAG_DNS_MS, then ONE request (no retries) with the
    // time left (at most 8 s), aborted when the budget is spent (cause ETIMEDOUT).
    H['diag.net'] = async (a, ctx) => {
        const ms = Object.assign({ dns: DIAG_DNS_MS, https: DIAG_HTTPS_MS, total: DIAG_BUDGET_MS }, d.diagNetMs || {});
        const budgetEnd = Date.now() + ms.total;
        const u = new URL(OFFICIAL_API_BASE + '/configuration');
        const out = { target: a.target, dns: { ok: false, ms: 0, source: 'system', addresses: 0 }, https: { ok: false, ms: 0 } };
        let t0 = clock();
        await new Promise(resolve => {
            let done = false;
            const end = (err, list) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                out.dns.ms = Math.max(0, Math.min(600000, clock() - t0));
                if (err) { out.dns.cause = /^[A-Z0-9_]{1,40}$/.test(String(err.code)) ? String(err.code) : 'EAI_FAIL'; }
                else { out.dns.ok = true; out.dns.addresses = Math.min(64, Array.isArray(list) ? list.length : 1); }
                resolve();
            };
            const timer = setTimeout(() => end({ code: 'ETIMEOUT' }), ms.dns);
            try { d.tmdbDns.lookup(u.hostname, { all: true }, end); } catch (e) { end(e); }
        });
        const ds = d.tmdbDns.status();
        if (ds.used) out.dns.source = ds.used;
        if (ds.cause) out.dns.quad9Cause = ds.cause;
        if (!out.dns.ok) return out;
        t0 = clock();
        const left = Math.max(Math.min(500, ms.https), Math.min(ms.https, budgetEnd - Date.now()));
        const budget = timeoutSource(left + 250);
        try {
            const r = await onlyHost(d.tmdbHttp, API_HOST).request({ method: 'GET', url: u.href, headers: { Accept: 'application/json', 'User-Agent': 'CINEDRIVE' }, timeoutMs: left, maxBytes: 65536, retry: false,
                signal: anySignal([ctx.signal, budget.token]) });
            out.https = { ok: true, ms: Math.max(0, Math.min(600000, clock() - t0)), status: Math.max(100, Math.min(599, r.status | 0)) };
        } catch (e) {
            if (ctx.signal && ctx.signal.aborted) throw ipcError('canceled');
            out.https.ms = Math.max(0, Math.min(600000, clock() - t0));
            if (budget.token.aborted || (e && e.code === 'ECANCELED')) { out.https.cause = 'ETIMEDOUT'; return out; }
            const c = causeOf(e) || (e && /^[A-Z0-9_]{1,40}$/.test(String(e.code)) ? String(e.code) : null);
            if (c) out.https.cause = c;
            if (e && e.tls) out.https.tls = true;
            if (c && clockSuspect(c, clock())) out.clockSuspect = true;
        }
        budget.clear();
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
