// SPDX-License-Identifier: MIT
'use strict';
// Monotonic milliseconds for the player's `clock {elapsedMs, monoMs}` (PLAYER.md §5). Node 8's
// process.hrtime() reads CLOCK_MONOTONIC on Linux, the clock the player uses (INFERRED, PLAYER.md §5;
// unverified on car).

function monoMs() {
    const t = process.hrtime();
    return Math.floor(t[0] * 1000 + t[1] / 1e6);
}

module.exports = { monoMs };
