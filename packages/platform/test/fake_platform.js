// SPDX-License-Identifier: MIT
'use strict';
// FAKE helpers for packages/platform tests: a manual clock and a FAKE kit-style signal source
// (watch/proxy/call/on/onAvailable/hasNative) with a scriptable AudioManager and MediaPlayer.
// All ids and names are synthetic test values.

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
 * FAKE SOME/IP with an AudioManager (CommandControl) and a MediaPlayer. State is in `car`;
 * calls are recorded in `car.calls` as 'method' or 'method:arg'.
 */
function fakeSomeip(opts) {
    opts = opts || {};
    const car = {
        sources: opts.sources || [{ sourceID: 901, name: 'OAPGenericMedia' }, { sourceID: 902, name: 'FAKE_Tuner' }],
        sinks: opts.sinks || [{ sinkID: 1024, name: 'MediaSink_Front' }],
        connections: opts.connections || [],
        nextConn: 50,
        calls: [],
        connectReply: opts.connectReply || null,
        connectedAfter: opts.connectedAfter || 0,   // getListMainConnections calls until CS_CONNECTED
        listCalls: 0,
        time: { elapsed: 0, total: 1 },
        timeListeners: [],
        available: opts.available !== false,
        mpAvailable: opts.mpAvailable !== false
    };
    const am = { kind: 'am' }, mp = { kind: 'mp', getValue: (f) => { car.calls.push('getValue:' + f); return Promise.resolve(f === 'currentItemTime' ? car.time : null); } };
    const s = {
        car: car,
        hasNative: () => false,
        proxy(iface, inst) {
            if (iface === 'org.genivi.am.commandinterface.CommandControl' && inst === '1') return Promise.resolve(am);
            if (iface === 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer' && inst === 'OapGenericMedia') return Promise.resolve(mp);
            return Promise.reject(new Error('FAKE: no ' + iface));
        },
        onAvailable(px, fn) {
            const a = px === am ? car.available : car.mpAvailable;
            if (px === am) car.amAvail = fn; else car.mpAvail = fn;
            if (a) fn(true);
            return Promise.resolve();
        },
        on(px, name, fn) { if (px === mp && name === 'currentItemTime') car.timeListeners.push(fn); return Promise.resolve(); },
        call(px, method, params) {
            car.calls.push(method + (params && params.button ? ':' + params.button + '/' + params.action : params && params.path ? ':' + params.path : params && params.newTimeElapsed !== undefined ? ':' + params.newTimeElapsed : params && params.mainConnectionID ? ':' + params.mainConnectionID : ''));
            if (px === am) {
                if (method === 'getListMainSources') return Promise.resolve({ listMainSources: car.sources });
                if (method === 'getListMainSinks') return Promise.resolve({ listMainSinks: car.sinks });
                if (method === 'getListMainConnections') {
                    car.listCalls++;
                    return Promise.resolve({ listConnections: car.connections.map(c => Object.assign({}, c, { connectionState: c.connectionState || (car.listCalls > car.connectedAfter ? 'CS_CONNECTED' : 'CS_CONNECTING') })) });
                }
                if (method === 'connect') {
                    if (car.connectReply) return Promise.resolve(car.connectReply);
                    const id = car.nextConn++;
                    car.connections.push({ mainConnectionID: id, sourceID: params.sourceID, sinkID: params.sinkID });
                    return Promise.resolve({ mainConnectionID: id, amError: 'E_OK' });
                }
                if (method === 'disconnect') {
                    const n = car.connections.length;
                    car.connections = car.connections.filter(c => c.mainConnectionID !== params.mainConnectionID);
                    return Promise.resolve({ amError: n === car.connections.length ? 'E_NON_EXISTENT' : 'E_OK' });
                }
            }
            if (px === mp) {
                if (method === 'playFile') { car.time = { elapsed: 0, total: 1 }; return Promise.resolve({}); }
                if (method === 'setTime' || method === 'sendButtonEvent') return Promise.resolve({});
            }
            return Promise.reject(new Error('FAKE: unknown method ' + method));
        },
        tick(elapsed, total) { car.time = { elapsed: elapsed, total: total }; car.timeListeners.forEach(fn => fn(car.time)); }
    };
    return s;
}

const flush = () => new Promise(r => setImmediate(r));
async function flushAll(n) { for (let i = 0; i < (n || 5); i++) await flush(); }

module.exports = { fakeClock, fakeSignals, fakeSomeip, flush, flushAll };
