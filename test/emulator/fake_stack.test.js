// SPDX-License-Identifier: MIT
'use strict';
// `node dev/emu.js --fake-core`: flag parsing and the FAKE Core + FAKE player child processes
// (dev/lib/fake_stack.js). Starts real child processes on loopback Unix sockets only.
const assert = require('assert'), fs = require('fs');
const { describe, it } = require('../run');
const emu = require('../../dev/emu');
const { startFakeStack, paths } = require('../../dev/lib/fake_stack');
const { connectCore } = require('../../packages/core_api/core_client');
const { connectPlayer } = require('../../packages/player_client/player_client');

function waitFor(pred, ms) {
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
        (function poll() {
            if (pred()) { resolve(); return; }
            if (Date.now() - t0 > ms) { reject(new Error('timed out')); return; }
            setTimeout(poll, 25);
        })();
    });
}

describe('emulator: --fake-core', () => {
    it('parses --fake-core and --fake-profile', () => {
        const o = emu.parseArgs(['--fake-core', '--fake-profile', 'empty']);
        assert.strictEqual(o.fakeCore, true);
        assert.strictEqual(o.fakeProfile, 'empty');
        assert.strictEqual(emu.parseArgs([]).fakeCore, false);
        assert.throws(() => emu.parseArgs(['--fake-profile', 'x']), /fake-profile/);
    });
    it('socket paths stay below the Unix socket limit', () => {
        const p = paths(65535);
        [p.core, p.player, p.ctl].forEach(s => assert.ok(Buffer.byteLength(s) <= 100, s));
    });
    it('starts the fake Core and player; the app env points at them; stop() ends both', async function () {
        this.timeout(15000);
        const port = 40000 + (process.pid % 20000);
        const lines = [];
        const stack = startFakeStack({ port: port, latencyMs: 0, log: l => lines.push(l) });
        try {
            assert.strictEqual(stack.env.CINEDRIVE_CORE_SOCK, stack.paths.core);
            assert.strictEqual(stack.env.CINEDRIVE_PLAYER_SOCK, stack.paths.player);
            await waitFor(() => fs.existsSync(stack.paths.core) && fs.existsSync(stack.paths.player), 10000);
            const c = await connectCore({ path: stack.paths.core, strict: true });
            assert.strictEqual((await c.call('diag.status')).platform, 'fake');
            const p = await connectPlayer({ path: stack.paths.player });
            assert.strictEqual(p.snapshot().state, 'Idle');
            c.close(); p.close();
        } finally {
            stack.stop();
        }
        await waitFor(() => lines.filter(l => / exited /.test(l)).length === 2, 5000);
    });
});
