// SPDX-License-Identifier: MIT
'use strict';
// packages/log: levels, structure, redaction of keys, passwords, Authorization, cookies, URLs.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { createLogger, createMemorySink } = require('../log');
const { redactString, redactValue, isSecretKey } = require('../redact');

const SECRET = 'FIXTURE-secret-value-123';

describe('log/redact', () => {
    it('URLs keep host and path; query, userinfo and fragment go', () => {
        assert.strictEqual(redactString('GET http://user:' + SECRET + '@10.0.0.5:8090/stream/a.mkv?link=x&index=1#t'),
            'GET http://10.0.0.5:8090/stream/a.mkv?[REDACTED]');
        assert.strictEqual(redactString('https://fake.example/api/v2.0/indexers/all/results?apikey=' + SECRET + '&Query=x'),
            'https://fake.example/api/v2.0/indexers/all/results?[REDACTED]');
        assert.strictEqual(redactString('http://h/p'), 'http://h/p');
    });
    it('magnet links, headers, bearer tokens, key=value and JSON pairs', () => {
        const cases = [
            'magnet:?xt=urn:btih:abc&tr=http%3A%2F%2Ftracker%2Fannounce%3Fpasskey%3D' + SECRET,
            'Authorization: Basic ' + SECRET,
            'authorization=Bearer ' + SECRET,
            'Cookie: sid=' + SECRET + '; other=1',
            'set-cookie: a=' + SECRET,
            'X-Api-Key: ' + SECRET,
            'sent Bearer ' + SECRET,
            'api_key=' + SECRET + '&x=1',
            'jackett_apikey=' + SECRET,
            'password=' + SECRET,
            '{"password":"' + SECRET + '","user":"u"}',
            '{"tmdbApiKey": "' + SECRET + '"}'
        ];
        cases.forEach(c => assert.ok(redactString(c).indexOf(SECRET) < 0, c + ' -> ' + redactString(c)));
        // user names count as credentials now (TorrServer Basic login); ordinary fields stay
        assert.ok(redactString('{"user":"u"}').indexOf('"u"') < 0);
        assert.strictEqual(redactString('{"title":"u","k":"movie:1"}'), '{"title":"u","k":"movie:1"}');
    });
    it('secret-looking keys in objects, deep, with Errors, Buffers and cycles', () => {
        const o = { password: SECRET, apiKey: SECRET, 'tmdb.key': SECRET, headers: { Authorization: 'Basic ' + SECRET, cookie: SECRET },
            nested: { deeper: { token: SECRET, url: 'http://h/x?api_key=' + SECRET } }, buf: Buffer.from(SECRET), ok: 'visible', set: true };
        o.self = o;
        const e = new Error('failed http://h/p?apikey=' + SECRET);
        e.code = 'ENET';
        o.err = e;
        const r = redactValue(o);
        const text = JSON.stringify(r);
        assert.ok(text.indexOf(SECRET) < 0, text);
        assert.strictEqual(r.ok, 'visible');
        assert.strictEqual(r.set, true);
        assert.strictEqual(r.self, '[Circular]');
        assert.strictEqual(r.err.code, 'ENET');
        assert.strictEqual(r.buf, '[Buffer 24 bytes]');
    });
    it('isSecretKey', () => {
        ['password', 'passwd', 'apiKey', 'api_key', 'apikey', 'passkey', 'token', 'accessToken', 'Authorization', 'cookie', 'secret', 'tmdb.key', 'torrserver.password', 'session']
            .forEach(k => assert.ok(isSecretKey(k), k));
        ['k', 'title', 'keys', 'monkey', 'url', 'host', 'tmdbId'].forEach(k => assert.ok(!isSecretKey(k), k));
    });
    it('every secret:true setting name, login/user names and "...Key" names are secret', () => {
        const { SETTINGS } = require('../../core/settings_schema');
        Object.keys(SETTINGS).filter(k => SETTINGS[k].secret).forEach(k => assert.ok(isSecretKey(k), k));
        ['login', 'username', 'user', 'tmdbKey', 'pass', 'jackett_key'].forEach(k => assert.ok(isSecretKey(k), k));
        const out = redactValue({ login: SECRET, username: SECRET, tmdbKey: SECRET, 'torrserver.login': SECRET });
        assert.ok(JSON.stringify(out).indexOf(SECRET) < 0, JSON.stringify(out));
    });
    it('free-text gaps: pass=, "name: value" and bare "key" JSON pairs', () => {
        ['pass=' + SECRET, 'password: ' + SECRET, 'apikey: ' + SECRET, 'token:' + SECRET, '{"key":"' + SECRET + '"}',
            '{"tmdbKey": "' + SECRET + '"}', '{"torrserver.login":"' + SECRET + '"}', 'login=' + SECRET]
            .forEach(s => assert.ok(redactString(s).indexOf(SECRET) < 0, s + ' -> ' + redactString(s)));
        assert.strictEqual(redactString('key: movie:603'), 'key: movie:603');
        assert.strictEqual(redactString('Authorization: [REDACTED]'), 'Authorization: [REDACTED]');
    });
});

