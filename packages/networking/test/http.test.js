// SPDX-License-Identifier: MIT
'use strict';
// packages/networking/http.js against loopback fake servers (plain and self-signed TLS).
const assert = require('assert'), zlib = require('zlib'), net = require('net');
const Writable = require('stream').Writable;
const { describe, it, before, after } = require('../../../test/run');
const H = require('../http');
const { createCancelSource } = require('../cancel_token');
const { startFakeServer } = require('./fake_servers');
const { makeFakeCert } = require('./fake_tls');
const tmp = require('../../../test/lib/tmp');

const FAKE_KEY = 'FIXTURE-fake-api-key';
const FAKE_AUTH = 'Basic RklYVFVSRS1mYWtl'; // base64("FIXTURE-fake")

function expectCode(p, code) {
    return p.then(() => { throw new Error('expected rejection with ' + code); }, e => {
        assert.strictEqual(e.code, code, 'got ' + e.code + ': ' + e.message);
        return e;
    });
}

function routes(req, res, fake) {
    const u = req.url;
    if (u === '/json') { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); return; }
    if (u.split('?')[0] === '/echo') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ method: req.method, headers: req.headers, body: fake.requests[fake.requests.length - 1].body.toString() })); return; }
    if (u === '/401') { res.statusCode = 401; res.setHeader('www-authenticate', 'Basic realm="x"'); res.end('no'); return; }
    if (u === '/hang') return;                                          // never answers
    if (u === '/drip') { res.writeHead(200); const t = setInterval(() => res.write('x'), 50); res.on('close', () => clearInterval(t)); return; }
    if (u === '/big-declared') { res.setHeader('content-length', String(1024 * 1024)); res.end(Buffer.alloc(1024 * 1024)); return; }
    if (u === '/big-chunked') { res.writeHead(200); for (let i = 0; i < 64; i++) res.write(Buffer.alloc(16 * 1024)); res.end(); return; }
    if (u === '/gzip') { res.setHeader('content-encoding', 'gzip'); res.end(zlib.gzipSync(Buffer.from('hello gzip'))); return; }
    if (u === '/gzip-bomb') { res.setHeader('content-encoding', 'gzip'); res.end(zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024))); return; }
    if (u === '/reset') { res.writeHead(200, { 'content-length': '1000' }); res.write('partial'); setTimeout(() => req.socket.destroy(), 20); return; }
    if (u.indexOf('/redir-same') === 0) { res.writeHead(302, { location: '/echo' }); res.end(); return; }
    if (u.indexOf('/redir-loop') === 0) { res.writeHead(302, { location: '/redir-loop' }); res.end(); return; }
    if (u === '/redir-303') { res.writeHead(303, { location: '/echo' }); res.end(); return; }
    if (u === '/redir-307') { res.writeHead(307, { location: '/echo' }); res.end(); return; }
    if (u === '/redir-ftp') { res.writeHead(302, { location: 'ftp://127.0.0.1/x' }); res.end(); return; }
    if (u === '/flaky') { fake.flaky = (fake.flaky || 0) + 1; if (fake.flaky < 3) { res.statusCode = 503; res.end('busy'); } else res.end('ok'); return; }
    if (u === '/retry-after') { fake.ra = (fake.ra || 0) + 1; if (fake.ra < 2) { res.statusCode = 429; res.setHeader('retry-after', '2'); res.end(); } else res.end('ok'); return; }
    if (u === '/always503') { res.statusCode = 503; res.end(); return; }
    if (u === '/ra0') { fake.ra0 = (fake.ra0 || 0) + 1; if (fake.ra0 < 2) { res.statusCode = 503; res.setHeader('retry-after', '0'); res.end(); } else res.end('ok'); return; }
    if (u === '/ra-long') { res.statusCode = 429; res.setHeader('retry-after', '120'); res.end(); return; }
    if (u.indexOf('/late-tail/') === 0) {
        // full body announced; the last 50 bytes come 30 ms later
        const size = Number(u.slice('/late-tail/'.length));
        res.writeHead(200, { 'content-length': String(size) });
        res.write(Buffer.alloc(size - 50, 1));
        setTimeout(() => res.end(Buffer.alloc(50, 1)), 30);
        return;
    }
    if (u === '/bytes' || u === '/bytes-norange') {
        const data = Buffer.alloc(1000);
        for (let i = 0; i < data.length; i++) data[i] = i & 255;
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        if (!m || u === '/bytes-norange') { res.writeHead(200, { 'content-length': String(data.length) }); res.end(data); return; }
        const s = Number(m[1]), e = m[2] ? Math.min(Number(m[2]), 999) : 999;
        res.writeHead(206, { 'content-range': 'bytes ' + s + '-' + e + '/1000', 'content-length': String(e - s + 1) });
        res.end(data.slice(s, e + 1));
        return;
    }
    if (u === '/bad-range') { res.writeHead(206, { 'content-range': 'bytes 5-9/1000' }); res.end('xxxxx'); return; }
    if (u === '/stall-body') { res.writeHead(200); res.write('abc'); return; }
    res.statusCode = 404; res.end('nf');
}

