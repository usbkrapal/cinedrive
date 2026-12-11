// SPDX-License-Identifier: MIT
'use strict';
// cinedrive-core entry (system /usr/bin/node, Node 8; started by the supervisor as uid C).
//
// Environment (set by the supervisor or, on the desktop, by dev tools):
//   CINEDRIVE_STATE_DIR   state dir (config.json, collections)            required
//   CINEDRIVE_CORE_SOCK   Unix socket path for the UI                      required
//   CINEDRIVE_PLATFORM    mgu (default) | emu
//   CINEDRIVE_APP_UID     the app's uid, the only accepted peer            required on mgu
//   CINEDRIVE_LOG_LEVEL   TRACE..FATAL (default INFO)
//   CINEDRIVE_VERSION     reported in hello/diag.status (default 0.1.7)
//   CINEDRIVE_IMG_DIR     decoded pictures for the UI (default <state>/img; on mgu /run/cinedrive/img,
//                         group A, prepared by the supervisor)
//   CINEDRIVE_CACHE_DIR   TMDB JSON cache (default <state>/cache)
//   CINEDRIVE_PLAYER_CTL_SOCK  the player's player-ctl.sock (without it playback answers player_down)
//   CINEDRIVE_UPLINK_LEASE  desk/Docker tests only: an absolute path used instead of the mgu-uplink
//                         lease /run/mgu-uplink/lease.json (packages/networking/uplink_dns.js). Every
//                         outbound name is resolved through the lease's dns servers when the lease
//                         exists (the car's own resolver answers no internet names), else through the
//                         system resolver. The launcher rebuilds the environment on the car.
//   CINEDRIVE_REPORT_URL  desk/emulator/e2e only: the error-report relay (https) used when this tree has
//                         no report_relay.json (ADR-0028). On the car only the package file counts.
//   CINEDRIVE_RELAY_PROCESS  0 = relay https films inside Core, as 0.1.5 did (desk comparisons only;
//                         default: the relay process ./relay_main.js, ADR-0034). On the car the launcher
//                         builds the environment, so there it is always the process (or Core's fallback).
//   CINEDRIVE_TMDB_KEY    desk/emulator/e2e only: a TMDB key used like the built-in one when this tree
//                         has no tmdb_builtin_key.json (ADR-0026). On the car the launcher rebuilds the
//                         environment, so there the key comes only from the package file.
//
// Error-report relay (ADR-0028): ./report_relay.json {"schema":1,"url":"<https URL>"}, written by
// release/build.py from the GitHub repository variable CINEDRIVE_REPORT_URL. Not a secret. Without it
// diag.status says reportRelay 'none' and report.send answers not_configured. The last log lines are
// kept in memory (createLogRing) for report.preview; nothing is sent without the user's report.send.
//
// Built-in TMDB key (ADR-0026): ./tmdb_builtin_key.json, written by release/build.py from the GitHub
// Actions secret into the cinedrive-d package only. Loaded once here, registered with the log
// redactor before anything else is logged, and handed to Core. Without it TMDB is "not configured"
// unless a key stored by an earlier install exists; diag.status reports tmdbKeySource 'none'.
//   CINEDRIVE_CORE_SOCK_MODE  octal mode for core.sock, 0600 (default) or 0660; on mgu the
//                         supervisor sets 0660 so the app uid (group A) can connect. Core applies
//                         it itself after every listen(), so restarts need no outside chmod. The
//                         group comes from the directory: the supervisor makes /run/cinedrive
//                         setgid with group A (or gives C the supplementary group A); Core never
//                         chowns. SO_PEERCRED still admits only CINEDRIVE_APP_UID.
//
// Peer check: on mgu, SO_PEERCRED through the N-API addon ./peer_uid.node (ML native/peer_uid.c,
// MIT; built and placed next to this file by the release build). If it cannot be loaded, or
// CINEDRIVE_APP_UID is missing, Core refuses to start (exit 78) instead of serving unchecked peers.
// On emu the socket is 0600 in the developer's own dev dir and peers are not uid-checked.
// Exit codes: 0 on SIGTERM/SIGINT, 78 configuration error (also a start that fails with ENOTDIR,
// EACCES, EPERM or EROFS: a state dir that is a file, not writable for Core's uid, or on a read-only
// mount), 1 unexpected error. The code only tells the cause apart in the supervisor's log: the
// supervisor restarts every exited child with backoff whatever the code (services/supervisor), so a
// configuration error is retried at the backoff rate, not stopped. This process is not the UI app,
// so exiting is allowed.

const path = require('path');
const { createCore } = require('../../packages/core/core_service');
const { createPeerCheck } = require('../../packages/ipc/ipc_peer');
const { createLogger, createLogRing, defaultSink } = require('../../packages/log/log');
const { addSecret } = require('../../packages/log/redact');
const { loadBuiltinTmdbKey, FILE_NAME } = require('../../packages/core/builtin_tmdb_key');
const relayLoader = require('../../packages/core/report_relay');