describe('log/redact review fixes (sec-log-1..4)', () => {
    it("QA defect 5: apostrophes in userinfo, quoted values, multi-word values, -key/-auth header names", () => {
        const pw = "pa'" + SECRET;
        assert.strictEqual(redactString('http://u:' + pw + '@fixture.host/x'), 'http://fixture.host/x');
        assert.strictEqual(redactString('u:' + pw + '@fixture.host'), 'fixture.host');
        assert.strictEqual(redactString("password='quoted " + SECRET + "' next"), 'password=[REDACTED] next');
        assert.strictEqual(redactString('password="two ' + SECRET + '" next'), 'password=[REDACTED] next');
        assert.strictEqual(redactString('pass: two ' + SECRET), 'pass: [REDACTED]');
        assert.strictEqual(redactString('token: ' + SECRET + ', ok'), 'token: [REDACTED], ok');
        assert.strictEqual(redactString('jackett-key: ' + SECRET), 'jackett-key: [REDACTED]');
        assert.strictEqual(redactString('x-torrserver-auth: ' + SECRET), 'x-torrserver-auth: [REDACTED]');
        // ordinary text stays
        assert.strictEqual(redactString("monkey=1 author: x key: movie:603 it's 'quoted' a@b.example"), "monkey=1 author: x key: movie:603 it's 'quoted' a@b.example");
        // worst-case inputs stay cheap
        ['a-', 'a.', "u:'", "http://'a"].forEach(u => {
            const t = Date.now();
            redactString(new Array(2600).join(u));
            assert.ok(Date.now() - t < 500, u);
        });
    });
    it('userinfo goes even when the password holds "/", "?", "#" or ":", and without a scheme', () => {
        const pw = ['p/' + SECRET, 'p?' + SECRET, 'p#' + SECRET, 'p:' + SECRET, 'p@' + SECRET];
        pw.forEach(p => {
            const out = redactString('GET http://admin:' + p + '@10.0.0.5:8090/stream/a.mkv?link=x');
            assert.strictEqual(out, 'GET http://10.0.0.5:8090/stream/a.mkv?[REDACTED]', p + ' -> ' + out);
        });
        assert.strictEqual(redactString('torrserver admin:' + SECRET + '@192.168.1.5:8090'), 'torrserver 192.168.1.5:8090');
        assert.strictEqual(redactString('url=//admin:' + SECRET + '@h:1/x'), 'url=//h:1/x');
        assert.strictEqual(redactString('{"url":"admin:' + SECRET + '@h"}'), '{"url":"h"}');
        // ordinary text with ':' or '@' stays
        assert.strictEqual(redactString('key: movie:603 mail a@b.example'), 'key: movie:603 mail a@b.example');
    });
    it('redacts before truncating: a secret pair at the 4096 cut is masked', () => {
        for (let off = -40; off <= 40; off += 4) {
            const pair = '"password":"' + SECRET + '"';
            const s = 'x'.repeat(4096 + off - 12) + pair + 'y'.repeat(200);
            const out = redactString(s);
            assert.ok(out.indexOf(SECRET) < 0 && out.indexOf('FIXTURE') < 0, 'offset ' + off + ': ' + out.slice(-80));
        }
        // a huge string: the value is still open at the cut, and the hard prefix ends inside a URL
        const longVal = '"apiKey":"' + 'FIXTURE'.repeat(1000) + '"';
        const out2 = redactString('z '.repeat(2000) + longVal);
        assert.ok(out2.indexOf('FIXTURE') < 0, out2.slice(-80));
        assert.ok(/…\[\d+ more\]$/.test(out2));
        const out3 = redactString('a '.repeat(2560) + 'http://admin:' + 'FIXTURE'.repeat(200) + '@h/x');
        assert.ok(out3.indexOf('FIXTURE') < 0, out3.slice(-80));
        assert.ok(redactString('q'.repeat(10000)).length < 4200);
    });
    it('object keys are redacted too (maps keyed by URL or magnet)', () => {
        const out = redactValue({ pending: { ['magnet:?xt=urn:btih:abc&tr=http://t/ann?passkey=' + SECRET]: 1,
            ['http://u:' + SECRET + '@h/x?apikey=' + SECRET]: 2, plain: 3 } });
        const text = JSON.stringify(out);
        assert.ok(text.indexOf(SECRET) < 0, text);
        assert.strictEqual(out.pending.plain, 3);
        assert.ok(Object.keys(out.pending).indexOf('http://h/x?[REDACTED]') >= 0, text);
        const long = redactValue({ ['k'.repeat(1000)]: 1 });
        assert.ok(Object.keys(long)[0].length <= 201);
    });
    it('prefixed and camelCase secret names, "auth" and number values', () => {
        const s = 'TMDB_API_KEY=' + SECRET + ' JACRED_APIKEY=' + SECRET + ' prowlarrApiKey=' + SECRET + ' torrserverPass: ' + SECRET +
            ' torrserver_password=' + SECRET + ' tmdbKey: ' + SECRET + ' X-TOKEN=' + SECRET;
        assert.ok(redactString(s).indexOf(SECRET) < 0, redactString(s));
        assert.strictEqual(redactString('{"auth":"zzz"}'), '{"auth":"[REDACTED]"}');
        assert.strictEqual(redactString('"apiKey": 123456789'), '"apiKey": "[REDACTED]"');
        assert.strictEqual(redactString('{"pass": 12345,"x":1}'), '{"pass": "[REDACTED]","x":1}');
        // not secrets: author, null/true/false, monkey=, episode keys
        ['{"author":"Bob","n":null,"apiKey":null,"token":false}', 'monkey=3 episode=2', '{"title":"u","k":"movie:1"}']
            .forEach(t => assert.strictEqual(redactString(t), t));
    });
});

