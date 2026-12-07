// SPDX-License-Identifier: MIT
'use strict';
// packages/core: settings (contract v1 list model, write-only secrets, schema-1 migration,
// ADR-0020 rules), library and the service over core.sock (aliases, read-only, fail-closed peer).
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createCore } = require('../core_service');
const { Settings, migrateV1 } = require('../settings');
const { SETTINGS, CONSENT_VERSION } = require('../settings_schema');
const { itemKey } = require('../core_api');
const { connectIpc } = require('../../ipc/ipc_client');
const { createLogger, createMemorySink } = require('../../log/log');

const FAKE_TMDB_KEY = 'FIXTURE0fake0tmdb0key0000000000000';
const FAKE_PASSWORD = 'FIXTURE-fake-torrserver-password';
const FAKE_PARSER_KEY = 'FIXTUREfakeParserKey123';
const noNetwork = { request: () => Promise.reject(Object.assign(new Error('no network in this test'), { code: 'ENET' })) };

describe('core: settings (unit)', () => {
    let dir;
    beforeEach(() => { dir = tmp.mkdtemp('cd-settings-'); });
    afterEach(() => tmp.rmrf(dir));

    it('defaults are empty: no hosts, no keys, nothing enabled, mode pause', () => {
        const s = new Settings({ dir: dir });
        const v = s.load();
        assert.deepStrictEqual(v['tmdb.key'], { set: false });
        assert.deepStrictEqual(v.parsers, []);
        assert.deepStrictEqual(v.torrservers, []);
        assert.ok(!('tmdb.apiBase' in v) && !('tmdb.imageBase' in v));
        assert.strictEqual(v['tmdb.dns'], 'auto');
        assert.strictEqual(v['playback.drivingMode'], 'pause');
        assert.strictEqual(v['playback.vimArmed'], false);
        assert.ok(!('playback.vimConsent' in v));
        assert.ok(!fs.existsSync(path.join(dir, 'config.json')), 'nothing written until the user sets something');
        assert.ok(Object.keys(SETTINGS).length > 15);
    });

    it('ADR-0020 reinstall: consent + arming given under another app uid are dropped on load (mode 3 -> pause)', () => {
        const s = new Settings({ dir: dir, clock: () => 42, appUid: 3001 });
        s.load();
        s.set({ 'playback.vimConsent': { version: CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers' });
        s.set({ 'playback.vimArmed': true });
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).consentUid, 3001);
        s.set({ 'ui.language': 'en' });                     // another key keeps the recorded uid
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).consentUid, 3001);
        // restart, same install: kept
        const same = new Settings({ dir: dir, appUid: 3001 });
        const v1 = same.load();
        assert.strictEqual(v1['playback.drivingMode'], 'videoForPassengers');
        assert.strictEqual(v1['playback.vimArmed'], true);
        assert.strictEqual(v1['playback.vimConsent'].version, CONSENT_VERSION);
        // reinstall: the app got a new uid
        const re = new Settings({ dir: dir, appUid: 3002 });
        const v2 = re.load();
        assert.strictEqual(v2['playback.drivingMode'], 'pause');
        assert.strictEqual(v2['playback.vimArmed'], false);
        assert.ok(!('playback.vimConsent' in v2));
        assert.strictEqual(v2['ui.language'], 'en', 'other settings survive');
        const doc = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
        assert.ok(!doc.values['playback.vimConsent'] && !('consentUid' in doc), 'dropped on disk too');
        // a consent with no recorded uid (desk build, or written before this rule) counts as foreign
        const desk = new Settings({ dir: dir });
        desk.load();
        desk.set({ 'playback.vimConsent': { version: CONSENT_VERSION } });
        assert.ok(!('consentUid' in JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))));
        assert.ok(!('playback.vimConsent' in new Settings({ dir: dir, appUid: 3002 }).load()));
    });

    it('ADR-0020 import: the consent and the arming are revoked; an imported mode 3 becomes pause', () => {
        const s = new Settings({ dir: dir, clock: () => 42 });
        s.load();
        s.set({ 'playback.vimConsent': { version: CONSENT_VERSION }, 'playback.drivingMode': 'audioOnly' });
        const doc = s.exportDoc();
        const raw = JSON.parse(JSON.stringify(doc));
        raw.settings['playback.drivingMode'] = 'videoForPassengers';
        const r = s.importDoc(raw);
        assert.strictEqual(s.value('playback.drivingMode'), 'pause');
        assert.strictEqual(s.value('playback.vimConsent'), null);
        assert.strictEqual(s.value('playback.vimArmed'), false);
        assert.ok(r.skipped.some(x => x.key === 'playback.drivingMode' && x.reason === 'consent'));
        assert.ok(r.applied.indexOf('playback.drivingMode') < 0);
        // a plain import (no mode 3) also asks for the acceptance again
        s.set({ 'playback.vimConsent': { version: CONSENT_VERSION } });
        s.importDoc(doc);
        assert.strictEqual(s.value('playback.vimConsent'), null);
        assert.strictEqual(s.value('playback.drivingMode'), 'audioOnly');
    });

    it('a corrupt config is kept aside and defaults are used; the error clears after a good write', () => {
        fs.writeFileSync(path.join(dir, 'config.json'), '{"schema":2,"values":');
        const s = new Settings({ dir: dir, clock: () => 42 });
        s.load();
        assert.strictEqual(s.status.error, 'corrupt');
        assert.ok(fs.readdirSync(dir).some(n => /^config\.json\.corrupt-42-[0-9a-f]{8}$/.test(n)));
        assert.strictEqual(s.value('ui.language'), 'ru');
        s.set({ 'ui.language': 'en' });
        assert.strictEqual(s.status.error, null);
    });

    it('a config that exists but cannot be read is not moved aside, and writes are refused', function () {
        if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) this.skip('needs a non-root POSIX user');
        const file = path.join(dir, 'config.json');
        fs.writeFileSync(file, JSON.stringify({ schema: 2, values: { 'ui.language': 'en' } }), { mode: 0o600 });
        fs.chmodSync(file, 0o000);
        try {
            const s = new Settings({ dir: dir, clock: () => 42 });
            s.load();
            assert.strictEqual(s.status.error, 'unreadable');
            assert.strictEqual(s.status.readOnly, true);
            assert.ok(!fs.readdirSync(dir).some(n => /corrupt-/.test(n)));
            assert.throws(() => s.set({ 'ui.language': 'ru' }), e => e.ipcCode === 'read_only');
        } finally { fs.chmodSync(file, 0o600); }
        assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).values['ui.language'], 'en');
    });

    it('a config from a newer version is kept, known keys are served read-only, set() refuses (sec-store-core-1)', () => {
        const file = path.join(dir, 'config.json');
        const doc = { schema: 3, values: { 'ui.language': 'en', 'tmdb.key': FAKE_TMDB_KEY, 'some.future': { x: 1 },
            torrservers: [{ entryId: 'ts1', name: 'TS', url: 'http://192.0.2.7:8090', primary: true, password: FAKE_PASSWORD }] } };
        fs.writeFileSync(file, JSON.stringify(doc), { mode: 0o600 });
        const s = new Settings({ dir: dir, clock: () => 42 });
        const v = s.load();
        assert.strictEqual(s.status.error, 'newer_schema');
        assert.strictEqual(s.status.readOnly, true);
        assert.strictEqual(v['ui.language'], 'en');
        assert.deepStrictEqual(v['tmdb.key'], { set: true });
        assert.strictEqual(s.primaryTorrServer().password, FAKE_PASSWORD);
        assert.throws(() => s.set({ 'ui.language': 'ru' }), e => e.ipcCode === 'read_only' && /newer version/.test(e.message));
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), doc, 'the newer file is untouched');
        assert.ok(!fs.readdirSync(dir).some(n => /corrupt-/.test(n)), 'not moved aside');
        // a non-integer schema is still corrupt
        fs.writeFileSync(file, JSON.stringify({ schema: '3', values: {} }));
        const s2 = new Settings({ dir: dir });
        s2.load();
        assert.strictEqual(s2.status.error, 'corrupt');
    });

    it('a newer config never serves an armed driving mode: fail closed (ADR-0020, QA defect 1)', () => {
        const file = path.join(dir, 'config.json');
        const consentVersion = require('../../core_api/core_api_settings').CONSENT_VERSION;
        const doc = { schema: 3, values: { 'ui.language': 'en', 'playback.drivingMode': 'videoForPassengers',
            'playback.vimConsent': { version: consentVersion, acceptedAt: 1 }, 'playback.vimArmed': true } };
        fs.writeFileSync(file, JSON.stringify(doc), { mode: 0o600 });
        const s = new Settings({ dir: dir, clock: () => 42 });
        const v = s.load();
        assert.strictEqual(s.status.error, 'newer_schema');
        assert.strictEqual(v['ui.language'], 'en');
        assert.strictEqual(s.value('playback.drivingMode'), 'pause');
        assert.strictEqual(s.value('playback.vimArmed'), false);
        assert.strictEqual(s.value('playback.vimConsent'), null);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), doc, 'the newer file is untouched');
    });

    it('aside copies are 0600 and removed when a secret is changed or cleared (sec-store-core-2)', () => {
        const file = path.join(dir, 'config.json');
        for (let i = 0; i < 3; i++) {
            fs.writeFileSync(file, '{"schema":2,"values":{"tmdb.key":"' + FAKE_TMDB_KEY + '"', { mode: 0o644 });
            if (process.platform !== 'win32') fs.chmodSync(file, 0o644);
            new Settings({ dir: dir, clock: () => 42 }).load();       // same clock: names must not collide
        }
        const aside = () => fs.readdirSync(dir).filter(n => /corrupt-/.test(n));
        assert.strictEqual(aside().length, 2);
        if (process.platform !== 'win32') aside().forEach(n => assert.strictEqual(fs.statSync(path.join(dir, n)).mode & 0o777, 0o600));
        const s = new Settings({ dir: dir });
        s.load();
        s.set({ 'ui.language': 'en' });
        assert.strictEqual(aside().length, 2, 'a non-secret change keeps them');
        s.set({ 'tmdb.key': FAKE_TMDB_KEY });
        assert.strictEqual(aside().length, 0, 'a secret change removes the old copies');
    });

    it('schema 1 (flat ADR-0012 keys) migrates into lists; secrets kept; written back once', () => {
        const old = { 'ui.language': 'en', 'tmdb.key': FAKE_TMDB_KEY, 'jackett.enabled': true, 'jackett.url': 'http://192.0.2.5:9117', 'jackett.key': FAKE_PARSER_KEY,
            'prowlarr.url': 'http://192.0.2.6:9696', 'torrserver.url': 'http://192.0.2.7:8090', 'torrserver.login': 'u', 'torrserver.password': FAKE_PASSWORD, 'playback.resume': false };
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ schema: 1, values: old }), { mode: 0o600 });
        const sink = createMemorySink();
        const s = new Settings({ dir: dir, log: createLogger({ name: 't', level: 'TRACE', sink: sink }) });
        const v = s.load();
        assert.strictEqual(s.status.migratedFrom, 1);
        assert.strictEqual(v['ui.language'], 'en');
        assert.strictEqual(v['player.resume'], false);
        assert.deepStrictEqual(v.parsers.map(p => [p.entryId, p.type, p.enabled, p.apiKeySet]), [['jackett', 'jackett', true, true], ['prowlarr', 'prowlarr', false, false]]);
        assert.deepStrictEqual(v.torrservers, [{ entryId: 'ts1', name: 'TorrServer', url: 'http://192.0.2.7:8090', user: 'u', passwordSet: true, primary: true }]);
        assert.strictEqual(s.parsers()[0].apiKey, FAKE_PARSER_KEY);
        assert.strictEqual(s.primaryTorrServer().password, FAKE_PASSWORD);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).schema, 2);
        assert.ok(sink.text().indexOf(FAKE_PASSWORD) < 0 && sink.text().indexOf(FAKE_PARSER_KEY) < 0);
        assert.deepStrictEqual(migrateV1({}), {});
    });

    it('URLs refuse a query, fragment or userinfo (keys go into the secret fields)', () => {
        const s = new Settings({ dir: dir });
        s.load();
        const p = url => ({ parsers: [{ entryId: 'p1', type: 'jackett', url: url, enabled: true, priority: 0 }] });
        assert.throws(() => s.set(p('http://192.0.2.5:9117/api?apikey=FIXTURE_SECRET_123')), e => e.ipcCode === 'bad_args' && /key field/.test(e.ipcDetail));
        assert.throws(() => s.set(p('http://192.0.2.5:9117/#frag')), e => e.ipcCode === 'bad_args');
        assert.throws(() => s.set(p('http://user:pw@192.0.2.5/')), e => e.ipcCode === 'bad_args');
        assert.throws(() => s.set({ 'tmdb.apiBase': 'http://insecure.invalid/3' }), e => e.ipcCode === 'bad_args');
        assert.throws(() => s.set({ 'tmdb.apiBase': 'https://secure.invalid/3' }), e => e.ipcCode === 'bad_args' && /unknown setting/.test(e.ipcDetail));
        assert.ok(JSON.stringify(s.publicView()).indexOf('FIXTURE_SECRET_123') < 0);
        s.set(p('http://192.0.2.5:9117/'));
        assert.strictEqual(s.parsers()[0].url, 'http://192.0.2.5:9117/');
    });

    it('list rules: unique entryId, exactly one primary TorrServer; secrets kept or cleared per entry', () => {
        const s = new Settings({ dir: dir });
        s.load();
        const t = (extra) => Object.assign({ entryId: 'a', url: 'http://192.0.2.10:8090', primary: true }, extra || {});
        assert.throws(() => s.set({ torrservers: [t(), t({ entryId: 'b' })] }), e => e.ipcCode === 'bad_args' && /primary/.test(e.ipcDetail));
        assert.throws(() => s.set({ torrservers: [t(), t({ primary: false })] }), e => e.ipcCode === 'bad_args' && /duplicate/.test(e.ipcDetail));
        // a login with ':' cannot be sent as HTTP Basic (the player refuses it); https addresses are fine
        assert.throws(() => s.set({ torrservers: [t({ user: 'fixture:user' })] }), e => e.ipcCode === 'bad_args' && e.ipcDetail === 'torrservers[0].user: login must not contain a colon');
        s.set({ torrservers: [t({ url: 'https://192.0.2.7:8091', user: 'fixture-user' })] });
        s.set({ torrservers: [] });
        let r = s.set({ torrservers: [t({ password: FAKE_PASSWORD })] });
        assert.deepStrictEqual(r.changed, ['torrservers']);
        r = s.set({ torrservers: [t({ name: 'renamed', passwordSet: true })] });
        assert.strictEqual(s.primaryTorrServer().password, FAKE_PASSWORD, 'omitted secret kept');
        r = s.set({ torrservers: [t({ password: '' })] });
        assert.strictEqual(r.values.torrservers[0].passwordSet, false);
        assert.strictEqual(s.primaryTorrServer().password, undefined);
    });

    it('a stored secret is kept only while the entry keeps its origin (no credential forwarding to a new host)', () => {
        const s = new Settings({ dir: dir });
        s.load();
        const t = (extra) => Object.assign({ entryId: 'a', url: 'http://192.0.2.10:8090', primary: true }, extra || {});
        s.set({ torrservers: [t({ user: 'u', password: FAKE_PASSWORD })] });
        s.set({ torrservers: [t({ url: 'http://192.0.2.10:8090/', user: 'u' })] });
        assert.strictEqual(s.primaryTorrServer().password, FAKE_PASSWORD, 'same origin (path differs): kept');
        s.set({ torrservers: [t({ url: 'HTTP://192.0.2.10:8090', user: 'u' })] });
        assert.strictEqual(s.primaryTorrServer().password, FAKE_PASSWORD, 'scheme/host case ignored');
        const r = s.set({ torrservers: [t({ url: 'http://192.0.2.99:8090', user: 'u', passwordSet: true })] });
        assert.strictEqual(s.primaryTorrServer().password, undefined, 'other host: dropped');
        assert.strictEqual(r.values.torrservers[0].passwordSet, false);
        s.set({ torrservers: [t({ url: 'http://192.0.2.99:8090', password: FAKE_PASSWORD })] });
        s.set({ torrservers: [t({ url: 'http://192.0.2.99:8091' })] });
        assert.strictEqual(s.primaryTorrServer().password, undefined, 'other port: dropped');
        s.set({ torrservers: [t({ url: 'http://192.0.2.99:8091', password: FAKE_PASSWORD })] });
        s.set({ torrservers: [t({ url: 'https://192.0.2.99:8091' })] });
        assert.strictEqual(s.primaryTorrServer().password, undefined, 'other scheme: dropped');
        s.set({ parsers: [{ entryId: 'p', type: 'jackett', url: 'http://192.0.2.20:9117', apiKey: 'FIXTURE-fake-key', enabled: true, priority: 1 }] });
        s.set({ parsers: [{ entryId: 'p', type: 'jackett', url: 'http://192.0.2.21:9117', enabled: true, priority: 1 }] });
        assert.strictEqual(s.publicView().parsers[0].apiKeySet, false, 'parser key not forwarded to a new host');
        s.set({ torrservers: [t({ url: 'http://192.0.2.99:8091', password: FAKE_PASSWORD })] });
        s.set({ torrservers: [t({ url: 'http://192.0.2.99:8091', password: 'FIXTURE-fake-new' })] });
        assert.strictEqual(s.primaryTorrServer().password, 'FIXTURE-fake-new', 'a new secret with the new URL is taken');
    });

    it('driving mode (ADR-0020): mode 3 needs consent; arming needs mode 3; off always works; stored repaired', () => {
        const s = new Settings({ dir: dir, clock: () => 1700000000000 });
        s.load();
        assert.throws(() => s.set({ 'playback.drivingMode': 'videoForPassengers' }), e => e.ipcCode === 'bad_state');
        assert.throws(() => s.set({ 'playback.vimArmed': true }), e => e.ipcCode === 'bad_state');
        const on = s.set({ 'playback.vimConsent': { version: CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers', 'playback.vimArmed': true });
        assert.deepStrictEqual(on.values['playback.vimConsent'], { version: CONSENT_VERSION, acceptedAt: 1700000000000 });
        const rev = s.set({ 'playback.vimConsent': { version: 0 } });
        assert.strictEqual(rev.values['playback.drivingMode'], 'pause');
        assert.strictEqual(rev.values['playback.vimArmed'], false);
        // a hand-edited file that arms without consent is repaired at load
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ schema: 2, values: { 'playback.drivingMode': 'videoForPassengers', 'playback.vimArmed': true } }));
        const s2 = new Settings({ dir: dir });
        const v = s2.load();
        assert.strictEqual(v['playback.drivingMode'], 'pause');
        assert.strictEqual(v['playback.vimArmed'], false);
    });

    it('a driving-mode off that cannot be written is refused but off in memory at once; other changes are not applied', () => {
        const on = { 'playback.vimConsent': { version: CONSENT_VERSION }, 'playback.drivingMode': 'videoForPassengers', 'playback.vimArmed': true };
        const s = new Settings({ dir: dir, appUid: 12203 });
        s.load();
        const write = s._write, failing = patch => {
            s._write = () => { throw Object.assign(new Error('FIXTURE disk'), { code: 'ENOSPC' }); };
            assert.throws(() => s.set(patch), e => e.code === 'ENOSPC');
            s._write = write;
            return [s.value('playback.drivingMode'), !!s.value('playback.vimConsent'), s.value('playback.vimArmed')];
        };
        assert.deepStrictEqual(failing(on), ['pause', false, false], 'on is never applied unwritten');
        s.set(on);
        assert.deepStrictEqual(failing({ 'ui.language': 'en' }), ['videoForPassengers', true, true]);
        assert.deepStrictEqual(failing({ 'playback.drivingMode': 'pause', 'ui.language': 'en' }), ['pause', true, false]);
        assert.strictEqual(s.value('ui.language'), 'ru');
        s.set(on);
        assert.deepStrictEqual(failing({ 'playback.vimArmed': false }), ['videoForPassengers', true, false]);
        s.set(on);
        assert.deepStrictEqual(failing({ 'playback.vimConsent': { version: 0 } }), ['pause', false, false]);
        // the next change that can be written stores the off too
        s.set({ 'ui.language': 'en' });
        const s2 = new Settings({ dir: dir, appUid: 12203 });
        s2.load();
        assert.strictEqual(s2.value('playback.drivingMode'), 'pause');
        assert.strictEqual(s2.value('playback.vimConsent'), null);
    });

    it('export/import never carries secrets, consent or arming', () => {
        const s = new Settings({ dir: dir });
        s.load();
        s.set({ 'tmdb.key': FAKE_TMDB_KEY, 'ui.language': 'en', 'playback.vimConsent': { version: CONSENT_VERSION },
            parsers: [{ entryId: 'p1', type: 'jacred', url: 'http://192.0.2.5/', apiKey: FAKE_PARSER_KEY, enabled: true, priority: 3 }] });
        const doc = s.exportDoc();
        const text = JSON.stringify(doc);
        assert.ok(text.indexOf(FAKE_TMDB_KEY) < 0 && text.indexOf(FAKE_PARSER_KEY) < 0 && text.indexOf('vimConsent') < 0);
        assert.strictEqual(doc.settings.parsers[0].url, 'http://192.0.2.5/');
        doc.settings['ui.language'] = 'ru';
        doc.settings['tmdb.key'] = 'FIXTURE-injected';
        const r = s.importDoc(doc);
        assert.ok(r.skipped.some(x => x.key === 'tmdb.key' && x.reason === 'secret'));
        assert.strictEqual(s.value('ui.language'), 'ru');
        assert.strictEqual(s.tmdbKey(), FAKE_TMDB_KEY);
        assert.strictEqual(s.parsers()[0].apiKey, FAKE_PARSER_KEY, 'list secret kept on import');
    });

    it('item keys', () => {
        assert.strictEqual(itemKey({ tmdbType: 'movie', tmdbId: 603 }), 'movie:603');
        assert.strictEqual(itemKey({ tmdbType: 'tv', tmdbId: 1399, season: 1, episode: 2 }), 'tv:1399:s1e2');
    });
});

