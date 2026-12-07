// SPDX-License-Identifier: MIT
'use strict';
// Error reports (ADR-0028): log ring, relay URL loader, redaction (no key / password / login /
// URL credential / magnet / info-hash / server address leaks, proven with FIXTURE secrets), preview
// and send over core.sock (exactly the previewed bytes), offline queue and retry. No network: the
// relay is a stub transport.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { createCore } = require('../core_service');
const { loadReportRelay, normalizeRelayUrl, FILE_NAME, ENV_NAME } = require('../report_relay');
const { scrubber, hostKind, addressSummary, composeReport, MAX_BODY_BYTES } = require('../report_compose');
const { createReports, MAX_QUEUE } = require('../core_reports');
const { createLogger, createLogRing, createMemorySink } = require('../../log/log');
const { connectCore } = require('../../core_api/core_client');
const api = require('../../core_api/schemas');

// FIXTURE secrets: every one must stay out of every report
const FAKE_TMDB_KEY = 'FIXTURE0fake0tmdb0key0report00000';
const FAKE_PARSER_KEY = 'FIXTUREfakeParserKey123';
const FAKE_TS_PASS = 'FIXTUREfakeTsPass99';
const FAKE_TS_USER = 'fixtureuser';
const FAKE_PASSKEY = 'FIXTUREpasskey777';
const FAKE_HASH = '0123456789abcdef0123456789abcdef01234567';
const PARSER_URL = 'http://jackett.fake-home.invalid:9117';
const TS_URL = 'http://192.168.77.5:8090';
const RELAY = 'https://relay.fake.invalid';
const LEAKS = [FAKE_TMDB_KEY, FAKE_PARSER_KEY, FAKE_TS_PASS, FAKE_TS_USER, FAKE_PASSKEY, FAKE_HASH, 'fake-home.invalid', '192.168.77.5', 'tracker.fake'];

const RELAY_VALIDATE = path.join(__dirname, '..', '..', '..', 'relay', 'report-worker', 'src', 'validate.js');
/**
 * The body must pass the relay's own schema check (relay/report-worker/src/validate.js, an ES module).
 * Runs in a child Node with ES modules (>= 14); skipped on Node 8 and when the relay is not in the tree.
 */
