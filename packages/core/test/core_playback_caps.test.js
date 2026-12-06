// SPDX-License-Identifier: MIT
'use strict';
// Cached player caps: hello is sent once per connection, but the player drops hardware (and with it
// HEVC) when a driver call hangs. sources.find (warmup) asks ctl `status` again on a kept connection.
// FAKE player-ctl client, FIXTURE data only.
const assert = require('assert'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createPlayback } = require('../core_playback');

const tick = () => new Promise(r => setTimeout(r, 5));
const HW = { caps: ['sw', 'msdk', 'hevc'], codecs: { h264: 'hw', hevc: 'hw' }, hw: { ok: true, reason: 'ok', api: '1.24', openTimeouts: 0 } };
const SW = { caps: ['sw'], codecs: { h264: 'sw', hevc: 'none' }, hw: { ok: false, reason: 'hw_timeout', api: '1.24', openTimeouts: 1 } };

describe('core playback: player caps are refreshed on a kept connection', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cd-caps-'); });
    after(() => { tmp.rmrf(dir); });

    it('hardware disabled after connect: the next warmup drops hevc and updates diag; a failed status keeps the caps', async () => {
        let reply = () => Promise.resolve(SW), asked = 0;
        const fake = { closed: false, hello: HW, status: () => { asked++; return reply(); }, close: () => {} };
        const pb = createPlayback({ settings: {}, sources: {}, library: {}, history: null, http: null, stateDir: path.join(dir, 's'),
            playerCtlPath: 'FAKE-ctl.sock', connectCtl: () => Promise.resolve(fake) });
        pb.open();
        pb.warmup();
        await tick();
        assert.deepStrictEqual(pb.caps(), { hevc: true });
        assert.strictEqual(asked, 0, 'a fresh hello needs no status');
        pb.warmup();
        await tick();
        assert.strictEqual(asked, 1);
        assert.deepStrictEqual(pb.caps(), { hevc: false });
        assert.deepStrictEqual(pb.diag().hw, { ok: false, reason: 'hw_timeout', api: '1.24', openTimeouts: 1, h264: 'sw', hevc: 'none' });
        for (const r of [() => Promise.reject(new Error('FIXTURE')), () => Promise.resolve({})]) {
            reply = r;
            pb.warmup();
            await tick();
            assert.deepStrictEqual(pb.caps(), { hevc: false });
            assert.strictEqual(pb.diag().hw.reason, 'hw_timeout');
        }
        pb.close();
    });
});
