// SPDX-License-Identifier: MIT
'use strict';
// Runs a generator in time slices so Core's IPC loop stays responsive during image work (ADR-0025).
//
//   runSliced(gen, {sliceMs = 8, signal}) -> Promise<the generator's return value>
//   runSync(gen) -> the return value (same generator, no yielding; tests and small inputs)
// The generator `yield`s at safe points (every row or a few rows). Between slices the runner gives
// the event loop a turn with setImmediate; an aborted signal rejects with code ECANCELED.

function canceled() { const e = new Error('canceled'); e.code = 'ECANCELED'; return e; }

function runSliced(g, opts) {
    const sliceMs = (opts && opts.sliceMs) || 8;
    const signal = opts && opts.signal;
    return new Promise((resolve, reject) => {
        const step = () => {
            if (signal && signal.aborted) { try { g.return(); } catch (e) { /* ignore */ } reject(canceled()); return; }
            const until = Date.now() + sliceMs;
            try {
                for (;;) {
                    const r = g.next();
                    if (r.done) { resolve(r.value); return; }
                    if (Date.now() >= until) break;
                }
            } catch (e) { reject(e); return; }
            setImmediate(step);
        };
        step();
    });
}

function runSync(g) {
    for (;;) { const r = g.next(); if (r.done) return r.value; }
}

module.exports = { runSliced: runSliced, runSync: runSync };