function checkWithRelay(body) {
    if (parseInt(process.versions.node, 10) < 14 || !fs.existsSync(RELAY_VALIDATE)) return;
    const dir = tmp.mkdtemp('cd-relaycheck-');
    try {
        const file = path.join(dir, 'body.json');
        fs.writeFileSync(file, body);
        const script = 'const m = await import(' + JSON.stringify(require('url').pathToFileURL(RELAY_VALIDATE).href) + ');' +
            'const fs = await import("fs"); const r = m.validateReport(JSON.parse(fs.readFileSync(process.argv[1], "utf8")));' +
            'process.stdout.write(JSON.stringify(r));';
        const r = require('child_process').spawnSync(process.execPath, ['--input-type=module', '-e', script, file], { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(JSON.parse(r.stdout), { ok: true }, 'relay schema: ' + r.stdout);
    } finally { tmp.rmrf(dir); }
}

function assertNoLeaks(text, label) {
    LEAKS.forEach(s => assert.strictEqual(text.toLowerCase().indexOf(s.toLowerCase()), -1, (label || '') + ': leaked ' + s));
}

/** raw lines as if a careless module had logged them (bypassing the logger's own redaction) */
function dirtyLines() {
    return [
        'GET ' + PARSER_URL + '/api/v2.0/indexers/all/results?apikey=' + FAKE_PARSER_KEY + '&Query=x',
        'torrserver http://' + FAKE_TS_USER + ':' + FAKE_TS_PASS + '@192.168.77.5:8090/stream/fname?link=' + FAKE_HASH,
        'source magnet:?xt=urn:btih:' + FAKE_HASH + '&tr=http://tracker.fake/announce?passkey=' + FAKE_PASSKEY,
        'hash ' + FAKE_HASH.toUpperCase() + ' and key ' + FAKE_PARSER_KEY + ' and pass ' + FAKE_TS_PASS,
        'tmdb key in path https://api.themoviedb.org/3/movie/603?api_key=' + FAKE_TMDB_KEY,
        'free text ' + FAKE_TMDB_KEY + ' login ' + FAKE_TS_USER,
        'connect ECONNREFUSED 192.168.77.5:8090',
        'getaddrinfo ENOTFOUND jackett.fake-home.invalid',
        '{"apiKey":"' + FAKE_PARSER_KEY + '","password":"' + FAKE_TS_PASS + '"}',
        'encoded ' + encodeURIComponent('a/' + FAKE_PARSER_KEY),
        'ctl\u0007bell\u007fdel'
    ];
}

describe('report: log ring', () => {
    it('keeps the newest lines, cuts long ones, tees to the next sink', () => {
        const ring = createLogRing(3, 10);
        const seen = [];
        const sink = ring.tee(l => seen.push(l));
        ['a', 'b', 'c', 'd', 'x'.repeat(20)].forEach(sink);
        assert.deepStrictEqual(ring.lines(), ['c', 'd', 'xxxxxxxxxx…']);
        assert.deepStrictEqual(ring.lines(1), ['xxxxxxxxxx…']);
        assert.strictEqual(seen.length, 5);
        ring.clear();
        assert.strictEqual(ring.size(), 0);
    });
    it('a logger with a ring keeps the redacted lines', () => {
        const ring = createLogRing(10);
        const log = createLogger({ name: 'core', sink: ring.tee(null) });
        log.info('x', { password: FAKE_TS_PASS, url: PARSER_URL + '/p?apikey=' + FAKE_PARSER_KEY });
        assert.strictEqual(ring.size(), 1);
        assert.ok(ring.lines()[0].indexOf(FAKE_TS_PASS) < 0 && ring.lines()[0].indexOf(FAKE_PARSER_KEY) < 0);
    });
});

describe('report: relay URL loader (ADR-0028, like builtin_tmdb_key.js)', () => {
    let dir;
    beforeEach(() => { dir = tmp.mkdtemp('cd-relay-'); });
    afterEach(() => tmp.rmrf(dir));
    it('https only, no userinfo / query / fragment, trailing slash removed', () => {
        assert.strictEqual(normalizeRelayUrl(RELAY + '/'), RELAY);
        // origin only: '/report' is what Core appends, so a configured '/report' is removed; other paths are refused
        assert.strictEqual(normalizeRelayUrl(RELAY + '/report'), RELAY);
        assert.strictEqual(normalizeRelayUrl(RELAY + '/report/'), RELAY);
        assert.strictEqual(normalizeRelayUrl('https://relay.fake.invalid:8443'), 'https://relay.fake.invalid:8443');
        ['http://relay.fake.invalid', RELAY + '/base', RELAY + '/report/report', RELAY + '/x/report', 'https://u:p@relay.fake.invalid', RELAY + '/?a=1', RELAY + '#x', 'ftp://relay.fake.invalid', ' ', 'nope', RELAY + '/a b']
            .forEach(u => assert.strictEqual(normalizeRelayUrl(u), '', u));
    });
    it('file wins over the environment; missing file -> env; bad -> invalid', () => {
        const f = path.join(dir, FILE_NAME);
        const env = {};
        env[ENV_NAME] = 'https://env-relay.fake.invalid';
        assert.deepStrictEqual(loadReportRelay({ file: f, env: {} }), { url: '', origin: 'none', error: null });
        assert.deepStrictEqual(loadReportRelay({ file: f, env: env }), { url: 'https://env-relay.fake.invalid', origin: 'env', error: null });
        fs.writeFileSync(f, JSON.stringify({ schema: 1, url: RELAY }));
        assert.deepStrictEqual(loadReportRelay({ file: f, env: env }), { url: RELAY, origin: 'package', error: null });
        fs.writeFileSync(f, JSON.stringify({ schema: 1, url: 'http://relay.fake.invalid' }));
        assert.deepStrictEqual(loadReportRelay({ file: f, env: env }), { url: '', origin: 'none', error: 'invalid' });
        fs.writeFileSync(f, '{bad');
        assert.strictEqual(loadReportRelay({ file: f, env: {} }).error, 'invalid');
        fs.unlinkSync(f);
        const bad = {};
        bad[ENV_NAME] = 'http://insecure.fake.invalid';
        assert.deepStrictEqual(loadReportRelay({ file: f, env: bad }), { url: '', origin: 'none', error: 'invalid' });
        const io = { statSync: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } };
        assert.strictEqual(loadReportRelay({ file: f, env: {}, fs: io }).error, 'unreadable');
    });
});

describe('report: redaction', () => {
    it('host kinds and address summaries', () => {
        assert.strictEqual(hostKind('192.168.1.2'), 'lan');
        assert.strictEqual(hostKind('10.1.2.3'), 'lan');
        assert.strictEqual(hostKind('172.20.0.1'), 'lan');
        assert.strictEqual(hostKind('8.8.8.8'), 'ip');
        assert.strictEqual(hostKind('localhost'), 'lan');
        assert.strictEqual(hostKind('nas.local'), 'lan');
        assert.strictEqual(hostKind('[fd00::1]'), 'lan');
        assert.strictEqual(hostKind('2001:db8::1'), 'ip');
        assert.strictEqual(hostKind('jackett.fake.invalid'), 'name');
        assert.deepStrictEqual(addressSummary('http://u:p@192.168.1.2:8090/x?y=1'), { scheme: 'http', host: 'lan', port: 8090 });
        assert.deepStrictEqual(addressSummary('https://jackett.fake.invalid/'), { scheme: 'https', host: 'name', port: 443 });
        assert.strictEqual(addressSummary('not a url'), null);
    });
    it('scrubber: keys, passwords, logins, URL credentials, magnets, hashes, hosts and IPs never survive', () => {
        const scrub = scrubber([FAKE_TMDB_KEY, FAKE_PARSER_KEY, FAKE_TS_PASS, FAKE_TS_USER], ['jackett.fake-home.invalid', '192.168.77.5']);
        dirtyLines().forEach(l => {
            const out = scrub(l);
            assertNoLeaks(out, l);
            assert.ok(!/[\u0000-\u001f\u007f]/.test(out), 'no control characters');
        });
        assert.strictEqual(scrub('GET https://api.themoviedb.org/3/movie/603 200'), 'GET https://api.themoviedb.org/3/movie/603 200', 'TMDB hosts stay');
        assert.ok(/http:\/\/\[lan\]:8090\/…/.test(scrub('GET http://192.168.77.5:8090/echo')));
        assert.ok(/https:\/\/\[name\]\/…/.test(scrub('GET https://other.fake.invalid/x')));
        assert.ok(/\[ip\]/.test(scrub('to 8.8.4.4:53')));
        assert.strictEqual(scrub('version 0.1.2 api 1.2.0'), 'version 0.1.2 api 1.2.0');
    });
    it('crafted credentials: JSON-escaped (in a JSON log line), \\u-escaped, form-encoded, short logins', () => {
        const PW = 'Zq"9\\xY!pw FIXTURE', USER = 'ab', SPACED = 'my fixture user';
        // through the real logger + ring: the line holds the JSON-escaped form of PW
        const ring = createLogRing(50);
        const log = createLogger({ name: 'core', sink: ring.tee(() => {}) });
        log.warn('torrserver says', { note: 'rejected credentials ' + PW + ' for ' + USER });
        log.warn('form', { note: 'user=' + SPACED.replace(/ /g, '+') + '&x=' + encodeURIComponent(PW).toLowerCase() });
        const settings = {
            value: () => undefined, tmdbKey: () => '', parsers: () => [],
            torrservers: () => [{ url: TS_URL, user: USER, password: PW, primary: true }, { url: TS_URL, user: SPACED, password: '' }]
        };
        const r = composeReport({ reportId: 'fixture0001', kind: 'manual', version: '0.1.3', api: '1.2.0', proto: 1, now: 0, diag: {},
            settings: settings, logLines: ring.lines(), relay: 'configured' });
        const text = r.payload.logs.core.join('\n');
        assert.ok(text.indexOf('xY!pw') < 0 && text.indexOf('9\\\\xY') < 0, text);
        assert.ok(!/for ab\b/.test(text), text);
        assert.ok(text.indexOf('fixture+user') < 0 && text.indexOf('fixture user') < 0, text);
        const scrub = scrubber([PW, USER, SPACED], []);
        assert.ok(scrub('pw ' + PW.replace('!', '\\u0021')).indexOf('xY') < 0);
        assert.ok(scrub('q=' + encodeURIComponent(SPACED)).indexOf('fixture') < 0);
        assert.ok(scrub('q=' + encodeURIComponent(PW).replace('!', '%21')).indexOf('xY') < 0);
        // a short login is masked only as a whole word: ordinary words keep their letters
        assert.strictEqual(scrub('login ab, about tab'), 'login [REDACTED], about tab');
    });
    it('a short login that is part of common words: keys, codes and our own words stay, the credential goes', () => {
        // FIXTURE logins that are the start, or all, of words in every report; FIXTURE short password
        ['play', 'player', 'relay', 'set', 'core', 'ui', 'ok', 'done', '17', '206'].forEach(USER => {
            const PW = 'fk7Qz2', basic = Buffer.from(USER + ':' + PW).toString('base64');
            const settings = { value: k => ({ 'player.resume': true, 'x.mode': 'done' }[k]), tmdbKey: () => '', parsers: () => [],
                torrservers: () => [{ url: 'http://play:8090', user: USER, password: PW, primary: true }] };
            const compose = (core, ui) => composeReport({ reportId: 'fixture0001', kind: 'error', version: '0.1.4', api: '1.2.0', proto: 1, now: 0,
                error: { code: 'sources.playFailed', cause: 'ETIMEDOUT', screen: 'player', op: 'playback.prepare', title: 'The Player', message: 'player failed' },
                app: { version: '0.1.4', screen: 'player', park: 'parked', drivingMode: 'videoForPassengers' },
                diag: { ok: true, settings: { loaded: true, players: 1 }, net: { state: 'ok', clock: '2026-12-06T17:28:30.745Z' }, player: { ctl: 'connected', lastPrepare: { stage: 'done', code: 'ok', stages: [{ name: 'player', ms: 17 }] } } },
                settingSpecs: { 'player.resume': { type: 'bool' }, 'x.mode': { type: 'enum' } },
                settings: settings, logLines: core, uiLog: ui, relay: 'configured' });
            // ordinary lines come out byte for byte, and no key or code anywhere is touched
            const core = ['{"t":"2026-12-06T17:22:37.391Z","lvl":"INFO","name":"core.relay","msg":"stream proxy relay","method":"GET","status":206,"result":"ok","bytes":17}',
                '{"t":"2026-12-06T17:22:37.391Z","lvl":"INFO","name":"core.playback","msg":"playback prepare done, player set","code":"ok","stage":"done","player":1,"playMs":206,"preload":"done"}',
                '{"t":"2026-12-06T17:22:37.391Z","lvl":"INFO","name":"core.settings","msg":"settings changed","keys":["playback.drivingMode","player.resume"]}'];
            const ui = ['17:25:58 I player: connected (0.1.4)', '17:26:01 I media audio: playFile a-1.aac', '17:26:01 W core: timeout', '17:27:16 I ui: the HMI was touched outside our claims'];
            const r = compose(core, ui);
            assert.deepStrictEqual(r.payload.logs, { core: core, ui: ui }, USER);
            assert.strictEqual(r.body.indexOf('[REDACTED]'), -1, USER + ': ' + r.body);
            // leaks: user and password in every position where they can be the credential
            const leaks = ['http://' + USER + ':' + PW + '@nas.fake.invalid/x', 'Authorization: Basic ' + basic, 'raw ' + basic, 'login ' + USER, 'user=' + USER + '&p=1',
                'password ' + PW, 'tried ' + PW + ', refused', 'x%20' + PW + '%20y', 'a\n' + PW, '//' + USER + ':' + PW + '@h', 'pair<' + USER + ':' + PW + '>', JSON.stringify({ user: USER, p: PW })];
            const bad = compose(leaks.map(l => JSON.stringify({ t: 'x', lvl: 'WARN', name: 'core', msg: l, note: l, err: { message: l, stack: l } })).concat(leaks), leaks);
            const left = new RegExp(PW + '|' + basic.replace(/[+=/]/g, '\\$&') + '|(login |user=|//|user\\W+)' + USER + '\\b');
            bad.payload.logs.core.concat(bad.payload.logs.ui).forEach(l => assert.ok(!left.test(l), USER + ' leaked: ' + l));
            // a server's free text in an unknown field: the login as a whole word goes, the word it starts stays
            const note = JSON.parse(compose(['{"t":"x","msg":"m","note":"no account ' + USER + ' here, ' + USER + 'ground"}'], []).payload.logs.core[0]).note;
            assert.strictEqual(note, 'no account [REDACTED] here, ' + USER + 'ground');
            checkWithRelay(bad.body);
        });
    });
    it('long secrets are masked everywhere, also inside words and JSON keys; short ones with symbols too; numeric passwords', () => {
        const settings = { value: () => undefined, tmdbKey: () => '', parsers: () => [{ url: PARSER_URL, apiKey: FAKE_PARSER_KEY }], torrservers: () => [{ url: TS_URL, user: 'p#w!', password: '4815162' }] };
        const o = {};
        o['x' + FAKE_PARSER_KEY + 'y'] = 'z' + FAKE_PARSER_KEY;
        const r = composeReport({ reportId: 'fixture0001', kind: 'manual', version: '0', api: '1', proto: 1, now: 0, settings: settings, diag: { settings: o }, relay: 'none',
            uiLog: ['sound: state=' + FAKE_PARSER_KEY, 'ap#w!b'], logLines: [JSON.stringify(Object.assign({ code: FAKE_PARSER_KEY, msg: 'm' + FAKE_PARSER_KEY, n: 4815162, note: 'pin 4815162' }, o))] });
        [FAKE_PARSER_KEY, 'p#w!', '4815162'].forEach(x => assert.strictEqual(r.body.indexOf(x), -1, 'leaked ' + x));
    });
    it('error.detail and error.cause that are one word: a short password or a host goes, codes stay', () => {
        const settings = { value: () => '', parsers: () => [], torrservers: () => [{ url: 'http://fakenas:8090', user: 'fkuser', password: 'fkpw12' }] };
        const err = e => composeReport({ reportId: 'r', kind: 'error', version: '0', api: '1', proto: 1, now: 0, diag: {}, settings: settings, error: e }).payload.error;
        const a = err({ code: 'x', message: 'm', detail: 'fkpw12', cause: 'fkpw12' }), b = err({ code: 'x', message: 'down', detail: 'fakenas', cause: 'fakenas' });
        assert.ok(JSON.stringify([a, b]).indexOf('fkpw12') < 0 && JSON.stringify([a, b]).indexOf('fakenas') < 0, JSON.stringify([a, b]));
        const c = err({ code: 'network', message: 'm', detail: 'open_timeout', cause: 'ECONNREFUSED' });
        assert.deepStrictEqual([c.cause, c.message], ['ECONNREFUSED', 'm [open_timeout]']);
    });
    it('a one-label host name is masked as a host, not inside our own words and keys', () => {
        const scrub = scrubber([], ['torrserver', 'torrserver:8090', 'nas']);
        assert.strictEqual(scrub.strong('torrservers'), 'torrservers');
        assert.strictEqual(scrub.ui('12:00:00 W nasty torrserver error'), '12:00:00 W nasty torrserver error');
        assert.strictEqual(scrub('getaddrinfo ENOTFOUND nas'), 'getaddrinfo ENOTFOUND [lan]');
        assert.strictEqual(scrub.ui('getaddrinfo ENOTFOUND torrserver'), 'getaddrinfo ENOTFOUND [lan]');
        assert.ok(!/torrserver|nas/.test(scrub('GET http://torrserver:8090/echo then http://nas/x')));
    });
    it('the sound summary (last UI lines) survives any short login, the trimming and the relay schema', () => {
        const head = 'sound: state=playing opens=9 cold=2 rot=7 rotFail=0 stalls=0 recov=0 rebuf=1 holes=0 gapMs last/avg/max=180/190/410 ahead=240/210 clock ok=900 repeat=3 far=0 budget=0 file=1 time=0 state=2 back=120ms events=800 polls=40 route=connected lost=0';
        const sound = [];
        for (let k = 0; k < 2; k++) {
            sound.push(head);
            for (let i = 1; i <= 12; i++) sound.push('snd a-' + i + ' rot len=86000 lead=86000 size=2064K reply=OK first=180ms gap=210ms total=86016 last=83490/86016 mp=PLAY end=rotated');
        }
        const ui = [], core = [];
        for (let i = 0; i < 54; i++) ui.push('12:00:00 I filler ' + i + ' ' + 'ж'.repeat(300));
        for (let i = 0; i < 200; i++) core.push('{"t":"x","msg":"filler","note":"' + 'ж'.repeat(250) + '"}');
        ['rot', 'play', 'ok', '86000', 'state', 'sound', 'cold', 'lead'].forEach(USER => {
            const r = composeReport({ reportId: 'fixture0001', kind: 'manual', version: '0', api: '1', proto: 1, now: 0, diag: {}, relay: 'none', uiLog: ui.concat(sound), logLines: core,
                settings: { value: () => undefined, tmdbKey: () => '', parsers: () => [], torrservers: () => [{ url: TS_URL, user: USER, password: '' }] } });
            assert.strictEqual(r.truncated, true);
            assert.deepStrictEqual(r.payload.logs.ui.slice(-sound.length), sound, USER);
            checkWithRelay(r.body);
        });
        // a live log line that only starts like the summary is ordinary text
        assert.strictEqual(scrubber(['fk7Qz2'], []).ui('12:00:00 W sound: refused fk7Qz2'), '12:00:00 W sound: refused [REDACTED]');
    });
    it('IPv6 addresses (bare, bracketed, with port) and host names marked as hosts are reduced', () => {
        const scrub = scrubber([], ['jackett.fake-home.invalid']);
        // '2001:db8:1::77:8090' is itself a valid address (the port is ambiguous): the whole run goes
        assert.strictEqual(scrub('connect ECONNREFUSED 2001:db8:1::77:8090'), 'connect ECONNREFUSED [ip]');
        assert.strictEqual(scrub('connect ECONNREFUSED 2001:db8:1:2:3:4:77:8:8090'), 'connect ECONNREFUSED [ip]:8090');
        assert.strictEqual(scrub('connect ECONNREFUSED [2001:db8::5]:9117'), 'connect ECONNREFUSED [ip]:9117');
        assert.strictEqual(scrub('from fd00::5 and ::1'), 'from [lan] and [lan]');
        assert.strictEqual(scrub('getaddrinfo ENOTFOUND other.fake.invalid'), 'getaddrinfo ENOTFOUND [host]');
        assert.strictEqual(scrub('{"host":"redirect.fake.invalid","ms":5}'), '{"host":"[host]","ms":5}');
        assert.strictEqual(scrub('redirected to mirror.fake.invalid:8443'), 'redirected to [host]:8443');
        assert.strictEqual(scrub('at 10:14:58.123 ok, op sources.playFailed, file core_playback.js'),
            'at 10:14:58.123 ok, op sources.playFailed, file core_playback.js', 'times, codes and file names stay');
        assert.strictEqual(scrub('resolve api.themoviedb.org ok'), 'resolve api.themoviedb.org ok', 'TMDB stays');
    });
    it('torrent ids: v2 (64 hex), urn:btmh, lowercase base32, glued to _ or letters, encoded magnets', () => {
        const scrub = scrubber([], []);
        ['hash ' + 'a'.repeat(64), 'urn:btmh:1220' + 'b'.repeat(64), 'hash mfrggzdfmztwq2lknnwg23tpobyxe43u',
            'x_' + 'c'.repeat(40), 'id ' + 'D'.repeat(40) + 'sample', 'magnet%3A%3Fxt%3Durn%3Abtih%3A' + 'e'.repeat(40)
        ].forEach(l => {
            const out = scrub(l);
            assert.ok(!/[0-9a-f]{40}|[a-z2-7]{32}/i.test(out), l + ' -> ' + out);
        });
    });
});

/* ---------------- over core.sock ---------------- */

function okReply(id) { return Promise.resolve({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ ok: true, id: id || 'tg-42' })), url: RELAY + '/report' }); }
function netFail() { return Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND relay.fake.invalid'), { code: 'ENET', cause: 'ENOTFOUND' })); }

describe('report: preview and send over core.sock', () => {
    let dir, sock, core, c, ring, posts, relayWith, now;
    const http = {
        request: o => {
            if (o.url.indexOf(RELAY) === 0) { posts.push(o); return relayWith(o); }
            return Promise.reject(Object.assign(new Error('no network in tests'), { code: 'ENET', cause: 'ECONNREFUSED' }));
        }
    };
    beforeEach(() => { dir = tmp.mkdtemp('cd-report-'); sock = path.join(dir, 'core.sock'); posts = []; relayWith = () => okReply(); now = Date.parse('2026-12-06T10:00:00Z'); });
    afterEach(async () => {
        if (c) c.close();
        c = null;
        if (core) await core.stop();
        core = null;
        tmp.rmrf(dir);
    });
    async function boot(extra) {
        ring = createLogRing(300);
        core = createCore(Object.assign({
            stateDir: path.join(dir, 'state'), socketPath: sock, allowAnyPeer: true, version: '0.1.3-test', http: http,
            builtinTmdbKey: FAKE_TMDB_KEY, reportRelayUrl: RELAY, logRing: ring, clock: () => now, reportStartDelayMs: 0,
            dnsStatus: () => ({ lease: false, dnsServers: 0, source: 'system' }),
            log: createLogger({ name: 'core', level: 'DEBUG', sink: ring.tee(createMemorySink()) })
        }, extra || {}));
        await core.start();
        c = await connectCore({ path: sock, strict: true, version: 'report-test' });
        await c.call('settings.set', { values: {
            parsers: [{ entryId: 'jk', type: 'jackett', name: 'FIXTURE Jackett', url: PARSER_URL, apiKey: FAKE_PARSER_KEY, enabled: true, priority: 0 }],
            torrservers: [{ entryId: 'ts', name: 'FIXTURE TS', url: TS_URL, user: FAKE_TS_USER, password: FAKE_TS_PASS, primary: true }]
        } });
    }
    const errorArgs = () => ({
        kind: 'error',
        origin: 'sources',
        error: { code: 'sources.playFailed', cause: 'ECONNREFUSED', screen: 'sources', op: 'playback.prepare', at: now - 1000,
            title: 'FIXTURE Фильм', message: 'Не удалось открыть: ' + TS_URL + '/stream?link=' + FAKE_HASH, detail: 'torrserver:ts' },
        app: { version: '0.1.3', screen: 'sources', park: 'parked', drivingMode: 'pause' },
        uiLog: ['ui: open sources', 'ui: prepare failed ' + FAKE_TS_PASS + ' magnet:?xt=urn:btih:' + FAKE_HASH]
    });

    it('preview: strict contract reply, exact JSON text, redacted diag + logs, nothing sent', async () => {
        await boot();
        dirtyLines().forEach(l => ring.push(l));
        const p = await c.call('report.preview', errorArgs());
        assert.ok(/^[0-9a-f]{16}$/.test(p.reportId));
        assert.strictEqual(p.relay, 'configured');
        assert.strictEqual(p.bytes, Buffer.byteLength(p.text, 'utf8'));
        assert.strictEqual(posts.length, 0, 'preview never sends');
        assertNoLeaks(p.text, 'preview');
        const doc = JSON.parse(p.text);
        assert.deepStrictEqual(Object.keys(doc), ['schema', 'kind', 'reportId', 'createdAt', 'origin', 'versions', 'error', 'status', 'net', 'lastErrors', 'drive', 'logs', 'truncated']);
        assert.strictEqual(doc.schema, 1);
        assert.strictEqual(doc.kind, 'cinedrive-report');
        assert.strictEqual(doc.reportId, p.reportId);
        assert.strictEqual(doc.createdAt, '2026-12-06T10:00:00.000Z');
        assert.strictEqual(doc.origin, 'sources');
        assert.deepStrictEqual(doc.versions, { app: '0.1.3', core: '0.1.3-test', player: null, platform: 'emu', node: process.version, openssl: process.versions.openssl });
        assert.strictEqual(doc.error.code, 'sources.playFailed');
        assert.strictEqual(doc.error.operation, 'playback.prepare');
        assert.strictEqual(doc.error.screen, 'sources');
        assert.strictEqual(doc.error.cause, 'ECONNREFUSED');
        assert.strictEqual(doc.error.title, 'FIXTURE Фильм', 'the failing item title is kept');
        assert.strictEqual(doc.error.at, '2026-12-06T09:59:59.000Z');
        assert.ok(/\[torrserver:ts\]$/.test(doc.error.message), doc.error.message);
        assert.strictEqual(doc.status.reportKind, 'error');
        assert.strictEqual(doc.status.api, api.API_VERSION);
        assert.deepStrictEqual(doc.status.services.parsers, [{ type: 'jackett', enabled: true, scheme: 'http', host: 'name', port: 9117, apiKeySet: true }]);
        assert.deepStrictEqual(doc.status.services.torrservers, [{ primary: true, scheme: 'http', host: 'lan', port: 8090, authSet: true }]);
        assert.strictEqual(doc.status.settings.tmdbKeySource, 'builtin');
        assert.strictEqual(doc.status.options['player.resume'], true);
        assert.ok(!('tmdb.apiBase' in doc.status.options) && !('tmdb.imageBase' in doc.status.options));
        assert.strictEqual(doc.status.options['tmdb.dns'], 'auto');
        assert.ok(!('tmdb.key' in doc.status.options) && !('parsers' in doc.status.options));
        assert.strictEqual(doc.status.reportRelay, 'configured');
        assert.ok(doc.status.storage && typeof doc.status.storage.history === 'number');
        assert.ok(doc.net && typeof doc.net.state === 'string' && !('errors' in doc.net));
        assert.deepStrictEqual(doc.lastErrors, {});
        assert.deepStrictEqual(doc.drive, { park: 'parked', drivingMode: 'pause', screen: 'sources' });
        assert.ok(doc.logs.core.length >= dirtyLines().length && doc.logs.ui.length === 2);
        assert.ok(doc.logs.core.every(l => l.length <= 1000));
        assert.strictEqual(doc.truncated, false);
        assert.strictEqual(p.text.indexOf('"items"'), -1, 'no library entries');
        checkWithRelay(p.text);
        const d = await c.call('diag.status', {});
        assert.strictEqual(d.reportRelay, 'configured');
        assert.strictEqual(d.reportsPending, 0);
    });

    it('preview carries the player hw state and the last prepare, and the report screen shows them', async () => {
        const hello = { version: '0.1.3-FAKE', caps: ['hevc'], hw: { ok: false, reason: 'FIXTURE no device', api: '1.28', openTimeouts: 2 }, codecs: { h264: 'sw', hevc: 'none' } };
        const ctl = { closed: false, hello: hello, close: () => {} };
        await boot({ playerCtlPath: path.join(dir, 'FAKE-ctl.sock'), connectCtl: () => Promise.resolve(ctl) });
        // the real Core path: an unknown source fails in stage `torrent`
        const e = await c.call('playback.prepare', { sourceId: 'FIXTURE-none', item: { tmdbType: 'movie', tmdbId: 603 } }).then(() => null, x => x);
        assert.strictEqual(e && e.code, 'expired');
        core.playback.warmup();
        await new Promise(r => setTimeout(r, 20));
        const p = await c.call('report.preview', errorArgs());
        const pl = JSON.parse(p.text).status.player;
        assert.deepStrictEqual(pl.hw, { ok: false, reason: 'FIXTURE no device', api: '1.28', h264: 'sw', hevc: 'none', openTimeouts: 2 });
        assert.strictEqual(pl.lastPrepare.stage, 'torrent');
        assert.strictEqual(pl.lastPrepare.code, 'expired');
        assert.strictEqual(pl.lastPrepare.relay, false);
        assert.strictEqual(pl.lastPlayerError, null);
        const shown = require('../../../apps/cinedrive/screen_report').readableLines(p.text).map(l => l.text);
        ['lastPrepare:', 'stage: torrent', 'code: expired', 'relay: false', 'openTimeouts: 2', 'lastPlayerError: null'].forEach(t => assert.ok(shown.indexOf(t) >= 0, 'preview shows ' + t));
        checkWithRelay(p.text);
    });

    it('send: posts exactly the previewed bytes once, JSON to <relay>/report; a second send answers the same', async () => {
        await boot();
        const p = await c.call('report.preview', { kind: 'manual' });
        const r = await c.call('report.send', { reportId: p.reportId });
        assert.deepStrictEqual(r, { reportId: p.reportId, status: 'sent', relayId: 'tg-42', pending: 0 });
        assert.strictEqual(posts.length, 1);
        assert.strictEqual(posts[0].method, 'POST');
        assert.strictEqual(posts[0].url, RELAY + '/report');
        assert.strictEqual(posts[0].headers['Content-Type'], 'application/json');
        assert.strictEqual(posts[0].body, p.text, 'the exact previewed text');
        assert.strictEqual(posts[0].followRedirects, false);
        assert.strictEqual(JSON.parse(p.text).error, null, 'manual report without an error');
        assert.strictEqual(JSON.parse(p.text).origin, 'diagnostics');
        checkWithRelay(p.text);
        assert.deepStrictEqual(await c.call('report.send', { reportId: p.reportId }), r);
        assert.strictEqual(posts.length, 1, 'not sent twice');
        const e = await c.call('report.send', { reportId: 'ffffffffffffffff' }).then(() => null, x => x);
        assert.strictEqual(e.code, 'expired');
    });

    it('offline: queued (0600 file), pending in diag, re-sent when net.state turns ok; 4xx is final', async () => {
        await boot();
        relayWith = netFail;
        const events = [];
        c.on('report.changed', b => events.push(b));
        const p = await c.call('report.preview', errorArgs());
        const r = await c.call('report.send', { reportId: p.reportId });
        assert.deepStrictEqual(r, { reportId: p.reportId, status: 'queued', pending: 1 });
        const file = path.join(dir, 'state', 'reports', p.reportId + '.json');
        assert.ok(fs.existsSync(file));
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
        assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).body, p.text);
        assert.strictEqual((await c.call('diag.status', {})).reportsPending, 1);
        assert.deepStrictEqual(await c.call('report.pending', {}), { relay: 'configured', pending: 1 });
        // back online, but within the backoff: nothing is tried
        relayWith = () => okReply('tg-7');
        assert.strictEqual(await core.reports.flush(), 0);
        assert.strictEqual(posts.length, 1);
        // after the backoff, net.state ok triggers the queue
        now += 61000;
        core.net.tmdb('ok');
        await new Promise(res => setTimeout(res, 50));
        assert.strictEqual(posts.length, 2);
        assert.strictEqual(posts[1].body, p.text);
        assert.strictEqual(core.reports.pending(), 0);
        assert.ok(!fs.existsSync(file));
        await new Promise(res => setTimeout(res, 30));
        assert.ok(events.some(e => e.pending === 1) && events.some(e => e.pending === 0 && e.delivered === 1), JSON.stringify(events));
        // 404 / 405: the relay address is wrong (or the Worker is gone): kept for later, not dropped
        relayWith = () => Promise.resolve({ status: 404, headers: {}, body: Buffer.from('{"ok":false,"error":"not_found"}'), url: RELAY + '/report' });
        const p404 = await c.call('report.preview', { origin: 'diagnostics', kind: 'manual' });
        const s404 = await c.call('report.send', { reportId: p404.reportId });
        assert.strictEqual(s404.status, 'queued', 'a 404 keeps the report');
        relayWith = () => okReply();
        assert.strictEqual((await c.call('report.send', { reportId: p404.reportId })).status, 'sent');
        // 400 from the relay: rejected, not kept
        relayWith = () => Promise.resolve({ status: 400, headers: {}, body: Buffer.from('{"ok":false}'), url: RELAY + '/report' });
        const p2 = await c.call('report.preview', { kind: 'manual' });
        assert.deepStrictEqual(await c.call('report.send', { reportId: p2.reportId }), { reportId: p2.reportId, status: 'rejected', pending: 0 });
        // 429 / 5xx: kept
        relayWith = () => Promise.resolve({ status: 429, headers: {}, body: Buffer.from('{}'), url: RELAY + '/report' });
        const p3 = await c.call('report.preview', { kind: 'manual' });
        assert.strictEqual((await c.call('report.send', { reportId: p3.reportId })).status, 'queued');
    });

    it('the queue keeps at most 5 and survives a restart (sent on start when online)', async () => {
        await boot();
        relayWith = netFail;
        const ids = [];
        for (let i = 0; i < MAX_QUEUE + 2; i++) {
            const p = await c.call('report.preview', { kind: 'manual' });
            ids.push(p.reportId);
            await c.call('report.send', { reportId: p.reportId });
            now += 1000;
        }
        assert.strictEqual(core.reports.pending(), MAX_QUEUE);
        const names = fs.readdirSync(path.join(dir, 'state', 'reports')).sort();
        assert.deepStrictEqual(names, ids.slice(2).map(i => i + '.json').sort(), 'the two oldest were dropped');
        c.close(); c = null;
        await core.stop(); core = null;
        relayWith = () => okReply();
        posts = [];
        now += 3600000;
        await boot();
        await new Promise(res => setTimeout(res, 100));
        assert.strictEqual(posts.length, MAX_QUEUE, 'all queued reports re-sent on start');
        assert.strictEqual(core.reports.pending(), 0);
    });

    it('size cap: big logs are cut oldest first to 48 KiB, and the preview reply still fits one line', async () => {
        await boot();
        for (let i = 0; i < 300; i++) ring.push('{"t":"x","lvl":"INFO","msg":"FIXTURE filler line ' + i + ' ' + 'ж'.repeat(200) + '"}');
        const ui = [];
        for (let i = 0; i < 80; i++) ui.push('ui line ' + i + ' ' + '"q"'.repeat(120));
        const p = await c.call('report.preview', { kind: 'manual', uiLog: ui });
        assert.strictEqual(p.truncated, true);
        assert.ok(p.bytes <= MAX_BODY_BYTES, String(p.bytes));
        assert.ok(api.fitsLine({ ev: 'reply', id: 4294967295, ok: true, data: p }));
        const doc = JSON.parse(p.text);
        assert.strictEqual(doc.truncated, true);
        assert.ok(doc.logs.core.length < 200 && doc.logs.core.length === p.logLines && doc.logs.ui.length === p.uiLines);
        assert.ok(doc.logs.core.length >= 50, 'the newest 50 core lines are kept before the UI log is cut');
        assert.ok(doc.logs.core.slice(-5).some(l => /filler line 299 /.test(l)), 'the newest lines stay');
        assert.ok(!doc.logs.core.some(l => /filler line 0 /.test(l)), 'the oldest went');
        checkWithRelay(p.text);
    });

    it('no relay: preview works (relay none, for the QR fallback), send answers not_configured', async () => {
        await boot({ reportRelayUrl: '' });
        const p = await c.call('report.preview', { kind: 'manual' });
        assert.strictEqual(p.relay, 'none');
        const e = await c.call('report.send', { reportId: p.reportId }).then(() => null, x => x);
        assert.strictEqual(e.code, 'not_configured');
        assert.strictEqual(e.detail, 'report');
        assert.strictEqual((await c.call('diag.status', {})).reportRelay, 'none');
        assert.strictEqual(posts.length, 0);
    });
});

