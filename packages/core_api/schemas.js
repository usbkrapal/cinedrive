// SPDX-License-Identifier: MIT
'use strict';
// UI <-> Core contract on core.sock (docs/CORE_API.md; envelope ADR-0012 §2; ARCHITECTURE §4.3).
// One table for every request (args + reply), every event, the error codes and the limits.
// Used by Core (validate requests: METHODS[name].args are ipc_server `schema` tables), by the UI
// client (core_client.js validates replies and events before screens see them) and by tests.
//
//   const api = require('../core_api/schemas');
//   api.validateArgs('catalog.row', {rowId: 'popular_movie', page: 1}) -> {ok, value} | {ok:false, field, reason}
//   api.validateReply('catalog.row', data, {strict: true})              (strict: unknown fields refused)
//   api.validateEvent('sources.partial', msg)
//   api.fitsLine(obj) -> bool   (encoded line ≤ LIMITS.maxLineBytes)
//
// Envelope (unchanged from ADR-0012): request {id, cmd, ...args}; reply {ev:"reply", id, ok,
// data | err, detail?}; event {ev, seq, ...}. Argument names never use id/cmd/ev/seq.

const { validate, checkValue } = require('../ipc/ipc_schema');
const T = require('./core_api_types');
const S = require('./core_api_settings');

const PROTO = 1;                    // major: a mismatch closes the connection (error "proto")
const API_VERSION = '1.1.0';        // semver of this table; minor = additive (new methods/fields)
// 1.1: settings.test status `dns` + cause/clockSuspect, error code `dns`, net.state cached/reason/
// cause/clockSuspect, diag.status net details + runtime, diag.net (docs/CORE_API.md §2.1, §9)
const CAPS = ['settings', 'catalog', 'image', 'sources', 'playback', 'library', 'diag', 'cancel', 'api/1.0', 'api/1.1'];

const LIMITS = {
    maxLineBytes: 65536,            // ARCHITECTURE §4.1: a longer line closes the connection
    replyBudgetBytes: 60000,        // Core keeps every reply/event under this (headroom for envelope)
    pageItems: 20,                  // catalog pages (TMDB page size)
    seasonEpisodesPerReply: 40,     // catalog.season pages through episodes (offset/limit)
    sourcesPerEvent: 25,            // sources.partial chunks
    sourcesPerSearch: 500,          // Core stops merging after this many results
    query: 256,                     // ARCHITECTURE §4.2
    title: 512,
    url: 2048,
    inflightPerConnection: 32,      // ipc_server maxInflight
    eventQueue: 256,                // ipc_server maxQueue
    imageMaxSide: 1024,             // renderer picture limit (MGU_COMPATIBILITY)
    sessionTtlMs: 60000             // playback session token: 60 s, one open (ARCHITECTURE §5.3)
};

/** Reply error codes. Envelope codes come from ipc_server; domain codes from Core handlers. */
const ERRORS = {
    // envelope / server (ADR-0012)
    unknown_cmd: 'no such method',
    bad_args: 'argument failed validation; detail = "field: reason"',
    bad_state: 'not valid now (e.g. hello twice, vimArmed without consent)',
    busy: 'too many requests in flight on this connection',
    timeout: 'Core gave up (per-method timeout)',
    too_large: 'reply would exceed the line limit',
    internal: 'bug or unexpected failure (logged in Core without arguments)',
    read_only: 'storage or settings are read-only (disk error); detail names it',
    // domain
    canceled: 'canceled by `cancel {target}` or connection close',
    not_configured: 'needed setting missing; detail = tmdb | parsers | torrserver',
    auth: 'remote rejected the credentials (401/403); detail = tmdb | parser:<entryId> | torrserver:<entryId>',
    unreachable: 'connection failure (refused, reset, no route); detail = which service, never a URL',
    tls: 'certificate check or TLS handshake failed; detail = which service',
    dns: 'the host name could not be resolved (1.1; on the car: no uplink lease or its DNS not answering); detail = which service',
    rate_limited: 'remote asked to slow down beyond our retry window (Retry-After > max)',
    upstream: 'remote answered with something we cannot use',
    not_found: 'unknown TMDB id / sourceId / searchId / image path',
    expired: 'searchId or sourceId no longer held by Core (re-run sources.find)',
    no_video: 'torrent has no playable video file',
    player_down: 'player-ctl.sock not reachable; playback impossible',
    consent_required: 'action needs a recorded consent (keyed torrent link, ADR-0016)'
};

