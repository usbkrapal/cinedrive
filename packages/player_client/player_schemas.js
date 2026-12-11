// SPDX-License-Identifier: MIT
'use strict';
// Player protocol tables (docs/PLAYER_CLIENT.md; docs/PLAYER.md §7; ADR-0017; ARCHITECTURE §4.4, §5.3).
// Two sockets:
//   player.sock      UI  -> player: hello, open {session}, play, pause, seek, stop, video, clock, audioCut, audioOut, carCard, ...
//   player-ctl.sock  Core -> player: hello, session.open {session, url, auth?}, session.revoke, status
// The URL and the TorrServer credentials travel only on player-ctl.sock; the UI never sees them.
// Spec format: packages/ipc/ipc_schema.js.

const { validate, checkValue } = require('../ipc/ipc_schema');

const PROTO = 1;
const SESSION = { type: 'string', max: 32, pattern: /^[0-9a-f]{32}$/ };
const MEDIA_MS = { type: 'int', min: 0, max: 864000000 };
const opt = s => Object.assign({}, s, { optional: true });
const obj = fields => ({ type: 'object', fields: fields });

// 0.1.7 film sound (docs/PLAYER_CLIENT.md §2.0, the frozen contract): one PCM stream from the player into SmartX
const PCM_ROUTES = ['media_sink', 'carlife'];
const AUDIO_OUT_STATES = ['opening', 'ready', 'playing', 'paused', 'failed', 'lost', 'ended', 'off', 'none'];
const AUDIO_ROUTES = ['mediaplayer', 'pcm'];
/**
 * The one table of PCM failure reasons (§2.0): what the bridge does and which string the screen shows.
 *   stop: failed for every route, stop trying; next: the next route; retry: the player retries by itself (recovering);
 *   lost: the device stalled (pause with a toast).
 */
const PCM_FAILURES = {
    alsa_load: { action: 'stop', key: 'soundNoLib' },
    alsa_symbols: { action: 'stop', key: 'soundNoLib' },
    env: { action: 'stop', key: 'soundNoLib' },
    smartx_lock: { action: 'next', key: 'soundNoAccess' },
    device_open: { action: 'next', key: 'soundNoDevice' },        // err -16: soundBusy (pcmFailure)
    params: { action: 'next', key: 'soundNoDevice' },
    open_timeout: { action: 'stop', key: 'soundStuck' },
    alsa_stuck: { action: 'stop', key: 'soundStuck' },
    alsa_write: { action: 'retry', key: 'soundRestoring' },
    stalled: { action: 'lost', key: null }
};
const EBUSY = -16;
/** {action, key} of a failure reason (+ err); an unknown reason is one route's fault: next, key null (soundError). */
function pcmFailure(reason, err) {
    const f = typeof reason === 'string' && Object.prototype.hasOwnProperty.call(PCM_FAILURES, reason) ? PCM_FAILURES[reason] : null;
    if (!f) return { action: 'next', key: null };
    if (reason === 'device_open' && err === EBUSY) return { action: 'next', key: 'soundBusy' };
    return { action: f.action, key: f.key };
}

const STATES = ['Idle', 'Resolving', 'Connecting', 'Buffering', 'Ready', 'Playing', 'Paused', 'Seeking', 'Reconnecting', 'Ended', 'Error', 'Suspended'];
const FLAGS = obj({ videoGated: { type: 'bool' }, reconnecting: { type: 'bool' }, degraded: { type: 'bool' } });

