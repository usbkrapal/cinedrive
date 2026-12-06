// SPDX-License-Identifier: MIT
'use strict';
// Drive lock and the driving-mode decision (ADR-0020). Clean-room re-implementation of the
// behaviour RideTube documents for its drive lock (arm only while parked, off at once, armed state
// survives a restart); no RideTube code is used (GPL, study only).
//
//   const lock = driveLock.create({ values, persist, vim: () => 'unknown', log });
//   gate.onChange(parked => lock.setParked(parked));   // also call once with gate.isParked()
//   core settings.changed -> lock.update(values)
//   lock.decide(moving) -> { video: bool, audio: 'play' | 'pause', reason }
//   lock.noVideo(moving) -> bool                        // RideTube's (on, moving) => noVideo
//
// values: Core settings keys 'playback.drivingMode', 'playback.vimConsent' ({version, acceptedAt} or
// null), 'playback.vimArmed'. persist(patch) -> Promise writes 'playback.vimArmed' through Core
// settings.set. Core itself refuses vimArmed without mode 3 + current consent (core_api_settings.js),
// but only the UI knows whether the car is parked, so arming is decided here.
//
// Rules:
// - Mode 3 ('videoForPassengers') shows video in motion only when armed, the consent version is the
//   current one, and vehicleAllowsVideoInMotion() is not false ('unknown' does not block, ADR-0020).
// - Arming happens only while the gate says parked: switching mode 3 on while moving keeps the picture
//   off until the next stop, where the lock arms itself and persists vimArmed = true.
// - opts.isParked (live gate read) is asked again at the moment of arming: a cached "parked" whose speed
//   reading went stale since never arms.
// - Switching off, revoking consent or a consent version bump disarm at once, even while moving.
// - The persisted armed state is trusted only on the first update() that carries all three keys (the
//   full settings.get snapshot at start / restart while moving), whatever partial updates came before;
//   a later vimArmed = true that did not come from a parked arm here is refused and written back false.
//   Before that full snapshot a stored vimArmed = true is neither trusted nor written back.
// - disarm() (explicit off) holds until the mode or the consent changes: neither the next stop nor
//   Core's echo of vimArmed re-arms it. The hold is in memory only; after a restart the lock arms
//   again at the next stop if mode 3 and consent are still set (to stop that, switch the mode off).
// - Mode 3 not armed while moving: picture off, sound plays on (as 'audioOnly').

const CONSENT_VERSION = require('../core_api/core_api_settings').CONSENT_VERSION;   // one source of truth
const MODES = ['pause', 'audioOnly', 'videoForPassengers'];
const KEYS = ['playback.drivingMode', 'playback.vimConsent', 'playback.vimArmed'];
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Pure: is the stored consent the current agreement version? */
function consentValid(consent, version) {
    return !!consent && typeof consent === 'object' && consent.version === (version || CONSENT_VERSION);
}

/**
 * Pure decision. s: {mode, consentOk, armed, vim: true|false|'unknown'}; moving: bool (unknown = true).
 * @returns {{video: boolean, audio: 'play'|'pause', reason: string}}
 */
function decide(s, moving) {
    if (moving === false) return { video: true, audio: 'play', reason: 'parked' };
    const mode = s && MODES.indexOf(s.mode) >= 0 ? s.mode : 'pause';
    if (mode === 'audioOnly') return { video: false, audio: 'play', reason: 'moving_audio_only' };
    if (mode === 'videoForPassengers') {
        if (!s.consentOk) return { video: false, audio: 'pause', reason: 'consent_required' };
        if (!s.armed) return { video: false, audio: 'play', reason: 'not_armed' };
        if (s.vim === false) return { video: false, audio: 'play', reason: 'vehicle_disallows' };
        return { video: true, audio: 'play', reason: 'passenger_video' };
    }
    return { video: false, audio: 'pause', reason: 'moving_pause' };
}

