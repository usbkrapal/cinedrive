// SPDX-License-Identifier: MIT
'use strict';
// Core service: settings + storage + TMDB catalogue + images + sources + TorrServer playback on
// core.sock (ARCHITECTURE §2-§5, ADR-0012, ADR-0021 contract v1, ADR-0025 images).
//
//   const core = createCore({ stateDir, socketPath, checkPeer, log, version, platform,
//                             imgDir?, cacheDir?, playerCtlPath?, http? });
//   await core.start();   ...   await core.stop();
//
// - stateDir (0700): config.json, collections bookmarks/timecodes/history/torrents/playok (ADR-0005).
// - cacheDir (default <stateDir>/cache): TMDB JSON cache (≤ 7 days). imgDir (default
//   <stateDir>/img; on the car /run/cinedrive/img, group A): decoded RGBA pictures for the UI.
//   `cache.maxMB` is split 1/4 JSON, 3/4 images. On mgu the image dir is tmpfs (RAM), so the image
//   share is also capped at opts.imgRamCapBytes (default IMG_RAM_CAP_MGU = 32 MiB; UNVERIFIED ON CAR
//   whether that is affordable next to MainApp and the player). On emu the image dir is on disk.
// - http: the transport for TMDB, parsers, TorrServer and images (default packages/networking/http.js
//   through one limiter: 8 concurrent). Tests pass a loopback adapter. Names resolve through the
//   mgu-uplink lease (packages/networking/uplink_dns.js). Each consumer gets the transport wrapped
//   with its service name so the last transport failure per service (tmdb, images, parser,
//   torrserver) shows in diag.status. dnsStatus (optional): () -> uplink_dns status() for
//   diag.status (default: the shared resolver's); lookup (optional): the normal resolver of the TMDB
//   requests and diag.net; quad9 (tests): the Quad9 resolver (packages/networking/quad9_dns.js). TMDB and picture
//   requests go through packages/networking/tmdb_dns.js (setting tmdb.dns, ADR-0031), the others do not;
//   diagNetMs (tests only): {dns, https, total} overrides diag.net's time budget.
// - playerCtlPath: the player's player-ctl.sock (CINEDRIVE_PLAYER_CTL_SOCK); without it
//   playback.prepare answers player_down.
// - streamProxy (tests; default packages/core/stream_proxy.js): relays an https TorrServer to the
//   http-only player on 127.0.0.1 (ADR-0029). It listens only once an https stream is opened.
// - The socket is chmod'ed to opts.socketMode (default 0600) after every listen(); `checkPeer`
//   (SO_PEERCRED) admits only the app uid. Without checkPeer every connection is refused (fail
//   closed) unless allowAnyPeer is set.
// - builtinTmdbKey: the build's own TMDB key (ADR-0026, packages/core/builtin_tmdb_key.js); it wins
//   over a stored `tmdb.key` and is registered with the log redactor. builtinTmdbKeyError: the
//   loader's error ('invalid' | 'unreadable') when the key file is there but unusable (diag.status).
// - Error reports (ADR-0028): reportRelayUrl (packages/core/report_relay.js; '' = none), logRing
//   (packages/log/log.js createLogRing: the last log lines for report.preview), reportStartDelayMs
//   (tests). Reports wait in <stateDir>/reports/ when offline and are re-sent when net.state turns ok.
//   The relay call uses the shared transport but is not recorded as a service in diag.status.
// - Park-gate independent: nothing here reads vehicle signals.

const path = require('path');
const { Settings } = require('./settings');
const { createLibrary } = require('./library');
const { buildCommands } = require('./core_api');
const { createNetState } = require('./net_state');
const { createTmdbDns } = require('../networking/tmdb_dns');
const { createSources } = require('./core_sources');
const { createPlayback } = require('./core_playback');
const { createReports } = require('./core_reports');
const { createStreamProxy } = require('./stream_proxy');
const { createCatalog } = require('../catalog/catalog_service');
const { createJsonCache } = require('../catalog/tmdb_cache');
const { createImageStore } = require('../images/image_store');
const { createImageService } = require('../images/image_service');
const { createSelectionHistory } = require('../selection/selection_history');
const { createIpcServer } = require('../ipc/ipc_server');
const api = require('../core_api/schemas');
const logSilent = require('../log/log').silent;
const { addSecret } = require('../log/redact');

