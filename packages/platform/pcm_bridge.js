// SPDX-License-Identifier: MIT
'use strict';
// Film sound in 0.1.7 (ADR-0004 rev 5, docs/PLAYER_CLIENT.md §2.0): one continuous S16/48 kHz PCM stream that the
// player writes into SmartX. Glue between the player client (audioOut, carCard, the 'audioOut' event) and the car's
// route (pcm_route_mgu.js / pcm_route_emu.js). There is no MediaPlayer cut route, no fallback and no setting: when
// PCM cannot work the film plays silent and onSound says why.
//
//   const b = bindPcmToPlayer(route, playerClient, { onError, onRouteLost, onSound, wishes, log, previous, preferred,
//                                                    proc, offsets, onDevice, timers, monoMs });
//   b.hold(true)      // no sound at all (driving in «Пауза»): audioOut off at once; the route goes too when the player
//                     // does not confirm within 500 ms or still writes; false: on again when the film plays
//   b.unbind()        // listeners go; audioOut off, the card stops and the route is ALWAYS released
//   b.summaryLines()  // facts for a report (no paths): the previous session (opts.previous), then this one
//
// Rules:
// - Acquire early: in Ready, Buffering, Playing or Paused when wishes() (the film is meant to play), so the player's
//   start hold lets the first picture and the first sample start together. Device order: preferred (proc.device: the
//   last good one of this UI process), media_sink, carlife. Per device: route.connect, audioOut on, then up to 6 s for
//   the 'audioOut' event: ready | playing | paused is success; a failure of player_schemas.PCM_FAILURES 'next' tries the
//   next device, 'stop' (no libasound, a stuck device) ends the order. All failed: onSound failed {code} by priority,
//   and no new try until a user action (seek, pause and play, a new film or track).
// - Paused, Buffering, Seeking: nothing; the player drops and keeps the device, the route and the card stay. After
//   PAUSE_RELEASE_MS without Playing everything goes. Idle, Ended, Error: off and release.
// - The car's route: suspended or gone -> audioOut off at once (outside the acquire); a call (car_holds_sound), or a
//   lost route while the sound was written, pauses the film through onRouteLost(reason); the player's 'lost stalled'
//   too (onRouteLost('sound_stalled')).
// - The card (media_sink, cap car_card): after 'playing' plus 3 s of advancing film, carCard(pos) then
//   route.card.play(path), in the background. Also once the media_sink route has been up CARD_IDLE_MS while the film
//   is meant to play (a long Buffering at start): the HMI takes a media_sink route on which MediaPlayer played nothing
//   for about 10 s. A busy device or a write failure within 5 s of the card's start (or of the first 'playing' after
//   it): the card stops for this UI process (proc.cardConflict) and the sound is switched on once more.
// - media_sink taken IDLE_TAKE_MS or more after it came while no card is shown (the HMI's idle rule; no MediaPlayer, no
//   car_card, a card conflict) is no listener's loss: the film goes on and the route is taken again. When no card can
//   keep it (none possible, or one was asked for and did not show), or on the second such take, carlife comes first
//   for this UI process (proc.sinkNoCard).
// - A route change during an acquire voids it (a fresh attempt follows); a call to acquire while one runs is not lost.
// onSound({state, code?, err?, detail?}): off starting playing recovering failed none. Nothing here throws into the UI.

const P = require('../player_client/player_schemas');

const CHECK_MS = 250;
const WAIT_EVENT_MS = 6000;
const CARD_AFTER_MS = 3000, CARD_IDLE_MS = 5000, CARD_CONFLICT_MS = 5000, CARD_RENEW_MS = 60000;
const IDLE_TAKE_MS = 8000;           // the HMI takes a media_sink route MediaPlayer played nothing on after about 10 s
const ABORT_RETRIES = 2, ABORT_RETRY_MS = 500;
const PAUSE_RELEASE_MS = 600000;
const HOLD_CONFIRM_MS = 500, HOLD_STATUS_MS = 250;
const WRITE_FAILS = 3, WRITE_FAIL_WINDOW_MS = 30000;
const STATUS_MS = 5000;
const WRITING_MS = 1000;
const ACQUIRE_STATES = ['Ready', 'Buffering', 'Playing', 'Paused'];
const GONE = ['Idle', 'Ended', 'Error'];
const USER_STATES = ['Idle', 'Resolving', 'Ready', 'Paused', 'Suspended', 'Seeking', 'Ended', 'Error'];
const OPEN = ['ready', 'playing', 'paused'];
const ORDER = ['media_sink', 'carlife'];