function create(opts) {
    opts = opts || {};
    const version = opts.consentVersion || CONSENT_VERSION;
    const persist = typeof opts.persist === 'function' ? opts.persist : null;
    const vim = typeof opts.vim === 'function' ? opts.vim : () => 'unknown';
    const log = opts.log || null;
    const live = typeof opts.isParked === 'function' ? opts.isParked : () => true;
    const listeners = [];
    const s = { mode: 'pause', consentOk: false, armed: false, parked: false, initialized: false, userDisarmed: false };
    let consentKey = 'null';

    function warn(m) { try { if (log && log.warn) log.warn('drive lock: ' + m); } catch (e) { /* never throws */ } }

    function write(armed) {
        if (!persist) return Promise.resolve(false);
        let p;
        try { p = persist({ 'playback.vimArmed': armed }); } catch (e) { p = Promise.reject(e); }
        return Promise.resolve(p).then(() => true, e => { warn('persist vimArmed=' + armed + ' failed: ' + (e && (e.code || e.message) || e)); return false; });
    }

    function vimState() {
        let v;
        try { v = vim(); } catch (e) { v = 'unknown'; }
        return v === true || v === false ? v : 'unknown';
    }

    function snapshot() { return { mode: s.mode, consentOk: s.consentOk, armed: s.armed, parked: s.parked, vim: vimState(), userDisarmed: s.userDisarmed }; }

    let lastKey = '';
    function changed() {
        const d = decide(snapshot(), !s.parked);
        const key = d.video + '|' + d.audio + '|' + d.reason;
        if (key === lastKey) return;
        lastKey = key;
        listeners.slice().forEach(cb => { try { cb(d, snapshot()); } catch (e) { warn('listener: ' + (e && e.message || e)); } });
    }

    function eligible() { return s.mode === 'videoForPassengers' && s.consentOk; }

    /** Parked for arming: the last gate state and, where given, the live gate. */
    function parkedNow() { try { return s.parked && live() === true; } catch (e) { return false; } }

    /** Arm if eligible and parked; returns the persist promise (or null). */
    function maybeArm() {
        if (!s.armed && !s.userDisarmed && eligible() && parkedNow()) {
            s.armed = true;
            return write(true);
        }
        return null;
    }

    const api = {
        /** Settings values (full snapshot or a changed subset). */
        update(values) {
            values = values && typeof values === 'object' ? values : {};
            const full = KEYS.every(k => has(values, k));
            const first = full && !s.initialized;
            if (full) s.initialized = true;
            const prevMode = s.mode, prevConsent = consentKey;
            if (has(values, 'playback.drivingMode')) {
                const m = values['playback.drivingMode'];
                s.mode = MODES.indexOf(m) >= 0 ? m : 'pause';
            }
            if (has(values, 'playback.vimConsent')) {
                const c = values['playback.vimConsent'];
                s.consentOk = consentValid(c, version);
                try { consentKey = JSON.stringify(c === undefined ? null : c); } catch (e) { consentKey = '?' + Math.random(); }
            }
            // an explicit off holds until the user changes the mode or the consent
            if (s.userDisarmed && (s.mode !== prevMode || consentKey !== prevConsent)) s.userDisarmed = false;
            let pending = null;
            if (!eligible()) {
                s.armed = false;   // off / revoked / old consent: at once, also while moving
            } else if (has(values, 'playback.vimArmed')) {
                const stored = values['playback.vimArmed'] === true;
                if (!stored) s.armed = false;
                else if (!s.armed) {
                    if (s.userDisarmed) { warn('vimArmed after an explicit off: refused'); pending = write(false); }
                    else if (first || parkedNow()) s.armed = true;   // restart while moving keeps the parked "yes"
                    else if (!s.initialized) { /* before the full snapshot: neither trusted nor written back */ }
                    else { warn('vimArmed set while not parked: refused'); pending = write(false); }
                }
            }
            const armP = maybeArm();
            changed();
            return armP || pending || Promise.resolve(false);
        },
        /** Gate state; parked = true arms an eligible lock. */
        setParked(parked) {
            s.parked = parked === true;
            const p = maybeArm();
            changed();
            return p || Promise.resolve(false);
        },
        /** Explicit off: disarms at once, persists, and holds until the mode or the consent changes. */
        disarm() {
            const was = s.armed;
            s.armed = false;
            s.userDisarmed = true;
            changed();
            return was ? write(false) : Promise.resolve(false);
        },
        decide(moving) { return decide(snapshot(), moving !== false); },
        noVideo(moving) { return !decide(snapshot(), moving !== false).video; },
        state: snapshot,
        onChange(cb) {
            if (typeof cb !== 'function') throw new TypeError('onChange needs a function');
            listeners.push(cb);
            return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); };
        }
    };
    if (opts.values) api.update(opts.values);
    return api;
}

module.exports = { create, decide, consentValid, CONSENT_VERSION, MODES };
