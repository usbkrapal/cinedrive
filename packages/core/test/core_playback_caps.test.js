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
const HW = { caps: ['sw', 'msdk', 'hevc', 'audio_transcode'], codecs: { h264: 'hw', hevc: 'hw' }, hw: { ok: true, reason: 'ok', api: '1.24', openTimeouts: 0 } };
const SW = { caps: ['sw', 'audio_transcode'], codecs: { h264: 'sw', hevc: 'none' }, hw: { ok: false, reason: 'hw_timeout', api: '1.24', openTimeouts: 1 } };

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
        assert.deepStrictEqual(pb.caps(), { hevc: true, audioTranscode: true });
        assert.strictEqual(asked, 0, 'a fresh hello needs no status');
        pb.warmup();
        await tick();
        assert.strictEqual(asked, 1);
        assert.deepStrictEqual(pb.caps(), { hevc: false, audioTranscode: true });
        assert.deepStrictEqual(pb.diag().hw, { ok: false, reason: 'hw_timeout', api: '1.24', openTimeouts: 1, h264: 'sw', hevc: 'none' });
        for (const r of [() => Promise.reject(new Error('FIXTURE')), () => Promise.resolve({})]) {
            reply = r;
            pb.warmup();
            await tick();
            assert.deepStrictEqual(pb.caps(), { hevc: false, audioTranscode: true });
            assert.strictEqual(pb.diag().hw.reason, 'hw_timeout');
        }
        pb.close();
    });

    it('non-AAC sound (ADR-0033): assumed before the first hello, learned from it; an older player turns it off', async () => {
        for (const c of [{ hello: HW, want: true }, { hello: { caps: ['sw', 'audio_cut', 'audio_langs'] }, want: false }]) {
            const fake = { closed: false, hello: c.hello, status: () => Promise.resolve(c.hello), close: () => {} };
            const pb = createPlayback({ settings: {}, sources: {}, library: {}, history: null, http: null, stateDir: path.join(dir, 's'),
                playerCtlPath: 'FAKE-ctl.sock', connectCtl: () => Promise.resolve(fake) });
            assert.strictEqual(pb.caps().audioTranscode, true, 'the player of this package, until it says otherwise');
            pb.open();
            pb.warmup();
            await tick();
            assert.strictEqual(pb.caps().audioTranscode, c.want);
            pb.close();
        }
    });
});