describe('report: composeReport alone', () => {
    const fixtureSettings = () => ({
        value: () => undefined, tmdbKey: () => FAKE_TMDB_KEY,
        parsers: () => [{ type: 'jackett', enabled: true, url: PARSER_URL, apiKey: FAKE_PARSER_KEY }],
        torrservers: () => [{ primary: true, url: TS_URL, user: FAKE_TS_USER, password: FAKE_TS_PASS }]
    });
    const composePlayer = player => composeReport({ reportId: 'abcdefabcdefabcd', kind: 'manual', version: '0.1.3', api: '1.2.0', proto: 1, now: 0,
        diag: { player: player }, settings: fixtureSettings(), player: { ctl: 'connected', hevc: true }, relay: 'none' });
    const AT = Date.parse('2026-12-06T10:00:00Z');

    it('status.player: lastPrepare, lastPlayerError, hw, decoder and degraded are kept', () => {
        const r = composePlayer({
            ctl: 'connected', hw: { ok: true, reason: 'ok', api: '1.28', h264: 'hw', hevc: 'hw', openTimeouts: 1 }, decoder: 'sw', degraded: true, degradedReason: 'hw_timeout',
            lastPrepare: { stage: 'open', code: 'upstream', cause: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', ms: 3100, at: AT, preload: 'done', tail: 'ok', retried: true, relay: true, stages: [{ name: 'torrent', ms: 900 }, { name: 'preload', ms: 2000 }] },
            lastPlayerError: { code: 'bad_url', op: 'session.open', at: AT }
        });
        assert.deepStrictEqual(JSON.parse(r.body).status.player, {
            ctl: 'connected', hevc: true, hw: { ok: true, reason: 'ok', api: '1.28', h264: 'hw', hevc: 'hw', openTimeouts: 1 },
            lastPrepare: { stage: 'open', code: 'upstream', cause: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', ms: 3100, at: '2026-12-06T10:00:00.000Z', relay: true, retried: true, preload: 'done', tail: 'ok',
                stages: [{ name: 'torrent', ms: 900 }, { name: 'preload', ms: 2000 }] },
            lastPlayerError: { code: 'bad_url', op: 'session.open', at: '2026-12-06T10:00:00.000Z' },
            decoder: 'sw', degraded: true, degradedReason: 'hw_timeout'
        });
        checkWithRelay(r.body);
    });
    it('status.player: FAKE secrets in any field never survive, unknown fields are dropped', () => {
        const SESSION = '0f1e2d3c4b5a69788796a5b4c3d2e1f0', TOKEN = SESSION + SESSION;       // FIXTURE session / relay tokens
        const dirty = dirtyLines().concat([FAKE_PARSER_KEY, FAKE_TS_PASS, FAKE_TS_USER, FAKE_TMDB_KEY, FAKE_HASH, 'x_' + SESSION, 'bad' + TOKEN, 'http://127.0.0.1:4000/s/' + TOKEN + '/f.mkv']);
        dirty.forEach(x => {
            const r = composePlayer({
                ctl: x, hw: { ok: false, reason: x, api: x, h264: x, hevc: x, openTimeouts: x, url: 'FIXTUREextra' }, decoder: x, degraded: x, degradedReason: x, url: 'FIXTUREextra',
                lastPrepare: { stage: x, code: x, cause: x, ms: x, at: x, preload: x, tail: x, relay: x, retried: x, url: 'FIXTUREextra', stages: [{ name: x, ms: x, url: 'FIXTUREextra' }, x, null] },
                lastPlayerError: { code: x, op: x, at: x, url: 'FIXTUREextra' }
            });
            assertNoLeaks(r.body, 'player fields');
            [SESSION, 'FIXTUREextra'].forEach(s => assert.strictEqual(r.body.indexOf(s), -1, 'leaked ' + s));
            // a secret cut short by a length limit must not leave a readable start either
            [SESSION, FAKE_PARSER_KEY, FAKE_TS_PASS, FAKE_TMDB_KEY].forEach(s => assert.strictEqual(JSON.stringify(JSON.parse(r.body).status.player).indexOf(s.slice(0, 10)), -1, 'leaked the start of a secret'));
            checkWithRelay(r.body);
        });
    });
    it('status.player: odd shapes do not throw', () => {
        [undefined, null, 'x', [], { hw: 'x', lastPrepare: [], lastPlayerError: 3 }, { lastPrepare: {}, lastPlayerError: {} }].forEach(p => checkWithRelay(composePlayer(p).body));
        assert.deepStrictEqual(JSON.parse(composePlayer(null).body).status.player, { ctl: 'connected', hevc: true, hw: null, lastPrepare: null, lastPlayerError: null });
    });
    it('a settings object that throws still gives a report (no secrets known: the log redactor still runs)', () => {
        const bad = { value: () => { throw new Error('x'); }, parsers: () => { throw new Error('x'); }, torrservers: () => [] };
        const r = composeReport({ reportId: 'abcdefabcdefabcd', kind: 'manual', version: '0', api: '1.2.0', proto: 1, now: 0, diag: {}, settings: bad,
            logLines: ['password=' + FAKE_TS_PASS], relay: 'none' });
        assert.ok(r.body.indexOf(FAKE_TS_PASS) < 0);
        assert.strictEqual(JSON.parse(r.body).status.services.parsers.length, 0);
    });
    it('createReports without a dir keeps the queue in memory', async () => {
        const rep = createReports({ http: { request: () => netFail() }, relayUrl: RELAY });
        rep.open();
        const id = rep.newId();
        rep.hold(id, '{}');
        assert.strictEqual((await rep.send(id)).status, 'queued');
        assert.strictEqual(rep.pending(), 1);
        rep.close();
    });
});
