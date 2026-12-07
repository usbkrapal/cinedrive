// SPDX-License-Identifier: MIT
'use strict';
// FAKE helpers for packages/platform tests: a manual clock and a FAKE kit-style signal source
// (watch/onAvailable/hasNative), and the emulated AudioManager + MediaPlayer for the sound tests.
// All ids and names are synthetic test values.

const { createEmuMediaPlayer } = require('../emu_media_player');

/** Manual clock: now(), setInterval/clearInterval/setTimeout/clearTimeout, advance(ms). */
function fakeClock(start) {
    let t = start || 1000000, nextId = 1;
    const timers = {};
    function add(fn, ms, repeat) { const id = nextId++; timers[id] = { fn: fn, ms: Math.max(1, ms || 0), at: t + Math.max(1, ms || 0), repeat: repeat }; return id; }
    const c = {
        now: () => t,
        setInterval: (fn, ms) => add(fn, ms, true),
        clearInterval: id => { delete timers[id]; },
        setTimeout: (fn, ms) => add(fn, ms, false),
        clearTimeout: id => { delete timers[id]; },
        advance(ms) {
            const end = t + ms;
            for (;;) {
                let id = null;
                Object.keys(timers).forEach(k => { if (timers[k].at <= end && (id === null || timers[k].at < timers[id].at)) id = k; });
                if (id === null) break;
                const tm = timers[id];
                t = tm.at;
                if (tm.repeat) tm.at += tm.ms; else delete timers[id];
                tm.fn();
            }
            t = end;
        },
        count: () => Object.keys(timers).length
    };
    return c;
}

/** FAKE kit signals. feed(iface, field, value) calls watch handlers; opts.fail = {iface: true} makes watch report an error. */
function fakeSignals(opts) {
    opts = opts || {};
    const subs = [];
    const s = {
        watched: [],
        watch(iface, inst, handlers, log, wopts) {
            s.watched.push({ iface: iface, inst: inst, fields: Object.keys(handlers || {}), opts: wopts });
            const res = { iface: iface, available: !!(opts.available && opts.available[iface]), error: null, proxy: opts.withProxy ? { fakeProxy: iface } : null, shutdown: () => Promise.resolve() };
            if (opts.fail && opts.fail[iface]) res.error = 'FAKE: no config for ' + iface;
            else subs.push({ iface: iface, h: handlers || {}, res: res });
            return Promise.resolve(res);
        },
        feed(iface, field, value) {
            subs.forEach(x => { if (x.iface === iface && x.h[field]) { x.res.available = true; x.h[field](value); } });
        },
        setAvailable(iface, a) { subs.forEach(x => { if (x.iface === iface) x.res.available = a; }); },
        /** like setAvailable, and also calls the onAvailable(proxy, fn) listeners of that interface */
        dropProvider(iface) { s.setAvailable(iface, false); (s.availFns[iface] || []).forEach(fn => fn(false)); },
        availFns: {},
        onAvailable(px, fn) {
            const x = subs.filter(y => y.res.proxy === px)[0];
            if (x) (s.availFns[x.iface] = s.availFns[x.iface] || []).push(fn);
            return Promise.resolve();
        },
        hasNative: () => !!opts.native
    };
    return s;
}

/**
 * The emulated AudioManager + MediaPlayer (emu_media_player.js) as the kit's signals. State is in `car`;
 * calls are recorded in `car.calls` as 'method' or 'method:arg'. Files are 60 s long unless opts.lengthOf.
 */
function fakeSomeip(opts) { return createEmuMediaPlayer(Object.assign({ lengthOf: () => 60000 }, opts || {})); }

const flush = () => new Promise(r => setImmediate(r));
async function flushAll(n) { for (let i = 0; i < (n || 5); i++) await flush(); }

module.exports = { fakeClock, fakeSignals, fakeSomeip, flush, flushAll };
