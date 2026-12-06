// SPDX-License-Identifier: MIT
// Relay unit tests: plain Node ≥ 20 (`node --test test/`), MOCK fetch and a FAKE Durable Object
// namespace (the real ReportGate class over in-memory storage with latency), no network. Token and chat id below are FIXTURE values.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker, { handle } from '../src/worker.js';
import { validateReport, scrubString, scrubReport, MAX_BODY_BYTES } from '../src/validate.js';
import { buildCaption, escapeHtml, clip, CAPTION_MAX } from '../src/telegram.js';
import { hashIp, clientNetwork, ReportGate } from '../src/ratelimit.js';

const FAKE_TOKEN = '123456789:FIXTURE_fake_token_AAAAAAAAAAAAAAAAAAAAAA';
const FAKE_CHAT = '424242';
const T0 = Date.UTC(2026, 11, 6, 10, 15, 0);

// FAKE Durable Object runtime: one ReportGate instance per name; storage answers after a delay so that
// interleaving is possible; blockConcurrencyWhile gates fetch() until the constructor's load is done
// (the real runtime does the same). `doEnv` carries the limit vars like the real binding's env.
function fakeGate(doEnv, latencyMs) {
    const data = new Map(), objects = new Map(), lat = latencyMs || 0;
    const delay = () => new Promise(r => setTimeout(r, lat));
    const storage = {
        async get(k) { await delay(); return data.has(k) ? JSON.parse(data.get(k)) : undefined; },
        async put(k, v) { await delay(); data.set(k, JSON.stringify(v)); }
    };
    const ns = {
        data: data,
        state() { return data.has('state') ? JSON.parse(data.get('state')) : null; },
        idFromName(n) { return 'id:' + n; },
        get(id) {
            if (!objects.has(id)) {
                const ctx = { storage: storage, blockConcurrencyWhile(fn) { return fn(); } };
                objects.set(id, new ReportGate(ctx, doEnv || { RL_PER_IP_HOUR: '5', RL_GLOBAL_DAY: '50' }));
            }
            const obj = objects.get(id);
            return { fetch: (url, init) => obj.fetch(new Request(url, init)) };
        }
    };
    return ns;
}

function mockTelegram(opts) {
    const calls = [];
    const fn = async (url, init) => {
        calls.push({ url: url, init: init });
        if (opts && opts.throws) throw new Error('network down ' + url);
        const status = (opts && opts.status) || 200;
        const body = status === 200 ? { ok: true, result: { message_id: 77 } } : { ok: false, description: 'Bad Request: ' + url };
        return new Response(JSON.stringify(body), { status: status, headers: { 'content-type': 'application/json' } });
    };
    fn.calls = calls;
    return fn;
}

function env(gate, more) {
    const vars = { RL_PER_IP_HOUR: '5', RL_GLOBAL_DAY: '50' };
    if (more) Object.assign(vars, more);
    const e = { TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_CHAT_ID: FAKE_CHAT, REPORT_GATE: gate || fakeGate(vars) };
    Object.assign(e, vars);
    return e;
}

let seq = 0;
function report(over) {
    const r = {
        schema: 1,
        kind: 'cinedrive-report',
        reportId: 'fixture' + String(++seq).padStart(6, '0'),
        createdAt: '2026-12-06T10:15:00.000Z',
        origin: 'sources',
        versions: { app: '0.1.3', core: '0.1.3', player: '0.1.0', platform: 'emu', node: 'v8.16.2', openssl: '1.0.2s' },
        error: { code: 'prepare_failed', cause: 'ETIMEDOUT', message: 'Не удалось открыть источник', screen: 'sources',
            operation: 'play.prepare', at: '2026-12-06T10:14:58.000Z', title: 'FIXTURE Film (2020)' },
        status: { settings: { parsers: [{ kind: 'jacred', scheme: 'http', hostType: 'lan', port: 9117 }] } },
        net: { state: 'ok' },
        lastErrors: { torrserver: { code: 'timeout', at: '2026-12-06T10:14:58.000Z' } },
        drive: { parked: true, mode: 'pause' },
        logs: { core: ['10:14:58 play prepare timeout host=torrserver.lan'], ui: [] }
    };
    if (over) Object.assign(r, over);
    return r;
}