describe('core: torrent ownership records (ADR-0016, QA defect 8)', () => {
    let dir;
    beforeEach(() => { dir = tmp.mkdtemp('cd-own-'); });
    afterEach(() => tmp.rmrf(dir));

    it('foreign records are capped and never push our own records out of the budget', () => {
        const { Collection } = require('../../storage/collection');
        const { createOwnership } = require('../core_playback');
        const coll = new Collection({ dir: dir, name: 'torrents', schema: 1, budget: 20, validate: v => !!v && typeof v === 'object' });
        coll.open();
        const own = createOwnership(coll, { warn: () => {} }, { foreignMax: 5 });
        const h = i => ('0000000000' + i).slice(-10).repeat(4);
        for (let i = 0; i < 10; i++) own.add(h(i));
        for (let i = 100; i < 140; i++) own.addForeign(h(i));
        assert.strictEqual(own.list().length, 10, 'all of ours kept');
        for (let i = 0; i < 10; i++) assert.ok(own.has(h(i)));
        const foreign = coll.list().filter(r => r.v.by === 'foreign').map(r => r.k).sort();
        assert.deepStrictEqual(foreign, [135, 136, 137, 138, 139].map(h), 'newest foreign kept');
        // a foreign record never turns into ours, and ours never into foreign
        own.addForeign(h(1));
        assert.ok(own.has(h(1)) && !own.isForeign(h(1)));
        own.add(h(139));
        assert.ok(own.has(h(139)));
        coll.close();
    });
});

