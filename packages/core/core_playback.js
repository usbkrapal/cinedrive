// SPDX-License-Identifier: MIT
'use strict';
// playback.files / playback.prepare (docs/CORE_API.md §7; ARCHITECTURE §5.3; API_COMPATIBILITY §1,
// §8 decisions 2-3; ADR-0015 §4, ADR-0016, ADR-0017 §3).
//
// TorrServer flow: add (magnet -> infohash -> torrent URL; a keyed torrent URL only with consent)
// -> wait for metadata (poll `get` every 2 s, ≤ 45 tries; both waits end by 85 s, before Core's 100 s
// request timeout) -> file list -> pick the video file
// (season/episode match, single video, or clearly the main feature) -> preload (bounded; a slow
// preload does not stop playback) -> stream URL -> `session.open {session, url, auth?, title, ttlMs}`
// on player-ctl.sock. The UI gets only the one-time session token; the URL and the TorrServer
// credentials stay between Core and the player. Torrents CINEDRIVE did not add are never dropped or
// removed (ownership set persisted in the `torrents` collection; ADR-0016 §2).
//
//   const pb = createPlayback({ settings, sources, library, history, http, stateDir, playerCtlPath, log });
//   pb.open(); pb.files(args, ctx); pb.prepare(args, ctx); pb.onProgressSaved(item, posMs, durable);
//   pb.caps() -> {hevc, audioTranscode}; pb.ctlState() -> connected|down|unknown; pb.info() -> {ctl, version, hevc}; pb.probe(entry, signal); pb.close()
//   pb.diag() -> diag.status.player {ctl, version?, hw?, lastPrepare?, lastPlayerError?} (API 1.2, 0.1.3)
//
// 0.1.3 (car finding: «Открытие…» closed after ~1 s): every player-ctl call during prepare has its
// own timeout (CTL_CALL_MS), never the connect timeout of whoever opened the connection (the
// sources.find warm-up connects with 1.5 s); a session.open that times out or finds the connection
// closed reconnects once and retries once with a new token. Each prepare records per-stage timings
// (lastPrepare, one info log line without URLs). For .mp4/.m4v/.mov the last 2 MiB of the file are
// requested in the background while preloading (moov atom at the end: TorrServer sends no headers
// until that piece is downloaded), bounded TAIL_MS, failures ignored, cancelled with the request.
// opts.streamProxy (packages/core/stream_proxy.js, ADR-0029): an https TorrServer is relayed. The player
// speaks plain http only, so it gets the relay's loopback URL and no credentials. The token ends at
// once when session.open fails, when the TorrServer changes, and on close(). The next successful prepare
// does not end it: the old session may still be reading until the UI opens the new one. It ends
// RELAY_GRACE_MS after that prepare, or when one more prepare succeeds.
// 0.1.5, a Core restart during a film: a `ready` reply names the torrent (`release`: infohash, title) and, for a
// relayed one, this run of Core (`relayRun`). The UI gives `release` + fileIndex back; they stand in for a sourceId
// this run does not know. Only that torrent is opened, without a preload (the player already plays and buffers itself).
// It is gone (`expired`) when TorrServer dropped it and it came through a keyed link, or its file list does not come.

const crypto = require('crypto');
const { createTorrServerClient } = require('../providers/torrserver/torrserver_client');
const { videoFiles } = require('../providers/torrserver/torrserver_files');
const { parseEpisode } = require('../providers/common/release_title');
const { normalizeInfohash } = require('../providers/common/infohash');
const { Collection } = require('../storage/collection');
const { connectPlayerCtl, newSessionToken } = require('../player_client/player_ctl_client');
const { ipcError } = require('../ipc/ipc_server');
const { toIpcError } = require('./core_errors');
const { itemKey } = require('./library');
const { needsKeyedConsent, episodeRange } = require('../selection/selection_engine');
const { childSource } = require('../providers/common/cancel');
const { PLAYED_MS } = require('../selection/selection_history');
const api = require('../core_api/schemas');
const logSilent = require('../log/log').silent;

