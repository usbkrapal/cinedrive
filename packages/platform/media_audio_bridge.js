// SPDX-License-Identifier: MIT
'use strict';
// Glue between the player client (packages/player_client) and a MediaAudio adapter (mgu or emu),
// ARCHITECTURE §5.3 step 4, ADR-0004, PLAYER.md §4.3/§5:
//   player 'audioFile' {fileId, path, startMs}  -> audio.connect() once, audio.playFile(path, {startMs, atMs, fileId})
//                                                  atMs = max(startMs, last known position)
//   audio 'clock' {elapsedMs, monoMs, fileId?, fileElapsedMs?}
//                                               -> player.clock(fileElapsedMs, monoMs, fileId) when the adapter
//                                                  names the file (the player ignores a tick for a file it
//                                                  deleted on a seek, PLAYER.md §5); else
//                                                  player.clock(elapsedMs, monoMs)   (the car is the master)
//   player 'state' Paused / Suspended            -> audio.pause();  Playing again -> audio.resume()
//   player 'state' Idle / Ended / Error          -> audio.release()
//   audio 'routeLost'                            -> player.pause(), opts.onRouteLost(reason)
//   player 'state' Playing after a route loss    -> audio.connect() + audio.playFile(last file, atMs = last position)
//                                                  (never a bare resume(): the old route is gone)
//
//   const b = bindAudioToPlayer(audio, playerClient, { onError, onRouteLost });  ...  b.unbind();
// Nothing here throws into the UI loop; failures go to opts.onError({code, message}).

function bindAudioToPlayer(audio, player, opts) {
    opts = opts || {};
    const onError = typeof opts.onError === 'function' ? opts.onError : () => {};
    const onRouteLost = typeof opts.onRouteLost === 'function' ? opts.onRouteLost : () => {};
    let lastPos = 0;
    let playerState = 'Idle';
    let connected = false;
    let lastFile = null;        // {path, startMs, fileId} of the last 'audioFile', for a re-connect after a route loss
    let bound = true;
    let chain = Promise.resolve();

    function fail(what, e) {
        if (!bound) return;
        try { onError({ code: (e && e.code) || 'audio_error', message: what + ': ' + (e && e.message || e) }); } catch (x) { /* never */ }
    }
    function seq(what, fn) {
        const p = chain.then(() => (bound ? fn() : null)).catch(e => fail(what, e));
        chain = p;
        return p;
    }

    function paused() { return playerState === 'Paused' || playerState === 'Suspended'; }
    function playAt(path, startMs, atMs, fileId) {
        const c = connected ? Promise.resolve() : audio.connect().then(() => { connected = true; });
        const o = { startMs: startMs, atMs: atMs };
        if (Number.isInteger(fileId) && fileId >= 0) o.fileId = fileId;
        return c.then(() => audio.playFile(path, o))
            .then(() => (paused() ? audio.pause() : null));
    }

    const h = {
        time(ev) { if (ev && typeof ev.posMs === 'number') lastPos = ev.posMs; },
        audioFile(ev) {
            if (!ev || typeof ev.path !== 'string') return;
            const startMs = typeof ev.startMs === 'number' ? ev.startMs : 0;
            const fileId = Number.isInteger(ev.fileId) ? ev.fileId : undefined;
            lastFile = { path: ev.path, startMs: startMs, fileId: fileId };
            const atMs = Math.max(startMs, lastPos);
            seq('audioFile', () => playAt(ev.path, startMs, atMs, fileId));
        },
        state(ev) {
            const prev = playerState;
            playerState = ev && ev.state || playerState;
            if (playerState === prev) return;
            if (playerState === 'Paused' || playerState === 'Suspended') seq('pause', () => audio.pause());
            else if (playerState === 'Playing' && (prev === 'Paused' || prev === 'Suspended')) {
                seq('resume', () => {
                    if (connected) return audio.resume();
                    // the route was lost (phone call, AudioManager restart): a new route and the file again
                    if (!lastFile) return null;     // nothing was ever played: nothing to resume
                    return playAt(lastFile.path, lastFile.startMs, Math.max(lastFile.startMs, lastPos), lastFile.fileId);
                });
            } else if (playerState === 'Idle' || playerState === 'Ended' || playerState === 'Error') {
                seq('release', () => { connected = false; lastFile = null; return audio.release(); });
            }
        },
        clock(c) {
            if (!bound || !c || playerState !== 'Playing' && playerState !== 'Buffering' && playerState !== 'Seeking') return;
            let p;
            try {
                p = Number.isInteger(c.fileId) && c.fileId >= 0 && typeof c.fileElapsedMs === 'number' && isFinite(c.fileElapsedMs)
                    ? player.clock(Math.max(0, Math.round(c.fileElapsedMs)), c.monoMs, c.fileId)
                    : player.clock(c.elapsedMs, c.monoMs);
            } catch (e) { p = Promise.reject(e); }
            Promise.resolve(p).catch(e => fail('clock', e));
        },
        routeLost(ev) {
            connected = false;
            const reason = ev && ev.reason || 'route_lost';
            Promise.resolve().then(() => player.pause()).catch(() => {});
            try { onRouteLost(reason); } catch (e) { /* never */ }
        }
    };

    player.on('time', h.time);
    player.on('audioFile', h.audioFile);
    player.on('state', h.state);
    audio.on('clock', h.clock);
    audio.on('routeLost', h.routeLost);

    return {
        unbind() {
            if (!bound) return;
            bound = false;
            player.removeListener('time', h.time);
            player.removeListener('audioFile', h.audioFile);
            player.removeListener('state', h.state);
            audio.removeListener('clock', h.clock);
            audio.removeListener('routeLost', h.routeLost);
        },
        snapshot() { return { lastPos: lastPos, playerState: playerState, connected: connected }; },
        idle() { return chain; }
    };
}

module.exports = { bindAudioToPlayer };
