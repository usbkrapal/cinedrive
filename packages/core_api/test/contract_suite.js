// SPDX-License-Identifier: MIT
'use strict';
// Data-independent contract checks for ANY server on core.sock (the FAKE Core now, the real Core
// later: TASKS C-1 "contract tests shared with the real Core"). Every reply goes through the strict
// validators, so a field Core adds without updating packages/core_api fails here.
//
//   const { defineCoreContractTests } = require('../../core_api/test/contract_suite');
//   defineCoreContractTests('real core', async () => ({ socketPath, stop: async () => {...} }));
// The server must start with EMPTY settings (first run) and empty storage.

const assert = require('assert'), net = require('net');
const { describe, it, before, after } = require('../../../test/run');
const { connectCore } = require('../core_client');
const api = require('../schemas');
const { LineDecoder } = require('../../ipc/ipc_framing');

/** Raw socket helper: send lines, collect parsed messages until `until(msgs)` or timeout. */
function raw(socketPath, lines, until, ms) {
    return new Promise(resolve => {
        const s = net.connect(socketPath), dec = new LineDecoder({}), msgs = [];
        let closed = false;
        const done = () => { clearTimeout(t); s.destroy(); resolve({ msgs: msgs, closed: closed }); };
        const t = setTimeout(done, ms || 1500);
        s.on('connect', () => lines.forEach(l => s.write(typeof l === 'string' ? l : JSON.stringify(l) + '\n')));
        s.on('data', d => { dec.push(d).messages.forEach(m => msgs.push(m)); if (until && until(msgs)) done(); });
        s.on('close', () => { closed = true; done(); });
        s.on('error', () => {});
    });
}

/** Node 8 has no assert.rejects: resolves with the error code, fails when p resolves. */
function rejectsWith(p, code) {
    return p.then(() => { throw new assert.AssertionError({ message: 'expected rejection ' + code }); },
        e => { if (e instanceof assert.AssertionError) throw e; assert.strictEqual(e.code, code, e.message); return e; });
}