describe('log/log', () => {
    it('writes one redacted JSON object per line with level filtering', () => {
        const sink = createMemorySink();
        const log = createLogger({ name: 'core', level: 'DEBUG', sink: sink, clock: () => 0 });
        log.trace('hidden');
        log.debug('request', { url: 'http://h/x?apikey=' + SECRET, msg: 'collides' });
        log.error('boom', new Error('Authorization: Bearer ' + SECRET));
        log.child('ipc').child({ conn: 3 }).warn('slow');
        const recs = sink.records();
        assert.strictEqual(recs.length, 3);
        assert.deepStrictEqual(Object.keys(recs[0]).slice(0, 4), ['t', 'lvl', 'name', 'msg']);
        assert.strictEqual(recs[0].t, '1970-01-01T00:00:00.000Z');
        assert.strictEqual(recs[0].url, 'http://h/x?[REDACTED]');
        assert.strictEqual(recs[0]._msg, 'collides');
        assert.strictEqual(recs[1].lvl, 'ERROR');
        assert.strictEqual(recs[1].err.name, 'Error');
        assert.strictEqual(recs[2].name, 'core.ipc');
        assert.strictEqual(recs[2].conn, 3);
        assert.ok(sink.text().indexOf(SECRET) < 0);
    });
    it('levels TRACE..FATAL, setLevel, isEnabled; a throwing sink never throws', () => {
        const sink = createMemorySink();
        const log = createLogger({ level: 'FATAL', sink: sink });
        ['trace', 'debug', 'info', 'warn', 'error'].forEach(l => log[l]('x'));
        log.fatal('y');
        assert.strictEqual(sink.lines.length, 1);
        log.setLevel('TRACE');
        assert.ok(log.isEnabled('trace'));
        assert.strictEqual(log.getLevel(), 'TRACE');
        const bad = createLogger({ sink: () => { throw new Error('disk full'); } });
        bad.info('still fine');
    });
});