function post(body, headers, path) {
    const h = Object.assign({ 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' }, headers || {});
    return new Request('https://relay.example.test' + (path || '/report'), {
        method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body)
    });
}

async function run(req, e, tg, now, logs) {
    const res = await handle(req, e, { fetch: tg || mockTelegram(), now: () => (now || T0), log: s => { if (logs) logs.push(s); } });
    let body = null;
    try { body = await res.json(); } catch (err) { body = null; }
    return { res: res, body: body };
}

describe('routing and transport checks', () => {
    it('only POST /report: other paths 404, other methods 405 with Allow', async () => {
        let r = await run(post(report(), null, '/'), env());
        assert.equal(r.res.status, 404);
        r = await run(new Request('https://relay.example.test/report', { method: 'GET' }), env());
        assert.equal(r.res.status, 405);
        assert.equal(r.res.headers.get('allow'), 'POST');
        r = await run(new Request('https://relay.example.test/report', { method: 'OPTIONS' }), env());
        assert.equal(r.res.status, 405);
    });
    it('no CORS headers on any answer', async () => {
        const r = await run(post(report(), { origin: 'https://evil.example.test' }), env());
        assert.equal(r.res.status, 200);
        for (const k of r.res.headers.keys()) assert.ok(!/^access-control-/i.test(k), k);
    });
    it('415 without application/json', async () => {
        const r = await run(post(report(), { 'content-type': 'text/plain' }), env());
        assert.equal(r.res.status, 415);
    });
    it('413 by Content-Length and by actual body size (> 64 KiB)', async () => {
        let r = await run(post(report(), { 'content-length': String(MAX_BODY_BYTES + 1) }), env());
        assert.equal(r.res.status, 413);
        const big = JSON.stringify(report({ logs: { core: [], ui: [] }, net: { pad: 'x'.repeat(MAX_BODY_BYTES) } }));
        r = await run(new Request('https://relay.example.test/report', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } }), duplex: 'half'
        }), env());
        assert.equal(r.res.status, 413);
        assert.equal(r.body.error, 'too_large');
    });
    it('400 bad_json for invalid JSON and invalid UTF-8', async () => {
        let r = await run(post('{"schema":'), env());
        assert.equal(r.body.error, 'bad_json');
        r = await run(new Request('https://relay.example.test/report', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: new Uint8Array([0x7b, 0xff, 0x7d])
        }), env());
        assert.equal(r.body.error, 'bad_json');
    });
    it('503 not_configured without secrets or the gate binding, and Telegram is not called', async () => {
        const tg = mockTelegram();
        for (const missing of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'REPORT_GATE']) {
            const e = env(); delete e[missing];
            const r = await run(post(report()), e, tg);
            assert.equal(r.res.status, 503);
            assert.equal(r.body.error, 'not_configured');
        }
        assert.equal(tg.calls.length, 0);
    });
});

