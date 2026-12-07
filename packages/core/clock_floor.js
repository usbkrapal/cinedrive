// SPDX-License-Identifier: MIT
'use strict';
// The earliest date this build can run at: the head unit's clock is provably behind when it reads
// an earlier time (a clock ahead of real time cannot be proven wrong). A clock behind makes every
// HTTPS certificate look "not yet valid" (CERT_NOT_YET_VALID), so settings.test and diag.status
// flag it and the UI can say «Проверьте дату и время».
//
// BUILD_FLOOR is a source constant: move it to the release date with each release (release
// checklist), in UTC. packages/core/test/net_diag.test.js checks that it parses and is not in the future.

const BUILD_FLOOR = '2026-12-06T20:00:00Z';
const CLOCK_CAUSES = { CERT_NOT_YET_VALID: 1, CERT_HAS_EXPIRED: 1, ERROR_IN_CERT_NOT_BEFORE_FIELD: 1, ERROR_IN_CERT_NOT_AFTER_FIELD: 1 };

/** True when `now` (ms) is before the build floor. */
function clockBehind(now, floor) {
    const f = Date.parse(floor || BUILD_FLOOR);
    return typeof now === 'number' && isFinite(f) && now < f;
}

/**
 * True when a failure is probably the clock: a certificate validity error while the clock is
 * behind the build, or "not yet valid" at all (a public certificate that is not valid yet almost
 * always means the clock is behind).
 */
function clockSuspect(cause, now, floor) {
    if (!cause || !CLOCK_CAUSES[cause]) return false;
    return cause === 'CERT_NOT_YET_VALID' || clockBehind(now, floor);
}

module.exports = { BUILD_FLOOR: BUILD_FLOOR, clockBehind: clockBehind, clockSuspect: clockSuspect };
