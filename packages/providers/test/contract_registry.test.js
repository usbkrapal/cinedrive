// SPDX-License-Identifier: MIT
'use strict';
// Contract tests for the provider registry against MOCK servers: fan-out, dedupe across providers,
// priority ordering, explicit failover only, per-provider timeouts and cancellation.
const assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('./lib/node_http_adapter');
const { createProviderRegistry } = require('../common/provider_registry');
const { createCancelSource } = require('../common/cancel');

const KEYS = { jackett: 'FIXTURE-jackett-key', jacred: 'FIXTURE-jacred-key', prowlarr: 'FIXTURE-prowlarr-key' };
const H1 = '1'.repeat(40);

describe('contract: provider registry', () => {
    let jk, jr, pr;
    before(() => Promise.all([startMock('jackett', { apiKey: KEYS.jackett }), startMock('jacred', { apiKey: KEYS.jacred }),
        startMock('prowlarr', { apiKey: KEYS.prowlarr })]).then(m => { jk = m[0]; jr = m[1]; pr = m[2]; }));
    after(() => Promise.all([jk.close(), jr.close(), pr.close()]));
    const reg = () => createProviderRegistry({ http: createNodeHttpAdapter() });
    const cfg = (type, id, extra) => Object.assign({ id: id, type: type, baseUrl: { jackett: jk, jacred: jr, prowlarr: pr }[type].base, apiKey: KEYS[type] }, extra || {});

    it('is empty by default and searches nothing', () => {
        const r = reg();
        assert.deepStrictEqual(r.list(), []);
        return r.search({ query: 'x' }).then(res => assert.deepStrictEqual(res, { results: [], statuses: [], configured: 0 }));
    });

    it('list() never exposes keys', () => {
        const r = reg();
        r.configure([cfg('jackett', 'a')]);
        assert.ok(JSON.stringify(r.list()).indexOf(KEYS.jackett) < 0);
        assert.strictEqual(r.list()[0].hasKey, true);
    });

    it('merges across providers by infohash; lowest priority number wins; sorted by seeders', () => {
        const r = reg();
        r.configure([cfg('jackett', 'a', { priority: 1 }), cfg('jacred', 'b', { priority: 0 }), cfg('prowlarr', 'c', { priority: 2 })]);
        return r.search({ query: 'The General' }).then(res => {
            assert.strictEqual(res.statuses.length, 3);
            assert.ok(res.statuses.every(s => s.ok), JSON.stringify(res.statuses));
            const h1 = res.results.filter(x => x.uri.infohash === H1);
            assert.strictEqual(h1.length, 1, 'one merged entry for the shared infohash');
            assert.strictEqual(h1[0].providerId, 'jacred:b', 'priority 0 wins the collision');
            assert.deepStrictEqual(h1[0].alsoFrom.slice().sort(), ['jackett:a', 'jacred:b', 'prowlarr:c']);
            assert.strictEqual(h1[0].seeders, 200, 'best seeder count kept');
            // 4 jackett + 2 jacred + 3 prowlarr torrent results, minus 3 duplicates of H1
            assert.strictEqual(res.results.length, 6);
            for (let i = 1; i < res.results.length; i++) assert.ok((res.results[i - 1].seeders || 0) >= (res.results[i].seeders || 0));
        });
    });

    it('priority sort orders by provider priority', () => {
        const r = reg();
        r.configure([cfg('prowlarr', 'c', { priority: 5 }), cfg('jacred', 'b', { priority: 1 })]);
        return r.search({ query: 'x' }, { sort: 'priority' }).then(res => {
            assert.strictEqual(res.results[0].rank, 1);
            assert.strictEqual(res.results[res.results.length - 1].rank, 5);
            assert.deepStrictEqual(r.list().map(p => p.id), ['b', 'c']);
        });
    });

    it('fails over to the explicitly configured backup only when the primary fails', () => {
        const r = reg();
        r.configure([cfg('jackett', 'main', { apiKey: 'FIXTURE-wrong-key' }), cfg('prowlarr', 'spare', { backupFor: 'main' })]);
        pr.reset();
        const partial = [];
        return r.search({ query: 'x' }, { onPartial: p => partial.push(p.status.providerId) }).then(res => {
            assert.deepStrictEqual(res.statuses.map(s => [s.providerId, s.role, s.ok, s.code]),
                [['jackett:main', 'primary', false, 'AUTH'], ['prowlarr:spare', 'backup', true, null]]);
            assert.strictEqual(res.results.length, 3);
            assert.strictEqual(pr.requests.length, 1);
            assert.deepStrictEqual(partial, ['jackett:main', 'prowlarr:spare']);
        });
    });

    it('does not touch the backup while the primary works', () => {
        const r = reg();
        r.configure([cfg('jackett', 'main'), cfg('prowlarr', 'spare', { backupFor: 'main' })]);
        pr.reset();
        return r.search({ query: 'x' }).then(res => {
            assert.strictEqual(res.statuses.length, 1);
            assert.strictEqual(pr.requests.length, 0);
        });
    });

    it('tries several backups in priority order', () => {
        const r = reg();
        r.configure([cfg('jackett', 'main', { apiKey: 'FIXTURE-bad' }), cfg('jacred', 'b2', { backupFor: 'main', priority: 9, apiKey: 'FIXTURE-bad' }),
            cfg('prowlarr', 'b1', { backupFor: 'main', priority: 3, apiKey: 'FIXTURE-bad' })]);
        return r.search({ query: 'x' }).then(res => {
            assert.deepStrictEqual(res.statuses.map(s => s.providerId), ['jackett:main', 'prowlarr:b1', 'jacred:b2']);
            assert.ok(res.statuses.every(s => !s.ok && s.code === 'AUTH'));
            assert.deepStrictEqual(res.results, []);
        });
    });

    it('a slow provider times out without blocking the others', () => {
        const r = reg();
        r.configure([cfg('jackett', 'slow', { timeoutMs: 150 }), cfg('prowlarr', 'fast')]);
        jk.override({ match: /results$/, delayMs: 800, times: 1 });
        return r.search({ query: 'x' }).then(res => {
            const slow = res.statuses.filter(s => s.configId === 'slow')[0];
            assert.strictEqual(slow.code, 'TIMEOUT');
            assert.ok(slow.ms < 700, 'gave up at its own deadline (' + slow.ms + ' ms)');
            assert.strictEqual(res.results.length, 3);
        });
    });

    it('cancel stops everything and skips failover', () => {
        const r = reg();
        r.configure([cfg('jackett', 'main'), cfg('prowlarr', 'spare', { backupFor: 'main' })]);
        jk.override({ match: /results$/, delayMs: 800, times: 1 });
        pr.reset();
        const c = createCancelSource();
        setTimeout(() => c.cancel(), 50);
        return r.search({ query: 'x' }, { signal: c.signal }).then(res => {
            assert.deepStrictEqual(res.statuses.map(s => s.code), ['CANCELED']);
            assert.strictEqual(pr.requests.length, 0);
        });
    });

    it('malformed and oversize responses are per-provider errors', () => {
        const r = reg();
        r.configure([cfg('jackett', 'bad'), cfg('prowlarr', 'big', { maxBytes: 300 }), cfg('jacred', 'ok')]);
        jk.override({ match: /results$/, status: 200, body: '{not json', times: 1 });
        return r.search({ query: 'x' }).then(res => {
            assert.deepStrictEqual(res.statuses.map(s => s.code), ['BAD_JSON', 'TOO_BIG', null]);
            assert.strictEqual(res.results.length, 2);
        });
    });

    it('rejects bad configurations and keeps the previous list', () => {
        const r = reg();
        r.configure([cfg('jackett', 'a')]);
        assert.throws(() => r.configure([cfg('jackett', 'a'), cfg('jackett', 'a')]), e => e.code === 'CONFIG');
        assert.throws(() => r.configure([cfg('jackett', 'a', { backupFor: 'zzz' })]), e => e.code === 'CONFIG');
        assert.throws(() => r.configure([cfg('jackett', 'a'), cfg('jacred', 'b', { backupFor: 'a' }), cfg('prowlarr', 'c', { backupFor: 'b' })]), e => e.code === 'CONFIG');
        assert.throws(() => r.configure([{ id: 'x', type: 'rutor', baseUrl: jk.base }]), e => e.code === 'CONFIG');
        assert.throws(() => r.configure([cfg('jackett', 'a', { baseUrl: '' })]), e => e.code === 'CONFIG');
        assert.deepStrictEqual(r.list().map(p => p.id), ['a']);
    });

    it('disabled providers are skipped', () => {
        const r = reg();
        r.configure([cfg('jackett', 'a', { enabled: false })]);
        return r.search({ query: 'x' }).then(res => assert.deepStrictEqual(res.statuses, []));
    });

    it('probe() runs the settings check of one provider', () => {
        const r = reg();
        r.configure([cfg('jacred', 'b')]);
        return r.probe('b').then(p => assert.strictEqual(p.kind, 'jacred'));
    });
});