/** player.sock commands (UI side). `id` is optional on this socket; the client always sends one. */
const COMMANDS = {
    open: {
        session: SESSION,
        startMs: opt(MEDIA_MS),
        autoplay: opt({ type: 'bool' }),
        audioTrack: opt({ type: 'int', min: 0, max: 63 }),         // the n-th AUDIO stream (position in info.audio), not info.audio[].index
        audioLangs: opt({ type: 'array', max: 8, of: { type: 'string', min: 2, max: 16, pattern: /^[A-Za-z0-9_-]+$/ } }),    // 0.1.5 (caps audio_langs): wanted languages in order, without audioTrack; older players ignore it
        audioRoute: opt({ type: 'enum', values: AUDIO_ROUTES })    // missing: mediaplayer; the 0.1.7 UI always sends pcm
    },
    play: {}, pause: {}, stop: {}, suspend: {}, resume: {}, status: {}, quit: {},
    seek: { ms: opt(MEDIA_MS), deltaMs: opt({ type: 'int', min: -864000000, max: 864000000 }) },
    video: { on: { type: 'bool' } },
    clock: { elapsedMs: { type: 'int', min: 0, max: 864000000 }, monoMs: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }, fileId: opt({ type: 'int', min: 0, max: 4294967295 }) },
    offset: { ms: { type: 'int', min: -500, max: 500 } },
    // 0.1.4: a finished ADTS file from the film position + aheadMs to the newest sound read
    audioCut: { aheadMs: opt({ type: 'int', min: 0, max: 5000 }), minMs: opt({ type: 'int', min: 0, max: 60000 }),
        // cap audio_quiet, all three or none: the quiet switch (docs/PLAYER_CLIENT.md §2.3)
        quietFromMs: opt(MEDIA_MS), quietToMs: opt(MEDIA_MS), holeMs: opt({ type: 'int', min: 0, max: 60000 }) },
    rebuffer: {},
    // 0.1.7 (cap pcm_out): the PCM gate; route is required with on:true (validateCommand)
    audioOut: { on: { type: 'bool' }, route: opt({ type: 'enum', values: PCM_ROUTES }) },
    // 0.1.7 (cap car_card): the silent card file for the cluster's title and poster
    carCard: { fromMs: MEDIA_MS }
};

const INT = { type: 'int', min: -2147483648, max: 2147483647 };
const COUNT = { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER };
const MS = { type: 'number', min: -1e12, max: 1e12 };
// mode: the lock file's permission bits as the player prints them, an octal string ("0660"), never a number
const LOCK = obj({ state: opt({ type: 'string', max: 16 }), uid: opt(INT), gid: opt(INT), mode: opt({ type: 'string', max: 6, pattern: /^[0-7]{3,6}$/ }), detail: opt({ type: 'string', max: 32 }) });
/** status.pcm of a pcm session (§2.0); null outside one. Only these fields are read. */
const PCM_STATUS = obj({
    on: opt({ type: 'bool' }), route: opt({ type: 'enum', values: PCM_ROUTES }), device: opt({ type: 'string', max: 256 }),
    state: opt({ type: 'enum', values: AUDIO_OUT_STATES }), reason: opt({ type: 'string', max: 32 }), err: opt(INT),
    clock: opt({ type: 'enum', values: ['pcm', 'mono'] }), opens: opt(COUNT), writtenFrames: opt(COUNT), silenceFrames: opt(COUNT), lateFrames: opt(COUNT),
    delayMs: opt(MS), bufferMs: opt(MS), periodMs: opt(MS), ringMs: opt(MS), xruns: opt(COUNT), recoverFails: opt(COUNT),
    starves: opt(COUNT), starveMs: opt(MS), stalls: opt(COUNT), snaps: opt(COUNT), driftMs: opt(MS), lock: opt(LOCK)
});
/** hello.pcm (0.1.7): whether libasound loaded at start. */
const HELLO_PCM = obj({
    ok: { type: 'bool' }, reason: opt({ type: 'string', max: 32 }),
    routes: opt({ type: 'array', max: 8, of: { type: 'string', max: 32 } }), smartxGid: opt({ type: 'int', min: 0, max: 4294967295 })
});

