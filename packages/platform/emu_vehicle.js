// SPDX-License-Identifier: MIT
'use strict';
// Emulator vehicle signals: a kit-style signal source ({watch}) for the park gate on the desktop.
//
// - Values from the kit emulator's signal panel ("manual" mode feeds Vehicle2.statusCarSpeed2 and
//   VehicleInformation.statusGearboxDrive through ctx.signals) pass through unchanged.
// - While the panel has fed nothing for panelQuietMs, a simulated car feeds the same fields every
//   intervalMs from a profile: 'parked' (speed raw 0, stage 'P'; the emulator default so video can be
//   tried), 'driving' (50 km/h, 'D') or 'none' (nothing: the gate stays closed, fail closed).
// - Profile from opts.profile or CINEDRIVE_EMU_VEHICLE; setProfile() changes it at run time.
// Only the Platform Adapter's emu implementation uses this, and the adapter refuses emu when the native
// SOME/IP module is present (a head unit), so the simulated "parked" can never reach a car.

const { VEHICLE2, VEHICLE_INFO, SPEED_FACTOR } = require('./park_gate');

const PROFILES = {
    parked: { speedRaw: 0, stage: 'P' },
    driving: { speedRaw: Math.round(50 / SPEED_FACTOR), stage: 'D' },
    none: null
};

function createEmuVehicle(opts) {
    opts = opts || {};
    const panel = opts.signals && typeof opts.signals.watch === 'function' ? opts.signals : null;
    const now = opts.now || Date.now;
    const setI = opts.setInterval || setInterval;
    const clearI = opts.clearInterval || clearInterval;
    const intervalMs = opts.intervalMs || 500;
    const panelQuietMs = opts.panelQuietMs || 2000;
    let profile = PROFILES.hasOwnProperty(opts.profile) ? opts.profile : 'parked';
    const subs = [];       // {iface, handlers, res}
    let panelAt = -Infinity;
    let timer = null;

    function feedSim() {
        const p = PROFILES[profile];
        if (!p || now() - panelAt < panelQuietMs) return;
        subs.forEach(s => {
            try {
                if (s.iface === VEHICLE2 && s.handlers.statusCarSpeed2) { s.res.available = true; s.handlers.statusCarSpeed2({ speedVehicleCentreOfGravity: p.speedRaw }); }
                if (s.iface === VEHICLE_INFO && s.handlers.statusGearboxDrive) { s.res.available = true; s.handlers.statusGearboxDrive({ statusActualStageDrive: p.stage }); }
            } catch (e) { /* a handler error never stops the simulation */ }
        });
    }

    function ensureTimer() {
        if (timer) return;
        timer = setI(feedSim, intervalMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
    }

    return {
        watch(iface, instance, handlers, log, wopts) {
            handlers = handlers || {};
            const res = { iface: iface, available: false, proxy: null, error: null, shutdown: () => Promise.resolve() };
            const s = { iface: iface, handlers: handlers, res: res };
            subs.push(s);
            ensureTimer();
            if (!panel) { setImmediate(feedSim); return Promise.resolve(res); }
            const wrapped = {};
            Object.keys(handlers).forEach(k => { wrapped[k] = v => { panelAt = now(); res.available = true; return handlers[k](v); }; });
            return Promise.resolve(panel.watch(iface, instance, wrapped, log, wopts)).then(() => { setImmediate(feedSim); return res; }, () => res);
        },
        setProfile(p) { if (PROFILES.hasOwnProperty(p)) { profile = p; feedSim(); } return profile; },
        profile() { return profile; },
        stop() { if (timer) { clearI(timer); timer = null; } subs.length = 0; }
    };
}

module.exports = { createEmuVehicle, PROFILES };
