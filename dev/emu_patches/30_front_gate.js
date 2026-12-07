// SPDX-License-Identifier: MIT
'use strict';
// The emulator's X_READY also offers the front gate (caps 4), as the renderer on the car does. The app's
// full-screen film needs that cap (ADR-0030, packages/ui/ui_host.js fullAreaFor). Development only; runs after
// 20_video.js, whose patched line it extends.
const { applyPatch } = require('../lib/kit_patch');

module.exports = {
    apply(stagedKitDir) {
        applyPatch(stagedKitDir, {
            file: 'tools/emu.js', what: 'X_READY offers the front gate (4)',
            original: '(c.touch ? 1 : 0) | 2 | 8 | 16, 0, ',
            patched: '(c.touch ? 1 : 0) | 4 | 2 | 8 | 16, 0, '
        });
    }
};