describe('core: service over core.sock', () => {
    let dir, sock, core, sink, client;
    async function boot(extra) {
        sink = createMemorySink();
        core = createCore(Object.assign({
            stateDir: path.join(dir, 'state'), socketPath: sock, allowAnyPeer: true, version: '0.1.0-test', http: noNetwork,
            log: createLogger({ name: 'core', level: 'TRACE', sink: sink })
        }, extra || {}));
        await core.start();
        client = await connectIpc({ path: sock, app: 'test' });
    }
    async function shutdown() { if (client) client.close(); client = null; if (core) await core.stop(); core = null; }
    const codeOf = p => p.then(() => 'resolved', e => e.code);
    beforeEach(() => { dir = tmp.mkdtemp('cd-core-'); sock = path.join(dir, 'core.sock'); });
    afterEach(async () => { await shutdown(); tmp.rmrf(dir); });

    it('secrets are write-only: stored 0600, redacted on read, never in logs or replies', async () => {
        await boot();
        const r = await client.request('settings.set', { values: { 'tmdb.key': FAKE_TMDB_KEY, torrservers: [{ entryId: 'ts1', url: 'http://192.0.2.10:8090', password: FAKE_PASSWORD, primary: true }], 'ui.language': 'en' } });
        assert.deepStrictEqual(r.values['tmdb.key'], { set: true });
        assert.strictEqual(r.values.torrservers[0].passwordSet, true);
        const g = await client.request('settings.get', {});
        const text = JSON.stringify(g);
        assert.ok(text.indexOf(FAKE_TMDB_KEY) < 0 && text.indexOf(FAKE_PASSWORD) < 0);
        assert.strictEqual(core.settings.tmdbKey(), FAKE_TMDB_KEY);
        const cfg = path.join(dir, 'state', 'config.json');
        assert.ok(fs.readFileSync(cfg, 'utf8').indexOf(FAKE_TMDB_KEY) > 0);
        if (process.platform !== 'win32') {
            assert.strictEqual(fs.statSync(cfg).mode & 0o777, 0o600);
            assert.strictEqual(fs.statSync(path.join(dir, 'state')).mode & 0o777, 0o700);
        }
        await client.request('settings.set', { values: { 'tmdb.key': '' } });
        assert.deepStrictEqual((await client.request('settings.get', {})).values['tmdb.key'], { set: false });
        const logs = sink.text();
        assert.ok(logs.indexOf(FAKE_TMDB_KEY) < 0 && logs.indexOf(FAKE_PASSWORD) < 0, 'no secret in logs');
        assert.ok(logs.indexOf('settings changed') > 0);
    });

    it('settings.set is all-or-nothing and strict', async () => {
        await boot();
        assert.strictEqual(await codeOf(client.request('settings.set', { values: { 'ui.language': 'en', torrservers: [{ entryId: 'a', url: 'ftp://x/', primary: true }] } })), 'bad_args');
        assert.strictEqual(await codeOf(client.request('settings.set', { values: { 'ui.language': 'en', 'no.such': 1 } })), 'bad_args');
        assert.strictEqual(await codeOf(client.request('settings.set', { values: { 'parser.timeoutS': 45 } })), 'bad_args');
        assert.strictEqual((await client.request('settings.get', {})).values['ui.language'], 'ru');
        assert.ok(!fs.existsSync(path.join(dir, 'state', 'config.json')));
    });

    it('bookmarks: add, list (newest first), remove; persisted across restarts; library.changed', async () => {
        await boot();
        const changed = [];
        client.on('event', (n, m) => { if (n === 'library.changed') changed.push(m.what + ':' + m.key); });
        await client.request('library.bookmark.add', { item: { tmdbType: 'movie', tmdbId: 1 }, title: 'Fixture One', year: 1999, posterPath: '/fixture1.jpg' });
        await client.request('library.bookmark.add', { item: { tmdbType: 'tv', tmdbId: 2 }, title: 'Fixture Two' });
        let l = await client.request('library.bookmark.list', {});
        assert.strictEqual(l.total, 2);
        assert.deepStrictEqual(l.items.map(i => i.key), ['tv:2', 'movie:1']);
        assert.strictEqual(l.items[1].posterPath, '/fixture1.jpg');
        assert.strictEqual(await codeOf(client.request('library.bookmark.add', { item: { tmdbType: 'person', tmdbId: 3 }, title: 'x' })), 'bad_args');
        assert.strictEqual(await codeOf(client.request('library.bookmark.add', { item: { tmdbType: 'movie', tmdbId: 3, extra: 1 }, title: 'x' })), 'bad_args');
        assert.strictEqual(await codeOf(client.request('library.bookmark.add', { item: { tmdbType: 'movie', tmdbId: 3 }, title: 'x', posterPath: 'http://h/p.jpg' })), 'bad_args');
        assert.deepStrictEqual(await client.request('library.bookmark.remove', { item: { tmdbType: 'tv', tmdbId: 2 } }), { removed: true });
        assert.deepStrictEqual(changed, ['bookmarks:movie:1', 'bookmarks:tv:2', 'bookmarks:tv:2']);
        const row = await client.request('catalog.row', { rowId: 'bookmarks' });
        assert.deepStrictEqual(row.items.map(i => i.title), ['Fixture One'], 'library rows work without TMDB');
        await shutdown();
        await boot();
        l = await client.request('library.bookmark.list', { limit: 10 });
        assert.deepStrictEqual(l.items.map(i => i.title), ['Fixture One']);
    });

    it('progress: save/get per episode, persisted; old names progress.* stay aliases', async () => {
        await boot();
        const ep = { tmdbType: 'tv', tmdbId: 7, season: 1, episode: 3 };
        assert.deepStrictEqual(await client.request('progress.get', { item: ep }), { found: false, key: 'tv:7:s1e3' });
        await client.request('progress.save', { item: ep, posMs: 61000, durationMs: 2400000 });
        await client.request('library.progress.save', { item: ep, posMs: 62000, durationMs: 2400000 });
        assert.strictEqual(await codeOf(client.request('library.progress.save', { item: ep, posMs: -1, durationMs: 1 })), 'bad_args');
        assert.strictEqual(await codeOf(client.request('library.progress.save', { item: { tmdbType: 'movie', tmdbId: 5, episode: 1 }, posMs: 1, durationMs: 1 })), 'bad_args');
        await shutdown();
        await boot();
        const g = await client.request('library.progress.get', { item: ep });
        assert.strictEqual(g.found, true);
        assert.strictEqual(g.posMs, 62000);
        assert.strictEqual(typeof g.updatedAt, 'number');
        const h = await client.request('library.history.list', {});
        assert.strictEqual(h.items[0].key, 'tv:7');
        assert.deepStrictEqual(await client.request('library.history.remove', { item: { tmdbType: 'tv', tmdbId: 7 } }), { removed: true });
        assert.strictEqual((await client.request('library.progress.get', { item: ep })).found, true, 'progress stays');
    });

    it('diag.status / health alias: version, storage, settings, net; cache.clear', async () => {
        await boot();
        const h = await client.request('health', {});
        assert.strictEqual(h.ok, true);
        assert.strictEqual(h.version, '0.1.0-test');
        assert.strictEqual(h.proto, 1);
        assert.strictEqual(h.api, '1.3.0');
        assert.strictEqual(h.platform, 'emu');
        assert.strictEqual(h.net.tmdb, 'unknown');
        assert.strictEqual(h.net.cached, false);
        assert.strictEqual(typeof h.net.lease, 'boolean');
        assert.ok(h.net.dnsSource === 'lease' || h.net.dnsSource === 'system');
        assert.ok(!isNaN(Date.parse(h.net.clock)));
        assert.strictEqual(h.net.clockBehind, false);
        assert.deepStrictEqual(h.net.errors, {});
        assert.strictEqual(h.runtime.node, process.version);
        assert.ok(client.hello.caps.indexOf('api/1.1') >= 0);
        assert.ok(client.hello.caps.indexOf('api/1.2') >= 0 && client.hello.caps.indexOf('report') >= 0);
        assert.ok(client.hello.caps.indexOf('api/1.3') >= 0);
        assert.strictEqual(h.reportRelay, 'none');
        assert.strictEqual(h.reportsPending, 0);
        assert.strictEqual(h.player.ctl, 'down');
        assert.ok(client.hello.caps.indexOf('catalog') >= 0);
        assert.deepStrictEqual(await client.request('cache.clear', { what: 'all' }), { freedBytes: 0 });
    });

    it('net.state is sent once after hello', async () => {
        await boot();
        const c2 = await connectIpc({ path: sock, app: 'test' });
        const ev = await new Promise(r => c2.on('event', (n, m) => { if (n === 'net.state') r(m); }));
        assert.strictEqual(ev.state, 'unknown');
        c2.close();
    });

    it('TMDB unreachable and nothing cached -> unreachable "tmdb"; net.state offline', async () => {
        await boot();
        await client.request('settings.set', { values: { 'tmdb.key': FAKE_TMDB_KEY } });
        const e = await client.request('catalog.row', { rowId: 'popular_movie' }).then(() => null, x => x);
        assert.strictEqual(e.code, 'unreachable');
        assert.strictEqual(e.detail, 'tmdb');
        assert.strictEqual((await client.request('diag.status', {})).net.tmdb, 'offline');
    });

    it('without a peer check every client is refused (fail closed)', async () => {
        sink = createMemorySink();
        core = createCore({ stateDir: path.join(dir, 'state'), socketPath: sock, http: noNetwork, log: createLogger({ sink: sink }) });
        await core.start();
        let e = null;
        try { await connectIpc({ path: sock, timeoutMs: 2000 }); } catch (x) { e = x; }
        assert.strictEqual(e.code, 'ECLOSED');
    });
});
