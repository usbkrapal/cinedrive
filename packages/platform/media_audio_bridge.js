// SPDX-License-Identifier: MIT
'use strict';
// Film sound on the car's MediaPlayer: glue between the player client (packages/player_client) and a
// MediaAudio adapter (ADR-0004, docs/PLAYER_CLIENT.md «Sound»).
// The film's own clock is the timeline; the sound joins the picture and the picture never waits for it.
// The MediaPlayer keeps the length a file had when it was opened and a stopped one ignores playFile, so:
//   COLD    audio.reconnect(), player.audioCut(), audio.playFile(): the first start and after every seek,
//           pause, buffering, stall or lost route.
//   ROTATE  before the file ends: audioCut() at the current position, playFile() on the live connection.
//   QUIET   (player cap audio_quiet) once, QUIET_BEFORE_MS before the file ends: audioCut() with a range in which the
//           player finds the quietest stretch of the switch time (ahead.rot); playFile() at its switchDueMonoMs, so
//           the MediaPlayer's silent switch falls where the film is quiet. Anything in the way: ROTATE as before.
// Every cut is a finished file that starts where the film will be aheadMs later (learned from the measured
// start delays); there is no setTime. Sound is wanted only while the player state is Playing: leaving it
// raises `gen` (every async step checks it) and silences the car at once, past this module's queue.
//
//   const b = bindAudioToPlayer(audio, playerClient, { onError, onRouteLost, onSound, wishes, log, previous });
//   b.hold(true);          // no sound at all, whatever the player says (driving in «Пауза»): silent at once; false ends it
//   b.unbind();            // listeners go, the car's audio route is ALWAYS released
//   b.summaryLines()       // facts for a report: the previous session (opts.previous), then this one
// onRouteLost(reason): a call or another source took the sound; the film was asked to pause. A call also counts while
// the film buffers, seeks or its sound only starts, if wishes() says it is meant to play (not a pause of the user).
// onSound({state}): off starting playing recovering failed none; the UI shows recovering and failed.
// Nothing here throws into the UI loop; failures go to onError({code, message}).

const CHECK_MS = 250;
const ROTATE_BEFORE_MS = 2500, LAST_CALL_MS = 1200, ROTATE_SPACING_MS = 3000, ROTATE_ASK_MS = 500;
const MIN_COLD_MS = 3000, MIN_ROTATE_MS = 7500, MIN_LAST_MS = 6000;
// quiet switch (docs/PLAYER.md §4.3): asked once this long before the file ends, for a switch from QUIET_FROM_MS after
// the ask to QUIET_END_MS before the end (the switch never comes later than that, the file still plays then)
// QUIET_MIN_MS: the new file must hold this much, else ROTATE later (a quiet cut is made at the ask, so on a short
// lead it would be shorter than the ROTATE one and the switches would come more often)
const QUIET_BEFORE_MS = 15000, QUIET_FROM_MS = 1500, QUIET_END_MS = 3000, QUIET_MIN_MS = 30000;
const RECOVER_MS = [0, 3000, 10000];
const HEALTHY_RESET_MS = 20000;
const STATE_MS = 500;                                                   // refused for a moment only
const HOLE_MS = 2000;                                                   // a hole in the film's sound: ask again
const RESYNC_AFTER = 3, RESYNC_SPACING_MS = 10000, RESYNC_MAX = 3, RESYNC_WINDOW_MS = 300000;
const WRONG_MOVES = 3;                                                  // a right clock needs one correction per file, not this many
const WRONG_FILES = 2;                                                  // the car's clock ran wrong in this many files: no ticks in this session
const DEAD_MS = 120;                                                    // the player moves its clock only beyond this
const AHEAD_MIN = 50, AHEAD_MAX = 3000;
const ERR_MAX = 300;                                                    // a start time known worse than this teaches only big errors
const FILE_RECORDS = 12;
const NOTICE = { off: 'off', quiet: 'off', starting: 'starting', hole: 'starting', playing: 'playing', rotating: 'playing', recovering: 'recovering', failed: 'failed', none: 'none' };
const USER_STATES = ['Idle', 'Resolving', 'Ready', 'Paused', 'Suspended', 'Seeking', 'Ended', 'Error'];
const WAITING = ['Buffering', 'Seeking', 'Reconnecting'];             // the film goes on by itself after these
const GONE = ['Idle', 'Ended', 'Error'];

