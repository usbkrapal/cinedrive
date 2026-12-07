// SPDX-License-Identifier: MIT
'use strict';
// Seeking in the player (docs/UI.md §2 «Seeking»). Model: m.posMs is what the screen shows, m.scrub = {ms, by: 'touch' |
// 'knob'} a place being chosen (the film plays on until it is confirmed).
//   - Every seek is absolute ({ms}). Until the player has arrived, m.posMs stays at the target (pending) and the next
//     -10 / +10 counts from it. A relative seek counts from the player's clock, which still is the old place while it
//     seeks: quick presses got lost. While a session opens the player refuses seeks (ready() is false): the target
//     waits and goes out with the first state that takes it (onState).
//   - Touch on the progress line (UiHost onDrag): the target follows the finger, lifting sends one seek, CANCEL_PX away
//     from the line gives up.
//   - Knob: a press on the focused line starts the seek mode; turning moves the target (STEPS), a press goes there;
//     Back, a long press, a tilt, a touch or IDLE_MS without input give up.
//   - No known duration, an error or a stall: the line takes no input (canSeek). In motion the line follows the rule
//     of the -10 / +10 buttons (ADR-0020).
const END_MS = 5000;                    // the last place a seek goes to: this long before the end
const MAX_MS = 864000000;               // the player's limit (player_schemas.js)
const CANCEL_PX = 120, IDLE_MS = 8000;
// Seconds per knob step by heat: each step of one uninterrupted turn (RUN_MS) adds 1, a fast one 2, a very fast one 3.
const STEPS = [[0, 10], [5, 30], [10, 60], [16, 120], [24, 300]], RUN_MS = 500, FAST_MS = 140, FASTEST_MS = 70;
const NEAR_MS = 1000, LOST_MS = 3000;   // arrived; given up waiting for the target

/** s per step: never more than 1/24 of the film (a 20 min episode: 30 s), never less than 10. */
function stepFor(heat, durationMs) {
    return STEPS.reduce((s, x) => (heat >= x[0] && x[1] * 24000 <= durationMs ? x[1] : s), STEPS[0][1]);
}

/**
 * @param {{app: object, screen: object, model: object, canSeek: function(): boolean, ready: function(): boolean,
 *   cmd: function(string, Object): Promise, update: function()}} o cmd: resolves null when the player refused;
 *   update: draws m.posMs and m.scrub in place
 */
