// SPDX-License-Identifier: MIT
'use strict';
// The player screen and a lost link (docs/UI.md §2 «Outages», ADR-0029).
//   Link: the player reconnects in the background while the film plays from its buffer (or is paused). Nothing is shown
//     then, except one short toast when less than LOW_MS is left. m.lostAt: since when the link is down.
//   Core restart: an https film comes through Core's relay, which ends with that run of Core. When Core is back as
//     another run (diag.status runId), the same file of the same release is prepared quietly and opened at the place the
//     film has reached. It never changes the wish to play, waits while the driving rules hold the film (ADR-0020), and
//     tries again after a failure. A film already buffered to its end is left alone.
const { createCancelSource } = require('../../packages/networking/cancel_token');

const LOW_MS = 15000;
const RETRY_MS = [2000, 4000, 8000, 15000], MAX_TRIES = 40;
// errors a new session can cure: the dead relay's, and a «Повторить» that failed because Core or the link was away
const CURABLE = ['network', 'source_gone', 'ECLOSED', 'unreachable', 'dns', 'timeout'];

/**
 * @param {{app: object, model: object, prepare: function(object): Promise<Object>, open: function(Object)}} o
 *   prepare: playback.prepare for the film on the screen; open: opens its `ready` reply, by m.wantPlay
 */
function createOutage(o) {
    const app = o.app, m = o.model;
    let due = false, busy = null, timer = null, tries = 0, over = false, told = false;

    /* ---------- the link ---------- */
    function lost(waitedMs) { if (m.lostAt == null) m.lostAt = app.now() - waitedMs; }
    function found() { m.lostAt = null; told = false; }
    const toEnd = () => m.durationMs > 0 && m.posMs + m.bufferedMs >= m.durationMs - 2000;
    /** From every `time` event. */
    function onTime() {
        if (m.lostAt == null || told || m.state !== 'Playing' || m.bufferedMs >= LOW_MS || toEnd()) return;
        told = true;
        app.toast(app.t('player.bufferLow', { s: Math.floor(m.bufferedMs / 1000) }), 4000);
    }

    /* ---------- a Core restart ---------- */
    function stopTimer() { if (timer) { app.timers.clearTimeout(timer); timer = null; } }
    function later(fn) {
        stopTimer();
        if (over || ++tries > MAX_TRIES) return;
        timer = app.timers.setTimeout(() => { timer = null; fn(); }, RETRY_MS[Math.min(tries, RETRY_MS.length) - 1]);
        if (timer && timer.unref) timer.unref();
    }
    /** The user does it («Повторить», another track), Core is away again, or the screen leaves. */
    function yieldTo() { stopTimer(); if (busy) { busy.cancel('replaced'); busy = null; } }
    function ask() {
        if (over || !m.relayRun || !app.core.up) return;
        app.call('diag.status', {}).then(r => { due = !!m.relayRun && !!r.runId && r.runId !== m.relayRun; check(); }, () => { if (app.core.up) later(ask); });
    }
    function onCore(ev) { yieldTo(); tries = 0; if (ev === 'up') ask(); }
    const held = () => m.movingPaused || app.drive.decision().audio === 'pause';
    function ready() {
        if (!due || over || !app.core.up || m.reopening || m.phase === 'connecting' || m.phase === 'ended' || held()) return false;
        return m.error ? CURABLE.indexOf(m.error.code) >= 0 : !!m.wait || !toEnd();
    }
    /** From every event that may make it possible: Core, states, the park gate, «Пуск». */
    function check() {
        if (busy || timer || !ready()) return;
        const c = busy = createCancelSource();
        o.prepare(c.token).then(r => {
            if (busy !== c) return;
            busy = null;
            // the car started, or the film ended, meanwhile: the unused session expires by itself, a later check() makes another
            if (r.status === 'ready' && ready()) { reset(); o.open(r); }
        }, e => {
            if (busy !== c) return;
            busy = null;
            app.log.warn('film after a Core restart: ' + (e && e.code));
            if (e && e.code === 'expired') due = false; else later(check);       // gone: «Повторить» leads to the sources
        });
    }
    /** A session of this run of Core: nothing left to do. */
    function reset() { yieldTo(); due = false; tries = 0; }
    app.on('core', onCore);

    return {
        lost: lost, found: found, onTime: onTime, check: check, yieldTo: yieldTo, reset: reset, due: () => due,
        failed: () => { if (due && !busy && !timer) later(check); },
        stop: () => { over = true; yieldTo(); app.removeListener('core', onCore); }
    };
}

module.exports = { createOutage: createOutage, LOW_MS: LOW_MS, RETRY_MS: RETRY_MS };