const SESSION_TTL_MS = api.LIMITS.sessionTtlMs;
// Metadata wait + preload must end before Core's own request timeout (playback.prepare/files: 100 s),
// leaving room for the player hand-off: otherwise the UI gets `timeout` for a stream that could play.
const WORK_BUDGET_MS = api.METHODS['playback.prepare'].timeoutMs - 15000;
const SAMPLE = /(?:^|[\/._ -])sample(?:[\/._ -]|$)/i;
const CTL_CONNECT_MS = 3000;        // connect + hello on player-ctl.sock during prepare
const CTL_CALL_MS = 5000;           // each player-ctl request during prepare (session.open, revoke)
const HANDOFF_MS = 14000;           // all player-ctl work after the work budget (Core's 15 s reserve)
const RELAY_GRACE_MS = SESSION_TTL_MS + 30000;      // the replaced session's relay token; the UI must open the new session within its TTL
const RESUME_FILES_MS = 40000;      // a release opened again: the wait for its file list
const TAIL_BYTES = 2 * 1048576;     // mp4 moov-at-end: warm the last 2 MiB
const TAIL_MS = 20000;
const TITLE_BYTES = 512;            // session.open title limit in native/player main.c (bytes)
const CAR_TAG_WAIT_MS = 2000;       // session.open waits this long at most for the car's media tag (car_media_tag.js)
const TAIL_EXT = /\.(?:mp4|m4v|mov)$/i;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const safeCode = v => { const t = String(v === undefined || v === null ? '' : v).slice(0, 64); return CODE_RE.test(t) ? t : undefined; };

function text(v, n) {
    const s = String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
    return s.length <= n ? s : '…' + s.slice(s.length - n + 1);          // keep the end: the file name
}

/** `s` cut to at most `max` UTF-8 bytes on a character boundary (the player counts bytes, not characters). */
function clipUtf8(s, max) {
    if (Buffer.byteLength(s) <= max) return s;
    let out = '', n = 0;
    for (const ch of s) {                      // by code point: never half of a surrogate pair
        n += Buffer.byteLength(ch);
        if (n > max) break;
        out += ch;
    }
    return out.trim();
}

