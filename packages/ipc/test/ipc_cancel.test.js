// SPDX-License-Identifier: MIT
'use strict';
// ipc_server additions for the contract's `cancel {target}` (docs/CORE_API.md §2.2): ctx.id,
// conn.cancelRequest(id) answering `canceled` and aborting the handler's signal, onReady/onClose.
const assert = require('assert'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createIpcServer } = require('../ipc_server');
const { connectIpc } = require('../ipc_client');

describe('ipc_server: request ids, cancel, onReady/onClose', () => {
    let dir, srv, aborted = null, ready = 0, closed = 0;
    before(async () => {
        dir = tmp.mkdtemp('cd-ipcc-');
        srv = createIpcServer({
            path: path.join(dir, 's.sock'), allowAnyPeer: true, version: 't',
            onReady: () => { ready++; }, onClose: () => { closed++; },
            commands: {
                slow: { schema: {}, handle: (a, ctx) => new Promise(resolve => { ctx.signal.addEventListener('abort', () => { aborted = ctx.signal.reason; resolve({ late: true }); }); }) },
                whoami: { schema: {}, handle: (a, ctx) => ({ id: ctx.id }) },
                cancel: { schema: { target: { type: 'uint32' } }, handle: (a, ctx) => ({ canceled: ctx.conn.cancelRequest(a.target) }) }
            }
        });
        await srv.listen();
    });
    after(async () => { await srv.close(); tmp.rmrf(dir); });

    it('ctx.id is the request id; cancel answers the target `canceled` at once and aborts its signal', async () => {
        const c = await connectIpc({ path: path.join(dir, 's.sock') });
        const id = c.nextId;
        assert.deepStrictEqual(await c.request('whoami', {}), { id: id });
        const slowId = c.nextId;
        const p = c.request('slow', {}).then(() => 'resolved', e => e.code);
        assert.deepStrictEqual(await c.request('cancel', { target: slowId }), { canceled: true });
        assert.strictEqual(await p, 'canceled');
        assert.strictEqual(aborted, 'canceled');
        assert.deepStrictEqual(await c.request('cancel', { target: slowId }), { canceled: false }, 'finished: nothing to cancel');
        assert.strictEqual(ready, 1);
        c.close();
        await new Promise(r => setTimeout(r, 50));
        assert.strictEqual(closed, 1);
    });
});