describe('networking/http: request', () => {
    let a, b;
    before(async () => {
        a = await startFakeServer(routes);
        b = await startFakeServer(routes);
        // cross-origin redirects: a -> b
        a.server.removeAllListeners('request');
        a.server.on('request', (req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                a.requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
                if (req.url === '/to-b') { res.writeHead(302, { location: b.origin + '/echo?api_key=' + FAKE_KEY + '&ApiKey=x&q=keep' }); res.end(); return; }
                if (req.url === '/to-b-host') { res.writeHead(302, { location: b.origin + '/echo' }); res.end(); return; }
                if (req.url === '/to-b-userinfo') { res.writeHead(307, { location: 'http://user:pw@127.0.0.1:' + b.port + '/echo' }); res.end(); return; }
                routes(req, res, a);
            });
        });
    });
    after(async () => { await a.close(); await b.close(); H.destroyAgents(); });

    it('GET returns status, lower-case headers and a Buffer body', async () => {
        const r = await H.request({ url: a.origin + '/json' });
        assert.strictEqual(r.status, 200);
        assert.ok(Buffer.isBuffer(r.body));
        assert.deepStrictEqual(JSON.parse(r.body.toString()), { ok: true });
        assert.strictEqual(r.headers['content-type'], 'application/json');
    });

    it('sends JSON bodies and a non-browser user agent', async () => {
        const r = await H.request({ method: 'POST', url: a.origin + '/echo', body: { action: 'get' } });
        const echo = JSON.parse(r.body.toString());
        assert.strictEqual(echo.method, 'POST');
        assert.strictEqual(echo.body, '{"action":"get"}');
        assert.strictEqual(echo.headers['content-type'], 'application/json');
        assert.strictEqual(echo.headers['user-agent'], 'cinedrive');
    });

    it('resolves non-2xx statuses (providers map them)', async () => {
        const r = await H.request({ url: a.origin + '/401' });
        assert.strictEqual(r.status, 401);
        assert.strictEqual(r.body.toString(), 'no');
    });

    it('decodes gzip', async () => {
        const r = await H.request({ url: a.origin + '/gzip' });
        assert.strictEqual(r.body.toString(), 'hello gzip');
    });

    it('ETIMEDOUT when the server never answers', async () => {
        const t = Date.now();
        await expectCode(H.request({ url: a.origin + '/hang', timeoutMs: 150 }), 'ETIMEDOUT');
        assert.ok(Date.now() - t < 2000);
    });

    it('ETIMEDOUT covers the body too (slow drip)', () => expectCode(H.request({ url: a.origin + '/drip', timeoutMs: 200 }), 'ETIMEDOUT'));

    it('ECANCELED when the signal aborts during the request, and for an aborted signal', async () => {
        const src = createCancelSource();
        setTimeout(() => src.cancel('left screen'), 50);
        await expectCode(H.request({ url: a.origin + '/hang', signal: src.token }), 'ECANCELED');
        await expectCode(H.request({ url: a.origin + '/json', signal: src.token }), 'ECANCELED');
    });

    it('ETOOBIG for a declared, a chunked and a decompressed body over maxBytes', async () => {
        await expectCode(H.request({ url: a.origin + '/big-declared', maxBytes: 1000 }), 'ETOOBIG');
        await expectCode(H.request({ url: a.origin + '/big-chunked', maxBytes: 100000 }), 'ETOOBIG');
        await expectCode(H.request({ url: a.origin + '/gzip-bomb', maxBytes: 1024 * 1024 }), 'ETOOBIG');
        const ok = await H.request({ url: a.origin + '/big-chunked', maxBytes: 2 * 1024 * 1024 });
        assert.strictEqual(ok.body.length, 64 * 16 * 1024);
    });

    it('ENET for a refused connection and for a connection reset mid-body', async () => {
        const port = await new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
        const e = await expectCode(H.request({ url: 'http://127.0.0.1:' + port + '/x', timeoutMs: 3000 }), 'ENET');
        assert.ok(e.message.indexOf('/x') < 0, 'message must not carry the path');
        await expectCode(H.request({ url: a.origin + '/reset', timeoutMs: 3000 }), 'ENET');
    });

    it('EHTTP for bad options: scheme, userinfo, GET body, disabling TLS verification', async () => {
        await expectCode(H.request({ url: 'ftp://127.0.0.1/x' }), 'EHTTP');
        await expectCode(H.request({ url: 'not a url' }), 'EHTTP');
        await expectCode(H.request({ url: 'http://user:pw@127.0.0.1:1/' }), 'EHTTP');
        await expectCode(H.request({ url: a.origin + '/json', body: 'x' }), 'EHTTP');
        await expectCode(H.request({ url: a.origin + '/json', rejectUnauthorized: false }), 'EHTTP');
        await expectCode(H.request({ url: a.origin + '/json', headers: { 'x-a': 'b\r\nInjected: 1' } }), 'EHTTP');
    });

    it('same-origin redirect keeps credentials', async () => {
        const r = await H.request({ url: a.origin + '/redir-same', headers: { Authorization: FAKE_AUTH } });
        const echo = JSON.parse(r.body.toString());
        assert.strictEqual(echo.headers.authorization, FAKE_AUTH);
        assert.strictEqual(r.url, a.origin + '/echo');
    });

    it('cross-origin redirect drops Authorization, Cookie, X-Api-Key and api_key/apikey params', async () => {
        const before = b.requests.length;
        const r = await H.request({ url: a.origin + '/to-b', headers: { Authorization: FAKE_AUTH, Cookie: 'sid=FIXTURE', 'X-Api-Key': FAKE_KEY, 'X-Other': 'kept' } });
        assert.strictEqual(r.status, 200);
        const seen = b.requests[before];
        assert.strictEqual(seen.headers.authorization, undefined);
        assert.strictEqual(seen.headers.cookie, undefined);
        assert.strictEqual(seen.headers['x-api-key'], undefined);
        assert.strictEqual(seen.headers['x-other'], 'kept');
        assert.strictEqual(seen.url, '/echo?q=keep');
        assert.ok(JSON.stringify(seen).indexOf(FAKE_KEY) < 0);
    });

    it('cross-origin redirect drops userinfo from Location and extra sensitive headers', async () => {
        const before = b.requests.length;
        await H.request({ method: 'POST', url: a.origin + '/to-b-userinfo', body: 'x', headers: { 'X-Session': 'FIXTURE' }, sensitiveHeaders: ['X-Session'] });
        const seen = b.requests[before];
        assert.strictEqual(seen.headers.authorization, undefined);
        assert.strictEqual(seen.headers['x-session'], undefined);
        assert.strictEqual(seen.method, 'POST');   // 307 keeps method and body
        assert.strictEqual(seen.body.toString(), 'x');
    });

    it('cross-origin redirect drops a caller-set Host header; same-origin keeps it', async () => {
        const before = b.requests.length;
        await H.request({ url: a.origin + '/to-b-host', headers: { Host: 'vhost.fake.test' } });
        assert.strictEqual(b.requests[before].headers.host, '127.0.0.1:' + b.port);
        const r = await H.request({ url: a.origin + '/redir-same', headers: { Host: 'vhost.fake.test' } });
        assert.strictEqual(JSON.parse(r.body.toString()).headers.host, 'vhost.fake.test');
    });

    it('a non-array sensitiveHeaders is EHTTP, not a TypeError', async () => {
        await expectCode(H.request({ url: a.origin + '/json', sensitiveHeaders: 'x-session' }), 'EHTTP');
        await expectCode(H.request({ url: a.origin + '/json', sensitiveHeaders: [1] }), 'EHTTP');
    });

    it('303 turns POST into GET without body; too many redirects and non-http targets are EHTTP', async () => {
        const r = await H.request({ method: 'POST', url: a.origin + '/redir-303', body: 'abc' });
        assert.strictEqual(JSON.parse(r.body.toString()).method, 'GET');
        await expectCode(H.request({ url: a.origin + '/redir-loop', maxRedirects: 3 }), 'EHTTP');
        await expectCode(H.request({ url: a.origin + '/redir-ftp' }), 'EHTTP');
        const raw = await H.request({ url: a.origin + '/redir-same', followRedirects: false });
        assert.strictEqual(raw.status, 302);
    });

    it('reuses keep-alive connections', async () => {
        const c = await startFakeServer(routes);
        try {
            for (let i = 0; i < 3; i++) await H.request({ url: c.origin + '/json' });
            assert.strictEqual(c.connections, 1);
        } finally { await c.close(); }
    });
});