/** Which failure tells the user most: smaller first. */
function rank(t) {
    const r = t.reason;
    if (r === 'smartx_lock') return 0;
    if (r === 'alsa_load' || r === 'alsa_symbols' || r === 'env') return 1;
    if (r === 'open_timeout' || r === 'alsa_stuck') return 2;
    if ((r === 'device_open' && t.err !== P.EBUSY) || r === 'params') return 3;
    if (r === 'device_open') return 4;
    if (/^audio_/.test(r || '')) return 5;
    return 6;
}
function newStats(dev) {
    return { acquires: 0, dev: dev || null, tries: [], routeMs: null, openMs: null, firstMs: null, lost: 0, card: 'off', offset: null };
}

function bindPcmToPlayer(route, player, opts) {
    opts = opts || {};
    const cb = (name, v) => { if (typeof opts[name] === 'function') { try { opts[name](v); } catch (e) { /* never */ } } };
    const say = (m, warn) => { try { if (opts.log) opts.log[warn ? 'warn' : 'info']('sound: ' + m); } catch (e) { /* never */ } };
    const T = opts.timers || route.t || { setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval };
    const mono = () => (opts.monoMs || route.monoMs)();
    const wishes = () => { try { return typeof opts.wishes === 'function' ? opts.wishes() !== false : true; } catch (e) { return false; } };
    const proc = opts.proc || { device: null, cardConflict: false };
    if (opts.preferred && ORDER.indexOf(opts.preferred) >= 0 && !proc.device) proc.device = opts.preferred;
    const hello = player.hello || null;
    // a player without PCM: the film plays silent, the notice says why (old player, or no libasound at its start)
    let disabled = null;
    if (!P.hasCap(hello, 'pcm_out')) { const hp = P.helloPcm(hello); disabled = { code: hp ? hp.reason || 'alsa_load' : 'old_player' }; }
    const cardCap = P.hasCap(hello, 'car_card');

    let bound = true, held = false, gen = 0;
    let playerState = (player.s && player.s.state) || 'Idle';
    let dev = null, routeUp = false, routeHeld = false, routeAt = null;
    let on = false;                     // audioOut on was sent and no off since
    let out = 'off', outAt = 0;         // the last 'audioOut' event of the device (and when)
    let playingSince = null;            // the device takes the film's sound since (the 'playing' event)
    let wasWriting = false;
    let takenHold = false;              // the car or a stalled device paused the film: nothing until it plays again
    let acquiring = null, again = false, aborted = 0, retryTimer = null;
    let notice = 'off', noticeCode = null;
    let fresh = true, gaveUp = false, failInfo = null, noTrack = false;
    let writeFails = [], reacquired = false, conflictRetried = false;
    let pos = 0, lastPos = null, advanced = 0;
    let card = { state: 'off', requestedAt: -Infinity, startedAt: null };
    let pauseTimer = null, holdTimer = null, statusTimer = null;
    let lastStatus = null, waiters = [];
    let stats = newStats(), previous = (opts.previous || []).slice();
    let chain = Promise.resolve();

    function setNotice(s, info) {
        const code = info && info.code || null;
        if (s === notice && code === noticeCode) return;
        notice = s; noticeCode = code;
        if (bound) cb('onSound', Object.assign({ state: s }, info || {}));
    }
    function call(name) {
        const a = Array.prototype.slice.call(arguments, 1);
        try { return Promise.resolve(player[name].apply(player, a)); } catch (e) { return Promise.reject(e); }
    }
    function track(p) { chain = Promise.all([chain, Promise.resolve(p).catch(() => null)]).then(() => null); return p; }
    function wanted() { return bound && !held && playerState === 'Playing'; }
    function wantSound() { return bound && !held && ACQUIRE_STATES.indexOf(playerState) >= 0 && (playerState === 'Playing' || wishes()); }
    /** Whatever is under way is void; a wait for an audioOut event ends now. */
    function bump() {
        gen++;
        waiters.slice().forEach(w => { T.clearTimeout(w.tm); w.res(null); });
        waiters = [];
    }
    function setOn(v) { on = v; try { route.watchFast(v); } catch (e) { /* never */ } }
    /** The film's sound has been heard for a while (a route that vanishes in the first second is no listener's loss). */
    function writing() { return on && out === 'playing' && playerState === 'Playing' && playingSince !== null && mono() - playingSince >= WRITING_MS; }

    /** audioOut off, at once and outside any acquire; resolves with the reply or null. */
    function outOff() {
        setOn(false);
        if (disabled) return Promise.resolve(null);
        return track(call('audioOut', false).then(r => r, e => { if (e && e.code !== 'ECLOSED') say('audioOut off: ' + e.code, true); return null; }));
    }
    /** A new route needs a new card (the MediaPlayer of the old one is paused or gone). */
    function routeGone() {
        dev = null; routeUp = false; routeHeld = false; routeAt = null;
        card = { state: 'off', requestedAt: card.requestedAt, startedAt: null };
        advanced = 0;
    }
    function releaseRoute(why) {
        if (why) say('route released (' + why + ')');
        routeGone();
        stopStatus();
        let p;
        try { p = route.release(); } catch (e) { p = Promise.resolve(); }
        return track(p);
    }
    function offAndRelease(why) { outOff(); return releaseRoute(why); }

    /* ---------- the outcome of audioOut ---------- */
    function waitOut(d, ms) {
        let w = null;
        const p = new Promise(res => {
            w = { dev: d, res: res, tm: null };
            w.tm = T.setTimeout(() => { waiters = waiters.filter(x => x !== w); res(null); }, ms);
            waiters.push(w);
        });
        p.cancel = () => { waiters = waiters.filter(x => x !== w); T.clearTimeout(w.tm); w.res(null); };
        return p;
    }
    async function turnOn(d, g) {
        const w = waitOut(d, WAIT_EVENT_MS);
        setOn(true);
        let reply;
        try { reply = await call('audioOut', true, d); } catch (e) {
            w.cancel();
            const code = e && e.code;
            if (code === 'ECLOSED') return { abort: true };
            if (code === 'unknown_cmd' || code === 'not_implemented') return { stop: true, t: { dev: d, reason: 'old_player' } };
            if (code === 'bad_state') return { stop: true, t: { dev: d, reason: 'not_pcm' } };
            return { t: { dev: d, reason: code || 'error' } };
        }
        if (g !== gen) { w.cancel(); return { abort: true }; }
        if (reply.state === 'none') { w.cancel(); return { none: true }; }
        if (OPEN.indexOf(reply.state) >= 0) { w.cancel(); out = reply.state; return { ok: true }; }
        const ev = await w;
        if (g !== gen) return { abort: true };
        if (!ev) return { t: { dev: d, reason: 'timeout' } };
        if (OPEN.indexOf(ev.state) >= 0) return { ok: true };
        if (ev.state === 'none') return { none: true };
        if (ev.state === 'failed') {
            const f = P.pcmFailure(ev.reason, ev.err), t = { dev: d, reason: ev.reason || 'failed' };
            if (typeof ev.err === 'number') t.err = ev.err;
            if (ev.lock && ev.lock.detail) t.detail = ev.lock.detail;
            return f.action === 'stop' ? { stop: true, t: t } : { t: t };
        }
        return { t: { dev: d, reason: ev.state === 'lost' ? 'stalled' : ev.state } };
    }

    /* ---------- acquire ---------- */
    function acquire(why) {
        if (!bound) return;
        if (acquiring !== null) { again = true; return; }     // not lost: looked at again when this one ends
        const g = gen;
        acquiring = g;
        again = false;
        track(doAcquire(g, why).catch(e => cb('onError', { code: e && e.code || 'internal', message: 'acquire: ' + (e && e.message || e) }))
            .then(() => {
                if (acquiring !== g) return;
                acquiring = null;
                const more = again;
                again = false;
                // called off, asked for again meanwhile, or the route went while it ran: what is wanted now gets its turn
                if (g !== gen || more || (!on && wantSound())) sync();
            }));
    }
    /** A route change while an acquire runs voids it: it ends at its next step and sync() looks again. */
    function voidAcquire() { if (acquiring !== null) bump(); }
    async function doAcquire(g, why) {
        if (notice !== 'recovering') setNotice('starting');
        stats.acquires++;
        stats.tries = [];
        const t0 = mono();
        say('acquire (' + why + ')');
        const order = [proc.device, proc.sinkNoCard ? 'carlife' : null].concat(ORDER).filter((d, i, a) => d && ORDER.indexOf(d) >= 0 && a.indexOf(d) === i);
        for (let i = 0; i < order.length; i++) {
            const d = order[i];
            if (g !== gen) return;
            let r;
            try { r = await route.connect(d); } catch (e) {
                if (g !== gen) return;
                const code = e && e.code || 'audio_error';
                if (code === 'car_holds_sound') { taken('car_holds_sound'); return; }
                if (code === 'audio_aborted') {
                    // the route was reset under us (an AudioManager restart): the same order again, a little later
                    if (aborted++ < ABORT_RETRIES) { retryLater(); return; }
                }
                stats.tries.push({ dev: d, reason: code });
                continue;
            }
            if (g !== gen) return;
            dev = d; routeUp = true; routeHeld = false;
            if (!r || !r.kept || routeAt === null) routeAt = mono();
            stats.dev = d;
            if (r && typeof r.ms === 'number' && !r.kept) stats.routeMs = r.ms;
            const t1 = mono();
            const res = await turnOn(d, g);
            if (res.abort || g !== gen) return;
            if (res.ok) { stats.openMs = Math.round(mono() - t1); success(d, t0); return; }
            if (res.none) { silentNone(); return; }
            stats.tries.push(res.t);
            say('pcm ' + d + ': ' + res.t.reason + (res.t.err !== undefined ? '/' + res.t.err : ''), true);
            outOff();
            await releaseRoute();
            if (g !== gen) return;
            if (res.stop) break;
        }
        giveUp();
    }
    function retryLater() {
        if (retryTimer) return;
        retryTimer = T.setTimeout(() => { retryTimer = null; sync(); }, ABORT_RETRY_MS);
        if (retryTimer && retryTimer.unref) retryTimer.unref();
    }
    function success(d, t0) {
        aborted = 0;
        proc.device = d;
        cb('onDevice', d);
        gaveUp = false; failInfo = null;
        stats.tries.push({ dev: d, reason: 'ok' });
        stats.t0 = t0;
        const off = opts.offsets && typeof opts.offsets[d] === 'number' ? opts.offsets[d] : null;
        if (off !== null) { stats.offset = off; call('offset', off).catch(e => say('offset: ' + (e && e.code), true)); }
        say('pcm ' + d + ' ' + out);
        if (out === 'playing') playing(); else setNotice(notice === 'recovering' ? 'recovering' : 'starting');
        startStatus();
    }
    function giveUp() {
        const fails = stats.tries.filter(t => t.reason !== 'ok');
        const best = fails.slice().sort((a, b) => rank(a) - rank(b))[0] || { reason: 'internal' };
        gaveUp = true;
        failInfo = { code: best.reason };
        if (best.err !== undefined) failInfo.err = best.err;
        if (best.detail) failInfo.detail = best.detail;
        say('given up: ' + fails.map(t => t.dev + ' ' + t.reason).join(', '), true);
        setNotice('failed', failInfo);
    }
    function silentNone() { noTrack = true; setNotice('none'); offAndRelease('no sound track'); }
    /** A call, another source or a stalled device took the sound: the film pauses and does not come back by itself. */
    function taken(reason) {
        bump();
        fresh = true;
        takenHold = true;
        if (reason === 'sound_stalled') stats.lost++;
        outOff();
        setNotice('off');
        call('pause').catch(() => null);
        cb('onRouteLost', reason);
    }

    /* ---------- player events ---------- */
    function playing() {
        if (stats.firstMs === null && typeof stats.t0 === 'number') stats.firstMs = Math.round(mono() - stats.t0);
        setNotice('playing');
    }
    function onOut(ev) {
        if (!bound || !ev) return;
        waiters.slice().forEach(w => {
            if (ev.state === 'opening' || ev.state === 'off' || (ev.route && w.dev && ev.route !== w.dev)) return;
            waiters = waiters.filter(x => x !== w);
            T.clearTimeout(w.tm);
            w.res(ev);
        });
        if (ev.route && dev && ev.route !== dev) return;           // an earlier device's last word
        if (ev.state === 'playing' && out !== 'playing') playingSince = mono(); else if (ev.state !== 'playing') playingSince = null;
        out = ev.state; outAt = mono();
        if (ev.state === 'playing') { if (on) playing(); return; }
        if (ev.state === 'none') { if (acquiring === null) silentNone(); return; }
        if (ev.state === 'lost') {
            if (!on) return;
            say('sound stalled', true);
            taken('sound_stalled');
            return;
        }
        if (ev.state !== 'failed' || acquiring !== null || !on) return;
        const f = P.pcmFailure(ev.reason, ev.err), t = mono();
        // BMW's MediaPlayer playing the card on the same sink may hold the device: no more cards in this UI process
        if (((ev.reason === 'device_open' && ev.err === P.EBUSY) || ev.reason === 'alsa_write') && cardFrom() !== null && t - cardFrom() <= CARD_CONFLICT_MS && !proc.cardConflict) {
            cardConflict();
            return;
        }
        if (f.action === 'stop') {
            stats.tries.push({ dev: dev, reason: ev.reason, err: ev.err });
            giveUp();
            offAndRelease('pcm off for the process');
            return;
        }
        // the player tries again by itself; three failures in 30 s: off, release and one fresh acquire, else failed
        writeFails = writeFails.filter(x => t - x < WRITE_FAIL_WINDOW_MS).concat(t);
        say('pcm ' + (ev.reason || 'failed') + (ev.err !== undefined ? '/' + ev.err : ''), true);
        setNotice('recovering');
        if (writeFails.length < WRITE_FAILS) return;
        writeFails = [];
        bump();
        offAndRelease('repeated failures');
        if (reacquired) { stats.tries.push({ dev: ev.route || 'pcm', reason: ev.reason || 'failed', err: ev.err }); giveUp(); return; }
        reacquired = true;
        chain.then(() => { if (wantSound()) acquire('after failures'); });
    }
    function onState(ev) {
        const prev = playerState;
        playerState = ev && ev.state || playerState;
        if (playerState === prev) return;
        if (USER_STATES.indexOf(playerState) >= 0) fresh = true;
        if (playerState === 'Resolving') {
            bump();
            setOn(false); out = 'off'; noTrack = false;
            advanced = 0; lastPos = null;
            if (card.state !== 'off') card = { state: 'renew', requestedAt: card.requestedAt, startedAt: null };
            if (stats.acquires) { stats.notice = notice; stats.noticeCode = noticeCode; stats.status = lastStatus; previous = lines(stats); stats = newStats(dev); lastStatus = null; }
        }
        if (playerState === 'Playing') takenHold = false;
        if (playerState === 'Playing') { if (pauseTimer) { T.clearTimeout(pauseTimer); pauseTimer = null; } } else if (dev && !pauseTimer && GONE.indexOf(playerState) < 0) {
            pauseTimer = T.setTimeout(() => { pauseTimer = null; if (bound && playerState !== 'Playing' && dev) { bump(); offAndRelease('paused for ' + PAUSE_RELEASE_MS / 60000 + ' min'); } }, PAUSE_RELEASE_MS);
            if (pauseTimer && pauseTimer.unref) pauseTimer.unref();
        }
        if (GONE.indexOf(playerState) >= 0) {
            bump();
            if (pauseTimer) { T.clearTimeout(pauseTimer); pauseTimer = null; }
            if (on || dev) offAndRelease(playerState);
            setNotice('off');
            return;
        }
        sync();
    }
    function onTime(ev) {
        if (!ev || typeof ev.posMs !== 'number') return;
        const d = lastPos === null ? 0 : ev.posMs - lastPos;
        lastPos = pos = ev.posMs;
        if (wanted() && on && out === 'playing' && d > 0 && d <= 1500) advanced += d;
        checkCard();
    }

    /** Sound wanted and not on: acquire (a kept route only takes audioOut on again). */
    function sync() {
        if (!bound || held) return;
        if (!wantSound() || takenHold) return;              // taken: the film pauses; it sounds again when it plays
        if (disabled) { setNotice('failed', disabled); return; }
        if (noTrack) return;
        if (gaveUp && !fresh) { setNotice('failed', failInfo); return; }
        if (on && dev && routeUp) return;
        if (routeHeld) return;                                      // a call holds the route: its end decides
        if (fresh) { fresh = false; gaveUp = false; reacquired = false; writeFails = []; conflictRetried = false; aborted = 0; }
        acquire(playerState);
    }

    /* ---------- the car's route ---------- */
    function onRouteState(ev) {
        if (!bound || !ev || (dev && ev.dev !== dev)) return;
        if (ev.state === 'suspended' || ev.state === 'gone' || ev.state === 'am_restart') {
            wasWriting = writing();
            routeUp = false; routeHeld = ev.state === 'suspended';
            voidAcquire();
            if (on) outOff();                                       // at once: no film sound over a call
            return;
        }
        if (ev.state === 'connected' && dev) {
            routeUp = true; routeHeld = false;
            voidAcquire();
            if (wantSound()) acquire('route back');
        }
    }
    function onRouteLost(ev) {
        if (!bound || !ev || (dev && ev.dev !== dev)) return;
        const reason = ev.reason || 'route_lost', heard = wasWriting || writing();
        const cardTried = card.state !== 'off' && card.state !== 'renew';
        const idle = dev === 'media_sink' && card.state !== 'shown' && routeAt !== null && mono() - routeAt >= IDLE_TAKE_MS;
        voidAcquire();
        routeGone();
        wasWriting = false;
        stopStatus();
        if (on) outOff();
        if (reason === 'car_holds_sound') { if (bound && !held && (playerState === 'Playing' || (ACQUIRE_STATES.indexOf(playerState) >= 0 && wishes()))) taken(reason); return; }
        if (reason === 'connection_gone' && idle) { idleTake(cardTried); return; }
        if (reason === 'connection_gone' && heard && wanted()) { taken(reason); return; }
        // nobody listened yet (not playing, or only just started): a new route when the film is meant to sound
        if (wantSound() && !takenHold) { setOn(false); acquire(reason); }
    }

    /* ---------- the card ---------- */
    /** A card can keep a media_sink route: the player makes cards and none conflicted or failed to show here. */
    function cardPossible() { return cardCap && !proc.cardConflict && !proc.noCard; }
    function checkCard() {
        if (!cardPossible() || dev !== 'media_sink' || !routeUp || !on) return;
        if (card.state !== 'off' && card.state !== 'renew') return;
        const afterPlay = wanted() && out === 'playing' && advanced >= CARD_AFTER_MS;
        // a long Buffering (or a pause) right after the route came: the card keeps the HMI from taking it
        const idleRoute = wantSound() && OPEN.indexOf(out) >= 0 && routeAt !== null && mono() - routeAt >= CARD_IDLE_MS;
        if (afterPlay || idleRoute) startCard();
    }
    /** media_sink taken while no card was shown: the HMI's idle rule, not a listener. The film goes on. */
    function idleTake(cardTried) {
        proc.sinkTakes = (proc.sinkTakes || 0) + 1;
        if (!cardPossible() || cardTried || proc.sinkTakes >= 2) {
            if (!proc.sinkNoCard) say('media_sink is taken without a card: carlife first', true);
            proc.sinkNoCard = true;
            proc.device = 'carlife';
        } else say('media_sink taken before the card showed: again', true);
        if (wantSound() && !takenHold) { setOn(false); acquire('idle route taken'); }
    }
    function startCard() {
        const g = gen, d = dev;
        card = { state: 'requested', requestedAt: mono(), startedAt: null };
        const c = card;
        track(call('carCard', Math.round(pos)).then(r => {
            if (!bound || g !== gen || dev !== d || card !== c) return null;
            c.state = 'playing'; c.startedAt = mono();
            return route.card.play(r.path);
        }).then(v => { if (v && v.state === 'not_shown' && card === c) c.state = 'not_shown'; return v; })
            .catch(e => {
                const code = e && e.code || 'error';
                if (card === c) { c.state = 'failed'; c.err = code; }
                if (code === 'audio_unavailable' || code === 'audio_bad_path') proc.noCard = true;     // no MediaPlayer here, or no card file it may play
                say('card: ' + code, true);
            }));
    }
    function cardConflict() {
        proc.cardConflict = true;
        card.state = 'conflict';
        say('card and sound on the same device: no more cards', true);
        try { track(route.card.stop()); } catch (e) { /* never */ }
        if (conflictRetried) return;
        conflictRetried = true;
        bump();
        setOn(false);
        acquire('card conflict');
    }
    function onCard(ev) { if (bound && ev && (card.state === 'playing' || card.state === 'requested')) card.state = ev.state; }
    /** The card's start, or the first 'playing' after it when the film only began after the card. */
    function cardFrom() { return card.startedAt === null ? null : Math.max(card.startedAt, playingSince !== null ? playingSince : -Infinity); }
    function onCardEnd() {
        if (!bound || card.state !== 'shown') return;
        card.state = 'ended';
        if (wanted() && !proc.cardConflict && mono() - card.requestedAt >= CARD_RENEW_MS) startCard();
    }

    /* ---------- status for the report and for hold ---------- */
    function startStatus() {
        if (statusTimer || disabled) return;
        const ask = () => call('status').then(r => { const v = P.validateReply('status', r || {}); if (v.ok && v.value.pcm) lastStatus = v.value.pcm; }, () => null);
        ask();
        statusTimer = T.setInterval(ask, STATUS_MS);
        if (statusTimer && statusTimer.unref) statusTimer.unref();
    }
    function stopStatus() { if (statusTimer) { T.clearInterval(statusTimer); statusTimer = null; } }
    function written() {
        return new Promise(res => {
            const tm = T.setTimeout(() => res(null), HOLD_STATUS_MS * 2);
            // no pcm member: the device is closed, nothing is written
            call('status').then(r => { T.clearTimeout(tm); const v = P.validateReply('status', r || {}); res(!v.ok ? null : v.value.pcm && typeof v.value.pcm.writtenFrames === 'number' ? v.value.pcm.writtenFrames : 0); }, () => { T.clearTimeout(tm); res(null); });
        });
    }

    function lines(st) {
        if (!st.acquires && notice !== 'failed') return [];
        const s = (st.notice ? st.status : lastStatus) || {}, r = (() => { try { return route.snapshot(); } catch (e) { return {}; } })();
        const state = st.notice || notice, code = st.notice ? st.noticeCode : noticeCode;
        const ms = v => (typeof v === 'number' ? Math.round(v) + 'ms' : '-'), n = v => (typeof v === 'number' ? v : '-');
        const lock = s.lock || {};
        const l = ['pcm: dev=' + (st.dev || '-') + ' state=' + state + (code ? ' code=' + code : '') +
            ' tries=' + (st.tries.length ? st.tries.map(t => t.dev + ':' + t.reason).join(',') : '-') +
            ' route=' + ms(st.routeMs) + ' open=' + ms(st.openMs) + ' first=' + ms(st.firstMs) +
            ' written=' + (typeof s.writtenFrames === 'number' ? Math.round(s.writtenFrames / 48000) + 's' : '-') +
            ' xruns=' + n(s.xruns) + ' starves=' + n(s.starves) + ' snaps=' + n(s.snaps) + ' delay=' + ms(s.delayMs) + ' drift=' + ms(s.driftMs) +
            ' ring=' + ms(s.ringMs) + ' lock=' + (lock.state || '-') + ' gid=' + n(lock.gid) + ' offset=' + (st.offset === null ? '-' : st.offset) +
            ' card=' + (proc.cardConflict ? 'off(conflict)' : card.state) + ' lost=' + st.lost];
        st.tries.filter(t => t.reason !== 'ok').forEach(t => l.push('pcm try: ' + t.dev + ' ' + t.reason + '/' + (t.err !== undefined ? t.err : t.detail || '-')));
        l.push('carlife spoof=' + (r.spoofed ? 'on' : 'off'));
        return l.map(x => String(x).slice(0, 400));
    }

    const onPlayer = { state: onState, time: onTime, audioOut: onOut, info: ev => { if (ev && Array.isArray(ev.audio) && ev.audio.length === 0) noTrack = true; } };
    const onRoute = { routeState: onRouteState, routeLost: onRouteLost, card: onCard, cardEnd: onCardEnd };
    Object.keys(onPlayer).forEach(k => player.on(k, onPlayer[k]));
    Object.keys(onRoute).forEach(k => route.on(k, onRoute[k]));
    const ticker = T.setInterval(() => { try { checkCard(); } catch (e) { /* never */ } }, CHECK_MS);
    if (ticker && ticker.unref) ticker.unref();
    if (ACQUIRE_STATES.indexOf(playerState) >= 0) sync();

    return {
        hold(v) {
            v = v === true;
            if (!bound || v === held) return;
            held = v;
            if (!v) { sync(); return; }
            bump();
            if (notice !== 'failed' && notice !== 'none') setNotice('off');
            if (disabled) return;
            // the player must confirm the off within HOLD_CONFIRM_MS and stop writing; if not, the car-side switch
            let confirmed = false;
            const mark = outAt;
            outOff().then(r => { if (r) confirmed = true; });
            if (holdTimer) T.clearTimeout(holdTimer);
            holdTimer = T.setTimeout(() => {
                holdTimer = null;
                if (!bound || !held) return;
                if (!confirmed && !(out === 'off' && outAt > mark)) { card.state = card.state === 'off' ? 'off' : 'stopped'; releaseRoute('hold: the player did not confirm'); return; }
                written().then(w1 => {
                    const later = new Promise(res => T.setTimeout(res, HOLD_STATUS_MS));
                    return later.then(() => written()).then(w2 => {
                        if (!bound || !held) return;
                        if (w1 === null || w2 === null || w2 > w1) releaseRoute('hold: the player still writes');
                    });
                });
            }, HOLD_CONFIRM_MS);
            if (holdTimer && holdTimer.unref) holdTimer.unref();
        },
        /** Also when the socket is gone or an acquire is under way: the route never outlives the player screen. */
        unbind() {
            if (!bound) return;
            bump();
            waiters.slice().forEach(w => { T.clearTimeout(w.tm); w.res(null); });
            waiters = [];
            T.clearInterval(ticker);
            [pauseTimer, holdTimer, retryTimer].forEach(t => { if (t) T.clearTimeout(t); });
            stopStatus();
            Object.keys(onPlayer).forEach(k => player.removeListener(k, onPlayer[k]));
            Object.keys(onRoute).forEach(k => route.removeListener(k, onRoute[k]));
            if (!disabled) track(call('audioOut', false).catch(() => null));
            bound = false;
            setOn(false);
            dev = null; routeUp = false;
            let p;
            try { p = route.release(); } catch (e) { p = Promise.resolve(); }
            track(p);
        },
        snapshot() { return { state: notice, code: noticeCode, playerState: playerState, acquiring: acquiring !== null, held: held, gaveUp: gaveUp, dev: dev, on: on, out: out, card: proc.cardConflict ? 'conflict' : card.state, stats: JSON.parse(JSON.stringify(stats)) }; },
        idle() { return chain; },
        sessionLines() { const l = lines(stats); return l.length ? l : previous; },
        summaryLines() { return previous.concat(lines(stats)); }
    };
}

module.exports = { bindPcmToPlayer, PAUSE_RELEASE_MS, WAIT_EVENT_MS, CARD_AFTER_MS, CARD_IDLE_MS, HOLD_CONFIRM_MS };