describe('schema v1', () => {
    it('accepts the full example and a minimal one', () => {
        assert.deepEqual(validateReport(report()), { ok: true });
        assert.deepEqual(validateReport({
            schema: 1, kind: 'cinedrive-report', reportId: 'abcdefgh', createdAt: 'x', origin: 'diagnostics',
            versions: { core: '0.1.3' }, error: null, logs: { core: [], ui: [] }
        }), { ok: true });
    });
    const cases = [
        ['not an object', [], '$', 'object'],
        ['unknown top field', report({ extra: 1 }), 'extra', 'unknown_field'],
        ['missing logs', (() => { const r = report(); delete r.logs; return r; })(), 'logs', 'required'],
        ['schema 2', report({ schema: 2 }), 'schema', 'unsupported'],
        ['kind', report({ kind: 'other' }), 'kind', 'unsupported'],
        ['reportId short', report({ reportId: 'abc' }), 'reportId', 'format'],
        ['reportId chars', report({ reportId: 'abc def ghi' }), 'reportId', 'format'],
        ['origin', report({ origin: 'home' }), 'origin', 'enum'],
        ['versions.core missing', report({ versions: { app: '1' } }), 'versions.core', 'required'],
        ['versions unknown', report({ versions: { core: '1', tmdbKey: 'x' } }), 'versions.tmdbKey', 'unknown_field'],
        ['error.code missing', report({ error: { cause: 'x' } }), 'error.code', 'required'],
        ['error.code empty', report({ error: { code: '' } }), 'error.code', 'empty'],
        ['error.title long', report({ error: { code: 'x', title: 'y'.repeat(201) } }), 'error.title', 'too_long'],
        ['error number', report({ error: { code: 5 } }), 'error.code', 'string'],
        ['logs.ui missing', report({ logs: { core: [] } }), 'logs.ui', 'required'],
        ['logs extra', report({ logs: { core: [], ui: [], player: [] } }), 'logs.player', 'unknown_field'],
        ['logs too many', report({ logs: { core: new Array(251).fill('l'), ui: [] } }), 'logs.core', 'too_many_items'],
        ['log line long', report({ logs: { core: ['x'.repeat(1001)], ui: [] } }), 'logs.core[0]', 'too_long'],
        ['log line not string', report({ logs: { core: [1], ui: [] } }), 'logs.core[0]', 'string'],
        ['status array', report({ status: [] }), 'status', 'object_or_null'],
        ['status too deep', report({ status: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } }), 'status.a.b.c.d.e.f', 'too_deep'],
        ['truncated type', report({ truncated: 'yes' }), 'truncated', 'boolean']
    ];
    for (const c of cases) {
        it('rejects: ' + c[0], async () => {
            assert.deepEqual(validateReport(c[1]), { ok: false, field: c[2], reason: c[3] });
        });
    }
    it('400 bad_schema names the field and Telegram is not called', async () => {
        const tg = mockTelegram();
        const r = await run(post(report({ origin: 'nowhere' })), env(), tg);
        assert.equal(r.res.status, 400);
        assert.deepEqual(r.body, { ok: false, error: 'bad_schema', field: 'origin', reason: 'enum' });
        assert.equal(tg.calls.length, 0);
    });
    it('node budget over all free-form sections', () => {
        const wide = {};
        for (let i = 0; i < 150; i++) wide['k' + i] = new Array(20).fill(1);
        const r = validateReport(report({ status: wide }));
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'too_many_nodes');
    });
});

