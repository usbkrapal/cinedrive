// SPDX-License-Identifier: MIT
'use strict';
// Is a film playing or relayed right now? Core cannot see the player's state (the UI talks to the
// player), so it judges by what reaches it (ADR-0034):
// - the UI's periodic progress save (library.progress.save {durable: false}, every 10 s while Playing):
//   playing for windowMs (30 s) after it;
// - a durable save (pause, stop, end, leaving the player): not playing from then on;
// - relayBusy(): an https film is being relayed (stream proxy relays open), playing or paused.
// While it says playing, storage compactions wait (compactGate() false): a compaction is 4 fsyncs.
//
//   const pa = createPlayActivity({ clock?: monotonic ms, windowMs?, relayBusy? });
//   pa.periodicSave(); pa.durableSave(); pa.playing() -> bool; pa.compactGate() -> bool

function monoMs() { const t = process.hrtime(); return t[0] * 1000 + Math.floor(t[1] / 1e6); }

function createPlayActivity(opts) {
    opts = opts || {};
    const clock = typeof opts.clock === 'function' ? opts.clock : monoMs;
    const windowMs = opts.windowMs > 0 ? opts.windowMs : 30000;
    let relayBusy = typeof opts.relayBusy === 'function' ? opts.relayBusy : () => false;
    let lastPeriodic = null;
    function playing() {
        if (lastPeriodic !== null && clock() - lastPeriodic < windowMs) return true;
        try { return relayBusy() === true; } catch (e) { return false; }
    }
    return {
        periodicSave: () => { lastPeriodic = clock(); },
        durableSave: () => { lastPeriodic = null; },
        playing: playing,
        compactGate: () => !playing(),
        setRelayBusy: f => { if (typeof f === 'function') relayBusy = f; }
    };
}

module.exports = { createPlayActivity: createPlayActivity, monoMs: monoMs };