/** Checked replies (the car's MediaPlayer is driven by these numbers). */
const REPLIES = {
    audioCut: obj({
        fileId: { type: 'int', min: 1, max: 4294967295 }, path: { type: 'string', max: 1024 },
        startMs: { type: 'int', min: -10000, max: 864000000 }, untilMs: { type: 'int', min: -10000, max: 864000000 },
        dueMonoMs: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }, posMs: { type: 'int', min: -10000, max: 864000000 },
        bytes: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }, final: { type: 'bool' },
        tagBytes: opt({ type: 'int', min: 0, max: 65536 }),         // 0.1.6: the ID3 tag in front of the sound (audioTag)
        capped: opt({ type: 'bool' }),                              // ended early at the player's cut size cap
        // cap audio_quiet, quiet switch found: playFile at switchDueMonoMs (film time switchMs = startMs - holeMs)
        switchMs: opt({ type: 'int', min: -10000, max: 864000000 }), switchDueMonoMs: opt({ type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }),
        quietDb: opt({ type: 'int', min: -120, max: 60 }),
        quietWhy: opt({ type: 'string', max: 16 })                  // ... asked but not found (range | decode | late | stale)
    }),
    audioOut: obj({ state: { type: 'enum', values: AUDIO_OUT_STATES }, writtenMs: opt(COUNT), xruns: opt(COUNT) }),
    carCard: obj({
        path: { type: 'string', min: 1, max: 1024 }, lenMs: { type: 'int', min: 1, max: 3600000 },
        bytes: { type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }, tagBytes: opt({ type: 'int', min: 0, max: 65536 }), capped: opt({ type: 'bool' })
    }),
    status: obj({ route: opt({ type: 'enum', values: AUDIO_ROUTES }), pcm: opt(PCM_STATUS) })
};

/** player-ctl.sock commands (Core side). */
const CTL_COMMANDS = {
    'session.open': {
        session: SESSION,
        url: { type: 'url', max: 2048 },                          // http/https, no userinfo
        auth: opt(obj({ user: { type: 'string', max: 128 }, password: { type: 'string', max: 256 } })),
        title: opt({ type: 'string', max: 512 }),
        ttlMs: opt({ type: 'int', min: 1000, max: 600000 }),      // default 60000 (ARCHITECTURE §5.3)
        // 0.1.6, experimental: base64 of an ID3v2.3 tag (≤ 40960 bytes) for the car's media display (cap audio_tag)
        audioTag: opt({ type: 'string', max: 54616, pattern: /^[A-Za-z0-9+/]+={0,2}$/ })
    },
    'session.revoke': { session: SESSION },
    status: {}
};

const EVENTS = {
    state: obj({ state: { type: 'enum', values: STATES }, from: opt({ type: 'enum', values: STATES }), reason: opt({ type: 'string', max: 64 }), flags: opt(FLAGS) }),
    flags: obj({ flags: FLAGS }),
    info: obj({
        durationMs: opt(MEDIA_MS),
        container: opt({ type: 'string', max: 32 }),
        video: opt(obj({ codec: { type: 'string', max: 32 }, profile: opt({ type: 'string', max: 64 }), w: { type: 'int', min: 0, max: 16384 }, h: { type: 'int', min: 0, max: 16384 }, fps: opt({ type: 'number', min: 0, max: 1000 }), decoder: opt({ type: 'string', max: 16 }), pixfmt: opt({ type: 'string', max: 32 }) })),
        audio: { type: 'array', max: 64, of: obj({ index: { type: 'int', min: 0, max: 63 }, codec: { type: 'string', max: 32 }, channels: opt({ type: 'int', min: 0, max: 64 }), default: opt({ type: 'bool' }), selected: opt({ type: 'bool' }), lang: opt({ type: 'string', max: 16 }), title: opt({ type: 'string', max: 256 }), playable: opt({ type: 'bool' }), transcode: opt({ type: 'bool' }) }) },   // title: since 0.1.5, at most 120 bytes; playable, transcode: since 0.1.6 (ADR-0033)
        subs: opt({ type: 'array', max: 64, of: { type: 'object', fields: {} } })
    }),
    video: obj({ w: { type: 'int', min: 16, max: 2048 }, h: { type: 'int', min: 16, max: 2048 }, path: { type: 'string', max: 256 }, matrix: { type: 'enum', values: ['bt709', 'bt601'] }, range: opt({ type: 'enum', values: ['full', 'limited'] }), fill: opt({ type: 'bool' }) }),
    // audioFile / audioAppend: players up to 0.1.3 only; still understood, the media audio bridge ignores them
    audioFile: obj({ fileId: { type: 'int', min: 0, max: 4294967295 }, path: { type: 'string', max: 1024 }, startMs: { type: 'int', min: -10000, max: 864000000 }, final: opt({ type: 'bool' }) }),
    audioAppend: obj({ fileId: { type: 'int', min: 0, max: 4294967295 }, untilMs: { type: 'int', min: -10000, max: 864000000 }, closed: opt({ type: 'bool' }), final: opt({ type: 'bool' }) }),
    time: obj({ posMs: MEDIA_MS, durationMs: opt(MEDIA_MS), bufferedMs: opt(MEDIA_MS) }),
    // 0.1.3 player (docs/PLAYER.md §7): what the player waits for, at most one per 500 ms; without
    // this entry the event was dropped as unknown and screen_player's on('progress') never fired
    progress: obj({
        stage: { type: 'enum', values: ['connecting', 'reconnecting', 'buffering'] },
        attempt: opt({ type: 'int', min: 1, max: 1000000 }),
        waitedMs: opt({ type: 'int', min: 0, max: 864000000 }),
        bytes: opt({ type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER }),
        percent: opt({ type: 'int', min: 0, max: 99 })
    }),
    error: obj({ code: { type: 'string', max: 32 }, retriable: opt({ type: 'bool' }), detail: opt({ type: 'string', max: 200 }) }),
    // 0.1.7 (cap pcm_out): the outcome of audioOut (§2.0)
    audioOut: obj({
        state: { type: 'enum', values: AUDIO_OUT_STATES }, route: opt({ type: 'enum', values: PCM_ROUTES }), device: opt({ type: 'string', max: 256 }),
        reason: opt({ type: 'string', max: 32 }), err: opt(INT), bufferMs: opt(MS), periodMs: opt(MS), lock: opt(LOCK)
    })
};

