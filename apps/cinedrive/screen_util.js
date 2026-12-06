// SPDX-License-Identifier: MIT
'use strict';
// Helpers every screen uses: event subscriptions that end when the screen leaves the stack, coalesced
// refreshes (many rows arriving at once rebuild the screen once), and loading a value into a model slot
// with status / error / offline cache.

/**
 * Subscribes fn to app event ev while scr is on the stack (removed on onPop). Chains an existing onPop.
 */
function listen(app, scr, ev, fn) {
    app.on(ev, fn);
    const prev = scr.onPop;
    scr.onPop = function () { app.removeListener(ev, fn); if (prev) prev.call(scr); };
}

/** Rebuilds scr soon (once per burst); covered screens are rebuilt when shown again. */
function refreshSoon(app, scr) {
    if (scr._refreshPending) return;
    scr._refreshPending = true;
    app.timers.setTimeout(() => {
        scr._refreshPending = false;
        try { app.host.refresh(scr); } catch (e) { app.log.error('refresh ' + scr.id + ': ' + (e && e.stack || e)); }
    }, 16);
}

/**
 * Runs a Core call into slot {status, data, error}; refreshes scr after. Returns the promise (never rejects).
 * opts.keep: keep showing old data while loading again.
 */
function load(app, scr, slot, name, args, opts) {
    const o = opts || {};
    if (!o.keep || !slot.data) slot.status = 'loading';
    slot.error = null;
    const seq = slot.seq = (slot.seq || 0) + 1;
    return app.call(name, args, o.callOpts).then(data => {
        if (slot.seq !== seq) return;
        slot.status = 'ok'; slot.data = data; slot.offline = false;
        if (o.onData) o.onData(data);
        refreshSoon(app, scr);
    }, e => {
        if (slot.seq !== seq) return;
        slot.error = e;
        if (e && e.code === 'canceled') return;
        if (o.cached) { slot.status = 'ok'; slot.data = o.cached; slot.offline = true; }
        else slot.status = 'error';
        refreshSoon(app, scr);
    });
}

/** Card -> library item. */
function itemOf(card, season, episode) {
    const it = { tmdbType: card.tmdbType, tmdbId: card.tmdbId };
    if (card.tmdbType === 'tv' && season !== undefined) { it.season = season; if (episode !== undefined) it.episode = episode; }
    return it;
}

module.exports = { listen: listen, refreshSoon: refreshSoon, load: load, itemOf: itemOf };
