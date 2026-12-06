// SPDX-License-Identifier: MIT
'use strict';
// 0.1.3 `progress` event (docs/PLAYER.md §7): the player sends it while connecting, reconnecting and
// buffering; the client must pass it on (strict contract: an unknown event is dropped silently).
const assert = require('assert');
const EventEmitter = require('events');
const { describe, it } = require('../../../test/run');
const P = require('../player_schemas');
const { PlayerClient } = require('../player_client');
const { PlayerCtlClient } = require('../player_ctl_client');

function fakeIpc() {
    const e = new EventEmitter();
    e.hello = { caps: ['sessions'] };
    e.close = () => {};
    return e;
}

describe('player_client: progress event (0.1.3)', () => {
    it('the shapes the native player emits validate; bad values do not', () => {
        [
            { ev: 'progress', seq: 3, stage: 'connecting', attempt: 1, waitedMs: 0, bytes: 0 },
            { ev: 'progress', seq: 4, stage: 'reconnecting', attempt: 7, waitedMs: 61000, bytes: 3641267 },
            { ev: 'progress', seq: 5, stage: 'buffering', attempt: 1, waitedMs: 900, bytes: 1048576, percent: 99 }
        ].forEach(m => assert.ok(P.validateEvent('progress', m).ok, JSON.stringify(m)));
        assert.ok(!P.validateEvent('progress', { stage: 'loading' }).ok);
        assert.ok(!P.validateEvent('progress', { stage: 'buffering', percent: 100 }).ok);
        assert.ok(!P.validateEvent('progress', { stage: 'connecting', attempt: 0 }).ok);
        assert.ok(!P.validateEvent('progress', { stage: 'connecting', waitedMs: -1 }).ok);
        assert.ok(!P.validateEvent('progress', { attempt: 1 }).ok, 'stage is required');
    });

    it('the client re-emits progress to its listeners', () => {
        const ipc = fakeIpc();
        const c = new PlayerClient(ipc);
        const got = [], warns = [];
        c.on('progress', b => got.push(b));
        c.on('error', e => warns.push(e));
        ipc.emit('event', 'progress', { ev: 'progress', seq: 9, stage: 'buffering', attempt: 1, waitedMs: 500, bytes: 10, percent: 40 });
        assert.deepStrictEqual(got, [{ stage: 'buffering', attempt: 1, waitedMs: 500, bytes: 10, percent: 40 }]);
        assert.strictEqual(warns.length, 0);
    });

    it('status fields of the 0.1.3 player reach the caller on both sockets', async () => {
        const ui = { state: 'Playing', version: '0.1.3', decoder: 'sw', degraded: true, degradedReason: 'hw_timeout', hw: { ok: true, reason: '', api: '1.28', openTimeouts: 1 } };
        const ipc = fakeIpc();
        ipc.request = () => Promise.resolve(ui);
        assert.deepStrictEqual(await new PlayerClient(ipc).status(), ui);
        assert.deepStrictEqual(await new PlayerCtlClient(ipc).status(), ui);
    });
});
