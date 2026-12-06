// SPDX-License-Identifier: MIT
'use strict';
// vehicleAllowsVideoInMotion() (ADR-0020, research item U-VIM). No ID7 signal or HMI state for the
// car's own "video in motion" coding is known, so this adapter answers 'unknown' on every platform.
// 'unknown' does not block mode 3 (the user's agreement is the authority); false would give audio
// only. When U-VIM is solved, the mgu implementation reads the verified signal here and nowhere else.
// CINEDRIVE never changes the car's coding and does not suggest one.

/** @returns {true|false|'unknown'} */
function vehicleAllowsVideoInMotion() {
    return 'unknown';
}

/** For tests and the emulator: a fixed answer. */
function fixedVim(answer) {
    const a = answer === true || answer === false ? answer : 'unknown';
    return function vehicleAllowsVideoInMotionFixed() { return a; };
}

module.exports = { vehicleAllowsVideoInMotion, fixedVim };