const opt = T.opt, obj = T.obj, arr = T.arr;
const EMPTY = {};

const IMAGE_SIZES = ['w92', 'w154', 'w185', 'w300', 'w342', 'w500', 'w780', 'w1280', 'original'];
const NET_STATE = { type: 'enum', values: ['unknown', 'ok', 'offline', 'degraded'] };
const TEST_STATUS = { type: 'enum', values: ['ok', 'auth', 'unreachable', 'timeout', 'tls', 'dns', 'rate_limited', 'bad_response', 'not_configured', 'not_found'] };
const CAUSE = { type: 'string', max: 40, pattern: /^[A-Z0-9_]{1,40}$/ };     // ENOTFOUND, CERT_NOT_YET_VALID, ... never a URL
const NET_REASON = { type: 'enum', values: ['dns', 'tls', 'unreachable', 'timeout', 'rate_limited', 'upstream'] };
const SERVICE_ERROR = obj({ kind: NET_REASON, cause: opt(CAUSE), at: T.EPOCH_MS, okAt: opt(T.EPOCH_MS) });

const LIBRARY_ENTRY = obj({
    key: { type: 'string', max: 64 },
    item: T.ITEM,
    title: T.text(512),
    posterPath: opt(T.IMAGE_PATH),
    year: opt(T.YEAR),
    addedAt: opt(T.EPOCH_MS)
});
const HISTORY_ENTRY = obj({
    key: { type: 'string', max: 64 },
    item: T.ITEM,                  // title-level item (no season/episode)
    last: T.ITEM,                  // the last movie/episode played
    title: T.text(512),
    posterPath: opt(T.IMAGE_PATH),
    year: opt(T.YEAR),
    posMs: T.MS,
    durationMs: T.MS,
    watched: { type: 'bool' },
    watchedAt: T.EPOCH_MS
});

/**
 * Method table. args: ipc_schema field table; reply: spec of `data`; timeoutMs: Core's per-request
 * limit (client waits a bit longer); events: events this method may cause for the caller.
 */