const env = process.env;
const builtin = loadBuiltinTmdbKey({ file: path.join(__dirname, FILE_NAME), env: env });
if (builtin.key) addSecret(builtin.key);
const logRing = createLogRing(300);
const log = createLogger({ name: 'core', sink: logRing.tee(defaultSink) });
const relay = relayLoader.loadReportRelay({ file: path.join(__dirname, relayLoader.FILE_NAME), env: env });

function configError(msg) {
    log.fatal(msg);
    process.exitCode = 78;
    setTimeout(() => process.exit(78), 50);
}

// start() failures that are configuration, not bad luck: reported as 78 (the supervisor still
// restarts with backoff; see the header)
const CONFIG_FS_CODES = ['ENOTDIR', 'EACCES', 'EPERM', 'EROFS'];
function startExitCode(e) { return e && CONFIG_FS_CODES.indexOf(e.code) >= 0 ? 78 : 1; }

function loadPeerUid() {
    try {
        const addon = require('./peer_uid.node');
        if (addon && typeof addon.peerUid === 'function') return socket => addon.peerUid(socket._handle.fd);
    } catch (e) { /* not built / not present */ }
    return null;
}

/** '0600' | '600' | '0660' | '660' -> mode; undefined -> default; anything else -> null */
function parseSockMode(v) {
    if (v === undefined || v === '') return undefined;
    if (!/^0?6[06]0$/.test(v)) return null;
    return parseInt(v, 8);
}

function main() {
    const platform = env.CINEDRIVE_PLATFORM || 'mgu';
    if (platform !== 'mgu' && platform !== 'emu') return configError('CINEDRIVE_PLATFORM must be mgu or emu');
    if (!env.CINEDRIVE_STATE_DIR || !env.CINEDRIVE_CORE_SOCK) return configError('CINEDRIVE_STATE_DIR and CINEDRIVE_CORE_SOCK are required');
    for (const k of ['CINEDRIVE_STATE_DIR', 'CINEDRIVE_IMG_DIR', 'CINEDRIVE_CACHE_DIR']) {
        if (env[k] && !path.isAbsolute(env[k])) return configError(k + ' must be an absolute path');
    }
    const socketMode = parseSockMode(env.CINEDRIVE_CORE_SOCK_MODE);
    if (socketMode === null) return configError('CINEDRIVE_CORE_SOCK_MODE must be 0600 or 0660');
    let checkPeer = null, appUid;
    if (platform === 'mgu') {
        const uid = Number(env.CINEDRIVE_APP_UID);
        if (!/^\d+$/.test(env.CINEDRIVE_APP_UID || '') || !Number.isInteger(uid)) return configError('CINEDRIVE_APP_UID is required on mgu');
        const getPeerUid = loadPeerUid();
        if (!getPeerUid) return configError('peer_uid.node not available: refusing to serve unchecked peers');
        checkPeer = createPeerCheck({ expectedUid: uid, getPeerUid: getPeerUid, log: log });
        appUid = uid;                   // ADR-0020: a consent given under another app install is dropped
    } else {
        checkPeer = createPeerCheck({ allowUnchecked: true, log: log });
    }
    if (builtin.error) log.warn('built-in TMDB key ignored', { reason: builtin.error });
    log.info('tmdb key', { builtin: builtin.origin });
    if (relay.error) log.warn('report relay ignored', { reason: relay.error });
    log.info('report relay', { origin: relay.origin });
    const core = createCore({
        stateDir: env.CINEDRIVE_STATE_DIR,
        socketPath: env.CINEDRIVE_CORE_SOCK,
        socketMode: socketMode,
        checkPeer: checkPeer,
        allowAnyPeer: false,            // never from main: every connection goes through checkPeer
        log: log,
        version: env.CINEDRIVE_VERSION || '0.1.7',
        platform: platform,
        imgDir: env.CINEDRIVE_IMG_DIR || undefined,
        cacheDir: env.CINEDRIVE_CACHE_DIR || undefined,
        playerCtlPath: env.CINEDRIVE_PLAYER_CTL_SOCK || undefined,
        appUid: appUid,
        builtinTmdbKey: builtin.key,
        builtinTmdbKeyError: builtin.error,  // diag.status tmdbKeyError: a damaged key file, not 'no key'
        reportRelayUrl: relay.url,
        logRing: logRing,
        relayProcess: env.CINEDRIVE_RELAY_PROCESS !== '0'
    });
    let stopping = false;
    const shutdown = sig => {
        if (stopping) return;
        stopping = true;
        log.info('stopping', { signal: sig });
        core.stop().then(() => process.exit(0), () => process.exit(1));
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('uncaughtException', e => { log.fatal('uncaught exception', { err: e }); process.exit(1); });
    process.on('unhandledRejection', e => { log.fatal('unhandled rejection', { err: e }); process.exit(1); });
    core.start().then(() => log.info('ready', { platform: platform }), e => {
        const code = startExitCode(e);
        log.fatal(code === 78 ? 'start failed: state dir or socket path not usable (configuration)' : 'start failed', { err: e, exit: code });
        process.exit(code);
    });
}

main();