function createSeek(o) {
    const app = o.app, m = o.model;
    let pending = null, moved = false, knob = null, timer = null;
    m.scrub = null;
    const end = () => (m.durationMs > 0 ? Math.max(0, m.durationMs - END_MS) : MAX_MS);

    /* ---------- the player ---------- */
    /** One absolute seek; the screen shows the target from now on. */
    function to(ms) {
        ms = Math.max(0, Math.min(MAX_MS, Math.round(ms)));
        const p = pending = { ms: ms, from: pending ? pending.from : m.posMs, at: app.now(), replied: false };
        if (m.reopening) moved = true;
        m.posMs = ms;
        m.bufferedMs = 0;
        o.update();
        if (!o.ready()) { p.held = true; return Promise.resolve({}); }
        return send(p);
    }
    /** From every state of the player. */
    function onState() { if (pending && pending.held && o.ready()) send(pending); }
    function send(p) {
        p.held = false; p.at = app.now();
        return o.cmd('seek', { ms: p.ms }).then(r => {
            p.replied = true;
            if (r === null && pending === p) { pending = null; m.posMs = p.from; o.update(); }       // refused: where the film is
            return r;
        });
    }
    /** -10 / +10: from the place on the screen. Forwards never goes back, also in the last seconds. */
    function by(sec) {
        const from = m.posMs, ms = sec > 0 ? Math.max(from, Math.min(from + sec * 1000, end())) : Math.max(0, from + sec * 1000);
        if (ms !== from) to(ms);
    }
    /** The player's `time`: what to show. Its old clock and an older seek's target are not shown. */
    function onTime(posMs) {
        const p = pending;
        if (!p) return posMs;
        const now = app.now();
        p.from = posMs;
        if (m.state === 'Seeking') { p.busyAt = now; return p.ms; }
        const near = posMs >= p.ms - NEAR_MS && posMs <= p.ms + (now - p.at) + NEAR_MS;
        if (!p.replied || (!near && now - Math.max(p.at, p.busyAt || 0) < LOST_MS)) return p.ms;
        pending = null;
        return posMs;
    }
    /** A new session starts: at startMs, or where the user went while it was prepared. */
    function newSession(startMs) {
        const ms = moved ? m.posMs : startMs;
        pending = null; moved = false;
        return ms;
    }

    /* ---------- choosing a place ---------- */
    function stopTimer() { if (timer) { app.timers.clearTimeout(timer); timer = null; } }
    function clear() { stopTimer(); knob = null; m.scrub = null; }
    function finish(go) {
        const s = m.scrub, changed = !!s && (s.by === 'touch' || s.ms !== knob.from);
        if (!s) return;
        clear();
        if (go && changed) to(s.ms);
        app.host.refresh(o.screen);                  // the panels' time starts again
    }
    /** From every build, before the panels decide. */
    function sync() { if (m.scrub && !o.canSeek()) clear(); }

    function onDrag(ev) {
        if (ev.phase === 'down') { if (!o.canSeek()) return false; clear(); } else if (!m.scrub || m.scrub.by !== 'touch') return false;
        const bar = app.host.scene.find('pl:prog');
        if (ev.phase === 'cancel' || !bar || Math.abs(ev.y - (bar.frame.y + bar.frame.h / 2)) > CANCEL_PX) { finish(false); return false; }
        const inset = bar.frame.h / 2, part = (ev.x - bar.frame.x - inset) / (bar.frame.w - 2 * inset);       // the dot's way (player_osd barParts)
        m.scrub = { by: 'touch', ms: Math.max(0, Math.min(end(), Math.round(part * m.durationMs / 1000) * 1000)) };
        if (ev.phase === 'up') finish(true); else o.update();
        return true;
    }

    function wait() {
        stopTimer();
        timer = app.timers.setTimeout(() => { timer = null; finish(false); }, IDLE_MS);
        if (timer && timer.unref) timer.unref();
    }
    /** The press on the line. */
    function enter() {
        if (m.scrub || !o.canSeek()) return;
        knob = { from: m.posMs, at: -Infinity, dir: 0, heat: 0 };
        m.scrub = { by: 'knob', ms: m.posMs };
        wait();
        app.host.refresh(o.screen);
    }
    function turn(n) {
        const now = app.now(), dir = n > 0 ? 1 : -1, count = Math.abs(n), gap = now - knob.at, each = gap / count;
        if (gap > RUN_MS || dir !== knob.dir) knob.heat = 0;
        const add = gap > RUN_MS ? 1 : each < FASTEST_MS ? 3 : each < FAST_MS ? 2 : 1, top = Math.max(end(), knob.from);
        let ms = m.scrub.ms;
        for (let i = 0; i < count; i++) { ms = Math.max(0, Math.min(top, ms + dir * 1000 * stepFor(knob.heat, m.durationMs))); knob.heat += add; }
        knob.at = now; knob.dir = dir;
        m.scrub = { by: 'knob', ms: ms };
        wait();
        o.update();
    }
    /** In the seek mode every input is ours. A touch leaves it; only the line and the off switch also take that touch. */
    function onInput(ev) {
        if (!knob || app.host.scene.activeTrap() || ev.touch === 'up') return false;
        if (ev.rotate) { turn(ev.rotate); return true; }
        finish(ev.press === 'short');
        return !(ev.touch && ev.node && (ev.node.key === 'pl:seek' || ev.node.key === 'pl:vimOff'));
    }
    /** The user's Back only leaves the seek mode; the screen's own ones (the next episode, an expired source) go through. */
    function onBack(source) { if (!knob || source === 'next' || source === 'expired') return false; finish(false); return true; }

    return { to: to, by: by, onTime: onTime, onState: onState, newSession: newSession, pending: () => !!pending, sending: since => !!pending && !pending.replied && pending.at > since, sync: sync, onDrag: onDrag, enter: enter, onInput: onInput, onBack: onBack, stop: clear };
}

module.exports = { createSeek: createSeek, stepFor: stepFor, END_MS: END_MS, CANCEL_PX: CANCEL_PX, IDLE_MS: IDLE_MS };
