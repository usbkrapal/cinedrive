// SPDX-License-Identifier: MIT
'use strict';
// ADR-0026 built-in TMDB key: the package file loader, the precedence in Settings (built-in wins, a
// stored key only when the build has none), diag.status tmdbKeySource, and that the key never reaches a
// log line, also not inside a logged URL. The keys here are generated per run (FIXTURE prefix + random
// hex); no key is written in this file. MOCK TMDB on loopback, no network.
const assert = require('assert'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { startMock } = require('../../../tests/contract/mock_servers');
const { createNodeHttpAdapter } = require('../../providers/test/lib/node_http_adapter');
const { loadBuiltinTmdbKey, FILE_NAME, ENV_NAME } = require('../builtin_tmdb_key');
const { Settings } = require('../settings');
const { createCore } = require('../core_service');
const { connectCore } = require('../../core_api/core_client');
const { createLogger, createMemorySink } = require('../../log/log');
const redact = require('../../log/redact');

const fixtureKey = tag => 'FIXTURE0' + tag + '0' + crypto.randomBytes(12).toString('hex');

describe('built-in TMDB key loader (ADR-0026)', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cd-bik-'); });
    after(() => tmp.rmrf(dir));
    const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };

    it('the package file is read; it wins over the environment', () => {
        const k = fixtureKey('pkg'), e = fixtureKey('env');
        const f = write('a.json', JSON.stringify({ schema: 1, tmdbApiKey: k }));
        assert.deepStrictEqual(loadBuiltinTmdbKey({ file: f, env: { [ENV_NAME]: e } }), { key: k, origin: 'package', error: null });
    });
    it('no file: the dev/e2e variable CINEDRIVE_TMDB_KEY; nothing at all: origin none', () => {
        const e = fixtureKey('env');
        const missing = path.join(dir, 'missing.json');
        assert.deepStrictEqual(loadBuiltinTmdbKey({ file: missing, env: { [ENV_NAME]: e } }), { key: e, origin: 'env', error: null });
        assert.deepStrictEqual(loadBuiltinTmdbKey({ file: missing, env: {} }), { key: '', origin: 'none', error: null });
        assert.strictEqual(ENV_NAME, 'CINEDRIVE_TMDB_KEY');
        assert.strictEqual(FILE_NAME, 'tmdb_builtin_key.json');
    });
    it('a broken file is ignored with error "invalid" and never falls back silently to the env; errors carry no value', () => {
        const bad = ['{', JSON.stringify({ schema: 2, tmdbApiKey: fixtureKey('x') }), JSON.stringify({ schema: 1, tmdbApiKey: 'FIXTURE key with spaces' }),
            JSON.stringify({ schema: 1, tmdbApiKey: 'short' }), JSON.stringify({ schema: 1 })];
        bad.forEach((text, i) => {
            const r = loadBuiltinTmdbKey({ file: write('bad' + i + '.json', text), env: { [ENV_NAME]: fixtureKey('env') } });
            assert.deepStrictEqual(r, { key: '', origin: 'none', error: 'invalid' }, text);
        });
        assert.strictEqual(loadBuiltinTmdbKey({ env: { [ENV_NAME]: 'FIXTURE bad value' } }).error, 'invalid');
    });
    it('no key file in the source tree (it exists only inside a built cinedrive-d package) and it is git-ignored', () => {
        const root = path.resolve(__dirname, '..', '..', '..');
        assert.ok(!fs.existsSync(path.join(root, 'services', 'cinedrive-core', FILE_NAME)), 'services/cinedrive-core/' + FILE_NAME + ' must not be in the tree');
        const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n');
        assert.ok(ignore.indexOf('services/cinedrive-core/' + FILE_NAME) >= 0, '.gitignore lists the key file');
    });
});

