// SPDX-License-Identifier: MIT
'use strict';
// The shared, data-independent contract suite (packages/core_api/test/contract_suite.js) against the
// REAL Core (first-run state, no network: the transport refuses everything).
const path = require('path');
const tmp = require('../../../test/lib/tmp');
const { defineCoreContractTests } = require('../../core_api/test/contract_suite');
const { createCore } = require('../core_service');

const noNetwork = { request: () => Promise.reject(Object.assign(new Error('no network in this test'), { code: 'ENET' })) };

defineCoreContractTests('real core', async () => {
    const dir = tmp.mkdtemp('cd-contract-');
    const sock = path.join(dir, 'core.sock');
    const core = createCore({ stateDir: path.join(dir, 'state'), socketPath: sock, allowAnyPeer: true, http: noNetwork, version: '0.1.0-test' });
    await core.start();
    return { socketPath: sock, stop: async () => { await core.stop(); tmp.rmrf(dir); } };
});
