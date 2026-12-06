// SPDX-License-Identifier: MIT
'use strict';
// Park gate, fail closed (ARCHITECTURE §9.5, ADR-0020, MGU_COMPATIBILITY §7). Written by us; no
// reference gate is copied (MC's parkgate.js has a TEST OVERRIDE, never copy it).
//
//   const gate = parkGate.start(signals, { log });     // signals: the kit's ctx.signals (or emu_vehicle)
//   gate.isParked()          // true only with a fresh valid speed < 1 km/h and P where reported
//   gate.reason()            // why not: 'no_speed' | 'invalid_speed' | 'stale_speed' | 'moving' | ...
//   const off = gate.onChange((parked, reason) => ...);  // on every flip, incl. a reading going stale
//   gate.recheck()           // evaluates now (no wait for the tick), notifies a flip, returns isParked()
//   gate.stop();
// isParked() is never true before the listeners were told 'parked': so whoever saw parked always gets the
// next 'moving' notification (the gate notifies flips only).
//
// Rule (UNVERIFIED ON CAR; signal names and scales are VERIFIED code facts from the references):
// - speed = Vehicle2.statusCarSpeed2.speedVehicleCentreOfGravity * 0.015625 km/h; raw 65535 = invalid;
//   raw must be a finite number in 0..65534. Parked needs kmh < 1 and the reading <= 2 s old.
// - selector: VehicleInformation.statusGearboxDrive.statusActualStageDrive (P = 1 or 'P') and
//   VehicleInformation.DataPowerTrain2.statusGearSelectionDrive (P = 3 or 'P'; 4/'NP' = "N or P"
//   is NOT P). Every selector that has reported must say P. Selector values are kept until the next
//   notification (both fields are notify-only in app.json, so they cannot be re-read).
// - A selector field counts once it has sent a value (SOME/IP fields notify their value on subscribe);
//   a field that never sent one is ignored, so a car reporting only one of the two still works. A
//   reported value that is not readable is unknown = driving. With no selector value at all, parked
//   follows the speed alone, but only after selectorGraceMs from start (a selector may answer late).
// - When the VehicleInformation provider becomes unavailable (kit watch result available -> false,
//   or the kit's onAvailable(false)), every selector that has reported turns 'unknown' (= driving)
//   until a new notification comes: a cached P is never trusted past its provider (QA defect 2).
// - Anything unknown is driving. Errors in the signal layer never open the gate.
// - Options can only tighten the rule: maxKmh <= 1, maxAgeMs <= 2000, selectorGraceMs >= 5000,
//   tickMs 50..250, pollMs 50..1000. Time is monotonic (platform_clock.monoMs) unless opts.now is given.

const { monoMs } = require('./platform_clock');

const VEHICLE2 = 'de.bmw.infotainment.vehicle.Vehicle2';
const VEHICLE_INFO = 'de.bmw.infrastructure.VehicleInformation';
const SPEED_FACTOR = 0.015625;
const SPEED_INVALID = 65535;

const DEFAULTS = {
    maxKmh: 1,               // parked below this (strict)
    maxAgeMs: 2000,          // ADR-0020: a reading older than 2 s counts as moving
    pollMs: 1000,            // kit watch re-reads the speed this often (a standing car may not notify)
    tickMs: 250,             // re-evaluation for readings going stale
    selectorGraceMs: 5000    // wait this long for a selector before trusting the speed alone
};

/** Raw statusCarSpeed2 value (object or number) -> {kmh} | {invalid: true}. */
function parseSpeed(v) {
    const raw = v !== null && typeof v === 'object' ? v.speedVehicleCentreOfGravity : v;
    if (typeof raw !== 'number' || !isFinite(raw) || raw < 0 || raw >= SPEED_INVALID) return { invalid: true };
    return { kmh: raw * SPEED_FACTOR };
}

/** One selector reading -> 'P' | 'notP' | 'unknown'. pNumber: the numeric code of P for this field. */
function selectorIsP(raw, pNumber) {
    if (typeof raw === 'number' && isFinite(raw)) return raw === pNumber ? 'P' : 'notP';
    if (typeof raw === 'string' && raw.length > 0 && raw.length <= 32) return raw.trim().toUpperCase() === 'P' ? 'P' : 'notP';
    return 'unknown';
}