const METHODS = {
    // --- settings (docs/CORE_API.md §4)
    'settings.get': {
        summary: 'all settings, public view (secrets as {set} / <field>Set)',
        args: EMPTY,
        reply: obj({ values: S.VALUES_SPEC, schemaVersion: { type: 'int', min: 1, max: 1000 } })
    },
    'settings.set': {
        summary: 'change some keys, all-or-nothing; returns the new public view; emits settings.changed',
        args: { values: S.SET_SPEC },
        reply: obj({ values: S.VALUES_SPEC, changed: arr({ type: 'string', max: 64 }, 64) }),
        events: ['settings.changed']
    },
    'settings.schema': {
        summary: 'JSON description of every key (type, enum values, limits, secret, group)',
        args: EMPTY,
        // keys[] items carry the spec fields of core_api_settings.describe() (values, min, max, pattern,
        // fields, of, secret, group...): only key/type are checked, the rest is open (loose).
        reply: obj({ schemaVersion: { type: 'int', min: 1, max: 1000 }, consentVersion: { type: 'int', min: 1, max: 1000 }, keys: arr({ type: 'object', loose: true, fields: { key: { type: 'string', max: 64 }, type: { type: 'string', max: 16 } } }, 64) })
    },
    'settings.test': {
        summary: 'probe a SAVED service: tmdb (no entryId), parser or torrserver by entryId',
        args: { kind: { type: 'enum', values: ['tmdb', 'parser', 'torrserver'] }, entryId: opt(T.ENTRY_ID) },
        reply: obj({
            kind: { type: 'enum', values: ['tmdb', 'parser', 'torrserver'] },
            entryId: opt(T.ENTRY_ID),
            status: TEST_STATUS,
            latencyMs: opt({ type: 'int', min: 0, max: 600000 }),
            version: opt(T.text(64)),          // e.g. TorrServer version string, parser flavour
            detail: opt(T.text(200)),          // never a URL, key or body; the cause code when nothing more specific
            cause: opt(CAUSE),                 // 1.1: low-level code of a failure (ENOTFOUND, EAI_AGAIN, CERT_HAS_EXPIRED, ...)
            clockSuspect: opt({ type: 'bool' }) // 1.1: a certificate date error while the clock is behind this build
        }),
        timeoutMs: 20000
    },

    // --- catalog (§5)
    'catalog.home': {
        summary: 'row descriptors for Home (TMDB rows + library rows); fetch items with catalog.row',
        args: EMPTY,
        reply: obj({ rows: arr(T.ROW, 24) })
    },
    'catalog.row': {
        summary: 'one page of a row (20 cards)',
        args: { rowId: T.ROW_ID, page: Object.assign({ default: 1 }, T.PAGE) },
        reply: T.PAGE_REPLY,
        timeoutMs: 15000
    },
    'catalog.search': {
        summary: 'search movies, tv and persons (multi) or one kind',
        args: { query: { type: 'string', min: 1, max: 256 }, page: Object.assign({ default: 1 }, T.PAGE), kind: { type: 'enum', values: ['multi', 'movie', 'tv', 'person'], default: 'multi' } },
        reply: T.PAGE_REPLY,
        timeoutMs: 15000
    },
    'catalog.details': {
        summary: 'full card for a movie or show incl. cast, seasons, recommendations, library state',
        args: { tmdbType: T.MEDIA_TYPE, tmdbId: T.TMDB_ID },
        reply: T.DETAILS,
        timeoutMs: 15000
    },
    'catalog.season': {
        summary: 'episodes of one season, paged by offset/limit (≤ 40) with library progress',
        args: { tmdbId: T.TMDB_ID, season: T.SEASON, offset: { type: 'int', min: 0, max: 100000, default: 0 }, limit: { type: 'int', min: 1, max: 40, default: 40 } },
        reply: obj({
            tmdbId: T.TMDB_ID, season: T.SEASON, name: T.text(256), overview: opt(T.longText(1000)),
            airDate: opt(T.DATE), posterPath: opt(T.IMAGE_PATH),
            totalEpisodes: { type: 'int', min: 0, max: 100000 }, offset: { type: 'int', min: 0, max: 100000 },
            episodes: arr(T.EPISODE_ENTRY, 40)
        }),
        timeoutMs: 15000
    },
    'catalog.person': {
        summary: 'person card with combined credits (≤ 60 cards)',
        args: { personId: T.TMDB_ID },
        reply: obj({
            personId: T.TMDB_ID, name: T.text(256), biography: opt(T.longText(2000)), birthday: opt(T.DATE),
            deathday: opt(T.DATE), placeOfBirth: opt(T.text(256)), profilePath: opt(T.IMAGE_PATH),
            knownFor: opt(T.text(128)), credits: arr(T.CARD, 60)
        }),
        timeoutMs: 15000
    },
    'catalog.genres': {
        summary: 'genre list for movie or tv (localized)',
        args: { tmdbType: T.MEDIA_TYPE },
        reply: obj({ tmdbType: T.MEDIA_TYPE, genres: arr(T.GENRE, 64) })
    },
    'catalog.discover': {
        summary: 'filtered list (genres, year, rating, sort) – TMDB discover',
        args: {
            tmdbType: T.MEDIA_TYPE, page: Object.assign({ default: 1 }, T.PAGE),
            genreIds: opt(arr({ type: 'int', min: 1, max: 2147483647 }, 8)),
            year: opt(T.YEAR), minRating: opt(T.RATING),
            sortBy: { type: 'enum', values: ['popularity', 'rating', 'release', 'votes'], default: 'popularity' },
            originalLanguage: opt({ type: 'string', max: 8, pattern: /^[a-z]{2,3}$/ })
        },
        reply: T.PAGE_REPLY,
        timeoutMs: 15000
    },

    // --- images (§5.4)
    'image.get': {
        summary: 'fetch+decode a TMDB image into a premultiplied RGBA file under the img dir',
        args: {
            path: T.IMAGE_PATH,
            size: { type: 'enum', values: IMAGE_SIZES },
            w: opt({ type: 'int', min: 1, max: 1024 }), h: opt({ type: 'int', min: 1, max: 1024 }),
            fit: { type: 'enum', values: ['cover', 'contain', 'none'], default: 'cover' }
        },
        reply: obj({
            key: { type: 'string', max: 64, pattern: /^[A-Za-z0-9_-]{1,64}$/ },
            file: { type: 'string', max: 1024, pattern: /^\/.*\.rgba$/ },     // absolute path
            w: { type: 'int', min: 1, max: 1024 }, h: { type: 'int', min: 1, max: 1024 },
            stride: { type: 'int', min: 4, max: 4096 },                        // = w * 4
            bytes: { type: 'int', min: 4, max: 4194304 },                      // = stride * h
            format: { type: 'enum', values: ['rgba8888'] },
            premultiplied: { type: 'bool' }
        }),
        timeoutMs: 20000
    },

    // --- sources (§6)
    'sources.find': {
        summary: 'start a search; reply at once with searchId (= this request id); results stream as events',
        args: { tmdbType: T.MEDIA_TYPE, tmdbId: T.TMDB_ID, season: opt(T.SEASON), episode: opt(T.EPISODE) },
        reply: obj({ searchId: T.REQ_ID, providers: arr(T.PROVIDER_STATUS, 8), title: T.text(512), year: opt(T.YEAR) }),
        events: ['sources.partial', 'sources.done'],
        timeoutMs: 15000
    },

    // --- playback (§7)
    'playback.files': {
        summary: 'add the source to TorrServer (if needed) and list its files',
        args: { sourceId: T.SOURCE_ID, consentKeyedLink: { type: 'bool', default: false } },
        reply: obj({ sourceId: T.SOURCE_ID, files: arr(T.FILE, 500), suggested: opt({ type: 'int', min: 1, max: 100000 }) }),
        events: ['playback.progress'],
        timeoutMs: 100000
    },
    'playback.prepare': {
        summary: 'pick the file, open a player session over player-ctl; UI then sends open {session} on player.sock',
        args: {
            sourceId: T.SOURCE_ID,
            fileIndex: opt({ type: 'int', min: 1, max: 100000 }),
            item: T.ITEM,                                 // what is being played (progress/history key)
            title: opt(T.text(512)),                      // for the player's display/logs (no URL)
            startMs: opt(T.MS),                           // absent = Core's stored progress if player.resume
            consentKeyedLink: { type: 'bool', default: false }
        },
        reply: obj({
            status: { type: 'enum', values: ['ready', 'choose_file'] },
            session: opt(T.SESSION),                      // status ready
            expiresInMs: opt({ type: 'int', min: 0, max: 600000 }),
            startMs: opt(T.MS),
            file: opt(T.FILE),
            files: opt(arr(T.FILE, 500))                  // status choose_file
        }),
        events: ['playback.progress'],
        timeoutMs: 100000
    },

    // --- library (§8)
    'library.bookmark.add': {
        summary: 'bookmark a title (ids, title, poster path, year only)',
        args: { item: T.ITEM, title: { type: 'string', min: 1, max: 512 }, posterPath: opt(T.IMAGE_PATH), year: opt(T.YEAR) },
        reply: obj({ key: { type: 'string', max: 64 }, count: { type: 'int', min: 0, max: 100000 }, evicted: { type: 'int', min: 0, max: 100000 } }),
        events: ['library.changed']
    },
    'library.bookmark.remove': {
        summary: 'remove a bookmark',
        args: { item: T.ITEM },
        reply: obj({ removed: { type: 'bool' } }),
        events: ['library.changed']
    },
    'library.bookmark.list': {
        summary: 'bookmarks, newest first',
        args: { limit: { type: 'int', min: 1, max: 100, default: 50 }, offset: { type: 'int', min: 0, max: 100000, default: 0 } },
        reply: obj({ items: arr(LIBRARY_ENTRY, 100), total: { type: 'int', min: 0, max: 100000 } })
    },
    'library.progress.save': {
        summary: 'store position of a movie/episode (UI: every 10 s and on pause/stop); updates history',
        args: { item: T.ITEM, posMs: T.MS, durationMs: T.MS, title: opt(T.text(512)), posterPath: opt(T.IMAGE_PATH), year: opt(T.YEAR) },
        reply: obj({ key: { type: 'string', max: 64 }, watched: { type: 'bool' } }),
        events: ['library.changed']
    },
    'library.progress.get': {
        summary: 'stored position of a movie/episode',
        args: { item: T.ITEM },
        reply: obj({ key: { type: 'string', max: 64 }, found: { type: 'bool' }, posMs: opt(T.MS), durationMs: opt(T.MS), watched: opt({ type: 'bool' }), updatedAt: opt(T.EPOCH_MS) })
    },
    'library.history.list': {
        summary: 'titles played, newest first (one entry per title)',
        args: { limit: { type: 'int', min: 1, max: 100, default: 50 }, offset: { type: 'int', min: 0, max: 100000, default: 0 } },
        reply: obj({ items: arr(HISTORY_ENTRY, 100), total: { type: 'int', min: 0, max: 100000 } })
    },
    'library.history.remove': {
        summary: 'forget one title in history (its progress records stay)',
        args: { item: T.ITEM },
        reply: obj({ removed: { type: 'bool' } }),
        events: ['library.changed']
    },
    'library.continue.list': {
        summary: 'history entries not finished (posMs ≥ 30 s and not watched), newest first',
        args: { limit: { type: 'int', min: 1, max: 40, default: 20 } },
        reply: obj({ items: arr(HISTORY_ENTRY, 40) })
    },

    // --- misc
    'diag.status': {
        summary: 'health for the diagnostics screen (no secrets, no URLs)',
        args: EMPTY,
        reply: obj({
            ok: { type: 'bool' }, version: T.text(64), proto: { type: 'int', min: 1, max: 1000 }, api: T.text(16),
            uptimeS: { type: 'int', min: 0, max: 4294967295 }, platform: { type: 'enum', values: ['mgu', 'emu', 'fake'] },
            net: obj({
                state: NET_STATE, tmdb: NET_STATE,
                // 1.1 (all optional for older/fake Cores)
                cached: opt({ type: 'bool' }), reason: opt(NET_REASON), cause: opt(CAUSE), clockSuspect: opt({ type: 'bool' }),
                lease: opt({ type: 'bool' }), dnsServers: opt({ type: 'int', min: 0, max: 8 }),
                dnsSource: opt({ type: 'enum', values: ['lease', 'system'] }), leaseUpdated: opt(T.text(40)),
                dnsError: opt(obj({ cause: CAUSE, at: T.EPOCH_MS })),
                errors: opt(obj({ tmdb: opt(SERVICE_ERROR), images: opt(SERVICE_ERROR), parser: opt(SERVICE_ERROR), torrserver: opt(SERVICE_ERROR) })),
                clock: opt(T.text(40)), clockBehind: opt({ type: 'bool' }), buildFloor: opt(T.text(10))
            }),
            runtime: opt(obj({ node: T.text(32), openssl: T.text(32) })),
            settings: obj({ loaded: { type: 'bool' }, error: opt(T.text(64)), tmdbKey: { type: 'bool' }, tmdbKeySource: opt({ type: 'enum', values: ['builtin', 'user', 'none'] }), tmdbKeyError: opt({ type: 'enum', values: ['invalid', 'unreadable'] }), parsers: { type: 'int', min: 0, max: 8 }, torrservers: { type: 'int', min: 0, max: 4 } }),
            storage: obj({ readOnly: { type: 'bool' }, bookmarks: { type: 'int', min: 0, max: 100000 }, history: { type: 'int', min: 0, max: 100000 }, progress: { type: 'int', min: 0, max: 100000 } }),
            cache: obj({ imageBytes: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }, jsonBytes: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }, maxBytes: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER } }),
            player: obj({ ctl: { type: 'enum', values: ['connected', 'down', 'unknown'] } })
        })
    },
    'diag.net': {
        summary: '1.1: resolve the TMDB API host like every request (uplink lease or system) and make one HTTPS request without a key',
        args: { target: { type: 'enum', values: ['tmdb'], default: 'tmdb' } },
        reply: obj({
            target: { type: 'enum', values: ['tmdb'] },
            dns: obj({ ok: { type: 'bool' }, ms: { type: 'int', min: 0, max: 600000 }, source: { type: 'enum', values: ['lease', 'system', 'literal'] },
                addresses: { type: 'int', min: 0, max: 64 }, cause: opt(CAUSE) }),
            https: obj({ ok: { type: 'bool' }, ms: { type: 'int', min: 0, max: 600000 }, status: opt({ type: 'int', min: 100, max: 599 }),
                cause: opt(CAUSE), tls: opt({ type: 'bool' }) }),
            clockSuspect: opt({ type: 'bool' })
        }),
        timeoutMs: 20000
    },
    'cache.clear': {
        summary: 'delete cached TMDB JSON and/or decoded images (FEATURE_PARITY §2 "Clear TMDB cache")',
        args: { what: { type: 'enum', values: ['tmdb', 'images', 'all'], default: 'all' } },
        reply: obj({ freedBytes: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER } })
    },
    'cancel': {
        summary: 'cancel an in-flight request or a running sources.find by its request id',
        args: { target: T.REQ_ID },
        reply: obj({ canceled: { type: 'bool' } })        // false: unknown or already finished
    }
};