describe('forwarding to Telegram', () => {
    it('sends one sendDocument with chat id, HTML caption and the report file; answers {ok, id}', async () => {
        const tg = mockTelegram(), logs = [];
        const rep = report();
        const r = await run(post(rep), env(), tg, T0, logs);
        assert.equal(r.res.status, 200);
        assert.deepEqual(r.body, { ok: true, id: rep.reportId });
        assert.equal(tg.calls.length, 1);
        assert.equal(tg.calls[0].url, 'https://api.telegram.org/bot' + FAKE_TOKEN + '/sendDocument');
        const form = tg.calls[0].init.body;
        assert.ok(form instanceof FormData);
        assert.equal(form.get('chat_id'), FAKE_CHAT);
        assert.equal(form.get('parse_mode'), 'HTML');
        const caption = form.get('caption');
        assert.match(caption, /CINEDRIVE<\/b> 0\.1\.3/);
        assert.match(caption, /prepare_failed/);
        assert.match(caption, /2026-12-06T10:14:58/);
        const doc = form.get('document');
        assert.equal(doc.name, 'cinedrive-report-' + rep.reportId + '.json');
        const sent = JSON.parse(await doc.text());
        assert.equal(sent.reportId, rep.reportId);
        assert.deepEqual(sent.logs, rep.logs);
        // logs carry outcome and id only
        assert.deepEqual(logs.map(l => JSON.parse(l)), [{ evt: 'report', outcome: 'sent', id: rep.reportId }]);
    });
    it('escapes HTML in every caption value', async () => {
        const tg = mockTelegram();
        await run(post(report({ error: { code: '<b>x</b>', cause: 'a&b', title: '<a href="https://evil.example.test">t</a>' },
            versions: { core: '<i>', app: '"q"' } })), env(), tg);
        const caption = tg.calls[0].init.body.get('caption');
        assert.ok(caption.indexOf('<b>x</b>') < 0);
        assert.ok(caption.indexOf('<a ') < 0);
        assert.ok(caption.indexOf('<i>') < 0);
        assert.match(caption, /&lt;b&gt;x&lt;\/b&gt;/);
        assert.match(caption, /a&amp;b/);
        // only our own tags remain
        const tags = caption.match(/<\/?[a-z]+>/g) || [];
        for (const t of tags) assert.ok(['<b>', '</b>', '<code>', '</code>'].indexOf(t) >= 0, t);
    });
    it('caption stays under the Telegram limit with maximal fields', () => {
        const r = report({
            versions: { app: 'a'.repeat(64), core: 'c'.repeat(64), player: 'p'.repeat(64), platform: 'x'.repeat(32), node: 'n', openssl: 'o' },
            error: { code: '<'.repeat(64), cause: '&'.repeat(200), message: '>'.repeat(500), screen: 's'.repeat(64),
                operation: 'o'.repeat(64), at: 't'.repeat(40), title: '"'.repeat(200) },
            createdAt: 'z'.repeat(40), truncated: true
        });
        const c = buildCaption(r, 99);
        assert.ok(c.length <= CAPTION_MAX, String(c.length));
    });
    it('diagnostics report without an error', async () => {
        const tg = mockTelegram();
        const r = await run(post(report({ origin: 'diagnostics', error: null })), env(), tg);
        assert.equal(r.res.status, 200);
        assert.match(tg.calls[0].init.body.get('caption'), /Без ошибки/);
    });
    it('Telegram failure → 502 upstream; neither the token nor Telegram text reaches the client or the log', async () => {
        for (const opts of [{ status: 400 }, { status: 429 }, { throws: true }]) {
            const tg = mockTelegram(opts), logs = [], gate = fakeGate(), rep = report();
            const r = await run(post(rep), env(gate), tg, T0, logs);
            assert.equal(r.res.status, 502);
            assert.deepEqual(r.body, { ok: false, error: 'upstream' });
            const all = JSON.stringify(r.body) + logs.join('\n');
            assert.ok(all.indexOf(FAKE_TOKEN) < 0);
            assert.ok(all.indexOf('Bad Request') < 0);
            const st = gate.state();
            assert.equal(st.seen[rep.reportId], undefined, 'a failed send is not marked as seen');
            assert.equal(st.pending[rep.reportId], undefined, 'nor left in flight');
            const again = await run(post(rep), env(gate), mockTelegram(), T0);
            assert.equal(again.res.status, 200, 'the same report can be retried');
        }
    });
    it('a resent report id is answered as duplicate without a second message', async () => {
        const tg = mockTelegram(), gate = fakeGate(), rep = report();
        let r = await run(post(rep), env(gate), tg);
        assert.equal(r.res.status, 200);
        r = await run(post(rep), env(gate), tg);
        assert.deepEqual(r.body, { ok: true, id: rep.reportId, duplicate: true });
        assert.equal(tg.calls.length, 1);
        // remembered for 7 days, then forgotten
        r = await run(post(rep), env(gate), tg, T0 + (7 * 86400 + 60) * 1000);
        assert.equal(r.body.duplicate, undefined);
        assert.equal(tg.calls.length, 2);
    });
    it('default export works with the global fetch replaced', async () => {
        const saved = globalThis.fetch, tg = mockTelegram();
        globalThis.fetch = tg;
        try {
            const res = await worker.fetch(post(report()), env());
            assert.equal(res.status, 200);
            assert.equal(tg.calls.length, 1);
        } finally { globalThis.fetch = saved; }
    });
});