const PROTO = api.PROTO;
const IMG_RAM_CAP_MGU = 32 * 1048576;

function defaultHttp() {
    const H = require('../networking/http');
    const client = H.createHttpClient({ concurrency: 8, defaults: {} });
    return { request: o => client.request(o) };
}

function defaultDnsStatus() {
    return require('../networking/http').dnsStatus();
}

/** The transport as one service sees it: transport failures are recorded in net (diag.status). */
function serviceHttp(http, net, service) {
    return {
        request: o => http.request(o).then(r => { net.ok(service); return r; }, e => {
            if (e && (e.code === 'ENET' || e.code === 'ETIMEDOUT')) net.fail(service, e);
            throw e;
        })
    };
}

/** Image share of `cache.maxMB` bytes: 3/4, capped on mgu where the image dir is tmpfs (RAM). */
function imageBudget(totalBytes, o) {
    const share = totalBytes - Math.floor(totalBytes / 4);
    const cap = o && o.imgRamCapBytes !== undefined ? o.imgRamCapBytes : ((o && o.platform) === 'mgu' ? IMG_RAM_CAP_MGU : 0);
    return cap > 0 ? Math.min(share, cap) : share;
}

function createCore(opts) {
    opts = opts || {};
    if (!opts.stateDir) throw new TypeError('createCore needs stateDir');
    if (!opts.socketPath) throw new TypeError('createCore needs socketPath');
    const log = opts.log || logSilent;
    const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
    const version = String(opts.version || '0.0.0');
    const http = opts.http || defaultHttp();
    let server = null, started = false;

    const broadcast = (name, data) => { if (server) server.broadcast(name, data); };
    // ADR-0026: the build's TMDB key; masked in every log line from here on (main.js registers it too)
    const builtinTmdbKey = typeof opts.builtinTmdbKey === 'string' ? opts.builtinTmdbKey.trim() : '';
    if (builtinTmdbKey) addSecret(builtinTmdbKey);
    const settings = new Settings({ dir: opts.stateDir, log: log.child('settings'), clock: clock, appUid: opts.appUid, builtinTmdbKey: builtinTmdbKey, builtinTmdbKeyError: opts.builtinTmdbKeyError });
    const library = createLibrary({ dir: opts.stateDir, clock: clock, log: log, onChange: (what, key) => broadcast('library.changed', key ? { what: what, key: key } : { what: what }) });
    const history = createSelectionHistory({ dir: opts.stateDir, clock: clock, log: log });
    const reports = createReports({ dir: opts.stateDir, http: http, relayUrl: opts.reportRelayUrl || '', clock: clock, log: log.child('report'), version: version,
        startDelayMs: opts.reportStartDelayMs, onChange: v => broadcast('report.changed', v) });
    const net = createNetState({ clock: clock, onChange: v => { broadcast('net.state', v); if (v && v.state === 'ok') reports.onNetOk(); } });
    const H = require('../networking/http');
    const dnsStatus = typeof opts.dnsStatus === 'function' ? opts.dnsStatus : defaultDnsStatus;
    const tmdbDns = createTmdbDns({ mode: () => settings.value('tmdb.dns'), lookup: typeof opts.lookup === 'function' ? opts.lookup : H.lookup, dnsStatus: dnsStatus,
        quad9: opts.quad9, agent: H.agents.alt, closeIdle: H.closeIdleSockets });
    const tmdbHttp = tmdbDns.http(http);
    const jsonCache = createJsonCache({ dir: opts.cacheDir || path.join(opts.stateDir, 'cache'), clock: clock, log: log.child('cache') });
    const imageStore = createImageStore({ dir: opts.imgDir || path.join(opts.stateDir, 'img'), log: log.child('img') });
    const catalog = createCatalog({ settings: settings, http: serviceHttp(tmdbHttp, net, 'tmdb'), cache: jsonCache, net: net, log: log.child('tmdb'), clock: clock });
    const images = createImageService({ store: imageStore, http: serviceHttp(tmdbHttp, net, 'images'), log: log.child('img') });
    let playback = null;
    const sources = createSources({ settings: settings, catalog: catalog, http: serviceHttp(http, net, 'parser'), history: history, caps: () => playback.caps(), clock: clock, log: log.child('sources') });
    // same trust rules as the TorrServer control calls: Core's http defaults carry no extra `ca`
    const streamProxy = opts.streamProxy || createStreamProxy({ log: log.child('relay') });
    playback = createPlayback({ streamProxy: streamProxy, settings: settings, sources: sources, library: library, history: history, http: serviceHttp(http, net, 'torrserver'), stateDir: opts.stateDir,
        playerCtlPath: opts.playerCtlPath, connectCtl: opts.connectCtl, version: version, clock: clock, log: log.child('playback'),
        pollMs: opts.pollMs, preloadStallMs: opts.preloadStallMs, preloadIntervalMs: opts.preloadIntervalMs, workBudgetMs: opts.workBudgetMs });

    function applyCacheBudget() {
        const total = (settings.value('cache.maxMB') || 128) * 1048576;
        jsonCache.setMaxBytes(Math.floor(total / 4));
        imageStore.setMaxBytes(imageBudget(total, opts));
    }

    async function start() {
        if (started) throw new Error('core already started');
        settings.load();
        library.open();
        history.open();
        playback.open();
        jsonCache.open();
        imageStore.open();
        reports.open();
        applyCacheBudget();
        const startedAt = clock();
        const built = buildCommands({
            settings: settings, library: library, catalog: catalog, images: images, sources: sources, playback: playback,
            imageStore: imageStore, jsonCache: jsonCache, net: net, version: version, platform: opts.platform || 'emu',
            clock: clock, startedAt: startedAt, broadcast: broadcast, applyCacheBudget: applyCacheBudget, log: log,
            tmdbHttp: tmdbHttp, tmdbDns: tmdbDns, dnsStatus: dnsStatus, diagNetMs: opts.diagNetMs,
            reports: reports, logRing: opts.logRing || null, reportSecrets: builtinTmdbKey ? [builtinTmdbKey] : []
        });
        server = createIpcServer({
            path: opts.socketPath,
            mode: opts.socketMode,
            proto: PROTO,
            version: version,
            caps: api.CAPS.slice(),
            commands: built.commands,
            checkPeer: opts.checkPeer,
            allowAnyPeer: opts.allowAnyPeer === true,
            log: log.child('ipc'),
            // a tick after hello, so a client that adds listeners right after connecting gets it
            onReady: conn => { setTimeout(() => { if (!conn.closed) conn.event('net.state', net.view()); }, 20); },
            onClose: conn => sources.closeConnection(conn)
        });
        await server.listen();
        started = true;
        playback.warmup();
        log.info('core started', { version: version, proto: PROTO, api: api.API_VERSION });
        // where names come from (no addresses): on the car 'lease' is expected once the uplink is online
        try {
            const ds = dnsStatus();
            log.info('name lookup', { source: ds.source, lease: ds.lease, dnsServers: ds.dnsServers, node: process.version, openssl: process.versions.openssl || '' });
        } catch (e) { /* diagnostics only */ }
    }

    async function stop() {
        if (server) await server.close();
        server = null;
        library.close();
        history.close();
        playback.close();
        reports.close();
        tmdbDns.changed();
        await streamProxy.close();
        if (started) log.info('core stopped');
        started = false;
    }

    return { start: start, stop: stop, settings: settings, library: library, net: net, imageStore: imageStore, jsonCache: jsonCache, sources: sources, playback: playback, reports: reports, PROTO: PROTO };
}

module.exports = { createCore: createCore, PROTO: PROTO, imageBudget: imageBudget, IMG_RAM_CAP_MGU: IMG_RAM_CAP_MGU };