function createPlayback(opts) {
    const settings = opts.settings, sources = opts.sources, library = opts.library, history = opts.history;
    const log = opts.log || logSilent;
    const http = opts.http;
    const connectCtl = opts.connectCtl || connectPlayerCtl;
    const ownership = new Collection({ dir: opts.stateDir, name: 'torrents', schema: 1, budget: 1000, clock: opts.clock, log: log.child('store'), validate: v => !!v && typeof v === 'object' });
    const hashes = new Map();           // sourceId -> infohash
    const lastPrepared = new Map();     // itemKey -> {result, recorded}
    const runId = crypto.randomBytes(8).toString('hex');
    let ts = null, tsSig = null, ctl = null, ctlState = 'unknown', ctlConnecting = null, caps = { hevc: false, audioTranscode: true }, playerVersion = '';
    let tagCap = false;             // the player takes session.open audioTag (0.1.6)
    let playerHw = null, lastPrepare = null, lastPlayerError = null;
    const tails = new Set();            // in-flight tail prefetches (cancelled on close)
    const relay = opts.streamProxy || null;
    let relayToken = null;              // the stream proxy token of the last opened session
    let relayPrev = null, relayPrevTimer = null;        // the one before it, until its grace period ends
    const relayGraceMs = opts.relayGraceMs || RELAY_GRACE_MS;
    const ctlCallMs = opts.ctlCallMs || CTL_CALL_MS, tailMs = opts.tailMs || TAIL_MS;

    const own = createOwnership(ownership, log);

    /** Ends the replaced session's relay token now. */
    function endPrevRelay() {
        clearTimeout(relayPrevTimer);
        relayPrevTimer = null;
        if (relayPrev) relay.revoke(relayPrev);
        relayPrev = null;
    }

    /** A new session is open: its token (null without a relay) is current, the old one gets a grace period. */
    function rotateRelay(token) {
        endPrevRelay();
        relayPrev = relayToken;
        relayToken = token;
        if (!relayPrev) return;
        relayPrevTimer = setTimeout(endPrevRelay, relayGraceMs);
        if (relayPrevTimer.unref) relayPrevTimer.unref();
    }

    /** TorrServer changed or close(): every relay token ends now. */
    function endAllRelays() {
        if (!relay) return;
        endPrevRelay();
        relayToken = null;
        relay.revokeAll();
    }

    function tsClient() {
        const t = settings.primaryTorrServer();
        if (!t) throw ipcError('not_configured', 'torrserver');
        const sig = JSON.stringify([t.entryId, t.url, t.user || '', t.password || '', settings.value('torrserver.saveToDb')]);
        if (ts && tsSig === sig) return { client: ts, entry: t };
        if (tsSig !== null) endAllRelays();         // TorrServer edited or switched
        try {
            ts = createTorrServerClient({ id: t.entryId, baseUrl: t.url, user: t.user || '', password: t.password || '', saveToDb: settings.value('torrserver.saveToDb') },
                { http: http, ownership: own, log: (lvl, msg, f) => { const fn = log[lvl] || log.debug; fn.call(log, msg, f); } });
        } catch (e) { ts = null; throw ipcError('not_configured', 'torrserver'); }
        tsSig = sig;
        return { client: ts, entry: t };
    }

    /** caps + hw from the player's hello or ctl status (same fields, native/player main.c caps_json). Before the first
     *  hello audioTranscode is true: the player of this package turns non-AAC sound into AAC (ADR-0033); one that does
     *  not say `audio_transcode` (older, or built without the decoders) makes such releases a minus again. */
    function learnCaps(h) {
        const list = h && Array.isArray(h.caps) ? h.caps : [];
        caps = { hevc: list.indexOf('hevc') >= 0, audioTranscode: list.indexOf('audio_transcode') >= 0 };
        tagCap = list.indexOf('audio_tag') >= 0;
        playerHw = hwOf(h);
    }

    /** hello comes once per connection; a hung driver can turn hardware (and HEVC) off later. Best effort. */
    function refreshCaps(c) {
        if (typeof c.status !== 'function') return undefined;
        return c.status({ timeoutMs: 1500 }).then(st => { if (ctl === c && !c.closed && st && Array.isArray(st.caps)) learnCaps(st); });
    }

    function connectCtlNow(timeoutMs) {
        if (ctl && !ctl.closed) return Promise.resolve(ctl);
        if (!opts.playerCtlPath) { ctlState = 'down'; return Promise.reject(ipcError('player_down', 'no player-ctl socket configured')); }
        if (ctlConnecting) return ctlConnecting;
        ctlConnecting = connectCtl({ path: opts.playerCtlPath, version: opts.version || '0', timeoutMs: timeoutMs || 3000 }).then(c => {
            ctl = c;
            ctlState = 'connected';
            learnCaps(c.hello);
            playerVersion = c.hello && typeof c.hello.version === 'string' ? c.hello.version.slice(0, 64) : '';
            if (c.ipc && typeof c.ipc.on === 'function') c.ipc.on('close', () => { ctlState = 'down'; });
            ctlConnecting = null;
            return c;
        }, e => {
            ctlConnecting = null;
            ctlState = 'down';
            throw ipcError('player_down', String(e && e.code || 'connect').slice(0, 32));
        });
        return ctlConnecting;
    }

    function record(sid) {
        const r = sources.get(sid);
        if (!r) throw ipcError('expired', 'run sources.find again');
        return r;
    }

    /** The source, or after a Core restart what the UI still knows of it. */
    function recordOrRelease(a) {
        if (!a.release || a.fileIndex === undefined || sources.get(a.sourceId)) return record(a.sourceId);
        return { resumed: true, result: { uri: { infohash: a.release.infohash } }, media: { tmdbType: a.item.tmdbType, tmdbId: a.item.tmdbId, title: a.release.title } };
    }

    async function ensureTorrent(rec, sid, a, ctx, deadline) {
        const consent = a.consentKeyedLink === true || settings.value('torrserver.keyedLinkConsent') === true;
        if (needsKeyedConsent(rec.result) && !consent) throw ipcError('consent_required', 'keyed_link');
        const tc = tsClient();
        const c = tc.client, entry = tc.entry;          // one snapshot: URL and credentials stay paired (no mid-flight swap)
        const progress = (stage, st) => {
            const ev = { sourceId: sid, stage: stage };
            if (st) {
                if (Number.isInteger(st.total_peers) && st.total_peers >= 0) ev.peers = Math.min(100000, st.total_peers);
                if (typeof st.download_speed === 'number' && st.download_speed >= 0) ev.speedBps = Math.min(Number.MAX_SAFE_INTEGER, Math.round(st.download_speed));
            }
            ctx.event('playback.progress', ev);
        };
        const opt = { signal: ctx.signal };
        const waitFiles = (cl, h) => cl.waitForFiles(h, { signal: ctx.signal, intervalMs: opts.pollMs === undefined ? 2000 : opts.pollMs, tries: 45, deadline: deadline, onStatus: s => progress('metadata', s) });
        try {
            const known = a.release ? a.release.infohash : hashes.get(sid);
            if (known) {
                const st = await c.get(known, opt);
                if (st && Array.isArray(st.file_stats) && st.file_stats.length) return { hash: known, st: st, client: c, entry: entry };
                if (rec.resumed) {
                    if (!st && a.release.keyed) throw ipcError('expired', 'release');
                    deadline = Math.min(deadline, Date.now() + (opts.resumeFilesMs || RESUME_FILES_MS));
                    if (st) return { hash: known, st: await waitFiles(c, known), client: c, entry: entry };       // on the server, not loaded: asking loads it
                }
            }
            progress('adding');
            const u = rec.result.uri || {};
            const added = await c.add({ magnet: u.magnet || undefined, infohash: u.infohash || undefined, torrentUrl: u.torrentUrl || undefined,
                title: rec.media.title, category: rec.media.tmdbType === 'tv' ? 'tv' : 'movie', allowKeyedTorrentUrl: consent }, opt);
            const hash = normalizeInfohash(added.hash);
            if (!hash) throw ipcError('upstream', 'torrserver');
            if (a.release && hash !== a.release.infohash) throw ipcError('expired', 'release');       // the tracker replaced it: other files
            hashes.set(sid, hash);
            while (hashes.size > 2000) hashes.delete(hashes.keys().next().value);
            if (Array.isArray(added.file_stats) && added.file_stats.length) return { hash: hash, st: added, client: c, entry: entry };
            progress('metadata', added);
            return { hash: hash, st: await waitFiles(c, hash), client: c, entry: entry };
        } catch (e) {
            if (e && e.ipcCode) throw e;
            if (rec.resumed && e && (e.code === 'NOT_FOUND' || (e.code === 'TIMEOUT' && /metadata/.test(String(e.message))))) throw ipcError('expired', 'release');
            if (e && e.code === 'TIMEOUT') throw ipcError('timeout', 'torrent metadata');
            throw toIpcError(e, 'torrserver:' + entry.entryId);
        }
    }

    function fileList(st, isSerial) {
        const vids = videoFiles(st.file_stats, { isSerial: isSerial });
        const byId = new Map(vids.map(v => [v.id, v]));
        const out = [];
        vids.forEach(v => {
            const f = { fileIndex: v.id, name: text(v.path, 512), size: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(v.length) || 0)), isVideo: true, path: v.path };
            if (isSerial) { f.season = Math.min(1000, v.season); f.episode = Math.min(100000, v.episode); }
            out.push(f);
        });
        (Array.isArray(st.file_stats) ? st.file_stats : []).forEach(x => {
            if (out.length >= 500) return;                 // the list is cut at 500 anyway
            if (!x || !Number.isInteger(x.id) || x.id < 1 || x.id > 100000 || byId.has(x.id) || typeof x.path !== 'string') return;
            out.push({ fileIndex: x.id, name: text(x.path, 512), size: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(Number(x.length)) || 0)), isVideo: false, path: x.path });
        });
        return out.slice(0, 500);
    }
    const publicFile = f => { const o = Object.assign({}, f); delete o.path; return o; };

    /**
     * The one file to play, or null when the user must choose. A single video whose name says another episode is not
     * suggested (the next episode must not repeat the last one), unless the release title names the wanted one.
     * @param {string} [titleEpisode] SourceResult.episode
     */
    function suggest(files, item, titleEpisode) {
        const vids = files.filter(f => f.isVideo && !SAMPLE.test(f.path));
        if (!vids.length) return null;
        if (item && item.episode !== undefined) {
            let m = vids.filter(f => f.episode === item.episode && f.season === (item.season === undefined ? 1 : item.season));
            // the number alone counts only while the files do not tell seasons apart: S02E09 is not S01E09
            if (m.length !== 1 && vids.every(f => f.season === vids[0].season)) m = vids.filter(f => f.episode === item.episode);
            if (m.length === 1) return m[0];
            if (vids.length > 1) return null;
            const t = episodeRange(titleEpisode), f = episodeRange(parseEpisode(String(vids[0].path).split('/').pop()));
            const named = t && t[0] === item.episode && t[1] === item.episode, double = f && item.episode >= f[0] && item.episode <= f[1];
            if (vids[0].episode > 0 && !named && !double) return null;
        }
        if (vids.length === 1) return vids[0];
        if (!item || item.episode === undefined) {
            const bySize = vids.slice().sort((x, y) => y.size - x.size);
            if (bySize[0].size >= 3 * bySize[1].size) return bySize[0];        // main feature + extras
        }
        return null;
    }

    const budget = () => Date.now() + (opts.workBudgetMs || WORK_BUDGET_MS);

    async function files(a, ctx) {
        const rec = record(a.sourceId);
        const t = await ensureTorrent(rec, a.sourceId, a, ctx, budget());
        const list = fileList(t.st, rec.media.tmdbType === 'tv');
        const out = { sourceId: a.sourceId, files: list.map(publicFile) };
        const item = rec.want && rec.want.episode !== undefined ? { tmdbType: 'tv', tmdbId: rec.media.tmdbId, season: rec.want.season, episode: rec.want.episode } : null;
        const s = suggest(list, item, rec.result.episode);
        if (s) out.suggested = s.fileIndex;
        return out;
    }

    /** playback.prepare with per-stage timings: lastPrepare + one info log line (no URL, no token). */
    async function prepare(a, ctx) {
        const tr = { t0: Date.now(), stage: 'torrent', stages: [], preload: undefined, tail: null, retried: false };
        tr.mark = name => { const n = Date.now(); tr.stages.push({ name: name, ms: Math.max(0, n - (tr.last || tr.t0)) }); tr.last = n; };
        try {
            const r = await prepareTimed(a, ctx, tr);
            finishPrepare(tr, r.status === 'ready' ? 'ok' : r.status, undefined);
            return r;
        } catch (e) {
            finishPrepare(tr, safeCode(e && (e.ipcCode || e.code)) || 'error', safeCode(e && e.ipcDetail));
            throw e;
        }
    }

    function finishPrepare(tr, code, cause) {
        const lp = { stage: tr.stage, code: code, ms: Math.max(0, Math.min(600000, Date.now() - tr.t0)), at: Date.now(), stages: tr.stages.slice(0, 8) };
        if (cause) lp.cause = cause;
        if (tr.preload) lp.preload = tr.preload;
        if (tr.tail) lp.tail = tr.tail.result;
        if (tr.retried) lp.retried = true;
        if (tr.relay) lp.relay = true;
        lastPrepare = lp;
        const f = { code: code, stage: tr.stage, ms: lp.ms };
        if (cause) f.cause = cause;
        if (lp.preload) f.preload = lp.preload;
        if (lp.tail) f.tail = lp.tail;
        if (tr.retried) f.retried = true;
        if (tr.relay) f.relay = true;
        if (tr.tls12) f.tls12 = true;
        tr.stages.forEach(s => { f[s.name + 'Ms'] = s.ms; });
        log.info('playback prepare', f);          // codes and timings only: never the URL, the token or credentials
    }

    async function prepareTimed(a, ctx, tr) {
        const rec = recordOrRelease(a);
        if (a.item.tmdbType !== rec.media.tmdbType || a.item.tmdbId !== rec.media.tmdbId) throw ipcError('bad_args', 'item: does not match the source');
        const deadline = budget();
        const t = await ensureTorrent(rec, a.sourceId, a, ctx, deadline);
        tr.mark('torrent');
        tr.stage = 'file';
        const list = fileList(t.st, rec.media.tmdbType === 'tv');
        if (!list.some(f => f.isVideo)) throw ipcError('no_video', 'torrent');
        let file;
        if (a.fileIndex !== undefined) {
            file = list.filter(f => f.fileIndex === a.fileIndex)[0];
            if (!file) throw ipcError('not_found', 'fileIndex');
            if (!file.isVideo) throw ipcError('no_video', 'fileIndex');
        } else {
            file = suggest(list, a.item, rec.result.episode);
            if (!file) return { status: 'choose_file', files: list.map(publicFile) };
        }
        tr.stage = 'preload';
        tr.tail = rec.resumed ? null : prefetchTail(t, file, ctx.signal);
        // the car's media display (setting player.carInfo, off by default): the poster comes while the preload runs
        const carTag = opts.carTag && settings.value('player.carInfo') === true
            ? opts.carTag.tag({ title: a.title || rec.media.title, item: a.item, posterPath: a.posterPath }, { signal: ctx.signal }) : null;
        // Preload (bounded). A stall or error here does not stop playback: the player buffers too.
        if (!rec.resumed) try {
            await t.client.preload(t.hash, file.fileIndex, {
                signal: ctx.signal, fileName: file.path, stallMs: opts.preloadStallMs || 15000, intervalMs: opts.preloadIntervalMs, deadline: deadline,
                onProgress: p => {
                    const ev = { sourceId: a.sourceId, stage: 'preloading' };
                    if (p.ratio !== null && isFinite(p.ratio)) ev.percent = Math.max(0, Math.min(100, Math.round(p.ratio * 100)));
                    if (p.status && Number.isInteger(p.status.total_peers)) ev.peers = Math.min(100000, Math.max(0, p.status.total_peers));
                    if (p.status && typeof p.status.download_speed === 'number' && p.status.download_speed >= 0) ev.speedBps = Math.round(p.status.download_speed);
                    ctx.event('playback.progress', ev);
                }
            });
            tr.preload = 'done';
        } catch (e) {
            tr.preload = e && e.code === 'TIMEOUT' ? (/out of time/.test(String(e.message)) ? 'deadline' : 'stall') : 'error';
            if (e && (e.code === 'CANCELED' || ctx.signal.aborted)) { tr.preload = 'canceled'; throw ipcError('canceled'); }
            if (e && e.code === 'AUTH') throw toIpcError(e, 'torrserver:' + t.entry.entryId);
            log.info('preload incomplete, opening anyway', { code: String(e && e.code || 'error').slice(0, 24) });
        }
        tr.mark('preload');
        let startMs = a.startMs;
        if (startMs === undefined) {
            const p = settings.value('player.resume') ? library.progressOf(a.item) : undefined;
            startMs = p && !p.watched ? p.posMs : 0;
        }
        const req = t.client.streamRequest(t.hash, file.fileIndex, { fileName: file.path });
        // all player-ctl work ends by HANDOFF_MS after the work budget (Core's own request timeout)
        const handoffEnd = Math.max(Date.now(), deadline) + HANDOFF_MS;
        const left = () => handoffEnd - Date.now();
        tr.stage = 'ctl';
        let c;
        try { c = await connectCtlNow(Math.min(CTL_CONNECT_MS, Math.max(1, left()))); } catch (e) {
            // the shared connect may be the warm-up's (1.5 s): one fresh attempt with our own timeout
            if (left() < 1000) throw e;
            tr.retried = true;
            c = await connectCtlNow(Math.min(CTL_CONNECT_MS, left()));
        }
        tr.mark('ctl');
        let session = newSessionToken();
        // Credentials come from the same entry the stream URL was built from (t.entry). If the user has
        // since changed or switched the primary TorrServer, refuse instead of pairing old URL + new auth.
        const entry = t.entry;
        const now = settings.primaryTorrServer();
        if (!now || now.entryId !== entry.entryId || now.url !== entry.url || (now.user || '') !== (entry.user || '') || (now.password || '') !== (entry.password || '')) throw ipcError('bad_state', 'torrserver settings changed');
        const so = { session: session, url: req.url, title: clipUtf8(text(a.title || rec.media.title, 4096), TITLE_BYTES) || 'CINEDRIVE', ttlMs: SESSION_TTL_MS };
        if (entry.user || entry.password) so.auth = { user: entry.user || '', password: entry.password || '' };
        if (carTag && tagCap) {
            // at most CAR_TAG_WAIT_MS more here; a player without the cap (older) gets no tag
            const b64 = await Promise.race([carTag, new Promise(r => { const t = setTimeout(() => r(null), Math.max(0, Math.min(CAR_TAG_WAIT_MS, left() - 2000))); if (t.unref) t.unref(); })]);
            if (b64) so.audioTag = b64;
            log.info('car media tag ' + (b64 ? 'on' : 'none'));        // never the title
        }
        ctx.event('playback.progress', { sourceId: a.sourceId, stage: 'opening' });
        tr.stage = 'open';
        let proxied = null;
        if (relay && relay.needsProxy(req.url)) {
            tr.relay = true;                    // a flag only: the relay URL and its token are secrets
            // ADR-0034: «TLS 1.2 для TorrServer» pins the relay's upstream connections to TLS 1.2
            const tls12 = settings.value('torrserver.tls12') === true;
            if (tls12) tr.tls12 = true;
            try { proxied = await relay.register({ url: req.url, headers: req.headers, name: file.path, tls12: tls12 }); } catch (e) {
                log.warn('stream relay not available', { code: safeCode(e && e.code) || 'error' });
                throw ipcError('upstream', 'relay');
            }
            so.url = proxied.url;               // loopback http URL
            delete so.auth;                     // the relay sends Authorization; the player gets no credentials
        }
        const stale = e => !!e && (e.code === 'ECLOSED' || e.code === 'ETIMEDOUT');
        const openOnce = cc => cc.openSession(so, { timeoutMs: Math.max(1, Math.min(ctlCallMs, left())) });
        try {
            try { await openOnce(c); } catch (e) {
                if (!stale(e) || ctx.signal.aborted || left() < 1500) throw e;
                // stale connection or a lost reply: drop it, reconnect once, retry once with a new
                // token (the first one, if the player registered it, is revoked best-effort / expires)
                const old = session;
                dropCtl(c);
                tr.retried = true;
                log.info('player-ctl ' + String(e.code) + ' on session.open, reconnecting once');
                const c2 = await connectCtlNow(Math.min(CTL_CONNECT_MS, Math.max(1, left())));
                if (typeof c2.revoke === 'function') Promise.resolve().then(() => c2.revoke(old, { timeoutMs: ctlCallMs })).then(() => {}, () => {});
                session = newSessionToken();
                so.session = session;
                await openOnce(c2);
            }
        } catch (e) {
            if (proxied) relay.revoke(proxied.token);
            if (e && e.ipcCode) throw e;
            if (stale(e)) { ctlState = 'down'; dropCtl(null); throw ipcError('player_down', String(e.code)); }
            lastPlayerError = { code: safeCode(e && e.code) || 'error', op: 'session.open', at: Date.now() };
            throw ipcError('upstream', 'player ' + String(e && e.code || 'error').slice(0, 32));
        }
        rotateRelay(proxied ? proxied.token : null);
        tr.mark('open');
        tr.stage = 'done';
        lastPrepared.set(itemKey(a.item), { result: rec.result, recorded: rec.resumed === true });
        while (lastPrepared.size > 50) lastPrepared.delete(lastPrepared.keys().next().value);
        log.info('playback session opened', { sourceId: a.sourceId, fileIndex: file.fileIndex });          // never the URL or the token
        const out = { status: 'ready', session: session, expiresInMs: SESSION_TTL_MS, startMs: startMs, file: publicFile(file), release: { infohash: t.hash, title: text(rec.media.title, 512) || 'CINEDRIVE' } };
        if (rec.resumed ? a.release.keyed : needsKeyedConsent(rec.result)) out.release.keyed = true;
        if (proxied) out.relayRun = runId;
        return out;
    }

    /** Closes the current ctl connection (or `which` if it is the current one) so the next call reconnects. */
    function dropCtl(which) {
        const cur = ctl;
        if (which && cur !== which) { try { which.close(); } catch (e) { /* ignore */ } return; }
        ctl = null;
        if (cur) { try { cur.close(); } catch (e) { /* ignore */ } }
    }

    /**
     * mp4/m4v/mov: ranged GET of the last TAIL_BYTES of the stream URL, in the background, so the
     * moov piece is downloaded before the player (ffprobe) asks for it. Bounded by tailMs, cancelled
     * with the request, never fails the prepare. The URL and the Authorization header are not logged.
     * @returns {{result: string, ms: number}|null} `result` is 'pending' until it settles.
     */
    function prefetchTail(t, file, parent) {
        if (!TAIL_EXT.test(String(file.path || '')) || !(file.size > 0) || !http || typeof http.request !== 'function') return null;
        const out = { result: 'pending', ms: 0 };
        let req;
        try { req = t.client.streamRequest(t.hash, file.fileIndex, { fileName: file.path }); } catch (e) { out.result = 'failed'; return out; }
        const src = childSource(parent);
        tails.add(src);
        const started = Date.now();
        const timer = setTimeout(() => src.cancel('deadline'), tailMs);
        const from = Math.max(0, file.size - TAIL_BYTES);
        const headers = Object.assign({ 'User-Agent': 'CINEDRIVE', Accept: '*/*' }, req.headers || {}, { Range: 'bytes=' + from + '-' + (file.size - 1) });
        out.promise = Promise.resolve()
            // http's own timeout stays past our deadline timer: a tail that is merely slow ends as
            // ECANCELED ('deadline'), never ETIMEDOUT, which serviceHttp would count as TorrServer down
            .then(() => http.request({ method: 'GET', url: req.url, headers: headers, timeoutMs: tailMs + 5000, maxBytes: TAIL_BYTES + 65536, signal: src.signal, followRedirects: false }))
            .then(res => (res && (res.status === 206 || res.status === 200) ? 'ok' : 'failed'),
                () => (src.signal.aborted ? (src.signal.reason === 'deadline' ? 'deadline' : 'canceled') : 'failed'))
            .then(result => {
                clearTimeout(timer);
                src.dispose();
                tails.delete(src);
                out.result = result;
                out.ms = Date.now() - started;
                log.debug('mp4 tail prefetch', { result: result, ms: out.ms });
                return out;
            });
        return out;
    }

    return {
        open: () => ownership.open(),
        close: () => {
            ownership.close();
            tails.forEach(s => s.cancel('closed'));
            tails.clear();
            endAllRelays();
            if (ctl) { try { ctl.close(); } catch (e) { /* ignore */ } } ctl = null;
        },
        files: files, prepare: prepare, runId: runId,
        onProgressSaved: (item, posMs, durable) => {
            const lp = lastPrepared.get(itemKey(item));
            if (!lp || lp.recorded || posMs < PLAYED_MS || !history) return;
            // a periodic save while the film plays: no fsync on Core's loop (ADR-0034)
            lp.recorded = history.record(lp.result, { durable: durable !== false }) !== false;
        },
        caps: () => caps,
        ctlState: () => (ctl && !ctl.closed ? 'connected' : ctlState),
        /** error reports (ADR-0028): ctl state, the player's hello version (once connected), caps */
        info: () => ({ ctl: ctl && !ctl.closed ? 'connected' : ctlState, version: playerVersion, hevc: !!caps.hevc }),
        /** diag.status.player (API 1.2): no URLs, tokens or credentials anywhere in it */
        diag: () => {
            const o = { ctl: ctl && !ctl.closed ? 'connected' : ctlState };
            if (playerVersion) o.version = playerVersion;
            if (playerHw) o.hw = Object.assign({}, playerHw);
            if (lastPrepare) o.lastPrepare = JSON.parse(JSON.stringify(lastPrepare));
            if (lastPlayerError) o.lastPlayerError = Object.assign({}, lastPlayerError);
            return o;
        },
        /** best-effort connect (learns the player caps; asks again on a kept connection); never throws */
        warmup: () => {
            const kept = ctl && !ctl.closed ? ctl : null;
            connectCtlNow(1500).then(c => (c === kept ? refreshCaps(c) : undefined)).then(() => {}, () => {});
        },
        probe: async (entry, signal) => {
            const c = createTorrServerClient({ id: entry.entryId, baseUrl: entry.url, user: entry.user || '', password: entry.password || '' }, { http: http, ownership: own, log: (lvl, msg, f) => { const fn = log[lvl] || log.debug; fn.call(log, msg, f); } });
            const started = Date.now();
            const r = await c.probe({ signal: signal });
            return { latencyMs: Date.now() - started, version: r.version || undefined };
        },
        suggest: suggest
    };
}