describe('networking/http: retry', () => {
    let a;
    before(async () => { a = await startFakeServer(routes); });
    after(async () => { await a.close(); });
    const fastSleep = delays => ms => { delays.push(ms); return Promise.resolve(); };

    it('retries idempotent GET on 503 with backoff, then succeeds', async () => {
        const delays = [];
        const r = await H.requestWithRetry({ url: a.origin + '/flaky' }, { retries: 3, baseMs: 100, random: () => 0.5, sleep: fastSleep(delays) });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(delays, [50, 100]);   // full jitter 0.5 * 100 * 2^n
    });

    it('honours Retry-After', async () => {
        const delays = [];
        const r = await H.requestWithRetry({ url: a.origin + '/retry-after' }, { retries: 2, sleep: fastSleep(delays) });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(delays, [2000]);
    });

    it('Retry-After: 0 retries at once; a Retry-After above maxMs returns the response unretried', async () => {
        const delays = [];
        const r = await H.requestWithRetry({ url: a.origin + '/ra0' }, { retries: 2, sleep: fastSleep(delays) });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(delays, [0]);
        const n = a.requests.length;
        const r2 = await H.requestWithRetry({ url: a.origin + '/ra-long' }, { retries: 3, maxMs: 10000, sleep: fastSleep(delays) });
        assert.strictEqual(r2.status, 429);
        assert.strictEqual(a.requests.length - n, 1);
        assert.deepStrictEqual(delays, [0]);
    });

    it('does not retry POST unless marked idempotent; returns the last response after retries', async () => {
        const delays = [];
        const n = a.requests.length;
        const r = await H.requestWithRetry({ method: 'POST', url: a.origin + '/always503', body: 'x' }, { retries: 3, sleep: fastSleep(delays) });
        assert.strictEqual(r.status, 503);
        assert.strictEqual(a.requests.length - n, 1);
        const r2 = await H.requestWithRetry({ method: 'POST', idempotent: true, url: a.origin + '/always503', body: 'x' }, { retries: 2, sleep: fastSleep(delays) });
        assert.strictEqual(r2.status, 503);
        assert.strictEqual(a.requests.length - n, 4);
    });

    it('retries ENET and never ECANCELED', async () => {
        const delays = [];
        await expectCode(H.requestWithRetry({ url: 'http://127.0.0.1:1/x', timeoutMs: 2000 }, { retries: 2, sleep: fastSleep(delays) }), 'ENET');
        assert.strictEqual(delays.length, 2);
        const src = createCancelSource();
        src.cancel();
        await expectCode(H.requestWithRetry({ url: a.origin + '/flaky', signal: src.token }, { retries: 5, sleep: fastSleep(delays) }), 'ECANCELED');
    });

    it('createHttpClient merges defaults and limits concurrency', async () => {
        const client = H.createHttpClient({ concurrency: 1, retry: false, defaults: { headers: { 'X-Default': 'd' }, timeoutMs: 5000 } });
        const rs = await Promise.all([client.request({ url: a.origin + '/echo', method: 'POST', body: '1' }), client.request({ url: a.origin + '/echo', method: 'POST', body: '2' })]);
        rs.forEach(r => assert.strictEqual(JSON.parse(r.body.toString()).headers['x-default'], 'd'));
    });

    it('createHttpClient: a call with retry: false makes one attempt (the client still retries others)', async () => {
        const client = H.createHttpClient({ concurrency: 2, retry: { retries: 3, baseMs: 1, random: () => 0 } });
        a.flaky = 0;
        const one = await client.request({ url: a.origin + '/flaky', retry: false });
        assert.strictEqual(one.status, 503);
        assert.strictEqual(a.flaky, 1, 'one attempt only');
        a.flaky = 0;
        const many = await client.request({ url: a.origin + '/flaky' });
        assert.strictEqual(many.status, 200);
        assert.strictEqual(a.flaky, 3);
    });
});

