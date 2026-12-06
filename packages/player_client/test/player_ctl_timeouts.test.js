// SPDX-License-Identifier: MIT
'use strict';
// player-ctl request timeouts (0.1.3): the connect timeout bounds only connect + hello; requests use
// requestTimeoutMs (default 5000) or a per-call timeout. FAKE player-ctl server, loopback only.
const assert = require('assert'), path = require('path');
const { describe, it } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createFakeServer } = require('../../../dev/lib/fake_jsonl_server');
const { connectPlayerCtl, newSessionToken } = require('../player_ctl_client');

const wait = ms => new Promise(r => setTimeout(r, ms));

describe('player_ctl_client: timeouts', () => {
    it('a short connect timeout is not the request timeout; per-call timeouts apply', async function () {
        this.timeout(10000);
        const dir = tmp.mkdtemp('cd-ctlto-');
        const srv = createFakeServer({ path: path.join(dir, 'ctl.sock'), proto: 1, helloMode: 'close', handle: () => wait(400).then(() => ({ expiresInMs: 60000 })) });
        await srv.listen();
        const ctl = await connectPlayerCtl({ path: path.join(dir, 'ctl.sock'), timeoutMs: 150 });
        const a = { session: newSessionToken(), url: 'http://127.0.0.1:9/stream/fixture.mkv?link=FIXTURE&play', title: 'FIXTURE' };
        assert.deepStrictEqual(await ctl.openSession(a), { expiresInMs: 60000 }, '400 ms reply > 150 ms connect timeout still succeeds');
        const e = await ctl.openSession(Object.assign({}, a, { session: newSessionToken() }), { timeoutMs: 100 }).then(() => null, x => x);
        assert.ok(e && e.code === 'ETIMEDOUT', 'per-call timeout');
        const ctl2 = await connectPlayerCtl({ path: path.join(dir, 'ctl.sock'), timeoutMs: 1000, requestTimeoutMs: 100 });
        const e2 = await ctl2.status().then(() => null, x => x);
        assert.ok(e2 && e2.code === 'ETIMEDOUT', 'requestTimeoutMs is the default');
        ctl.close(); ctl2.close();
        await srv.close();
        tmp.rmrf(dir);
    });
});
