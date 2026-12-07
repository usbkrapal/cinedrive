// SPDX-License-Identifier: MIT
'use strict';
// playback.prepare after a Core restart (0.1.5, ADR-0029): `release` + fileIndex stand in for a sourceId the new run
// of Core does not know. The contract MOCK TorrServer, a FAKE player-ctl connection, FIXTURE data. Each createPlayback()
// is one run of Core; the second one has no sources.
const assert = require('assert'), path = require('path');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { validate, checkValue } = require('../../ipc/ipc_schema');
const H = require('../../networking/http');
const api = require('../../core_api/schemas');
const { createPlayback } = require('../core_playback');

const HASH = '1111111111111111111111111111111111111111', ITEM = { tmdbType: 'movie', tmdbId: 900001 }, SID = 'FIXTURE-src';
const KEYED = 'http://fixture-indexer.invalid/dl?apikey=FIXTURE-fake-key';
const rejects = p => p.then(() => { throw new Error('expected a rejection'); }, e => e);

describe('core playback: the same release after a Core restart', () => {
    let dir, ts, n = 0;
    const open = [];
    before(async () => { dir = tmp.mkdtemp('cd-resume-'); });
    after(async () => { for (const s of open) { s.pb.close(); await s.ts.close(); } H.destroyAgents(); tmp.rmrf(dir); });

    /** One run of Core; uri: what it knows of the source, null: nothing (restarted). */
    function run(uri, over) {
        const s = { ts: ts, sent: [], stages: [], lines: [] };
        const rec = uri && { result: { uri: uri }, media: { tmdbType: 'movie', tmdbId: 900001, title: 'FIXTURE film' } };
        const mk = (msg, f) => s.lines.push({ msg: msg, f: f }), log = { debug: mk, info: mk, warn: mk, error: mk, child: () => log };
        const ctl = { closed: false, hello: { caps: [] }, close: () => {}, openSession: a => { s.sent.push(a); return Promise.resolve({}); } };
        const relay = { needsProxy: () => true, register: () => Promise.resolve({ token: 't', url: 'http://127.0.0.1:1/s/FAKE' }), revoke: () => {}, revokeAll: () => {} };
        s.pb = createPlayback(Object.assign({
            settings: { primaryTorrServer: () => ({ entryId: 'ts-1', url: ts.origin }), value: () => undefined }, sources: { get: () => rec || null }, library: { progressOf: () => undefined },
            history: { record: () => { s.recorded = true; } }, http: { request: H.request }, stateDir: path.join(dir, 'run' + (++n)), playerCtlPath: path.join(dir, 'FAKE.sock'), log: log,
            connectCtl: () => Promise.resolve(ctl), pollMs: 1, preloadIntervalMs: 1, preloadStallMs: 500, resumeFilesMs: 60, streamProxy: relay
        }, over || {}));
        s.pb.open();
        s.prepare = a => s.pb.prepare(Object.assign({ sourceId: SID, item: ITEM, fileIndex: 3, startMs: 600000 }, a || {}), { signal: { aborted: false, addEventListener: () => {}, removeEventListener: () => {} }, event: (name, ev) => s.stages.push(ev.stage) });
        open.push(s);
        return s;
    }
    const adds = () => ts.requests.filter(r => /"action":"add"/.test(r.body)).length;
    const streams = () => ts.requests.filter(r => r.path.indexOf('/stream/') === 0).length;

    it('the reply names the release and this run; the next run opens the same file of it, without a preload', async () => {
        ts = await startMock('torrserver', { readyAfter: 0 });
        const one = run({ magnet: 'magnet:?xt=urn:btih:' + HASH }), a = await one.prepare();
        assert.deepStrictEqual(a.release, { infohash: HASH, title: 'FIXTURE film' });
        assert.strictEqual(a.relayRun, one.pb.runId);
        assert.ok(checkValue(api.METHODS['playback.prepare'].reply, a, 'reply').ok);
        assert.ok(adds() > 0 && streams() > 0, 'the mock records adds and stream requests');

        const two = run(null), before2 = [adds(), streams()], b = await two.prepare({ release: a.release });
        assert.strictEqual(b.status, 'ready');
        assert.strictEqual(b.startMs, 600000);
        assert.deepStrictEqual([b.file, b.release], [a.file, a.release]);
        assert.notStrictEqual(b.relayRun, a.relayRun);
        assert.deepStrictEqual([adds(), streams()], before2, 'nothing added, nothing preloaded');
        assert.deepStrictEqual(two.stages, ['opening']);
        two.pb.onProgressSaved(ITEM, 3600000);
        assert.ok(!two.recorded, 'a bare infohash teaches the selection history nothing');
        assert.ok(JSON.stringify(two.lines.filter(l => l.msg.indexOf('provider request') < 0)).indexOf(HASH) < 0, 'the infohash is not logged');
    });
    it('gone from TorrServer: added again by its infohash; from a keyed link: `expired`, nothing added', async () => {
        ts = await startMock('torrserver', { readyAfter: 0 });
        const s = run(null);
        assert.strictEqual((await rejects(s.prepare({ release: { infohash: HASH, title: 'F', keyed: true } }))).ipcCode, 'expired');
        assert.strictEqual(adds(), 0);
        const r = await s.prepare({ release: { infohash: HASH, title: 'F' } });
        assert.strictEqual(r.status, 'ready');
        assert.strictEqual(adds(), 1);
        const k = await s.prepare({ release: { infohash: HASH, title: 'F', keyed: true } });
        assert.deepStrictEqual(k.release, { infohash: HASH, title: 'F', keyed: true }, 'still on the server: plays, and stays keyed');
        assert.strictEqual((await run({ torrentUrl: KEYED }).prepare({ consentKeyedLink: true, release: r.release })).release.keyed, true);
    });
    it('its file list does not come: `expired`; TorrServer not reachable: not `expired` (try again)', async () => {
        ts = await startMock('torrserver', { readyAfter: 100000 });
        const s = run(null);
        assert.strictEqual((await rejects(s.prepare({ release: { infohash: HASH, title: 'F' } }))).ipcCode, 'expired');
        const gone = run(null, { settings: { primaryTorrServer: () => ({ entryId: 'ts-1', url: 'http://127.0.0.1:1' }), value: () => undefined } });
        assert.strictEqual((await rejects(gone.prepare({ release: { infohash: HASH, title: 'F' } }))).ipcCode, 'unreachable');
    });
    it('without fileIndex or release an unknown source stays `expired`; a replaced torrent is not played', async () => {
        ts = await startMock('torrserver', { readyAfter: 0 });
        const s = run(null);
        assert.strictEqual((await rejects(s.prepare())).ipcCode, 'expired');
        assert.strictEqual((await rejects(s.prepare({ fileIndex: undefined, release: { infohash: HASH, title: 'F' } }))).ipcCode, 'expired');
        assert.strictEqual((await rejects(run({ magnet: 'magnet:?xt=urn:btih:' + HASH }).prepare({ release: { infohash: '2'.repeat(40), title: 'F' } }))).ipcCode, 'expired');
    });
    it('the contract takes only an infohash, a title and the keyed mark', () => {
        const check = r => validate(api.METHODS['playback.prepare'].args, { sourceId: SID, item: ITEM, fileIndex: 3, release: r }, { strict: true }).ok;
        assert.ok(check({ infohash: HASH, title: 'F' }));
        [{ infohash: HASH }, { title: 'F' }, { infohash: 'magnet:?xt=urn:btih:' + HASH, title: 'F' }, { infohash: HASH.slice(1) + 'G', title: 'F' }, { infohash: HASH, title: '' },
            { infohash: HASH, title: 'F'.repeat(513) }, { infohash: HASH, title: 'a\nb' }, { infohash: HASH, title: 'F', url: 'http://fixture.invalid/' }, { infohash: HASH, title: 'F', keyed: 'yes' }, HASH]
            .forEach(r => assert.ok(!check(r), JSON.stringify(r)));
    });
});