/** Old names (ADR-0012) Core may keep accepting; the UI uses only the canonical names. */
const ALIASES = { 'progress.save': 'library.progress.save', 'progress.get': 'library.progress.get', health: 'diag.status' };

const EVENTS = {
    'settings.changed': obj({ keys: arr({ type: 'string', max: 64 }, 64), values: S.VALUES_SPEC }),
    // 1.1: cached = a TMDB answer was served from the cache since `since`; reason/cause/clockSuspect
    // only while offline/degraded
    'net.state': obj({ state: NET_STATE, tmdb: NET_STATE, since: T.EPOCH_MS, cached: opt({ type: 'bool' }), reason: opt(NET_REASON), cause: opt(CAUSE), clockSuspect: opt({ type: 'bool' }) }),
    'sources.partial': obj({
        searchId: T.REQ_ID,
        providerId: T.PROVIDER_ID,
        results: arr(T.SOURCE, 25),            // new or updated (same sourceId replaces), merged across providers
        provider: T.PROVIDER_STATUS            // that provider's status so far
    }),
    'sources.done': obj({
        searchId: T.REQ_ID,
        canceled: { type: 'bool' },
        total: { type: 'int', min: 0, max: 100000 },
        providers: arr(T.PROVIDER_STATUS, 8)
    }),
    'playback.progress': obj({
        sourceId: T.SOURCE_ID,
        stage: { type: 'enum', values: ['adding', 'metadata', 'preloading', 'opening'] },
        percent: opt({ type: 'int', min: 0, max: 100 }),
        peers: opt({ type: 'int', min: 0, max: 100000 }),
        speedBps: opt({ type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER })
    }),
    'library.changed': obj({ what: { type: 'enum', values: ['bookmarks', 'history', 'progress'] }, key: opt({ type: 'string', max: 64 }) })
};

