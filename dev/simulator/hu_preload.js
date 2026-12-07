// SPDX-License-Identifier: MIT
'use strict';
// Simulator only: loaded with `node -r` into the kit emulator's app process (Node 8.16.2) before hu-stub.js.
// Gives the app's emulated BMW MediaPlayer (packages/platform/emu_media_player.js, rules unchanged) the monotonic
// clock (a Docker VM's wall clock is stepped back by 100 ms and more while time is synced) and tells the
// simulator which file is heard since when, so the page can play exactly that. Car events from the page's panel:
//   {t:'sim', k:'call', on}   the car holds the sound: our connection is CS_SUSPENDED, a new one too
//   {t:'sim', k:'popup', on}  an HMI popup has the focus (hu-stub.js hasFocus / onFocus, patched by sim_patch.js)
// To the simulator: {t:'sim', k:'hello'}, {k:'open', n, path, size, lenMs}, {k:'play', n, at, gap}, {k:'stop', n, at};
// at: CLOCK_MONOTONIC ms, for 'play' the moment that position 0 of the file was (or would have been) heard.
const Module = require('module');

const POLL_MS = 8;
const sim = global.cdSim = { popup: false, call: false, focus: [] };
const cars = [];
let n = 0, lastEnd = null;

function mono() { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }
function send(m) { m.t = 'sim'; if (process.connected) process.send(m); }
function ours(car, c) { return c.sourceID === car.sources[0].sourceID; }
function suspend(s, on) {
    if (on) s.takeRoute('car_holds_sound');
    else s.car.connections.forEach(c => { if (ours(s.car, c)) delete c.connectionState; });
}

/** Passive: reads the player's fields; heard() is asked only right after a change, so its timing stays its own. */
function watch(s) {
    const car = s.car, st = { it: null, n: 0, on: false, at: 0, seeks: 0, seen: 0 };
    const call = s.call;
    s.call = function (px, method, p) {
        const r = call.call(s, px, method, p);
        if (method === 'setTime') st.seeks++;
        if (method === 'connect' && sim.call) suspend(s, true);
        return r;
    };
    function stop(t) {
        const end = Math.min(t, st.at + st.it.lenMs);
        st.on = false; lastEnd = end;
        send({ k: 'stop', n: st.n, at: end });
    }
    setInterval(() => {
        const it = car.item;
        if (it !== st.it) {
            if (st.on) stop(mono());
            st.it = it;
            if (it) {
                const o = car.opened[car.opened.length - 1];
                st.n = ++n;
                send({ k: 'open', n: st.n, path: it.path, size: o ? o.size : null, lenMs: it.lenMs });
            }
        }
        if (!it) return;
        const on = it.live && car.state === 'PLAY' && car.connections.some(c => ours(car, c) && (c.connectionState === undefined || c.connectionState === 'CS_CONNECTED'));
        if (st.on && (!on || st.seeks !== st.seen)) stop(mono());
        st.seen = st.seeks;
        if (on && !st.on) {
            const h = s.heard(), t = mono();
            if (!h) return;
            st.on = true; st.at = t - h.ms;
            send({ k: 'play', n: st.n, at: st.at, from: t, pos: h.ms, gap: lastEnd === null ? null : st.at + (h.ms > 50 ? h.ms : 0) - lastEnd });
        }
    }, POLL_MS).unref();
}

const load = Module._load;
Module._load = function (request) {
    const m = load.apply(this, arguments);
    if (!/(^|\/)emu_media_player$/.test(request) || !m || typeof m.createEmuMediaPlayer !== 'function') return m;
    return Object.assign({}, m, {
        createEmuMediaPlayer(opts) {
            const s = m.createEmuMediaPlayer(Object.assign({}, opts, { now: (opts && opts.now) || mono }));
            try { cars.push(s); watch(s); } catch (e) { console.error('simulator sound: ' + (e && e.stack || e)); }
            return s;
        }
    });
};

process.on('message', m => {
    if (!m || m.t !== 'sim') return;
    if (m.k === 'call' && sim.call !== !!m.on) { sim.call = !!m.on; cars.forEach(s => suspend(s, sim.call)); }
    if (m.k === 'popup' && sim.popup !== !!m.on) {
        sim.popup = !!m.on;
        sim.focus.forEach(fn => { try { fn('MAIN', !sim.popup); } catch (e) { console.error('focus: ' + (e && e.stack || e)); } });
    }
});
send({ k: 'hello' });
