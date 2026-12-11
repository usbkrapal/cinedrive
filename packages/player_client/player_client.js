// SPDX-License-Identifier: MIT
'use strict';
// UI-side client for player.sock (docs/PLAYER_CLIENT.md). The UI never opens a URL: Core prepares
// the session (core.sock playback.prepare -> player-ctl.sock session.open) and the UI opens it here
// with the 128-bit token (ARCHITECTURE §5.3, ADR-0017 §3).
//
//   const { connectPlayer } = require('../player_client/player_client');
//   const p = await connectPlayer({ path, version: '0.1.0' });
//   await p.open({ session, startMs, autoplay: true });
//   p.on('state', ev => ...); p.on('time', ev => ...); p.on('video', ev => ...)   // validated bodies
//   await p.video(gateOpen);           // the UI's park gate decides; the client keeps the last value
//   await p.pause(); await p.seek({ deltaMs: 10000 }); await p.stop();
//   p.snapshot() -> {state, posMs, durationMs, videoOn, flags, video, lastError}
//   p.on('close', info => ...)         // player died or restarted: reconnect, re-open a NEW session
//   0.1.7 film sound (cap pcm_out, docs/PLAYER_CLIENT.md §2.0): open({..., audioRoute: 'pcm'}),
//   await p.audioOut(true, 'media_sink') -> {state}; the outcome comes as p.on('audioOut', ev => ...);
//   await p.carCard(fromMs) -> {path, lenMs, bytes, tagBytes?, capped?} (cap car_card)
// Rejections carry err.code: the player's code (player_schemas.ERRORS), or bad_args (refused
// locally), player_too_old (the player answered not_implemented to open {session}), ECLOSED, ETIMEDOUT.
// 'error' is emitted only when a listener exists, so a bad player can never throw into the UI loop.

const EventEmitter = require('events');
const { connectIpc } = require('../ipc/ipc_client');
const P = require('./player_schemas');

function err(code, message, detail) {
    const e = new Error(message || code);
    e.code = code;
    if (detail) e.detail = detail;
    return e;
}

class PlayerClient extends EventEmitter {
    constructor(ipc, opts) {
        super();
        this.ipc = ipc;
        this.hello = ipc.hello;
        this.timeoutMs = (opts && opts.timeoutMs) || 5000;
        this.closed = false;
        this.s = { state: 'Idle', posMs: 0, durationMs: null, videoOn: false, flags: { videoGated: true, reconnecting: false, degraded: false }, video: null, info: null, lastError: null, audioOut: null };
        ipc.on('event', (name, msg) => this._onEvent(name, msg));
        ipc.on('close', info => { this.closed = true; this.s.state = 'Idle'; this.emit('close', info); });
    }

    _warn(e) { if (this.listenerCount('error') > 0) this.emit('error', e); }

    _onEvent(name, msg) {
        if (name === 'hello' || name === 'reply') return;
        // an unknown duration is "no durationMs"; a 0.1.0 player sent -1 there, which would fail the
        // contract and drop the whole info/time event (no position, no tracks, no progress save)
        if ((name === 'info' || name === 'time') && msg && (msg.durationMs === -1 || msg.durationMs === null)) {
            msg = Object.assign({}, msg);
            delete msg.durationMs;
        }
        const v = P.validateEvent(name, msg);
        if (!v.ok) {
            if (v.reason !== 'unknown event') this._warn(err('bad_event', 'player event ' + name + ' failed the contract', v.field + ': ' + v.reason));
            return;
        }
        const b = v.value, s = this.s;
        if (name === 'state') { s.state = b.state; if (b.flags) s.flags = b.flags; }
        else if (name === 'flags') s.flags = b.flags;
        else if (name === 'time') { s.posMs = b.posMs; if (b.durationMs !== undefined) s.durationMs = b.durationMs; }
        else if (name === 'info') { s.info = b; if (b.durationMs !== undefined) s.durationMs = b.durationMs; }
        else if (name === 'video') s.video = b;
        else if (name === 'error') s.lastError = b;
        else if (name === 'audioOut') s.audioOut = b;
        // the player's own 'error' event is re-emitted as 'playerError' (never as EventEmitter 'error')
        this.emit(name === 'error' ? 'playerError' : name, b);
        this.emit('event', name, b);
    }

    _cmd(name, args, opts) {
        const v = P.validateCommand(P.COMMANDS, name, args);
        if (!v.ok) return Promise.reject(err('bad_args', 'player ' + name + ': ' + v.field + ' ' + v.reason, v.field + ': ' + v.reason));
        if (this.closed) return Promise.reject(err('ECLOSED', 'player connection closed'));
        return this.ipc.request(name, v.value, { timeoutMs: (opts && opts.timeoutMs) || this.timeoutMs });
    }