describe('Settings: built-in key precedence (ADR-0026)', () => {
    let dir;
    before(() => { dir = tmp.mkdtemp('cd-bis-'); });
    after(() => tmp.rmrf(dir));

    it('built-in wins over a stored key; the stored key is used only when the build has none', () => {
        const stored = fixtureKey('stored'), builtin = fixtureKey('builtin');
        const s1 = new Settings({ dir: path.join(dir, 'a') });
        s1.load();
        assert.strictEqual(s1.tmdbKeySource(), 'none');
        assert.strictEqual(s1.tmdbKey(), '');
        s1.set({ 'tmdb.key': stored });
        assert.strictEqual(s1.tmdbKey(), stored);
        assert.strictEqual(s1.tmdbKeySource(), 'user');
        const s2 = new Settings({ dir: path.join(dir, 'a'), builtinTmdbKey: builtin });
        s2.load();
        assert.strictEqual(s2.tmdbKey(), builtin, 'built-in wins over the key stored by an earlier install');
        assert.strictEqual(s2.tmdbKeySource(), 'builtin');
        assert.deepStrictEqual(s2.publicView()['tmdb.key'], { set: true }, 'the stored key still reads as {set}');
    });
    it('the built-in key is never stored, shown or exported', () => {
        const builtin = fixtureKey('builtin');
        const d = path.join(dir, 'b');
        const s = new Settings({ dir: d, builtinTmdbKey: builtin });
        s.load();
        s.set({ 'ui.language': 'en' });
        assert.deepStrictEqual(s.publicView()['tmdb.key'], { set: false });
        assert.strictEqual(JSON.stringify(s.publicView()).indexOf(builtin), -1);
        assert.strictEqual(JSON.stringify(s.exportDoc()).indexOf(builtin), -1);
        assert.strictEqual(fs.readFileSync(path.join(d, 'config.json'), 'utf8').indexOf(builtin), -1);
    });
});

describe('Core with a built-in key: MOCK TMDB, diag, no key in any log line (ADR-0026)', () => {
    let dir, tmdb, core, c, sink;
    const KEY = fixtureKey('core');

    before(async function () {
        this.timeout(20000);
        dir = tmp.mkdtemp('cd-bic-');
        tmdb = await startMock('tmdb', { apiKey: KEY });
        sink = createMemorySink();
        core = createCore({
            stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, version: '0.1.1-test',
            http: createNodeHttpAdapter({ map: { 'https://tmdb.fixture.invalid': tmdb.origin } }),
            log: createLogger({ name: 'core', level: 'TRACE', sink: sink }), builtinTmdbKey: KEY
        });
        await core.start();
        c = await connectCore({ path: path.join(dir, 'core.sock'), strict: true });
        await c.call('settings.set', { values: { 'tmdb.apiBase': 'https://tmdb.fixture.invalid/3', 'tmdb.language': 'en-US' } });
    });
    after(async () => {
        if (c) c.close();
        if (core) await core.stop();
        if (tmdb) await tmdb.close();
        redact.clearSecrets();
        tmp.rmrf(dir);
    });

    it('TMDB works without any key in the settings; settings.get shows no key', async () => {
        const g = await c.call('settings.get', {});
        assert.deepStrictEqual(g.values['tmdb.key'], { set: false });
        assert.strictEqual((await c.call('settings.test', { kind: 'tmdb' })).status, 'ok');
        const r = await c.call('catalog.row', { rowId: 'popular_movie', page: 1 });
        assert.ok(r.items.length > 0);
    });
    it('diag.status: tmdbKey true, tmdbKeySource builtin', async () => {
        const d = await c.call('diag.status', {});
        assert.strictEqual(d.settings.tmdbKey, true);
        assert.strictEqual(d.settings.tmdbKeySource, 'builtin');
    });
    it('the key is in no log line, also not in logged request URLs (api_key query, path, free text)', async () => {
        const log = createLogger({ name: 'probe', level: 'TRACE', sink: sink });
        log.debug('provider request ' + 'https://api.themoviedb.org/3/movie/1?api_key=' + KEY + '&language=en', {
            url: 'https://tmdb.fixture.invalid/3/x/' + KEY + '/y', note: 'key=' + KEY, nested: { list: ['k ' + KEY], plain: KEY }
        });
        log.error('failed', { err: new Error('GET /3/configuration?api_key=' + KEY + ' failed for ' + KEY) });
        const text = sink.text();
        assert.ok(sink.lines.length > 3, 'Core logged its TMDB requests');
        assert.ok(/provider request/.test(text), 'request lines are there');
        assert.strictEqual(text.indexOf(KEY), -1, 'built-in key leaked into a log line');
        assert.ok(text.indexOf('/3/x/[REDACTED]/y') >= 0, 'a key in a URL path is masked too');
    });
    it('the stored key of an earlier install does not override the built-in one', async () => {
        const stored = fixtureKey('old');
        await c.call('settings.set', { values: { 'tmdb.key': stored } });
        assert.strictEqual(core.settings.tmdbKey(), KEY);
        assert.strictEqual((await c.call('settings.test', { kind: 'tmdb' })).status, 'ok', 'still the built-in key (the MOCK accepts only it)');
        await c.call('settings.set', { values: { 'tmdb.key': '' } });
    });
});

