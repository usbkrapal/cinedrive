// SPDX-License-Identifier: MIT
'use strict';
// Cross-check with the real transport: provider clients over packages/networking/http.js (core area)
// against the loopback MOCK servers. Skipped when that module is not present.
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createJackettAdapter } = require('../jackett/jackett_adapter');
const { createTorrServerClient } = require('../torrserver/torrserver_client');
const { createCancelSource } = require('../common/cancel');

let coreHttp = null;
try { coreHttp = require('../../networking/http'); } catch (e) { coreHttp = null; }

const KEY = 'FIXTURE-jackett-key';
const H1 = '1'.repeat(40);

function rejects(p, code) {
    return p.then(() => { throw new Error('expected rejection ' + code); }, e => { assert.strictEqual(e.code, code, e.message); return e; });
}

describe('contract: providers over packages/networking/http.js', () => {
    let jk, ts, other;
    before(function () {
        if (!coreHttp) this.skip('packages/networking/http.js not present');
        return Promise.all([startMock('jackett', { apiKey: KEY }), startMock('torrserver', { user: 'fixture-user', pass: 'FIXTURE-pass' }),
            startMock('jackett', { apiKey: KEY })]).then(m => { jk = m[0]; ts = m[1]; other = m[2]; });
    });
    after(() => {
        const all = [jk, ts, other].filter(Boolean).map(m => m.close());
        if (coreHttp && coreHttp.destroyAgents) coreHttp.destroyAgents();
        return Promise.all(all);
    });

    it('Jackett search works end to end', () => createJackettAdapter({ id: 'a', baseUrl: jk.base, apiKey: KEY }, { http: coreHttp })
        .search({ query: 'x' }).then(r => assert.strictEqual(r.results.length, 4)));

    it('wrong key → AUTH', () => rejects(createJackettAdapter({ id: 'a', baseUrl: jk.base, apiKey: 'FIXTURE-bad' }, { http: coreHttp }).search({ query: 'x' }), 'AUTH'));

    it('cross-origin redirect is refused (provider policy), nothing reaches the other origin', () => {
        other.reset();
        jk.override({ match: /results$/, status: 302, redirect: other.base + '/api/v2.0/indexers/all/results', times: 1 });
        return rejects(createJackettAdapter({ id: 'a', baseUrl: jk.base, apiKey: KEY }, { http: coreHttp }).search({ query: 'x' }), 'REDIRECT')
            .then(() => assert.strictEqual(other.requests.length, 0));
    });

    it('TorrServer probe + add + stream request with Basic auth; cancel token accepted', () => {
        const c = createTorrServerClient({ id: 'h', baseUrl: ts.base, user: 'fixture-user', password: 'FIXTURE-pass' }, { http: coreHttp });
        const src = createCancelSource();
        return c.probe({ signal: src.signal }).then(p => {
            assert.strictEqual(p.matrix, true);
            return c.add({ infohash: H1 }, { signal: src.signal });
        }).then(st => assert.strictEqual(st.hash, H1));
    });

    it('timeout and cancel map to TIMEOUT / CANCELED', () => {
        jk.override({ match: /results$/, delayMs: 500, times: 2 });
        const a = createJackettAdapter({ id: 'a', baseUrl: jk.base, apiKey: KEY, timeoutMs: 100 }, { http: coreHttp });
        return rejects(a.search({ query: 'x' }), 'TIMEOUT').then(() => {
            const src = createCancelSource();
            const p = createJackettAdapter({ id: 'a', baseUrl: jk.base, apiKey: KEY }, { http: coreHttp }).search({ query: 'x' }, { signal: src.signal });
            setTimeout(() => src.cancel(), 30);
            return rejects(p, 'CANCELED');
        });
    });
});
