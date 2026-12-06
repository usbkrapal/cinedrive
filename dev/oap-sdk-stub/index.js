// SPDX-License-Identifier: MIT
'use strict';
// Development stub of BMW's oap-sdk, staged as .dev/oap-sdk by dev/emu.js.
// Copied from mgu-lampa dev/oap-sdk-stub (MIT, ours). The kit build (kit/tools/build.py)
// copies index.js + package.json into node_modules/oap-sdk; the emulator's hu-stub.js
// replaces kit/mgu's SDK use and never requires it. It contains no BMW code. Loading it on
// a head unit fails loudly instead of starting a half-working app.
function unavailable(name) {
    return function () { throw new Error('oap-sdk stub: ' + name + ' exists only on a head unit (MGU Store injects the real SDK)'); };
}
const noop = function () {};
module.exports = {
    OnlineApp: unavailable('OnlineApp'),
    logging: { getLogger: function () { return { info: noop, warn: noop, error: noop, debug: noop }; } },
    stub: true
};
