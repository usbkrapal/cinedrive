// SPDX-License-Identifier: MIT
'use strict';
// The real Core with several parsers at once: MOCK Jackett + Prowlarr + JacRed (tests/contract/
// mock_servers.js, FIXTURE data) and MOCK TMDB. One sources.find fans out to every enabled parser;
// each parser streams its own sources.partial; a parser that is down does not stop the others; a
// disabled parser is never asked. Then prepare -> session.open on a FAKE player-ctl.sock.
// No real server, no real network, no car.
const assert = require('assert'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');
const { createCore } = require('../core_service');
const { connectCore } = require('../../core_api/core_client');
const { createIpcServer } = require('../../ipc/ipc_server');
const P = require('../../player_client/player_schemas');
const { createLogger, createMemorySink } = require('../../log/log');

const TMDB_KEY = 'FIXTURE0fake0tmdb0key0parsers';
const JACKETT_KEY = 'FIXTURE-jackett-key-2', PROWLARR_KEY = 'FIXTURE-prowlarr-key', JACRED_KEY = 'FIXTURE-jacred-key';

describe('core end to end with Jackett + Prowlarr + JacRed (mocks, fake player-ctl)', () => {
    let dir, tmdb, jackett, prowlarr, jacred, ts, core, c, ctl, sink;
    const opened = [];

    before(async function () {
        this.timeout(20000);
        dir = tmp.mkdtemp('cd-flowp-');
        tmdb = await startMock('tmdb', { apiKey: TMDB_KEY });
        jackett = await startMock('jackett', { apiKey: JACKETT_KEY });
        prowlarr = await startMock('prowlarr', { apiKey: PROWLARR_KEY });
        jacred = await startMock('jacred', { apiKey: JACRED_KEY });
        ts = await startMock('torrserver', { readyAfter: 1 });
        const ctlPath = path.join(dir, 'ctl.sock');
        ctl = createIpcServer({
            path: ctlPath, proto: P.PROTO, version: 'FAKE-player', caps: ['sessions'], allowAnyPeer: true,
            commands: {
                'session.open': { schema: P.CTL_COMMANDS['session.open'], handle: a => { opened.push(a); return {}; } },
                'session.revoke': { schema: P.CTL_COMMANDS['session.revoke'], handle: () => ({}) },
                status: { schema: {}, handle: () => ({ state: 'Idle' }) }
            }
        });
        await ctl.listen();
        sink = createMemorySink();
        core = createCore({
            stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, version: '0.1.0-test',
            http: createNodeHttpAdapter({ map: { 'https://tmdb.fixture.invalid': tmdb.origin } }),
            playerCtlPath: ctlPath, pollMs: 5, preloadIntervalMs: 5, preloadStallMs: 3000,
            log: createLogger({ name: 'core', level: 'DEBUG', sink: sink })
        });
        await core.start();
        c = await connectCore({ path: path.join(dir, 'core.sock'), strict: true });
        await c.call('settings.set', { values: {
            'tmdb.key': TMDB_KEY, 'tmdb.apiBase': 'https://tmdb.fixture.invalid/3',
            parsers: [
                { entryId: 'jk', type: 'jackett', name: 'FIXTURE Jackett', url: jackett.origin, apiKey: JACKETT_KEY, enabled: true, priority: 0 },
                { entryId: 'pr', type: 'prowlarr', name: 'FIXTURE Prowlarr', url: prowlarr.origin, apiKey: PROWLARR_KEY, enabled: true, priority: 1 },
                { entryId: 'jr', type: 'jacred', name: 'FIXTURE JacRed', url: jacred.origin, apiKey: JACRED_KEY, enabled: true, priority: 2 },
                { entryId: 'off', type: 'jackett', name: 'FIXTURE disabled', url: jackett.origin, apiKey: JACKETT_KEY, enabled: false, priority: 3 }
            ],
            torrservers: [{ entryId: 'ts1', name: 'FIXTURE TS', url: ts.origin, user: '', password: '', primary: true }]
        } });
    });
    after(async () => {
        if (c) c.close();
        if (core) await core.stop();
        if (ctl) await ctl.close();
        for (const m of [tmdb, jackett, prowlarr, jacred, ts]) if (m) await m.close();
        tmp.rmrf(dir);
    });

    it('settings.test reaches each parser type with its own auth', async () => {
        for (const id of ['jk', 'pr', 'jr']) {
            const t = await c.call('settings.test', { kind: 'parser', entryId: id });
            assert.strictEqual(t.status, 'ok', id + ' ' + JSON.stringify(t));
        }
    });

    function find(args) {
        const partials = [];
        const s = c.findSources(args, { onPartial: p => partials.push(p) });
        return s.started.then(st => s.done.then(done => ({ started: st, done: done, partials: partials })));
    }

    it('one search fans out to the three enabled parsers; the disabled one is never asked', async () => {
        const n0 = jackett.requests.length;
        const r = await find({ tmdbType: 'movie', tmdbId: 900001 });
        assert.deepStrictEqual(r.started.providers.map(p => p.providerId).sort(), ['jk', 'jr', 'pr']);
        assert.deepStrictEqual(r.done.providers.map(p => p.status), ['ok', 'ok', 'ok']);
        const from = {};
        r.partials.forEach(p => { from[p.providerId] = (from[p.providerId] || 0) + p.results.length; });
        assert.ok(from.pr > 0 && from.jr > 0 && from.jk > 0, JSON.stringify(from));
        assert.strictEqual(jackett.requests.length - n0, 1, 'only the enabled Jackett entry was asked');
        const pq = prowlarr.requests.filter(x => x.path === '/api/v1/search').pop();
        assert.strictEqual(pq.headers['x-api-key'], PROWLARR_KEY);
        assert.ok(jacred.requests.some(x => /\/results$/.test(x.path)));
        const json = JSON.stringify(r.partials);
        [PROWLARR_KEY, JACRED_KEY, JACKETT_KEY, 'magnet:', jackett.origin, prowlarr.origin, jacred.origin].forEach(w => assert.ok(json.indexOf(w) < 0, 'no ' + w + ' in UI events'));
        const all = [].concat.apply([], r.partials.map(p => p.results));
        const unique = {};
        all.forEach(s => { unique[s.sourceId] = true; });
        // a repeated sourceId (same torrent from two parsers) replaces the earlier one (CORE_API §6)
        assert.strictEqual(r.done.total, Object.keys(unique).length);
        assert.ok(Object.keys(unique).length < all.length, 'the FIXTURE General release comes from several parsers');
        all.forEach(s => { assert.ok(s.verdict && s.verdict.reasons.length > 0); });
        // the provider shown for a merged source is the parser whose copy (link) is kept
        const typeOf = { jk: 'jackett', pr: 'prowlarr', jr: 'jacred' };
        const latest = {};
        all.forEach(s => { latest[s.sourceId] = s; });
        let merged = 0;
        Object.keys(latest).forEach(sid => {
            const v = latest[sid], rec = core.sources.get(sid);
            assert.ok(rec, 'record for ' + sid);
            assert.strictEqual(rec.entryId, v.providerId, 'view and record name the same parser');
            assert.strictEqual(rec.result.providerId, typeOf[v.providerId] + ':' + v.providerId, 'the kept link came from the parser shown');
            if (all.filter(x => x.sourceId === sid).length > 1) merged++;
        });
        assert.ok(merged > 0);
    });

    it('a parser that is down is reported as error; the others still deliver', async function () {
        this.timeout(15000);
        prowlarr.override({ match: /^\/api\/v1\/search$/, status: 503, body: 'FIXTURE down', times: 1 });
        const r = await find({ tmdbType: 'movie', tmdbId: 900001 });
        const st = {};
        r.done.providers.forEach(p => { st[p.providerId] = p.status; });
        assert.strictEqual(st.pr, 'error');
        assert.strictEqual(st.jk, 'ok');
        assert.strictEqual(st.jr, 'ok');
        assert.ok(r.done.total > 0);
    });

    it('prepare on a Prowlarr result opens a session on player-ctl (no auth when TorrServer has none)', async function () {
        this.timeout(20000);
        const r = await find({ tmdbType: 'movie', tmdbId: 900001 });
        const src = [].concat.apply([], r.partials.filter(p => p.providerId === 'pr').map(p => p.results))
            .filter(x => x.title.indexOf('General') >= 0 && x.verdict.level !== 'unsupported')[0];
        assert.ok(src, 'a playable Prowlarr result for The General');
        const ready = await c.call('playback.prepare', { sourceId: src.sourceId, item: { tmdbType: 'movie', tmdbId: 900001 }, fileIndex: 1 });
        assert.strictEqual(ready.status, 'ready', JSON.stringify(ready));
        const so = opened[opened.length - 1];
        assert.strictEqual(so.session, ready.session);
        assert.ok(so.url.indexOf(ts.origin + '/stream/') === 0);
        assert.strictEqual(so.auth, undefined);
    });

    it('no parser key reaches the log', () => {
        const text = sink.text();
        [TMDB_KEY, JACKETT_KEY, PROWLARR_KEY, JACRED_KEY].forEach(s => assert.ok(text.indexOf(s) < 0, 'secret in log'));
    });
});
