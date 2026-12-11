// SPDX-License-Identifier: MIT
'use strict';
// Platform Adapter factory (ARCHITECTURE §2, §10.1). The only place that branches on the platform.
//
//   const platform = createPlatform({ signals: ctx.signals, log: ctx.log });   // main.js passes kit objects
//   platform.name                          // 'mgu' | 'emu'
//   const gate = platform.startParkGate(); // park_gate.start on the platform's vehicle signals
//   const lock = platform.createDriveLock({ values, persist });
//   const route = platform.createPcmRoute();  // 0.1.7 film sound: the car's route for the player's PCM (pcm_route_*.js)
//   const audio = platform.createMediaAudio(); // MediaPlayer cuts (ADR-0004 rev 2-4): kept and tested, not called by the app
//   platform.vehicleAllowsVideoInMotion()  // 'unknown' (U-VIM)
//   platform.monoMs()
//   startParkGate(gopts) can only tighten the gate (park_gate LIMITS); emu audio checks paths against
//   CINEDRIVE_MEDIA_DIR (default /run/cinedrive-media/), the car always against /run/cinedrive-media/.
//
// Selection (fail safe):
// - CINEDRIVE_PLATFORM unset or 'mgu' -> mgu. Any other value except 'emu' -> mgu with a warning.
// - 'emu' -> emu, unless the kit reports the native SOME/IP module (signals.hasNative() true): that is
//   a head unit, so mgu is used and a warning is logged. The emu vehicle simulation ("parked" by default)
//   therefore cannot run on a car.

const parkGate = require('./park_gate');
const driveLock = require('./drive_lock');
const { vehicleAllowsVideoInMotion, fixedVim } = require('./vehicle_vim');
const { createMguMediaAudio } = require('./media_audio_mgu');
const { createEmuMediaAudio } = require('./media_audio_emu');
const { createMguPcmRoute } = require('./pcm_route_mgu');
const { createEmuPcmRoute } = require('./pcm_route_emu');
const { createEmuVehicle } = require('./emu_vehicle');
const { monoMs } = require('./platform_clock');

function hasNative(signals) {
    try { return !!(signals && typeof signals.hasNative === 'function' && signals.hasNative()); } catch (e) { return false; }
}

/** @returns {{name: 'mgu'|'emu', warning: string|null}} */
function selectPlatform(env, signals) {
    const want = env && typeof env.CINEDRIVE_PLATFORM === 'string' ? env.CINEDRIVE_PLATFORM.trim() : '';
    if (want === '' || want === 'mgu') return { name: 'mgu', warning: null };
    if (want !== 'emu') return { name: 'mgu', warning: 'CINEDRIVE_PLATFORM must be mgu or emu; using mgu' };
    if (hasNative(signals)) return { name: 'mgu', warning: 'CINEDRIVE_PLATFORM=emu refused: native SOME/IP present (head unit); using mgu' };
    return { name: 'emu', warning: null };
}

function createPlatform(opts) {
    opts = opts || {};
    const env = opts.env || process.env;
    const log = opts.log || null;
    const signals = opts.signals || null;
    const sel = selectPlatform(env, signals);
    if (sel.warning) { try { if (log && log.warn) log.warn('platform: ' + sel.warning); } catch (e) { /* never */ } }
    const timers = opts.timers || {};
    let vehicle = signals;
    let emuVehicle = null;
    if (sel.name === 'emu') {
        emuVehicle = createEmuVehicle({ signals: signals, profile: opts.emuVehicle || env.CINEDRIVE_EMU_VEHICLE || 'parked', now: timers.now, setInterval: timers.setInterval, clearInterval: timers.clearInterval });
        vehicle = emuVehicle;
    }
    const vim = sel.name === 'emu' && (env.CINEDRIVE_EMU_VIM === 'true' || env.CINEDRIVE_EMU_VIM === 'false')
        ? fixedVim(env.CINEDRIVE_EMU_VIM === 'true') : vehicleAllowsVideoInMotion;

    return {
        name: sel.name,
        vehicleSignals: vehicle,
        emuVehicle: emuVehicle,     // emu only: setProfile('parked'|'driving'|'none')
        startParkGate(gopts) {
            // only the numeric rule options pass (park_gate clamps them so they can only tighten);
            // clock and timers come from createPlatform alone, never from a caller (QA defect 3)
            const o = { log: log, now: timers.now, setInterval: timers.setInterval, clearInterval: timers.clearInterval };
            if (gopts && typeof gopts === 'object') Object.keys(parkGate.DEFAULTS).forEach(k => { if (typeof gopts[k] === 'number') o[k] = gopts[k]; });
            return parkGate.start(vehicle, o);
        },
        createDriveLock(lopts) {
            return driveLock.create(Object.assign({ log: log, vim: vim }, lopts || {}));
        },
        createPcmRoute(ropts) {
            const o = Object.assign({ log: log }, timers, ropts || {});
            if (sel.name === 'emu') {
                // the card file is in the player's --media-dir (CINEDRIVE_MEDIA_DIR); default the car's /run/cinedrive-media/
                return createEmuPcmRoute(Object.assign({ logCalls: env.CINEDRIVE_EMU_AUDIO_LOG === '1', mediaDir: env.CINEDRIVE_MEDIA_DIR || undefined }, o));
            }
            return createMguPcmRoute(Object.assign({ signals: signals }, o));
        },
        createMediaAudio(aopts) {
            const o = Object.assign({ log: log }, timers, aopts || {});
            if (sel.name === 'emu') {
                // the emulator player's --media-dir (CINEDRIVE_MEDIA_DIR); default the car's /run/cinedrive-media/
                return createEmuMediaAudio(Object.assign({ logCalls: env.CINEDRIVE_EMU_AUDIO_LOG === '1', mediaDir: env.CINEDRIVE_MEDIA_DIR || undefined }, o));
            }
            return createMguMediaAudio(Object.assign({ signals: signals }, o));
        },
        vehicleAllowsVideoInMotion: vim,
        monoMs: monoMs,
        stop() { if (emuVehicle) emuVehicle.stop(); }
    };
}

module.exports = { createPlatform, selectPlatform };
