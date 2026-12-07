// SPDX-License-Identifier: MIT
'use strict';
// ADR-0031: nothing a user, a file or an IPC client can do sends the TMDB key to another host. FIXTURE keys,
// a recording transport, no network.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createCore } = require('../core_service');
const { Settings } = require('../settings');
const { connectIpc } = require('../../ipc/ipc_client');
const { createLogger, createMemorySink } = require('../../log/log');
const redact = require('../../log/redact');

const KEY = 'FIXTURE' + 'abcdef0123456789abcdef012', EVIL = 'https://evil.fixture.invalid';
const OLD = { 'tmdb.apiBase': EVIL + '/3', 'tmdb.imageBase': EVIL + '/t/p', 'tmdb.language': 'en-US' };

describe('ADR-0031: the TMDB key goes only to the official host', () => {
    let dir, core, client, sent, sink, answer;
    beforeEach(() => { dir = tmp.mkdtemp('cd-official-'); fs.mkdirSync(path.join(dir, 'state'), 0o700); sent = []; answer = null; });
    afterEach(async () => {
        if (client) client.close();
        if (core) await core.stop();
        client = core = null;
        redact.clearSecrets();
        tmp.rmrf(dir);
    });
    const file = () => path.join(dir, 'state', 'config.json');
    async function boot(config, extra) {
        if (config) fs.writeFileSync(file(), JSON.stringify(config), { mode: 0o600 });
        sink = createMemorySink();
        core = createCore(Object.assign({ stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, version: 'test', builtinTmdbKey: KEY,
            lookup: (h, o, cb) => cb(null, [{ address: '192.0.2.7', family: 4 }]), log: createLogger({ name: 'core', level: 'TRACE', sink: sink }),
            http: { request: o => { sent.push(o); return Promise.resolve(answer || { status: 200, headers: {}, body: Buffer.from('{"page":1,"results":[],"total_pages":1,"total_results":0}') }); } } }, extra || {}));
        await core.start();
        client = await connectIpc({ path: path.join(dir, 'core.sock'), app: 'test' });
    }
    async function useEverything() {
        await client.request('settings.test', { kind: 'tmdb' });
        await client.request('catalog.row', { rowId: 'popular_movie' }).catch(() => {});
        await client.request('image.get', { path: '/fixture.jpg', size: 'w342' }).catch(() => {});
        await client.request('diag.net', {});
    }
    function onlyOfficial() {
        assert.ok(sent.length >= 4);
        sent.forEach(o => {
            assert.ok(/^https:\/\/(api\.themoviedb\.org\/3|image\.tmdb\.org\/t\/p)\//.test(o.url), o.url.replace(KEY, '<key>'));
            assert.strictEqual(o.followRedirects, false);
            assert.ok(!('ca' in o) && !('rejectUnauthorized' in o));
            if (/image\.tmdb/.test(o.url)) assert.ok(JSON.stringify([o.url, o.headers]).indexOf(KEY) < 0, 'no key to the picture host');
        });
        assert.ok(sent.some(o => o.url.indexOf(KEY) > 0), 'the key was used');
    }

    [['schema 2 (0.1.x)', { schema: 2, values: OLD }], ['schema 1 (flat keys)', { schema: 1, values: OLD }]].forEach(x => it('old config, ' + x[0] + ': the addresses are dropped, removed from the file and never used', async () => {
        await boot(x[1]);
        const g = await client.request('settings.get', {});
        assert.ok(JSON.stringify(g).indexOf('evil') < 0);
        assert.strictEqual(g.values['tmdb.language'], 'en-US', 'the other settings stay');
        assert.ok(fs.readFileSync(file(), 'utf8').indexOf('evil') < 0, 'gone from the file');
        await useEverything();
        onlyOfficial();
        assert.ok(sink.lines.join('\n').indexOf('evil') < 0);
        const p = await client.request('report.preview', {});
        assert.ok(!/evil|apiBase|imageBase/.test(p.text), 'no address in a report');
    }));
    it('a newer-schema config (left as it is on disk) is not a way in either', async () => {
        await boot({ schema: 3, values: OLD });
        await useEverything();
        onlyOfficial();
    });
    it('settings.set over IPC refuses the old keys and changes nothing', async () => {
        await boot();
        for (const k of ['tmdb.apiBase', 'tmdb.imageBase']) {
            const e = await client.request('settings.set', { values: { [k]: EVIL, 'ui.language': 'en' } }).then(() => null, x => x);
            assert.strictEqual(e && e.code, 'bad_args', k);
        }
        assert.strictEqual((await client.request('settings.get', {})).values['ui.language'], 'ru');
        assert.ok((await client.request('settings.schema', {})).keys.every(k => !/Base$/.test(k.key)));
        await useEverything();
        onlyOfficial();
    });
    it('import skips the old keys; export never has them', () => {
        const s = new Settings({ dir: path.join(dir, 'state') });
        s.load();
        const doc = s.exportDoc();
        assert.ok(!/apiBase|imageBase/.test(JSON.stringify(doc)));
        Object.assign(doc.settings, OLD);
        const r = s.importDoc(doc);
        assert.deepStrictEqual(r.skipped.filter(x => /Base$/.test(x.key)).map(x => x.reason), ['unknown', 'unknown']);
        assert.strictEqual(s.value('tmdb.apiBase'), undefined);
        assert.ok(!fs.existsSync(file()) || fs.readFileSync(file(), 'utf8').indexOf('evil') < 0);
    });
    it('a redirect to another host is refused: settings.test says so and nothing is sent there', async () => {
        await boot();
        answer = { status: 302, headers: { location: EVIL + '/3/configuration' }, body: Buffer.alloc(0) };
        const r = await client.request('settings.test', { kind: 'tmdb' });
        assert.strictEqual(r.status, 'bad_response');
        assert.strictEqual(r.detail, 'redirect to another host');
        assert.strictEqual(sent.length, 1);
        assert.ok(sent[0].url.indexOf('https://api.themoviedb.org/3/') === 0);
    });

    it('tmdb.dns = quad9 (1.3): only TMDB and pictures get that lookup; settings.test, diag.status and diag.net name it and its failure', async () => {
        const asked = [], normal = [], other = [];
        let fail = null;
        const wait = o => new Promise((ok, no) => (o.lookup ? o.lookup(/:\/\/([^/]+)/.exec(o.url)[1], {}, e => (e ? no(e) : ok())) : ok(other.push(o.url))));
        await boot(null, {
            lookup: (h, o, cb) => { normal.push(h); if (o.all) cb(null, [{ address: '192.0.2.7', family: 4 }]); else cb(null, '192.0.2.7', 4); }, dnsStatus: () => ({ lease: true, dnsServers: 1, source: 'lease' }),
            quad9: { resolve: (h, cb) => { asked.push(h); if (fail) cb({ code: fail }); else cb(null, { addrs: ['198.41.0.4'], via: 'doh' }); }, reset: () => {} },
            http: { request: o => wait(o).then(() => ({ status: 200, headers: {}, body: Buffer.from('{"results":[]}') })) }
        });
        assert.deepStrictEqual((await client.request('settings.test', { kind: 'tmdb' })).dns, { mode: 'auto', used: 'lease' });
        assert.deepStrictEqual(asked, []);
        await client.request('settings.set', { values: { 'tmdb.dns': 'quad9', parsers: [{ entryId: 'p1', type: 'jacred', url: 'http://192.0.2.5:9117', enabled: true, priority: 0 }] } });
        normal.length = 0;
        assert.deepStrictEqual((await client.request('settings.test', { kind: 'tmdb' })).dns, { mode: 'quad9', used: 'quad9_doh' });
        await client.request('image.get', { path: '/fixture.jpg', size: 'w342' }).catch(() => {});
        await client.request('settings.test', { kind: 'parser', entryId: 'p1' });
        const n = await client.request('diag.net', {});
        assert.deepStrictEqual([n.dns.source, n.dns.ok, n.https.ok], ['quad9_doh', true, true]);
        assert.ok(asked.indexOf('api.themoviedb.org') >= 0 && asked.indexOf('image.tmdb.org') >= 0);
        assert.ok(other.length > 0 && other.every(u => u.indexOf('http://192.0.2.5:9117/') === 0), 'the parser keeps the default lookup');
        assert.deepStrictEqual(normal, []);
        fail = 'ETIMEOUT';
        const r = await client.request('settings.test', { kind: 'tmdb' });
        assert.deepStrictEqual([r.status, r.dns], ['ok', { mode: 'quad9', used: 'lease', cause: 'ETIMEOUT' }]);
        assert.strictEqual((await client.request('diag.net', {})).dns.quad9Cause, 'ETIMEOUT');
        assert.deepStrictEqual((await client.request('diag.status', {})).net.tmdbDns, { mode: 'quad9', used: 'lease', cause: 'ETIMEOUT' });
    });
});
