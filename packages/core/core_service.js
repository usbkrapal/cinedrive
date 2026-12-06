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
//   through one limiter: 8 concurrent). Tests pass a loopback adapter.
// - playerCtlPath: the player's player-ctl.sock (CINEDRIVE_PLAYER_CTL_SOCK); without it
//   playback.prepare answers player_down.
// - The socket is chmod'ed to opts.socketMode (default 0600) after every listen(); `checkPeer`
//   (SO_PEERCRED) admits only the app uid. Without checkPeer every connection is refused (fail
//   closed) unless allowAnyPeer is set.
// - builtinTmdbKey: the build's own TMDB key (ADR-0026, packages/core/builtin_tmdb_key.js); it wins
//   over a stored `tmdb.key` and is registered with the log redactor. builtinTmdbKeyError: the
//   loader's error ('invalid' | 'unreadable') when the key file is there but unusable (diag.status).
// - Park-gate independent: nothing here reads vehicle signals.

const path = require('path');
const { Settings } = require('./settings');
const { createLibrary } = require('./library');
const { buildCommands } = require('./core_api');
const { createNetState } = require('./net_state');
const { createSources } = require('./core_sources');
const { createPlayback } = require('./core_playback');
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
    const net = createNetState({ clock: clock, onChange: v => broadcast('net.state', v) });
    const jsonCache = createJsonCache({ dir: opts.cacheDir || path.join(opts.stateDir, 'cache'), clock: clock, log: log.child('cache') });
    const imageStore = createImageStore({ dir: opts.imgDir || path.join(opts.stateDir, 'img'), log: log.child('img') });
    const catalog = createCatalog({ settings: settings, http: http, cache: jsonCache, net: net, log: log.child('tmdb') });
    const images = createImageService({ store: imageStore, http: http, imageBase: () => settings.value('tmdb.imageBase'), log: log.child('img') });
    let playback = null;
    const sources = createSources({ settings: settings, catalog: catalog, http: http, history: history, caps: () => playback.caps(), clock: clock, log: log.child('sources') });
    playback = createPlayback({ settings: settings, sources: sources, library: library, history: history, http: http, stateDir: opts.stateDir,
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
        applyCacheBudget();
        const startedAt = clock();
        const built = buildCommands({
            settings: settings, library: library, catalog: catalog, images: images, sources: sources, playback: playback,
            imageStore: imageStore, jsonCache: jsonCache, net: net, version: version, platform: opts.platform || 'emu',
            clock: clock, startedAt: startedAt, broadcast: broadcast, applyCacheBudget: applyCacheBudget, log: log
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
    }

    async function stop() {
        if (server) await server.close();
        server = null;
        library.close();
        history.close();
        playback.close();
        if (started) log.info('core stopped');
        started = false;
    }

    return { start: start, stop: stop, settings: settings, library: library, net: net, imageStore: imageStore, jsonCache: jsonCache, sources: sources, playback: playback, PROTO: PROTO };
}

module.exports = { createCore: createCore, PROTO: PROTO, imageBudget: imageBudget, IMG_RAM_CAP_MGU: IMG_RAM_CAP_MGU };