describe('rate limits (FAKE Durable Object)', () => {
    it('5 per IP per hour, then 429 with Retry-After until the next hour; other IPs pass', async () => {
        const gate = fakeGate(), tg = mockTelegram();
        for (let i = 0; i < 5; i++) assert.equal((await run(post(report()), env(gate), tg)).res.status, 200);
        const r = await run(post(report()), env(gate), tg);
        assert.equal(r.res.status, 429);
        assert.equal(r.body.scope, 'ip');
        assert.equal(r.body.retryAfter, 45 * 60);
        assert.equal(r.res.headers.get('retry-after'), String(45 * 60));
        assert.equal((await run(post(report(), { 'cf-connecting-ip': '203.0.113.9' }), env(gate), tg)).res.status, 200);
        assert.equal((await run(post(report()), env(gate), tg, T0 + 46 * 60 * 1000)).res.status, 200);
        assert.equal(tg.calls.length, 7);
    });
    it('50 per day for everyone', async () => {
        const gate = fakeGate(), tg = mockTelegram();
        for (let i = 0; i < 50; i++) {
            const r = await run(post(report(), { 'cf-connecting-ip': '10.0.' + Math.floor(i / 4) + '.' + i }), env(gate), tg);
            assert.equal(r.res.status, 200);
        }
        const r = await run(post(report(), { 'cf-connecting-ip': '192.0.2.200' }), env(gate), tg);
        assert.equal(r.res.status, 429);
        assert.equal(r.body.scope, 'global');
        assert.equal(tg.calls.length, 50);
    });
    it('limits come from vars; IPs are stored only as a keyed hash', async () => {
        const gate = fakeGate({ RL_PER_IP_HOUR: '1', RL_GLOBAL_DAY: '50' }), tg = mockTelegram();
        const e = env(gate, { RL_PER_IP_HOUR: '1' });
        assert.equal((await run(post(report()), e, tg)).res.status, 200);
        assert.equal((await run(post(report()), e, tg)).res.status, 429);
        const keys = Array.from(gate.data.values()).join(' ');
        assert.ok(keys.indexOf('198.51.100.7') < 0);
        assert.ok(keys.indexOf(await hashIp('198.51.100.7', FAKE_TOKEN)) >= 0);
        assert.notEqual(await hashIp('198.51.100.7', FAKE_TOKEN), await hashIp('198.51.100.7', 'other'));
    });
    it('invalid requests do not use the quota', async () => {
        const e = env(fakeGate({ RL_PER_IP_HOUR: '1', RL_GLOBAL_DAY: '50' }), { RL_PER_IP_HOUR: '1' });
        for (let i = 0; i < 3; i++) await run(post(report({ origin: 'bad' })), e);
        assert.equal((await run(post(report()), e)).res.status, 200);
    });
    it('a parallel burst from one client is counted one by one (atomic): exactly 5 pass', async () => {
        const gate = fakeGate(null, 5), tg = mockTelegram();
        const all = await Promise.all(Array.from({ length: 40 }, () => run(post(report()), env(gate), tg)));
        const codes = all.map(r => r.res.status);
        assert.equal(codes.filter(c => c === 200).length, 5, codes.join(','));
        assert.equal(codes.filter(c => c === 429).length, 35);
        assert.equal(tg.calls.length, 5);
        assert.equal(gate.state().dayN, 5);
    });
    it('a parallel burst from many clients stops at the global cap', async () => {
        const gate = fakeGate({ RL_PER_IP_HOUR: '5', RL_GLOBAL_DAY: '10' }, 5), tg = mockTelegram();
        const all = await Promise.all(Array.from({ length: 60 }, (x, i) =>
            run(post(report(), { 'cf-connecting-ip': '192.0.2.' + i }), env(gate, { RL_GLOBAL_DAY: '10' }), tg)));
        assert.equal(all.filter(r => r.res.status === 200).length, 10);
        assert.equal(tg.calls.length, 10);
    });
    it('the same report id sent twice at once goes out once; the second waits (429 busy) and then is a duplicate', async () => {
        const gate = fakeGate(null, 5), tg = mockTelegram(), rep = report();
        const both = await Promise.all([run(post(rep), env(gate), tg), run(post(rep), env(gate), tg)]);
        const codes = both.map(r => r.res.status).sort();
        assert.deepEqual(codes, [200, 429]);
        assert.equal(both.find(r => r.res.status === 429).body.scope, 'busy');
        assert.equal(tg.calls.length, 1);
        assert.equal((await run(post(rep), env(gate), tg)).body.duplicate, true);
    });
    it('IPv6 clients are limited per /64, IPv4-mapped addresses as IPv4', async () => {
        assert.equal(clientNetwork('2001:db8:1:2:aaaa::1'), clientNetwork('2001:0db8:0001:0002:ffff:1:2:3'));
        assert.equal(clientNetwork('2001:db8:1:2::9'), 'v6:2001:db8:1:2::/64');
        assert.notEqual(clientNetwork('2001:db8:1:2::1'), clientNetwork('2001:db8:1:3::1'));
        assert.equal(clientNetwork('::ffff:198.51.100.7'), clientNetwork('198.51.100.7'));
        assert.equal(clientNetwork('198.51.100.7'), 'v4:198.51.100.7');
        const gate = fakeGate(), tg = mockTelegram();
        for (let i = 1; i <= 5; i++) {
            assert.equal((await run(post(report(), { 'cf-connecting-ip': '2001:db8:1:2::' + i.toString(16) }), env(gate), tg)).res.status, 200);
        }
        const r = await run(post(report(), { 'cf-connecting-ip': '2001:db8:1:2:dead:beef:0:1' }), env(gate), tg);
        assert.equal(r.res.status, 429);
        assert.equal(r.body.scope, 'ip');
        assert.equal((await run(post(report(), { 'cf-connecting-ip': '2001:db8:1:3::1' }), env(gate), tg)).res.status, 200);
    });
});