describe('networking/http: stream with Range', () => {
    let a;
    before(async () => { a = await startFakeServer(routes); });
    after(async () => { await a.close(); });
    const collect = s => new Promise((resolve, reject) => { const c = []; s.on('data', d => c.push(d)); s.on('end', () => resolve(Buffer.concat(c))); s.on('error', reject); });

    it('206 with Content-Range from an offset', async () => {
        const r = await H.stream({ url: a.origin + '/bytes', start: 500 });
        assert.strictEqual(r.status, 206);
        assert.deepStrictEqual(r.range, { start: 500, end: 999, total: 1000 });
        assert.strictEqual(a.requests[a.requests.length - 1].headers.range, 'bytes=500-');
        const body = await collect(r.body);
        assert.strictEqual(body.length, 500);
        assert.strictEqual(body[0], 500 & 255);
    });

    it('bounded range and full 200 from 0', async () => {
        const r = await H.stream({ url: a.origin + '/bytes', start: 10, end: 19 });
        assert.strictEqual((await collect(r.body)).length, 10);
        const full = await H.stream({ url: a.origin + '/bytes' });
        assert.strictEqual(full.status, 200);
        assert.deepStrictEqual(full.range, { start: 0, end: 999, total: 1000 });
        assert.strictEqual((await collect(full.body)).length, 1000);
    });

    it('EHTTP when the server ignores Range or answers a different range', async () => {
        await expectCode(H.stream({ url: a.origin + '/bytes-norange', start: 100 }), 'EHTTP');
        await expectCode(H.stream({ url: a.origin + '/bad-range', start: 100 }), 'EHTTP');
    });

    it('idle timeout, cancellation and size cap error the body stream', async () => {
        const r = await H.stream({ url: a.origin + '/stall-body', idleTimeoutMs: 150 });
        await expectCode(collect(r.body), 'ETIMEDOUT');
        const src = createCancelSource();
        const r2 = await H.stream({ url: a.origin + '/drip', signal: src.token });
        setTimeout(() => src.cancel(), 120);
        await expectCode(collect(r2.body), 'ECANCELED');
        const r3 = await H.stream({ url: a.origin + '/bytes', maxBytes: 100 });
        await expectCode(collect(r3.body), 'ETOOBIG');
        await expectCode(H.stream({ url: a.origin + '/hang', timeoutMs: 100 }), 'ETIMEDOUT');
    });

    it('a slow consumer that attaches late gets the complete body, never "truncated"', async function () {
        this.timeout(30000);
        for (const size of [65636, 196708, 200000, 1000007]) {
            const r = await H.stream({ url: a.origin + '/late-tail/' + size });
            const got = await new Promise((resolve, reject) => {
                let n = 0;
                const w = new Writable({ highWaterMark: 1, write: (c, e, cb) => { n += c.length; setTimeout(cb, 1); } });
                w.on('finish', () => resolve(n));
                r.body.on('error', reject);
                setTimeout(() => r.body.pipe(w), 200);
            });
            assert.strictEqual(got, size);
            assert.strictEqual(r.body.failed, undefined);
        }
    });

    it('a body cut short is still ENET', async () => {
        const r = await H.stream({ url: a.origin + '/reset' });
        await expectCode(collect(r.body), 'ENET');
    });

    it('a paused consumer is not idle', async () => {
        const r = await H.stream({ url: a.origin + '/bytes', idleTimeoutMs: 100 });
        await new Promise(res => setTimeout(res, 300));   // nobody reads for 3x the idle timeout
        assert.strictEqual((await collect(r.body)).length, 1000);
    });
});