/** The player's hello `hw` / `codecs` (native/player main.c caps_json) as diag fields, or null. */
function hwOf(hello) {
    if (!hello || !hello.hw || typeof hello.hw !== 'object') return null;
    const o = { ok: hello.hw.ok === true };
    const t = (v, n) => (typeof v === 'string' && v ? v.replace(/[^\x20-\x7e]+/g, ' ').slice(0, n) : undefined);
    if (t(hello.hw.reason, 64)) o.reason = t(hello.hw.reason, 64);
    if (t(hello.hw.api, 16)) o.api = t(hello.hw.api, 16);
    if (Number.isInteger(hello.hw.openTimeouts) && hello.hw.openTimeouts >= 0) o.openTimeouts = Math.min(1000000, hello.hw.openTimeouts);
    if (hello.codecs && typeof hello.codecs === 'object') {
        if (t(hello.codecs.h264, 16)) o.h264 = t(hello.codecs.h264, 16);
        if (t(hello.codecs.hevc, 16)) o.hevc = t(hello.codecs.hevc, 16);
    }
    return o;
}

/**
 * Torrent ownership over the `torrents` collection (ADR-0016): records {by: 'cinedrive'} (ours) or
 * {by: 'foreign'} (on the server before we added it: the data marker alone never makes such a torrent
 * ours, see torrserver_client add()). Foreign records are capped at `foreignMax` (oldest written
 * dropped first), so they can neither grow without bound nor push our own records out of the
 * collection's LRU budget.
 * @param {Collection} coll @param {Object} log @param {{foreignMax?: number}} [o]
 */
