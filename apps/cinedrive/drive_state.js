// SPDX-License-Identifier: MIT
'use strict';
// Park gate + drive lock for the screens (ADR-0020, ARCHITECTURE §9.5), on packages/platform:
//   platform.startParkGate()      fail-closed parked/moving from the speed and selector signals
//                                 (emu: the emulator panel or a simulated car, CINEDRIVE_EMU_VEHICLE);
//   platform.createDriveLock()    mode 1/2/3 decision, arming only while parked, persisted through Core;
//   vehicleAllowsVideoInMotion()  'unknown' until U-VIM is solved (does not block mode 3).
// The UI reads decision() -> {video, audio: 'play'|'pause', reason} and moving().
// Everything here is UNVERIFIED ON CAR (signals, timings, the HMI's own behaviour in motion).
const driveLock = require('../../packages/platform/drive_lock');

/**
 * @param {{platform?: Object, gate?: Object, lock?: Object, persist?: function(Object): Promise, log?: Object}} opts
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
    let lock = o.lock || null;
    if (!lock && o.platform) {
        try { lock = o.platform.createDriveLock({ persist: o.persist }); } catch (e) { log.warn('drive lock: ' + (e && e.message || e) + ' (built-in lock)'); lock = null; }
    }
    if (!lock) lock = driveLock.create({ persist: o.persist, log: log });
    const listeners = [];
    let lastKey = '';
    function parked() { try { return gate.isParked() === true; } catch (e) { return false; } }
    function emit() {
        const p = parked(), d = lock.decide(!p), key = p + '|' + d.video + '|' + d.audio + '|' + d.reason;
        if (key === lastKey) return;
        lastKey = key;
        listeners.slice().forEach(cb => { try { cb(d, p); } catch (e) { log.warn('drive state listener: ' + (e && e.message || e)); } });
    }
    try { gate.onChange(p => { lock.setParked(p === true); emit(); }); } catch (e) {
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
        /** Core settings (full values or a changed subset). */
        update(values) { const p = lock.update(values); emit(); return p; },
        lockState() { return lock.state(); },
        disarm() { return lock.disarm(); },
        onChange(cb) { listeners.push(cb); return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); }; },
        stop() { if (gate.stop) gate.stop(); }
    };
}

module.exports = { createDriveState: createDriveState };