const ENVELOPE_EVENTS = ['hello', 'reply', 'error'];

/* ---------------- validators ---------------- */

/** Deep copy of a spec with every object marked strict (tests: catch drift between Core and contract). */
function strictify(spec) {
    if (!spec || typeof spec !== 'object' || spec.loose) return spec;
    const out = Object.assign({}, spec);
    if (spec.type === 'object') {
        out.strict = true;
        out.fields = {};
        Object.keys(spec.fields || {}).forEach(k => { out.fields[k] = strictify(spec.fields[k]); });
    } else if (spec.type === 'array') out.of = strictify(spec.of);
    return out;
}

function method(name) {
    if (!Object.prototype.hasOwnProperty.call(METHODS, name)) return null;
    return METHODS[name];
}

/** @returns {{ok:true, value:Object}|{ok:false, field:string, reason:string}} */
function validateArgs(name, args) {
    const m = method(name);
    if (!m) return { ok: false, field: 'cmd', reason: 'unknown method' };
    for (const k of ['id', 'cmd', 'ev', 'seq']) {
        if (args && Object.prototype.hasOwnProperty.call(args, k)) return { ok: false, field: k, reason: 'reserved envelope field' };
    }
    return validate(m.args, args || {});
}

function validateReply(name, data, opts) {
    const m = method(name);
    if (!m) return { ok: false, field: 'cmd', reason: 'unknown method' };
    const spec = opts && opts.strict ? strictify(m.reply) : m.reply;
    return checkValue(spec, data, 'data');
}