    /** @param {{session: string, startMs?: number, autoplay?: boolean, audioTrack?: number, audioLangs?: string[]}} a */
    open(a) {
        const args = Object.assign({ autoplay: true, audioRoute: 'mediaplayer' }, a || {});
        return this._cmd('open', args).catch(e => {
            if (e.code === 'not_implemented') throw err('player_too_old', 'the player has no session support (PoC, ADR-0017 §3)');
            throw e;
        });
    }
    play() { return this._cmd('play'); }
    pause() { return this._cmd('pause'); }
    stop() { return this._cmd('stop'); }
    suspend() { return this._cmd('suspend'); }
    resume() { return this._cmd('resume'); }
    status() { return this._cmd('status'); }
    /** @param {{ms?: number, deltaMs?: number}} a exactly one */
    seek(a) { return this._cmd('seek', a); }
    /** Park gate output. Default (before the first call) is off: fail closed. */
    video(on) {
        return this._cmd('video', { on: on === true }).then(r => { this.s.videoOn = on === true; return r; });
    }
    /** Car audio clock (PLAYER.md §5): elapsedMs is the raw MediaPlayer time inside the audioCut file fileId,
     *  monoMs (CLOCK_MONOTONIC) when it was true. -> {applied, why?: state|time|file|repeat|far|budget, driftMs?} */
    clock(elapsedMs, monoMs, fileId) {
        const a = { elapsedMs: elapsedMs, monoMs: monoMs };
        if (fileId !== undefined && fileId !== null) a.fileId = fileId;
        return this._cmd('clock', a);
    }
    /**
     * A finished ADTS file that starts where the film will be in aheadMs (0.1.4 players; unknown_cmd before).
     * With quietFromMs, quietToMs, holeMs (cap audio_quiet): the cut starts holeMs after the quietest place in that
     * range, the reply adds switchMs, switchDueMonoMs, quietDb (or quietWhy: the plain cut at aheadMs).
     * @param {{aheadMs?: number, minMs?: number, quietFromMs?: number, quietToMs?: number, holeMs?: number}} [a]
     * @returns {Promise<{fileId, path, startMs, untilMs, dueMonoMs, posMs, bytes, final}>} errors: bad_state
     *   short_audio no_audio (detail none | ahead | end) internal (detail audio_write | audio_file), bad_reply
     */
    audioCut(a) {
        return this._cmd('audioCut', a).then(r => {
            const v = P.validateReply('audioCut', r);
            if (!v.ok || v.value.untilMs <= v.value.startMs) throw err('bad_reply', 'player audioCut reply failed the contract', v.ok ? 'untilMs' : v.field + ': ' + v.reason);
            const q = v.value;
            // a quiet switch comes before the file's start, all its numbers or none
            if ((q.switchMs === undefined) !== (q.switchDueMonoMs === undefined) || (q.switchMs !== undefined && (q.switchMs > q.startMs || q.switchDueMonoMs > q.dueMonoMs))) {
                throw err('bad_reply', 'player audioCut reply failed the contract', 'switchMs');
            }
            return v.value;
        });
    }
    /** The sound is about to run out: buffer if the picture is short too. -> {applied} */
    rebuffer() { return this._cmd('rebuffer'); }
    offset(ms) { return this._cmd('offset', { ms: ms }); }
    /**
     * The PCM gate (0.1.7, cap pcm_out): on with a route of player_schemas.PCM_ROUTES, or off. The reply comes at once
     * ({state}); the outcome comes as 'audioOut' events. Errors: bad_request route, bad_state route (not a pcm session).
     */
    audioOut(on, route) {
        const a = on === true ? { on: true, route: route } : { on: false };
        return this._cmd('audioOut', a).then(r => {
            const v = P.validateReply('audioOut', r);
            if (!v.ok) throw err('bad_reply', 'player audioOut reply failed the contract', v.field + ': ' + v.reason);
            return v.value;
        });
    }
    /** The silent card file for the cluster (0.1.7, cap car_card), made from film time fromMs. */
    carCard(fromMs) {
        return this._cmd('carCard', { fromMs: Math.max(0, Math.round(fromMs || 0)) }).then(r => {
            const v = P.validateReply('carCard', r);
            if (!v.ok) throw err('bad_reply', 'player carCard reply failed the contract', v.field + ': ' + v.reason);
            return v.value;
        });
    }
    snapshot() { return JSON.parse(JSON.stringify(this.s)); }
    close() { this.ipc.close(); }
}

/** @returns {Promise<PlayerClient>} */
function connectPlayer(opts) {
    opts = opts || {};
    return connectIpc({ path: opts.path, proto: P.PROTO, app: 'cinedrive', version: opts.version || '0', timeoutMs: opts.timeoutMs || 5000 })
        .then(ipc => new PlayerClient(ipc, opts));
}

module.exports = { connectPlayer: connectPlayer, PlayerClient: PlayerClient };
