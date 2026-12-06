// SPDX-License-Identifier: MIT
'use strict';
// Copied verbatim (apart from this header) from mgu-lampa src/frontend/rotary.js (MIT, ours; see
// THIRD_PARTY_NOTICES.md). Its own note: counter maths follow MGU Browser src/browser_controller.js
// (MIT, Leon Pllana).
// rotary.js - pure decoder for the iDrive controller (FrontCCU statusRotaryEncoderState).
// Input objects: {frontRotaryEncoderOperation, frontRotaryEncoderPushButton,
// frontRotaryEncoderDeflection}; enums as numbers or as their kit/HMI names.
// Output events: {rotate:d} | {tilt:'up'|'down'|'left'|'right'} | {press:'short'|'long'}.
// Counter maths follow mgu-browser src/browser_controller.js (MIT, Leon Pllana).
// Press semantics (ARCHITECTURE §4.1): a long press fires once when the button reaches
// level 2 and suppresses the short press of the same hold; a short press fires on release.
// Time fallback: the kit sends no samples while the button is held still, and it is not
// confirmed that the head unit ever reports level 2. poll() (called every frame) fires the
// long press once a level-1 hold has lasted longMs (default 800 ms, like the emulator).
//   new Rotary(emit?, {now?, longMs?})   feed(sample) -> events   poll() -> events

const PUSH_NAMES = { KEINE_BETAETIGUNG: 0, DREHGEBER_KURZ_GEDRUECKT: 1, DREHGEBER_LANG_GEDRUECKT: 2 };
const DEFLECTION_NAMES = {
    MITTELSTELLUNG: 0,
    NORD_KURZ: 1, NORD_LANG: 2,
    OST_KURZ: 4, OST_LANG: 5,
    SUED_KURZ: 7, SUED_LANG: 8,
    WEST_KURZ: 10, WEST_LANG: 11
};
const TILT = { 1: 'up', 2: 'up', 4: 'right', 5: 'right', 7: 'down', 8: 'down', 10: 'left', 11: 'left' };
const MAX_STEP = 16;
const LONG_MS = 800;

function enumValue(v, names) {
    if (typeof v === 'number') return v;
    if (typeof v === 'string') {
        const s = v.trim();
        if (/^[0-9]+$/.test(s)) return Number(s);
        const key = s.toUpperCase().replace(/_GEDRUECKT$/, '');
        if (Object.prototype.hasOwnProperty.call(names, s.toUpperCase())) return names[s.toUpperCase()];
        if (Object.prototype.hasOwnProperty.call(names, key)) return names[key];
    }
    return NaN;
}

function normalize(v) {
    if (!v || typeof v !== 'object') return null;
    const k = enumValue(v.frontRotaryEncoderOperation, {});
    const pb = enumValue(v.frontRotaryEncoderPushButton, PUSH_NAMES);
    const df = enumValue(v.frontRotaryEncoderDeflection, DEFLECTION_NAMES);
    if (!Number.isInteger(k) || k < 0 || k > 65535 || !Number.isInteger(pb) || !Number.isInteger(df)) return null;
    if (pb === 15 && df === 15) return null;
    return { k: k, pb: pb, df: df };
}

class Rotary {
    // emit(event) is optional; feed() also returns the events of this sample.
    constructor(emit, opts) {
        const o = opts || {};
        this.emit = typeof emit === 'function' ? emit : null;
        this.now = typeof o.now === 'function' ? o.now : Date.now;
        this.longMs = Number.isFinite(o.longMs) && o.longMs > 0 ? o.longMs : LONG_MS;
        this.reset();
    }
    reset() {
        this.last = null;
        this.level = 0;          // highest push level of the current hold (0 = released)
        this.longSent = false;
        this.pressAt = 0;
        this.tilt = null;
    }
    poll() {
        const out = [];
        if (this.level > 0 && !this.longSent && this.now() - this.pressAt >= this.longMs) { this.longSent = true; out.push({ press: 'long' }); }
        if (this.emit) for (const e of out) this.emit(e);
        return out;
    }
    feed(v) {
        const now = normalize(v), out = [];
        if (!now) return out;
        const old = this.last;
        this.last = now;
        let delta = old ? ((now.k - old.k + 32768) & 65535) - 32768 : 0;
        if (Math.abs(delta) > MAX_STEP) delta = 0;
        const dir = TILT[now.df] || null;
        if (dir !== this.tilt) {
            this.tilt = dir;
            if (dir) out.push({ tilt: dir });
        }
        if (delta) out.push({ rotate: delta });
        const pb = now.pb === 1 || now.pb === 2 ? now.pb : 0;
        if (pb > 0) {
            if (this.level === 0) this.pressAt = this.now();
            if (pb > this.level) this.level = pb;
            if (pb === 2 && !this.longSent) { this.longSent = true; out.push({ press: 'long' }); }
        } else if (this.level > 0) {
            if (this.level === 1 && !this.longSent) out.push({ press: 'short' });
            this.level = 0;
            this.longSent = false;
        }
        if (this.emit) for (const e of out) this.emit(e);
        return out;
    }
}

Rotary.normalize = normalize;
Rotary.LONG_MS = LONG_MS;
Rotary.PUSH_NAMES = PUSH_NAMES;
Rotary.DEFLECTION_NAMES = DEFLECTION_NAMES;
module.exports = Rotary;