function validateEvent(name, msg, opts) {
    if (!Object.prototype.hasOwnProperty.call(EVENTS, name)) return { ok: false, field: 'ev', reason: 'unknown event' };
    const body = Object.assign({}, msg);
    delete body.ev; delete body.seq;
    const spec = opts && opts.strict ? strictify(EVENTS[name]) : EVENTS[name];
    return checkValue(spec, body, name);
}

/** @returns {boolean} the object encodes to one JSON line within LIMITS.maxLineBytes */
function fitsLine(o) {
    return Buffer.byteLength(JSON.stringify(o), 'utf8') + 1 <= LIMITS.maxLineBytes;
}

/** ipc_server command table skeleton: {name: {schema, timeoutMs}}; Core adds `handle`. */
function serverSchemas() {
    const out = {};
    Object.keys(METHODS).forEach(n => { out[n] = { schema: METHODS[n].args, timeoutMs: METHODS[n].timeoutMs }; });
    return out;
}

/** Client wait for a method: Core's limit + 2 s (ARCHITECTURE §4.1), default 10 s + 2 s. */
function clientTimeoutMs(name) {
    const m = method(name);
    return ((m && m.timeoutMs) || 10000) + 2000;
}

module.exports = {
    PROTO: PROTO, API_VERSION: API_VERSION, CAPS: CAPS, LIMITS: LIMITS, ERRORS: ERRORS,
    METHODS: METHODS, EVENTS: EVENTS, ALIASES: ALIASES, ENVELOPE_EVENTS: ENVELOPE_EVENTS,
    IMAGE_SIZES: IMAGE_SIZES, CONSENT_VERSION: S.CONSENT_VERSION, SETTINGS: S.SETTINGS,
    settings: S, types: T,
    validateArgs: validateArgs, validateReply: validateReply, validateEvent: validateEvent,
    strictify: strictify, fitsLine: fitsLine, serverSchemas: serverSchemas, clientTimeoutMs: clientTimeoutMs
};
