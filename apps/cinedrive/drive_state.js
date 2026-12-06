// SPDX-License-Identifier: MIT
'use strict';
// Park gate + drive lock for the screens (ADR-0020, ARCHITECTURE §9.5), on packages/platform:
//   platform.startParkGate()      fail-closed parked/moving from the speed and selector signals
//                                 (emu: the emulator panel or a simulated car, CINEDRIVE_EMU_VEHICLE);
//   platform.createDriveLock()    mode 1/2/3 decision, arming only while parked, persisted through Core;
//   vehicleAllowsVideoInMotion()  'unknown' until U-VIM is solved (does not block mode 3).
// The UI reads decision() -> {video, audio: 'play'|'pause', reason} and moving().
// restricted(): Search / keyboard / Settings locked (moving, unless mode 3 is armed: ADR-0020 rev 4).
// switchOff(): the user's off, local and immediate (mode «Пауза»), whatever Core does. It latches: mode 3 in
// later Core values counts as «Пауза» until allowOn() (the user accepted the agreement again, parked).
// A new drive state starts latched too, unless opts.allowed says mode 3 was still allowed when the UI last
// stopped (the app keeps that durably): Core's stored mode 3 alone is never enough.
// Everything here is UNVERIFIED ON CAR (signals, timings, the HMI's own behaviour in motion).
const driveLock = require('../../packages/platform/drive_lock');

const MODE = 'playback.drivingMode', MODE3 = 'videoForPassengers';

/**
 * @param {{platform?: Object, gate?: Object, lock?: Object, persist?: function(Object): Promise, log?: Object, allowed?: boolean}} opts
 *   allowed: true = mode 3 from Core may be used (no off since the agreement was last accepted)
 *   gate / lock: ready instances (tests); else made by the platform
 */
function createDriveState(opts) {
    const o = opts || {};
    const log = o.log || { info() {}, warn() {} };
    const closed = { isParked: () => false, onChange: () => () => {}, reason: () => 'no_platform' };
    let gate = o.gate || null;
    if (!gate) {
        try { gate = o.platform ? o.platform.startParkGate() : closed; } catch (e) { log.warn('park gate: ' + (e && e.message || e) + ' (video stays off)'); gate = closed; }
    }
    function parked() { try { return gate.isParked() === true; } catch (e) { return false; } }
    let lock = o.lock || null;
    if (!lock && o.platform) {
        try { lock = o.platform.createDriveLock({ persist: o.persist, isParked: parked }); } catch (e) { log.warn('drive lock: ' + (e && e.message || e) + ' (built-in lock)'); lock = null; }
    }
    if (!lock) lock = driveLock.create({ persist: o.persist, log: log, isParked: parked });
    const listeners = [];
    let lastKey = '', off = o.allowed !== true;
    function emit() {
        const p = parked(), d = lock.decide(!p), key = p + '|' + d.video + '|' + d.audio + '|' + d.reason;
        if (key === lastKey) return;
        lastKey = key;
        listeners.slice().forEach(cb => { try { cb(d, p); } catch (e) { log.warn('drive state listener: ' + (e && e.message || e)); } });
    }
    /** Core values as this UI may use them: after the user's off (or not allowed at start), mode 3 reads as «Пауза». */
    function accept(values) {
        if (!off || !values || values[MODE] !== MODE3) return values;
        const v = Object.assign({}, values);
        v[MODE] = 'pause';
        return v;
    }
    // every gate flip reaches the screens, also when emit() already said the same from a live read between
    // two gate ticks (update() on a reading just gone stale): the dedupe is for repeated decisions only
    let told = parked();
    try { gate.onChange(p => { if ((p === true) !== told) { told = p === true; lastKey = ''; } lock.setParked(p === true); emit(); }); } catch (e) {
        log.warn('park gate onChange: ' + (e && e.message || e) + ' (video stays off)');
        gate = closed;                                   // fail closed: a gate we cannot follow counts as moving
    }
    lock.onChange(() => emit());
    lock.setParked(parked());
    return {
        parked: parked,
        moving() { return !parked(); },
        reason() { try { return gate.reason ? gate.reason() : (parked() ? 'parked' : 'moving'); } catch (e) { return 'error'; } },
        decision() { return lock.decide(!parked()); },
        /**
         * ADR-0020 rev 4: are Search, the on-screen keyboard and Settings locked now? Parked: no. Moving
         * (unknown = moving): yes, except when passengers may watch video (mode 3 armed with a valid
         * consent, decide() -> passenger_video). Parked-only actions (arming, the agreement, the wizard)
         * keep checking parked() / moving() instead.
         */
        restricted() {
            if (parked()) return false;
            try { return lock.decide(true).video !== true; } catch (e) { return true; }
        },
        /** Core settings (full values or a changed subset). */
        update(values) {
            // the gate's state now, not its last tick (arming never on a stale reading)
            try { if (gate.recheck) gate.recheck(); } catch (e) { log.warn('park gate recheck: ' + (e && e.message || e)); }
            const p = lock.update(accept(values)); emit(); return p;
        },
        accept: accept,
        switchOff(values) { off = true; const v = Object.assign({}, values); if (lock.state().mode === MODE3) v[MODE] = 'pause'; lock.update(v); emit(); },
        allowOn() { off = false; },
        /** Mode 3 from Core may be used: no off since the agreement was last accepted. */
        allowed() { return !off; },
        lockState() { return lock.state(); },
        disarm() { return lock.disarm(); },
        onChange(cb) { listeners.push(cb); return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); }; },
        stop() { if (gate.stop) gate.stop(); }
    };
}

module.exports = { createDriveState: createDriveState };
