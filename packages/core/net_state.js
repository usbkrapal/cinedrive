// SPDX-License-Identifier: MIT
'use strict';
// Network state for the `net.state` event and diag.status (docs/CORE_API.md §9).
// Core cannot ask the car whether it is online (no such signal is used); the state is what the
// last TMDB request showed: ok | offline (network/timeout) | degraded (429 after retries, 5xx,
// cached answers served) | unknown (nothing asked yet, or no key).
//
//   const net = createNetState({ clock, onChange(view) });  net.tmdb('ok');  net.view()

function createNetState(opts) {
    const clock = opts.clock || Date.now;
    let tmdb = 'unknown', since = clock();
    const view = () => ({ state: tmdb, tmdb: tmdb, since: since });
    return {
        tmdb: s => {
            if (s === tmdb) return;
            tmdb = s;
            since = clock();
            if (typeof opts.onChange === 'function') { try { opts.onChange(view()); } catch (e) { /* ignore */ } }
        },
        view: view
    };
}

module.exports = { createNetState: createNetState };