function parseStage(v) {
    const raw = v !== null && typeof v === 'object' ? v.statusActualStageDrive : v;
    return selectorIsP(raw, 1);
}

function parseGearSelection(v) {
    const raw = v !== null && typeof v === 'object' ? v.statusGearSelectionDrive : v;
    return selectorIsP(raw, 3);
}

/**
 * Pure rule. st: {startedAt, speed: {kmh?, invalid?, at} | null, speedError, selectors: [{value: 'P'|'notP'|'unknown'|null}]}
 * @returns {{parked: boolean, reason: string}}
 */
function evaluate(st, now, o) {
    o = o || DEFAULTS;
    if (!st || typeof now !== 'number') return { parked: false, reason: 'no_state' };
    if (!st.speed) return { parked: false, reason: st.speedError ? 'no_speed_signal' : 'no_speed' };
    if (st.speed.invalid) return { parked: false, reason: 'invalid_speed' };
    const age = now - st.speed.at;
    if (!(age >= 0) || age > o.maxAgeMs) return { parked: false, reason: 'stale_speed' };
    if (!(st.speed.kmh < o.maxKmh)) return { parked: false, reason: 'moving' };
    const sels = st.selectors || [];
    let anyPresent = false;
    for (let i = 0; i < sels.length; i++) {
        const s = sels[i];
        if (!s.value) continue;
        anyPresent = true;
        if (s.value === 'unknown') return { parked: false, reason: 'selector_unknown' };
        if (s.value !== 'P') return { parked: false, reason: 'selector_not_p' };
    }
    if (!anyPresent && now - st.startedAt < o.selectorGraceMs) return { parked: false, reason: 'selector_wait' };
    return { parked: true, reason: anyPresent ? 'parked' : 'parked_speed_only' };
}

// [min, max] per option: a caller may make the gate stricter, never looser (ADR-0020 / ADR-0022)
const LIMITS = {
    maxKmh: [0, DEFAULTS.maxKmh],
    maxAgeMs: [0, DEFAULTS.maxAgeMs],
    pollMs: [50, DEFAULTS.pollMs],
    tickMs: [50, DEFAULTS.tickMs],
    selectorGraceMs: [DEFAULTS.selectorGraceMs, 600000]
};

function pick(opts) {
    const o = {};
    Object.keys(DEFAULTS).forEach(k => {
        const v = opts && typeof opts[k] === 'number' && isFinite(opts[k]) ? opts[k] : DEFAULTS[k];
        o[k] = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], v));
    });
    return o;
}

/**
 * Start the gate on a kit-style signal source ({watch(iface, inst, handlers, log, opts)}).
 * opts: log, now() ms, setInterval/clearInterval, and the DEFAULTS numbers.
 */