describe('Core without a built-in key (ADR-0026)', () => {
    let dir, core, c;
    before(async () => {
        dir = tmp.mkdtemp('cd-bin-');
        core = createCore({ stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, version: '0.1.1-test',
            http: { request: () => Promise.reject(new Error('no network in this test')) } });
        await core.start();
        c = await connectCore({ path: path.join(dir, 'core.sock'), strict: true });
    });
    after(async () => { if (c) c.close(); if (core) await core.stop(); tmp.rmrf(dir); });

    it('TMDB is not configured and diag says the build has no key', async () => {
        const d = await c.call('diag.status', {});
        assert.strictEqual(d.settings.tmdbKey, false);
        assert.strictEqual(d.settings.tmdbKeySource, 'none');
        assert.strictEqual((await c.call('settings.test', { kind: 'tmdb' })).status, 'not_configured');
        const e = await c.call('catalog.row', { rowId: 'popular_movie' }).then(() => null, x => x);
        assert.ok(e && e.code === 'not_configured' && e.detail === 'tmdb');
        assert.strictEqual(d.settings.tmdbKeyError, undefined, 'no key file is not a damaged key file');
    });
});

describe('Core with a damaged built-in key file (ADR-0026)', () => {
    let dir, core, c;
    before(async () => {
        dir = tmp.mkdtemp('cd-bdmg-');
        const f = path.join(dir, FILE_NAME);
        fs.writeFileSync(f, JSON.stringify({ schema: 1, tmdbApiKey: 'short' }));
        const loaded = loadBuiltinTmdbKey({ file: f, env: {} });
        assert.deepStrictEqual(loaded, { key: '', origin: 'none', error: 'invalid' });
        core = createCore({ stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, version: '0.1.1-test',
            builtinTmdbKey: loaded.key, builtinTmdbKeyError: loaded.error,
            http: { request: () => Promise.reject(new Error('no network in this test')) } });
        await core.start();
        c = await connectCore({ path: path.join(dir, 'core.sock'), strict: true });
    });
    after(async () => { if (c) c.close(); if (core) await core.stop(); tmp.rmrf(dir); });

    it('diag.status names the damaged file (tmdbKeyError), not just "no key"; a stored key still works', async () => {
        let d = await c.call('diag.status', {});
        assert.strictEqual(d.settings.tmdbKeySource, 'none');
        assert.strictEqual(d.settings.tmdbKeyError, 'invalid');
        await c.call('settings.set', { values: { 'tmdb.key': fixtureKey('old') } });
        d = await c.call('diag.status', {});
        assert.strictEqual(d.settings.tmdbKeySource, 'user');
        assert.strictEqual(d.settings.tmdbKeyError, 'invalid');
    });
    it('with a usable built-in key a loader error is never reported', () => {
        const s = new Settings({ dir: path.join(dir, 'b'), builtinTmdbKey: fixtureKey('ok'), builtinTmdbKeyError: 'invalid' });
        assert.strictEqual(s.tmdbKeyError(), null);
        assert.strictEqual(new Settings({ dir: path.join(dir, 'c'), builtinTmdbKeyError: 'bogus' }).tmdbKeyError(), null);
    });
});

describe('redact.addSecret', () => {
    after(() => redact.clearSecrets());
    it('masks a registered literal everywhere; short values are not registered', () => {
        const k = fixtureKey('lit');
        assert.strictEqual(redact.addSecret(k), true);
        assert.strictEqual(redact.addSecret('abc'), false);
        assert.strictEqual(redact.redactString('x ' + k + ' y'), 'x [REDACTED] y');
        assert.strictEqual(redact.redactString('http://h/p/' + k), 'http://h/p/[REDACTED]');
        assert.strictEqual(JSON.stringify(redact.redactValue({ a: [k], b: { c: 'v=' + k } })).indexOf(k), -1);
        assert.strictEqual(redact.redactString('abc def'), 'abc def');
    });
    it('matches the literal case-insensitively and treats regex characters literally', () => {
        const hex = crypto.randomBytes(16).toString('hex');
        assert.strictEqual(redact.addSecret(hex), true);
        assert.strictEqual(redact.redactString('A=' + hex.toUpperCase() + ';'), 'A=[REDACTED];');
        assert.strictEqual(redact.redactString('m ' + hex.slice(0, 16).toUpperCase() + hex.slice(16) + ' m'), 'm [REDACTED] m');
        const odd = 'FIXTURE.' + crypto.randomBytes(4).toString('hex') + '+/=';
        assert.strictEqual(redact.addSecret(odd), true);
        assert.strictEqual(redact.redactString('[' + odd + ']'), '[[REDACTED]]');
        assert.strictEqual(redact.redactString('FIXTUREx' + odd.slice(8)), 'FIXTUREx' + odd.slice(8), 'a dot is not a wildcard');
        assert.strictEqual(redact.addSecret(hex.toUpperCase()), true, 'the same key in another case is not added twice');
    });
});