/** Reply/error codes on both sockets (PLAYER.md §7 + this contract). */
const ERRORS = ['bad_json', 'bad_request', 'unknown_cmd', 'not_implemented', 'bad_state', 'hello_required',
    'bad_session',          // open: unknown, expired or already used session token (new, PLAYER_CLIENT.md)
    'bad_url', 'auth', 'source_refused', 'source_gone', 'network', 'unsupported_video_codec', 'unsupported_audio_codec',
    'decoder_init', 'out_of_memory', 'internal', 'bad_media',
    'short_audio', 'no_audio'];     // audioCut: less than minMs read so far; no sound there (detail none | ahead | end)

function validateCommand(table, name, args) {
    if (!Object.prototype.hasOwnProperty.call(table, name)) return { ok: false, field: 'cmd', reason: 'unknown command' };
    const r = validate(table[name], args || {});
    if (r.ok && name === 'seek' && (r.value.ms === undefined) === (r.value.deltaMs === undefined)) return { ok: false, field: 'seek', reason: 'exactly one of ms, deltaMs' };
    if (r.ok && table === COMMANDS && name === 'audioOut') {
        if (r.value.on && r.value.route === undefined) return { ok: false, field: 'route', reason: 'required with on:true' };
        if (!r.value.on) delete r.value.route;
    }
    return r;
}

function validateEvent(name, msg) {
    if (!Object.prototype.hasOwnProperty.call(EVENTS, name)) return { ok: false, field: 'ev', reason: 'unknown event' };
    const body = Object.assign({}, msg);
    delete body.ev; delete body.seq;
    return checkValue(EVENTS[name], body, name);
}

function validateReply(name, data) { return checkValue(REPLIES[name], data, name); }

/** hello.pcm checked, or null when the player has no such member (older than 0.1.7, or a bad one). */
function helloPcm(hello) {
    if (!hello || !hello.pcm || typeof hello.pcm !== 'object') return null;
    const v = checkValue(HELLO_PCM, hello.pcm, 'pcm');
    return v.ok ? v.value : null;
}
function hasCap(hello, cap) { return !!(hello && Array.isArray(hello.caps) && hello.caps.indexOf(cap) >= 0); }

module.exports = {
    PROTO: PROTO, STATES: STATES, COMMANDS: COMMANDS, CTL_COMMANDS: CTL_COMMANDS, REPLIES: REPLIES, EVENTS: EVENTS, ERRORS: ERRORS,
    SESSION: SESSION, validateCommand: validateCommand, validateEvent: validateEvent, validateReply: validateReply,
    PCM_ROUTES: PCM_ROUTES, AUDIO_OUT_STATES: AUDIO_OUT_STATES, AUDIO_ROUTES: AUDIO_ROUTES, PCM_FAILURES: PCM_FAILURES, EBUSY: EBUSY,
    pcmFailure: pcmFailure, helloPcm: helloPcm, hasCap: hasCap
};