function start(signals, opts) {
    opts = opts || {};
    const o = pick(opts);
    const log = opts.log || null;
    const now = typeof opts.now === 'function' ? opts.now : monoMs;   // a wall-clock jump cannot age readings
    const setI = opts.setInterval || setInterval;
    const clearI = opts.clearInterval || clearInterval;
    const st = {
        startedAt: now(),
        speed: null,
        speedError: false,
        selectors: [{ name: 'statusGearboxDrive', present: false, value: null, at: 0 },
                    { name: 'DataPowerTrain2', present: false, value: null, at: 0 }]
    };
    const listeners = [];
    let last = evaluate(st, now(), o);
    let stopped = false;
    const subs = [];
    let selRes = null;            // kit watch result for VehicleInformation (available is live)
    let selAvail = false;

    function selectorsGone(why) {
        let any = false;
        st.selectors.forEach(s => { if (s.present && s.value !== 'unknown') { s.value = 'unknown'; any = true; } });
        if (any) warn('selector provider ' + why + ': selector unknown until it reports again');
    }

    function checkSelProvider() {
        if (!selRes) return;
        const a = selRes.available === true;
        if (selAvail && !a) selectorsGone('unavailable');
        selAvail = a;
    }

    function warn(msg) { try { if (log && log.warn) log.warn('park gate: ' + msg); } catch (e) { /* logging never throws */ } }

    function recompute() {
        if (stopped) return;
        try { checkSelProvider(); } catch (e) { /* never */ }
        let r;
        try { r = evaluate(st, now(), o); } catch (e) { r = { parked: false, reason: 'error' }; }
        const flipped = r.parked !== last.parked;
        last = r;
        if (!flipped) return;
        listeners.slice().forEach(cb => {
            try { cb(r.parked, r.reason); } catch (e) { warn('listener: ' + (e && e.message || e)); }
        });
    }

    function onSpeed(v) {
        const p = parseSpeed(v);
        p.at = now();
        st.speed = p;
        recompute();
    }

    function onSelector(idx, parse) {
        return v => {
            const s = st.selectors[idx];
            s.present = true;
            s.value = parse(v);
            s.at = now();
            if (selRes && selRes.available === true) selAvail = true;
            recompute();
        };
    }

    function watch(iface, handlers, wopts, onRes) {
        if (!signals || typeof signals.watch !== 'function') { onRes({ error: 'no signal source', available: false }); return; }
        let p;
        try { p = signals.watch(iface, '1', handlers, log, wopts); } catch (e) { p = Promise.reject(e); }
        Promise.resolve(p).then(res => {
            if (stopped) { if (res && typeof res.shutdown === 'function') Promise.resolve(res.shutdown()).catch(() => {}); return; }
            subs.push(res);
            onRes(res || { error: 'no result', available: false });
        }, e => onRes({ error: String(e && e.message || e), available: false }));
    }

    watch(VEHICLE2, { statusCarSpeed2: v => { if (!stopped) onSpeed(v); } }, { pollMs: o.pollMs }, res => {
        if (res.error) { st.speedError = true; warn('speed signal unavailable'); recompute(); }
    });
    watch(VEHICLE_INFO, {
        statusGearboxDrive: v => { if (!stopped) onSelector(0, parseStage)(v); },
        DataPowerTrain2: v => { if (!stopped) onSelector(1, parseGearSelection)(v); }
    }, undefined, res => {
        if (res.error) { warn('selector signal unavailable: speed only after the grace time'); return; }
        selRes = res;
        selAvail = res.available === true;
        // event-driven loss as well (the tick alone could miss a short flap)
        if (res.proxy && signals && typeof signals.onAvailable === 'function') {
            try {
                Promise.resolve(signals.onAvailable(res.proxy, a => {
                    if (stopped) return;
                    if (!a) { selectorsGone('unavailable'); selAvail = false; recompute(); }
                })).catch(() => {});
            } catch (e) { /* the tick still checks res.available */ }
        }
    });

    const timer = setI(recompute, o.tickMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    return {
        isParked() {
            if (stopped) return false;
            try { return last.parked && evaluate(st, now(), o).parked; } catch (e) { return false; }
        },
        recheck() { recompute(); return this.isParked(); },
        reason() {
            if (stopped) return 'stopped';
            try { return evaluate(st, now(), o).reason; } catch (e) { return 'error'; }
        },
        snapshot() {
            const r = stopped ? { parked: false, reason: 'stopped' } : evaluate(st, now(), o);
            return {
                parked: r.parked, reason: r.reason,
                speedKmh: st.speed && !st.speed.invalid ? st.speed.kmh : null,
                speedAgeMs: st.speed ? now() - st.speed.at : null,
                selectors: st.selectors.map(s => ({ name: s.name, present: s.present, value: s.value }))
            };
        },
        onChange(cb) {
            if (typeof cb !== 'function') throw new TypeError('onChange needs a function');
            listeners.push(cb);
            return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); };
        },
        stop() {
            if (stopped) return;
            const wasParked = last.parked;
            stopped = true;
            clearI(timer);
            subs.forEach(res => { if (res && typeof res.shutdown === 'function') Promise.resolve().then(() => res.shutdown()).catch(() => {}); });
            last = { parked: false, reason: 'stopped' };
            if (wasParked) listeners.slice().forEach(cb => { try { cb(false, 'stopped'); } catch (e) { /* ignore */ } });
            listeners.length = 0;
        }
    };
}

module.exports = {
    start, evaluate, parseSpeed, parseStage, parseGearSelection,
    DEFAULTS, LIMITS, VEHICLE2, VEHICLE_INFO, SPEED_FACTOR, SPEED_INVALID
};