function createOwnership(coll, log, o) {
    const foreignMax = o && o.foreignMax > 0 ? o.foreignMax : FOREIGN_MAX;
    const byOf = h => { const v = coll.get(h); return v && v.by; };
    function trimForeign() {
        const foreign = coll.list({ order: 'oldest' }).filter(r => r.v && r.v.by === 'foreign');
        for (let i = 0; i < foreign.length - foreignMax; i++) coll.del(foreign[i].k);
    }
    return {
        has: h => byOf(h) === 'cinedrive',
        add: h => { try { coll.put(h, { by: 'cinedrive' }); } catch (e) { log.warn('torrent ownership not persisted', { code: String(e.code || '').slice(0, 20) }); } },
        delete: h => { try { if (byOf(h) === 'cinedrive') coll.del(h); } catch (e) { /* read-only */ } },
        list: () => coll.list().filter(r => r.v && r.v.by === 'cinedrive').map(r => r.k),
        isForeign: h => byOf(h) === 'foreign',
        addForeign: h => {
            try { if (!byOf(h)) { coll.put(h, { by: 'foreign' }); trimForeign(); } } catch (e) {
                log.warn('foreign torrent not persisted', { code: String(e.code || '').slice(0, 20) });
            }
        }
    };
}
const FOREIGN_MAX = 300;            // of the collection's 1000; ours keep the rest

module.exports = { createPlayback: createPlayback, createOwnership: createOwnership };