function newStats() {
    return { opens: 0, cold: 0, rot: 0, quiet: 0, quietFail: 0, rotFail: 0, stalls: 0, recov: 0, rebuf: 0, holes: 0, gaps: 0, gapSum: 0, gapMax: 0, gapLast: 0, back: 0,
        clock: { ok: 0, repeat: 0, far: 0, budget: 0, file: 0, time: 0, state: 0 }, files: [] };
}

function bindAudioToPlayer(audio, player, opts) {
    opts = opts || {};
    const cb = (name, v) => { if (typeof opts[name] === 'function') { try { opts[name](v); } catch (e) { /* never */ } } };
    const say = (m, warn) => { try { if (opts.log) opts.log[warn ? 'warn' : 'info']('sound: ' + m); } catch (e) { /* never */ } };
    const T = opts.timers || audio.t || { setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval };
    const mono = () => audio.monoMs();
    let bound = true, held = false, gen = 0, chain = Promise.resolve();
    let playerState = 'Idle', state = 'off', notice = 'off';
    let fresh = true;             // a user action (seek, pause, new film) since the last start: failed sound may try again
    let noTrack = false;          // the film has no audio track
    let gaveUp = false, attempts = 0, aliveSince = null;
    let cur = null;               // the file given to the car last
    let far = 0, resyncs = [], noTicks = false;
    let wrongFiles = 0, badClock = false, recut = false;       // recut: a wrong clock has moved the picture off the sound
    const ahead = { cold: 200, rot: 200 }, learned = { cold: false, rot: false };
    let later = null, stats = newStats(), previous = (opts.previous || []).slice();

    function set(s) {
        state = s;
        if (NOTICE[s] !== notice) { notice = NOTICE[s]; if (bound) cb('onSound', { state: notice }); }
    }
    function fail(what, e) {
        if (bound) cb('onError', { code: (e && e.code) || 'audio_error', message: what + ': ' + (e && e.message || e) });
    }
    function wanted() { return bound && !held && playerState === 'Playing'; }
    function run(what, fn) { chain = chain.then(() => (bound ? fn() : null)).catch(e => fail(what, e)); return chain; }
    function track(p, what) { chain = Promise.all([chain, Promise.resolve(p).catch(e => fail(what, e))]).then(() => null); }
    /** Whatever is under way is void. */
    function cancel() { gen++; if (later) { T.clearTimeout(later); later = null; } }
    function after(ms, fn) {
        const g = gen;
        if (later) T.clearTimeout(later);
        later = T.setTimeout(() => { later = null; if (g === gen && wanted()) fn(); }, ms);
        if (later && later.unref) later.unref();
    }
    function endFile(why) { if (cur && !cur.rec.end) cur.rec.end = why; }
    function call(name, a) { try { return Promise.resolve(player[name](a)); } catch (e) { return Promise.reject(e); } }
    function quietCap() { const h = player.hello; return !!(h && Array.isArray(h.caps) && h.caps.indexOf('audio_quiet') >= 0); }

    /* ---------- starting a file ---------- */
    async function play(kind, f, g, quiet) {
        const len = f.untilMs - f.startMs;
        const rec = { id: f.fileId, kind: kind, len: len, lead: Math.round(f.untilMs - f.posMs), size: f.bytes, reply: '-', first: null, gap: null, sync: null, total: 0, last: 0, mp: '', end: '', quiet: quiet || null };
        endFile(kind === 'rot' ? 'rotated' : 'replaced');
        stats.files.push(rec);
        if (stats.files.length > FILE_RECORDS) stats.files.shift();
        stats.opens++; stats[kind]++;
        const c = cur = { fileId: f.fileId, due: f.dueMonoMs, final: f.final === true, len: len, startMs: f.startMs, kind: kind, rec: rec, callMono: mono(), started: false, last: 0, lastMono: 0, endMs: len, askedAt: 0, lastCall: false, measured: false, moved: 0, moves: 0, mute: false, quietAsked: false };
        far = 0; recut = false;
        const r = await audio.playFile(f.path, { fileId: f.fileId, startMs: f.startMs, lenMs: len, final: c.final });
        rec.reply = r && r.reply || '-';
        if (g === gen && (kind === 'cold' || stats.rot <= 5)) say(kind + ' a-' + f.fileId + ' len=' + len + ' reply=' + rec.reply);
    }
    function cold(reason) {
        const g = gen;
        if (state !== 'recovering') set('starting');
        noTicks = badClock; resyncs = []; aliveSince = null;
        say('start (' + reason + ')');
        run('start', async () => {
            if (g !== gen) return;
            try {
                await audio.reconnect();
                if (g !== gen) return;                  // who changed it has silenced the adapter already
                const f = await call('audioCut', { aheadMs: Math.round(ahead.cold), minMs: MIN_COLD_MS });
                if (g !== gen) return;
                await play('cold', f, g);
            } catch (e) { if (g === gen) await startFailed(e, g); }
        });
    }
    async function startFailed(e, g) {
        const code = e && e.code;
        if (code === 'short_audio') { if (!await lowAudio() && g === gen) hole(HOLE_MS); return; }
        if (code === 'no_audio') {
            if (e.detail === 'ahead') { hole(HOLE_MS); return; }
            if (e.detail !== 'end') noTrack = true;
            silent();
            return;
        }
        if (code === 'bad_state') { hole(STATE_MS); return; }                // the state event is on its way
        if (code === 'car_holds_sound') { taken(code); return; }          // a call is on: the new route is held too
        if (code === 'ECLOSED') return;                                 // the player is gone: the UI unbinds
        fail('start', e);
        if (code === 'unknown_cmd' || code === 'not_implemented') { giveUp('old player'); return; }
        recover(code || 'audio_error');
    }
    /** No sound to play (no track, or the sound ends before the picture): no notice. */
    function silent() { cancel(); endFile('no audio'); cur = null; set('none'); track(audio.release(), 'release'); }
    /** The sound is about to run out: let the film buffer when the picture is short too. True: it does. */
    function lowAudio() {
        return call('rebuffer').then(r => { if (!r || r.applied !== true) return false; stats.rebuf++; say('rebuffer'); return true; }, () => false);
    }
    /** A hole in the film's sound, not a fault: ask for a cut until there is one, only then take a fresh route. */
    function hole(ms, asks) {
        if (state !== 'hole' && ms !== STATE_MS) stats.holes++;
        endFile('ran out');
        cur = null;
        set('hole');
        const g = gen;
        after(ms, () => run('hole', () => call('audioCut', { aheadMs: Math.round(ahead.cold), minMs: MIN_COLD_MS }).then(
            () => { if (g === gen) { cancel(); cold('after a hole'); } },
            e => { if (g === gen) return e && (e.code === 'short_audio' || (e.code === 'no_audio' && e.detail === 'ahead')) ? hole(asks > 0 ? STATE_MS : HOLE_MS, asks - 1) : startFailed(e, g); return null; })));
    }

    /** A call or another source has the sound: the film pauses and does not come back by itself. */
    function taken(reason) {
        cancel();
        endFile(reason);
        cur = null;
        fresh = true;
        set('quiet');
        track(audio.quiet(), 'quiet');              // whether or not the player takes the pause
        call('pause').catch(() => null);
        cb('onRouteLost', reason);
    }

    /* ---------- recovery ---------- */
    function recover(why) {
        cancel();
        endFile(why);
        cur = null;
        if (!wanted()) return;
        if (attempts >= RECOVER_MS.length) { giveUp(why); return; }
        const ms = RECOVER_MS[attempts++];
        stats.recov++;
        say('recovery ' + attempts + ' in ' + ms + ' ms (' + why + ')', true);
        set('recovering');
        after(ms, () => cold('recovery ' + attempts));
    }
    function giveUp(why) {
        cancel();
        gaveUp = true; cur = null;
        say('given up (' + why + ')', true);
        set('failed');
        track(audio.release(), 'release');
    }

    /* ---------- going on before the file ends ---------- */
    function rotate(minMs, last) {
        const g = gen, old = cur;
        old.askedAt = mono();
        old.busy = true;
        run('rotate', async () => {
            if (g !== gen || cur !== old || state !== 'playing') return;
            let f;
            try { f = await call('audioCut', { aheadMs: Math.round(ahead.rot), minMs: minMs }); } catch (e) {
                old.busy = false;
                if (g !== gen) return;
                if (e && e.code === 'no_audio' && e.detail === 'end') old.noMore = true;       // nothing after this file
                else if (last) await lowAudio();       // not applied: the file runs out, a hole follows
                return;
            }
            if (g !== gen || cur !== old || state !== 'playing') return;
            set('rotating');
            try { await play('rot', f, g); } catch (e) { if (g === gen) { fail('rotate', e); stats.rotFail++; recover(e && e.code || 'audio_error'); } }
        });
    }
    /**
     * The quiet switch: one audioCut with a range, playFile at the reply's switchDueMonoMs (a timer that every gen/state
     * check of rotate() guards again when it fires). False: not asked (the range is too short); ROTATE stays.
     */
    function quietRotate(old, left) {
        const g = gen, t = mono();
        const now = old.startMs + old.last + (t - old.lastMono), end = old.startMs + Math.min(old.len, old.endMs);
        const from = Math.round(now + QUIET_FROM_MS), to = Math.round(end - QUIET_END_MS), hole = Math.round(ahead.rot);
        if (to < from) return false;
        old.askedAt = t;
        old.busy = true;
        run('quiet', async () => {
            if (g !== gen || cur !== old || state !== 'playing') return;
            let f;
            try { f = await call('audioCut', { aheadMs: hole, minMs: QUIET_MIN_MS, quietFromMs: from, quietToMs: to, holeMs: hole }); } catch (e) {
                old.busy = false;                       // ROTATE at ROTATE_BEFORE_MS / LAST_CALL_MS as before
                if (g !== gen) return;
                stats.quietFail++;
                if (e && e.code === 'no_audio' && e.detail === 'end') old.noMore = true;
                return;
            }
            if (g !== gen || cur !== old || state !== 'playing') return;
            const wait = typeof f.switchDueMonoMs === 'number' ? f.switchDueMonoMs - mono() : null;
            // no quiet place (the player made the plain cut at the position): it plays now, as ROTATE would
            // play it; the same when its switch would come too late for the file that plays now
            if (wait === null || wait > left - (mono() - t) - LAST_CALL_MS) {
                stats.quietFail++;
                if (stats.quietFail <= 3) say('quiet switch: none (' + (f.quietWhy || (wait === null ? '-' : 'late')) + ')');
                set('rotating');
                try { await play('rot', f, g); } catch (e) { if (g === gen) { fail('rotate', e); stats.rotFail++; recover(e && e.code || 'audio_error'); } }
                return;
            }
            const q = { db: f.quietDb, move: Math.round(f.switchMs - (end - ROTATE_BEFORE_MS)) };
            old.pending = f.fileId;
            after(Math.max(0, wait), () => run('switch', async () => {
                if (g !== gen || cur !== old || state !== 'playing') return;
                stats.quiet++;
                set('rotating');
                try { await play('rot', f, g, q); } catch (e) { if (g === gen) { fail('rotate', e); stats.rotFail++; recover(e && e.code || 'audio_error'); } }
            }));
        });
        return true;
    }
    function check() {
        const c = cur, t = mono();
        if (!wanted() || state !== 'playing' || !c || !c.started || c.busy) return;
        if (attempts && aliveSince !== null && t - aliveSince >= HEALTHY_RESET_MS && t - c.lastMono < 2000) attempts = 0;
        if (c.final || c.noMore || t - c.callMono < ROTATE_SPACING_MS || t - c.askedAt < ROTATE_ASK_MS) return;
        if (recut) { rotate(MIN_COLD_MS, false); return; }
        const left = c.endMs - (c.last + t - c.lastMono);
        // one quiet switch per file at most; ROTATE below is its fallback
        if (!c.quietAsked && left <= QUIET_BEFORE_MS && left > ROTATE_BEFORE_MS && quietCap()) { c.quietAsked = true; if (quietRotate(c, left)) return; }
        if (left <= LAST_CALL_MS) { if (!c.lastCall) { c.lastCall = true; rotate(MIN_LAST_MS, true); } } else if (left <= ROTATE_BEFORE_MS) rotate(MIN_ROTATE_MS, false);
    }
    /** The player refuses our ticks as too far: move the sound to the picture, not the picture to the sound. */
    function resync() {
        const t = mono();
        resyncs = resyncs.filter(x => t - x < RESYNC_WINDOW_MS);
        if (resyncs.length >= RESYNC_MAX) { noTicks = true; say('clock ticks off until the next start', true); return; }
        if ((resyncs.length && t - resyncs[resyncs.length - 1] < RESYNC_SPACING_MS) || cur.busy || cur.final || t - cur.callMono < ROTATE_SPACING_MS) return;
        resyncs.push(t);
        far = 0;
        say('sound far from the picture: cut again', true);
        rotate(MIN_COLD_MS, false);
    }

    /** The car's clock does not run like the sound. A cut at the picture without ticks stays closer than this clock. */
    function wrongClock() {
        cur.mute = recut = true;
        if (++wrongFiles >= WRONG_FILES) noTicks = badClock = true;
        say('the car\'s clock runs wrong: no ticks for this ' + (badClock ? 'session' : 'file'), true);
    }
    /** When the file really started: the next cut begins that much later or earlier in the film. */
    function measured(c, start, err) {
        const gap = Math.round(start - c.callMono), sync = Math.round(start - c.due);
        c.measured = true;
        c.rec.gap = gap; c.rec.sync = sync;
        stats.gaps++; stats.gapSum += gap; stats.gapLast = gap; stats.gapMax = Math.max(stats.gapMax, gap);
        if (c.kind === 'cold' || stats.rot <= 5) say('a-' + c.fileId + ' started, gap=' + gap + 'ms sync=' + sync + 'ms +-' + err);
        if (err > ERR_MAX && Math.abs(sync) <= err) return;
        // the first measurement counts in full, and for both kinds until the other has its own
        const a = Math.max(AHEAD_MIN, Math.min(AHEAD_MAX, ahead[c.kind] + (learned[c.kind] ? sync / 2 : sync)));
        learned[c.kind] = true;
        ahead[c.kind] = a;
        ['cold', 'rot'].forEach(k => { if (!learned[k]) ahead[k] = a; });
    }

    const onPlayer = {
        info(ev) { if (ev && Array.isArray(ev.audio)) noTrack = ev.audio.length === 0; },
        state(ev) {
            const prev = playerState;
            playerState = ev && ev.state || playerState;
            if (playerState === prev) return;
            if (USER_STATES.indexOf(playerState) >= 0) fresh = true;
            if (playerState === 'Resolving') {
                noTrack = false;
                wrongFiles = 0; badClock = false;
                if (stats.opens) { previous = lines(stats); stats = newStats(); }
            }
            cancel();
            if (playerState !== 'Playing') {
                endFile(playerState);
                cur = null;
                if (!(gaveUp && state === 'failed') || GONE.indexOf(playerState) >= 0) set(GONE.indexOf(playerState) >= 0 ? 'off' : 'quiet');
                // not through our queue: a start under way there must not delay the silence
                track(GONE.indexOf(playerState) >= 0 ? audio.release() : audio.quiet(), 'quiet');
                return;
            }
            if (held) return;
            begin(prev);
        }
    };
    function begin(why) {
        if (fresh) { fresh = false; gaveUp = false; attempts = 0; }
        if (gaveUp) { set('failed'); return; }
        if (noTrack) { set('none'); return; }
        cold(why);
    }
    const onAudio = {
        started(ev) {
            const c = cur;
            if (!c || ev.fileId !== c.fileId || c.started) return;
            c.started = true;
            c.rec.first = ev.firstMs;
            c.rec.gap = Math.round(ev.startMonoMs - c.callMono); c.rec.sync = Math.round(ev.startMonoMs - c.due);
            if (c.kind === 'cold' || aliveSince === null) aliveSince = mono();
            set('playing');
        },
        clock(t) {
            const c = cur;
            if (!c || t.fileId !== c.fileId || !c.started || !wanted()) return;
            c.last = t.fileElapsedMs; c.lastMono = t.monoMs; c.endMs = t.endMs;
            c.rec.last = t.fileElapsedMs; c.rec.total = t.totalMs;
            if (t.sync === false) return;
            const start = t.monoMs - t.fileElapsedMs, err = t.errMs || 0;
            if (!c.measured && (t.sure !== false || Math.abs(start - c.due) > 4 * err)) measured(c, start, err);
            if (noTicks || c.mute) return;
            // where the player will see the sound; a difference that can be our reading error moves nothing
            const d = Math.abs(c.due - start - c.moved);
            if (d > DEAD_MS - 20 && d <= DEAD_MS + err) return;
            let p;
            try { p = player.clock(t.fileElapsedMs, t.monoMs, t.fileId); } catch (e) { p = Promise.reject(e); }
            Promise.resolve(p).then(r => {
                const n = stats.clock, why = r && r.applied === false ? r.why : null;
                if (why && n[why] !== undefined) n[why]++; else if (!why) n.ok++;
                if (!why && r && r.driftMs < -DEAD_MS) stats.back -= r.driftMs;
                if (!why && r && Math.abs(r.driftMs) > DEAD_MS) { c.moved += r.driftMs; c.moves++; }
                if (c !== cur || c.mute) return;
                far = why === 'far' || why === 'budget' ? far + 1 : 0;
                if (c.moves >= WRONG_MOVES || (why === 'budget' && far >= RESYNC_AFTER)) wrongClock();
                else if (far >= RESYNC_AFTER && state === 'playing' && !noTicks) resync();
            }).catch(e => fail('clock', e));
        },
        mpState(ev) { if (cur) cur.rec.mp = ev.state; if (state !== 'rotating' && wanted()) say('player ' + ev.state); },
        fileEnd(ev) {
            const c = cur;
            if (!c || ev.fileId !== c.fileId || !wanted()) return;
            c.rec.end = 'end';
            if (c.final || c.noMore) return;            // the film's last sound: its STOP is normal
            cancel();
            hole(0, 4);                                 // a short hole is over soon: ask at once, then every 0.5 s for 2 s
        },
        stalled(ev) {
            const c = cur;
            if (!c || ev.fileId !== c.fileId || !wanted()) return;
            if (ev.start && c.kind === 'rot') stats.rotFail++; else if (!ev.start) stats.stalls++;
            recover(ev.start ? 'not started' : 'stalled');
        },
        routeLost(ev) {
            const reason = ev && ev.reason || 'route_lost';
            const waits = bound && !held && WAITING.indexOf(playerState) >= 0 && (!opts.wishes || opts.wishes());
            if (reason === 'car_holds_sound' && (wanted() || waits)) { taken(reason); return; }
            if (!wanted()) return;                      // playing again takes a fresh route anyway
            if (reason === 'connection_gone' && ev.healthy === true) { taken(reason); return; }
            if (cur) recover(reason);                   // without a file: a start or a hole is at it already
        }
    };
    Object.keys(onPlayer).forEach(k => player.on(k, onPlayer[k]));
    Object.keys(onAudio).forEach(k => audio.on(k, onAudio[k]));
    const ticker = T.setInterval(() => { try { check(); } catch (e) { fail('check', e); } }, CHECK_MS);
    if (ticker && ticker.unref) ticker.unref();

    function lines(st) {
        if (!st.opens && !st.recov && !st.holes) return [];
        const a = audio.snapshot(), as = a.stats || {}, c = st.clock;
        return st.files.map(r => 'snd a-' + r.id + ' ' + r.kind + ' len=' + r.len + ' lead=' + r.lead + ' size=' + Math.round(r.size / 1024) + 'K reply=' + r.reply +
            (r.gap === null ? ' not started' : ' first=' + r.first + 'ms gap=' + r.gap + 'ms sync=' + r.sync + 'ms') + ' total=' + r.total + ' last=' + r.last + '/' + r.len + ' mp=' + (r.mp || '-') + ' end=' + (r.end || '-') +
            (r.quiet ? ' quiet=' + r.quiet.db + 'dB move=' + r.quiet.move + 'ms' : ''))
            .concat('sound: state=' + state + ' opens=' + st.opens + ' cold=' + st.cold + ' rot=' + st.rot + ' quiet=' + (st.quiet || 0) + '/' + (st.quietFail || 0) + ' rotFail=' + st.rotFail + ' stalls=' + st.stalls + ' recov=' + st.recov + ' rebuf=' + st.rebuf + ' holes=' + st.holes +
                ' gapMs=' + st.gapLast + '/' + (st.gaps ? Math.round(st.gapSum / st.gaps) : 0) + '/' + st.gapMax + ' ahead=' + Math.round(ahead.cold) + '/' + Math.round(ahead.rot) +
                ' clock ok=' + c.ok + ' repeat=' + c.repeat + ' far=' + c.far + ' budget=' + c.budget + ' file=' + c.file + ' time=' + c.time + ' state=' + c.state + ' back=' + st.back + 'ms' +
                ' events=' + as.events + ' polls=' + as.polls + ' route=' + a.state + ' routes=' + as.routes + ' lost=' + as.lost)
            .map(l => l.slice(0, 400));
    }

    return {
        hold(on) {
            on = on === true;
            if (!bound || on === held) return;
            held = on;
            if (!on) { if (playerState === 'Playing') { fresh = true; begin('hold over'); } return; }
            cancel();
            endFile('held');
            cur = null;
            if (state !== 'off' && state !== 'failed' && state !== 'none') set('quiet');
            track(audio.quiet(), 'hold');
        },
        /** Also when the socket is gone or a start is under way: the route never outlives the player screen. */
        unbind() {
            if (!bound) return;
            cancel();
            endFile('closed');
            cur = null;
            bound = false;
            T.clearInterval(ticker);
            Object.keys(onPlayer).forEach(k => player.removeListener(k, onPlayer[k]));
            Object.keys(onAudio).forEach(k => audio.removeListener(k, onAudio[k]));
            state = 'off';
            track(audio.release(), 'release');
        },
        snapshot() { return { state: state, playerState: playerState, attempts: attempts, aheadMs: Object.assign({}, ahead), fileId: cur ? cur.fileId : null, stats: JSON.parse(JSON.stringify(stats)) }; },
        idle() { return chain; },
        sessionLines() { const l = lines(stats); return l.length ? l : previous; },
        summaryLines() { return previous.concat(lines(stats)); }
    };
}

module.exports = { bindAudioToPlayer };