function defineCoreContractTests(label, setup) {
    describe('core contract (' + label + ')', () => {
        let srv, c;
        before(async () => { srv = await setup(); c = await connectCore({ path: srv.socketPath, strict: true, version: 'contract-test' }); });
        after(async () => { if (c) c.close(); if (srv) await srv.stop(); });

        it('hello: proto 1, caps include the contract families', () => {
            assert.strictEqual(c.hello.proto, api.PROTO);
            ['settings', 'catalog', 'sources', 'playback', 'library', 'cancel'].forEach(k => assert.ok(c.hello.caps.indexOf(k) >= 0, k));
        });
        it('a command before hello closes with error proto', async () => {
            const r = await raw(srv.socketPath, [{ id: 1, cmd: 'settings.get' }], ms => ms.some(m => m.ev === 'error'));
            assert.ok(r.msgs.some(m => m.ev === 'error' && m.code === 'proto'));
        });
        it('a wrong proto closes with error proto', async () => {
            const r = await raw(srv.socketPath, [{ cmd: 'hello', proto: 99 }], ms => ms.some(m => m.ev === 'error'));
            assert.ok(r.msgs.some(m => m.ev === 'error' && m.code === 'proto'));
        });
        it('unknown method -> unknown_cmd; bad args -> bad_args with "field: reason"', async () => {
            const r = await raw(srv.socketPath, [{ cmd: 'hello', proto: 1 }, { id: 5, cmd: 'no.such' }, { id: 6, cmd: 'catalog.details', tmdbType: 'movie', tmdbId: 'x' }],
                ms => ms.filter(m => m.ev === 'reply').length >= 2);
            const r5 = r.msgs.filter(m => m.id === 5)[0], r6 = r.msgs.filter(m => m.id === 6)[0];
            assert.strictEqual(r5.err, 'unknown_cmd');
            assert.strictEqual(r6.err, 'bad_args');
            assert.ok(/^tmdbId: /.test(r6.detail), r6.detail);
        });
        it('settings.get on a first run: nothing configured, secrets unset', async () => {
            const g = await c.call('settings.get');
            assert.deepStrictEqual(g.values['tmdb.key'], { set: false });
            assert.deepStrictEqual(g.values.parsers, []);
            assert.deepStrictEqual(g.values.torrservers, []);
            assert.strictEqual(g.values['playback.drivingMode'], 'pause');
        });
        it('settings.schema describes every contract key', async () => {
            const s = await c.call('settings.schema');
            const keys = s.keys.map(k => k.key);
            Object.keys(api.SETTINGS).forEach(k => assert.ok(keys.indexOf(k) >= 0, k));
            assert.strictEqual(s.consentVersion, api.CONSENT_VERSION);
        });
        it('settings.set: secrets are write-only and settings.changed reaches other connections', async () => {
            const other = await connectCore({ path: srv.socketPath, strict: true });
            const seen = new Promise(res => other.once('settings.changed', res));
            const secret = 'FIXTURE-fake-contract-secret';
            const r = await c.call('settings.set', { values: { 'tmdb.key': 'FIXTUREfakeContractKey1', torrservers: [{ entryId: 'ts1', url: 'http://192.0.2.10:8090', user: 'u', password: secret, primary: true }] } });
            assert.deepStrictEqual(r.values['tmdb.key'], { set: true });
            assert.strictEqual(r.values.torrservers[0].passwordSet, true);
            assert.ok(JSON.stringify(r).indexOf(secret) < 0 && JSON.stringify(r).indexOf('FIXTUREfakeContractKey1') < 0);
            const ev = await seen;
            assert.ok(ev.keys.indexOf('torrservers') >= 0);
            assert.ok(JSON.stringify(ev).indexOf(secret) < 0);
            other.close();
            // omitting the secret keeps it; "" clears it
            const k = await c.call('settings.set', { values: { torrservers: [{ entryId: 'ts1', url: 'http://192.0.2.10:8090', primary: true }] } });
            assert.strictEqual(k.values.torrservers[0].passwordSet, true);
            const cl = await c.call('settings.set', { values: { torrservers: [{ entryId: 'ts1', url: 'http://192.0.2.10:8090', password: '', primary: true }] } });
            assert.strictEqual(cl.values.torrservers[0].passwordSet, false);
        });
        it('settings.set is all-or-nothing', async () => {
            const before1 = await c.call('settings.get');
            await rejectsWith(c.call('settings.set', { values: { 'ui.language': 'en', 'playback.drivingMode': 'videoForPassengers' } }), 'bad_state');
            const after1 = await c.call('settings.get');
            assert.strictEqual(after1.values['ui.language'], before1.values['ui.language']);
        });
        it('driving mode: consent, arm, switch off (ADR-0020)', async () => {
            const on = await c.call('settings.set', { values: { 'playback.vimConsent': { version: api.CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers', 'playback.vimArmed': true } });
            assert.strictEqual(on.values['playback.vimArmed'], true);
            assert.ok(on.values['playback.vimConsent'].acceptedAt > 0);
            const off = await c.call('settings.set', { values: { 'playback.drivingMode': 'pause' } });
            assert.strictEqual(off.values['playback.vimArmed'], false);
            const rev = await c.call('settings.set', { values: { 'playback.vimConsent': { version: 0 } } });
            assert.ok(!rev.values['playback.vimConsent']);
        });
        it('library: bookmark add/list/remove, progress save/get, history and continue rules', async () => {
            const item = { tmdbType: 'movie', tmdbId: 900001 };
            await c.call('library.bookmark.add', { item: item, title: 'FIXTURE title', posterPath: '/fake_poster_m900001.png', year: 1999 });
            const l = await c.call('library.bookmark.list');
            assert.strictEqual(l.total, 1);
            assert.strictEqual(l.items[0].key, 'movie:900001');
            assert.strictEqual((await c.call('library.bookmark.remove', { item: item })).removed, true);
            const ep = { tmdbType: 'tv', tmdbId: 950003, season: 1, episode: 2 };
            const s = await c.call('library.progress.save', { item: ep, posMs: 600000, durationMs: 2400000, title: 'FIXTURE show' });
            assert.strictEqual(s.key, 'tv:950003:s1e2');
            assert.strictEqual(s.watched, false);
            const g = await c.call('library.progress.get', { item: ep });
            assert.strictEqual(g.found, true);
            assert.strictEqual(g.posMs, 600000);
            const h = await c.call('library.history.list');
            assert.strictEqual(h.items[0].key, 'tv:950003');
            assert.deepStrictEqual(h.items[0].last, ep);
            assert.strictEqual((await c.call('library.continue.list')).items.length, 1);
            await c.call('library.progress.save', { item: ep, posMs: 2300000, durationMs: 2400000 });
            assert.strictEqual((await c.call('library.continue.list')).items.length, 0, 'watched (≥ 90 %) leaves continue');
            await c.call('library.progress.save', { item: { tmdbType: 'movie', tmdbId: 900002 }, posMs: 10000, durationMs: 6000000 });
            assert.strictEqual((await c.call('library.continue.list')).items.length, 0, '< 30 s is not "continue"');
        });
        it('diag.status has no secrets and no URLs', async () => {
            const d = await c.call('diag.status');
            assert.strictEqual(d.proto, api.PROTO);
            assert.ok(!/https?:\/\//.test(JSON.stringify(d)));
        });
        it('cancel of an unknown target answers canceled:false', async () => {
            assert.strictEqual((await c.call('cancel', { target: 4000000000 })).canceled, false);
        });
    });
}

module.exports = { defineCoreContractTests: defineCoreContractTests, raw: raw, rejectsWith: rejectsWith };