describe('networking/http: TLS verification', () => {
    let cert, s, plain;
    before(async function () {
        cert = makeFakeCert();
        if (!cert) this.skip('openssl CLI not available');
        s = await startFakeServer(routes, cert);
        plain = await startFakeServer(routes);
        s.server.removeAllListeners('request');
        s.server.on('request', (req, res) => {
            if (req.url === '/to-http') { res.writeHead(302, { location: plain.origin + '/json' }); res.end(); return; }
            routes(req, res, s);
        });
    });
    after(async () => { if (s) await s.close(); if (plain) await plain.close(); if (cert) tmp.rmrf(cert.dir); });

    it('a self-signed server fails verification with ENET (tls: true)', async () => {
        const e = await expectCode(H.request({ url: s.origin + '/json', timeoutMs: 5000 }), 'ENET');
        assert.strictEqual(e.tls, true, e.message);
    });

    it('rejectUnauthorized:false cannot turn verification off', () => expectCode(H.request({ url: s.origin + '/json', rejectUnauthorized: false }), 'EHTTP'));

    it('the same server verifies when its certificate is given as a trust anchor (ca)', async () => {
        const r = await H.request({ url: s.origin + '/json', ca: cert.cert, timeoutMs: 5000 });
        assert.strictEqual(r.status, 200);
    });

    it('https -> http redirect is refused', () => expectCode(H.request({ url: s.origin + '/to-http', ca: cert.cert }), 'EHTTP'));

    it('stream() verifies too', async () => {
        const e = await expectCode(H.stream({ url: s.origin + '/bytes' }), 'ENET');
        assert.strictEqual(e.tls, true);
    });
});