describe('defence-in-depth scrubbing', () => {
    it('removes magnets, infohashes, key-shaped hex, bot tokens, URL userinfo and key query values', () => {
        const ih = 'c9e15763f722f23e98a29decdfae341b98d53056';
        const s = 'magnet:?xt=urn:btih:' + ih + '&dn=x hash ' + ih + ' key 0123456789abcdef0123456789abcdef ' +
            FAKE_TOKEN + ' http://user:pw@host.lan:8090/x?api_key=FIXTURE1&a=1 Bearer abcdefghijkl';
        const out = scrubString(s)[0];
        assert.ok(out.indexOf(ih) < 0);
        assert.ok(out.indexOf('0123456789abcdef0123456789abcdef') < 0);
        assert.ok(out.indexOf('FIXTURE_fake_token') < 0);
        assert.ok(out.indexOf('user:pw') < 0);
        assert.ok(out.indexOf('FIXTURE1') < 0);
        assert.ok(out.indexOf('abcdefghijkl') < 0);
        assert.match(out, /http:\/\/\[REDACTED\]@host\.lan:8090\/x\?api_key=\[REDACTED\]&a=1/);
    });
    it('v2 / base32 / glued hashes and urn:btih / urn:btmh in any case', () => {
        const cases = [
            'hash ' + 'a'.repeat(64), 'urn:btmh:1220' + 'b'.repeat(64), 'urn:btih:' + 'c'.repeat(40),
            'hash mfrggzdfmztwq2lknnwg23tpobyxe43u', 'hash MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U',
            'x_' + 'c'.repeat(40), 'id-' + 'D'.repeat(40) + '_y'
        ];
        for (const c of cases) {
            const out = scrubString(c)[0];
            assert.ok(!/[0-9a-f]{32}|[a-z2-7]{32}/i.test(out.replace('[REDACTED]', '')), c + ' → ' + out);
            assert.ok(out.indexOf('[REDACTED]') >= 0, c);
        }
        assert.equal(scrubString('ordinary text, port 8090')[1], 0);
    });
    it('keeps the report id, versions and ordinary text; counts redactions in the caption', async () => {
        const tg = mockTelegram();
        const rep = report({ reportId: '0123456789abcdef0123456789abcdef' });
        rep.logs.core.push('torrent ' + 'a'.repeat(40));
        await run(post(rep), env(), tg);
        const form = tg.calls[0].init.body;
        const sent = JSON.parse(await form.get('document').text());
        assert.equal(sent.reportId, rep.reportId);
        assert.equal(sent.logs.core[1], 'torrent [REDACTED]');
        assert.equal(sent.logs.core[0], rep.logs.core[0]);
        assert.deepEqual(sent.versions, rep.versions);
        assert.match(form.get('caption'), /Реле скрыло фрагментов: 1/);
    });
    it('scrubReport does not modify its input', () => {
        const rep = report({ net: { x: 'magnet:?xt=1' } });
        const copy = JSON.parse(JSON.stringify(rep));
        assert.equal(scrubReport(rep).redactions, 1);
        assert.deepEqual(rep, copy);
    });
});

describe('helpers', () => {
    it('escapeHtml and clip', () => {
        assert.equal(escapeHtml('<a&"b">'), '&lt;a&amp;&quot;b&quot;&gt;');
        assert.equal(clip('a\nb\u0000c', 10), 'a b c');
        assert.equal(clip('abcdef', 4), 'abc…');
        assert.equal(clip(null, 4), '');
    });
});
