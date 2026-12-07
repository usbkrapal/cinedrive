// SPDX-License-Identifier: MIT
'use strict';
// Loopback https -> http stream relay (packages/core/stream_proxy.js, ADR-0029). The upstream is a
// FAKE TorrServer-like https server on 127.0.0.1 with a throwaway self-signed certificate (given as
// the extra `ca`) and FIXTURE credentials. No real server, no car.
const assert = require('assert'), http = require('http'), https = require('https'), net = require('net');
const { describe, it, before, after } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { makeFakeCert } = require('../../networking/test/fake_tls');
const { createLogger, createMemorySink } = require('../../log/log');
const { createStreamProxy } = require('../stream_proxy');

/** Monotonic ms: a VM's wall clock may step back (Docker on the laptop: about 127 ms every 10 s). */
const monoMs = () => { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; };
const AUTH = 'Basic ' + Buffer.from('fixture-user:FIXTURE-fake-password').toString('base64');
const SIZE = 1048576 + 333;
const MEDIA = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) MEDIA[i] = (i * 31 + (i >> 8)) & 0xff;
const UPATH = '/stream/fake_movie.mkv?link=FIXTUREHASH&index=1&play';

/** FAKE TorrServer: /stream (Range), /slow (headers after ?ms), /hang (endless trickle), /redir,
 *  /nolen (no Content-Length: close-delimited, ?chunked, or ?short = 100 bytes missing). */
function startUpstream(cert) {
    const seen = [];
    const state = { seen: seen, hangClosed: 0, slowClosed: 0 };
    const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
        seen.push({ method: req.method, url: req.url, headers: req.headers });
        if (req.headers.authorization !== AUTH) { res.writeHead(401, { 'content-length': '0' }); res.end(); return; }
        const u = req.url;
        if (u.indexOf('/redir') === 0) { res.writeHead(302, { location: '/stream/x', 'content-length': '0' }); res.end(); return; }
        if (u.indexOf('/hang') === 0) {
            res.writeHead(206, { 'content-type': 'video/x-matroska', 'content-range': 'bytes 0-99999999/100000000', 'content-length': '100000000' });
            const t = setInterval(() => res.write(Buffer.alloc(1024, 7)), 20);
            res.on('close', () => { clearInterval(t); state.hangClosed++; });
            return;
        }
        if (u.indexOf('/nolen') === 0) {
            const m = /^bytes=(\d+)-$/.exec(req.headers.range || ''), s = m ? Number(m[1]) : 0;
            if (u.indexOf('chunked') < 0) res.removeHeader('transfer-encoding');
            const h = { connection: 'close' };
            if (m) h['content-range'] = 'bytes ' + s + '-' + (SIZE - 1) + '/' + SIZE;
            res.writeHead(m ? 206 : 200, h);
            res.write(MEDIA.slice(s, s + 1000));
            res.end(MEDIA.slice(s + 1000, u.indexOf('short') < 0 ? SIZE : SIZE - 100));
            return;
        }
        const delay = u.indexOf('/slow') === 0 ? Number(/ms=(\d+)/.exec(u)[1]) : 0;
        let gone = false;
        if (delay) req.socket.on('close', () => { gone = true; state.slowClosed++; });
        setTimeout(() => {
            if (gone) return;
            const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
            const h = { 'content-type': 'video/x-matroska', 'accept-ranges': 'bytes', etag: '"fixture-etag"', 'x-secret-upstream': 'nope' };
            if (!m) {
                h['content-length'] = String(SIZE);
                res.writeHead(200, h);
                if (req.method === 'HEAD') { res.end(); return; }
                res.end(MEDIA);
                return;
            }
            const s = Number(m[1]), e = m[2] === '' ? SIZE - 1 : Math.min(SIZE - 1, Number(m[2]));
            if (s >= SIZE) { res.writeHead(416, { 'content-range': 'bytes */' + SIZE, 'content-length': '0' }); res.end(); return; }
            h['content-range'] = 'bytes ' + s + '-' + e + '/' + SIZE;
            h['content-length'] = String(e - s + 1);
            res.writeHead(206, h);
            if (req.method === 'HEAD') { res.end(); return; }
            res.end(MEDIA.slice(s, e + 1));
        }, delay);
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
        state.origin = 'https://127.0.0.1:' + server.address().port;
        state.close = () => new Promise(r => { server.close(() => r()); setTimeout(r, 200); });
        state.server = server;
        resolve(state);
    }));
}

/** Player-like client: plain http, Connection: close. Resolves {status, headers, body}. */
function get(url, o) {
    o = o || {};
    return new Promise((resolve, reject) => {
        const u = new (require('url').URL)(url);
        const headers = Object.assign({ connection: 'close' }, o.headers || {});
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: o.method || 'GET', headers: headers, agent: false }, res => {
            if (o.onResponse) { o.onResponse(res, req); return; }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
        if (o.onRequest) o.onRequest(req, resolve, reject);
    });
}

/** Raw HTTP/1.1 GET over TCP, read until close: {head (lower case), body}. */
function rawGet(url, range) {
    return new Promise((resolve, reject) => {
        const u = new (require('url').URL)(url), chunks = [];
        const c = net.connect(Number(u.port), u.hostname, () => {
            c.write('GET ' + u.pathname + ' HTTP/1.1\r\nHost: ' + u.host + '\r\n' + (range ? 'Range: ' + range + '\r\n' : '') + 'Connection: close\r\n\r\n');
        });
        c.on('data', d => chunks.push(d));
        c.on('error', reject);
        c.on('close', () => {
            const all = Buffer.concat(chunks), i = all.indexOf('\r\n\r\n');
            resolve({ head: all.slice(0, i).toString('latin1').toLowerCase(), body: all.slice(i + 4) });
        });
    });
}

/** TCP connection that sends `text` (or nothing); .closed_ turns true when the relay ends it. */
function rawConn(port, text) {
    return new Promise((resolve, reject) => {
        const c = net.connect(port, '127.0.0.1', () => { if (text) c.write(text); resolve(c); });
        c.closed_ = false;
        c.on('error', reject);
        c.on('close', () => { c.closed_ = true; });
        c.resume();
    });
}

function waitFor(cond, ms) {
    const end = monoMs() + (ms || 3000);
    return new Promise((resolve, reject) => {
        (function poll() {
            if (cond()) { resolve(); return; }
            if (monoMs() > end) { reject(new Error('condition not met in time')); return; }
            setTimeout(poll, 20);
        })();
    });
}

describe('core/stream_proxy: https TorrServer relayed to the http-only player', () => {
    let cert, up, proxy, sink, log, now = 1000000;
    const clock = () => now;
    before(async function () {
        cert = makeFakeCert();
        if (!cert) this.skip('openssl CLI not available');
        up = await startUpstream(cert);
        sink = createMemorySink();
        log = createLogger({ name: 'test', level: 'DEBUG', sink: sink });
        proxy = createStreamProxy({ log: log, ca: cert.cert, clock: clock, headerTimeoutMs: 3000, idleTimeoutMs: 2000, maxPerToken: 2 });
    });
    after(async () => { if (proxy) await proxy.close(); if (up) await up.close(); if (cert) tmp.rmrf(cert.dir); });

    const reg = (path, name) => proxy.register({ url: up.origin + (path || UPATH), headers: { Authorization: AUTH, Range: 'bytes=5-' }, name: name });

    it('needsProxy() is true only for https URLs', () => {
        assert.strictEqual(proxy.needsProxy('https://ts.fake.test:8091/stream'), true);
        assert.strictEqual(proxy.needsProxy('HTTPS://ts.fake.test/'), true);
        assert.strictEqual(proxy.needsProxy('http://ts.fake.test:8090/stream'), false);
        assert.strictEqual(proxy.needsProxy(''), false);
    });

    it('register() gives a loopback http URL with a 256-bit token, no upstream detail in it', async () => {
        const r = await reg(UPATH, 'fake_movie.mkv');
        assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}\/fake_movie\.mkv$/.test(r.url), r.url);
        assert.ok(r.url.indexOf(r.token) > 0);
        assert.strictEqual(r.url.indexOf('FIXTURE'), -1);
        assert.ok(proxy.revoke(r.token));
    });

    it('register() refuses a non-http(s) URL and userinfo', async () => {
        for (const url of ['ftp://127.0.0.1/x', 'https://u:p@127.0.0.1/x', 'not a url']) {
            const e = await proxy.register({ url: url }).then(() => null, x => x);
            assert.ok(e && e.code === 'EINVAL', url);
        }
    });

    it('Range bytes=N- -> upstream 206 passed through (status, Content-Range, Content-Length, Content-Type, bytes)', async () => {
        const r = await reg();
        const start = 4096;
        const res = await get(r.url, { headers: { range: 'bytes=' + start + '-' } });
        assert.strictEqual(res.status, 206);
        assert.strictEqual(res.headers['content-range'], 'bytes ' + start + '-' + (SIZE - 1) + '/' + SIZE);
        assert.strictEqual(res.headers['content-length'], String(SIZE - start));
        assert.strictEqual(res.headers['content-type'], 'video/x-matroska');
        assert.strictEqual(res.headers['accept-ranges'], 'bytes');
        assert.strictEqual(res.headers.etag, '"fixture-etag"');
        assert.strictEqual(res.headers['x-secret-upstream'], undefined);
        assert.ok(res.body.equals(MEDIA.slice(start)), 'bytes differ');
        const last = up.seen[up.seen.length - 1];
        assert.strictEqual(last.url, UPATH);
        assert.strictEqual(last.headers.authorization, AUTH, 'Core adds the TorrServer credentials');
        assert.strictEqual(last.headers.range, 'bytes=' + start + '-', 'the player Range, not the registered one');
    });

    it('Range bytes=0- and bytes=N-M are forwarded as they came', async () => {
        const r = await reg();
        let res = await get(r.url, { headers: { range: 'bytes=0-' } });
        assert.strictEqual(res.status, 206);
        assert.strictEqual(up.seen[up.seen.length - 1].headers.range, 'bytes=0-');
        assert.strictEqual(res.body.length, SIZE);
        res = await get(r.url, { headers: { range: 'bytes=10-19' } });
        assert.strictEqual(res.status, 206);
        assert.strictEqual(res.headers['content-range'], 'bytes 10-19/' + SIZE);
        assert.ok(res.body.equals(MEDIA.slice(10, 20)));
    });

    it('no Range -> no Range upstream, 200 with the whole body', async () => {
        const r = await reg();
        const res = await get(r.url);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(up.seen[up.seen.length - 1].headers.range, undefined);
        assert.strictEqual(res.headers['content-length'], String(SIZE));
        assert.ok(res.body.equals(MEDIA));
    });

    it('upstream 416 is passed through', async () => {
        const r = await reg();
        const res = await get(r.url, { headers: { range: 'bytes=' + (SIZE + 10) + '-' } });
        assert.strictEqual(res.status, 416);
        assert.strictEqual(res.headers['content-range'], 'bytes */' + SIZE);
    });

    it('HEAD: upstream status and headers, no body', async () => {
        const r = await reg();
        const res = await get(r.url, { method: 'HEAD', headers: { range: 'bytes=100-' } });
        assert.strictEqual(res.status, 206);
        assert.strictEqual(res.headers['content-length'], String(SIZE - 100));
        assert.strictEqual(res.body.length, 0);
        assert.strictEqual(up.seen[up.seen.length - 1].method, 'HEAD');
        await waitFor(() => proxy.stats().active === 0);
    });

    it('slow upstream headers are waited for (headerTimeoutMs)', async () => {
        const r = await reg('/slow?ms=1500');
        const t0 = monoMs();
        const res = await get(r.url, { headers: { range: 'bytes=0-' } });
        assert.strictEqual(res.status, 206);
        assert.ok(monoMs() - t0 >= 1400);
        assert.strictEqual(res.body.length, SIZE);
    });

    it('no upstream headers within headerTimeoutMs -> 504', async () => {
        const p2 = createStreamProxy({ ca: cert.cert, headerTimeoutMs: 300 });
        try {
            const r = await p2.register({ url: up.origin + '/slow?ms=2000', headers: { Authorization: AUTH } });
            const res = await get(r.url, { headers: { range: 'bytes=0-' } });
            assert.strictEqual(res.status, 504);
        } finally { await p2.close(); }
    });

    it('the player disconnecting mid-body aborts the upstream request', async () => {
        const r = await reg('/hang');
        const before = up.hangClosed;
        await new Promise((resolve, reject) => get(r.url, {
            headers: { range: 'bytes=0-' },
            onResponse: (res, req) => {
                let n = 0;
                res.on('data', c => { n += c.length; if (n >= 4096) { req.abort(); resolve(); } });
                res.on('error', () => {});
            }
        }).catch(reject));
        await waitFor(() => up.hangClosed > before);
        await waitFor(() => proxy.stats().active === 0);
    });

    it('the player disconnecting while waiting for headers aborts the upstream request', async () => {
        const r = await reg('/slow?ms=8000');
        const closed0 = up.slowClosed;
        await new Promise(resolve => {
            get(r.url, { headers: { range: 'bytes=0-' }, onRequest: req => { req.on('error', () => {}); setTimeout(() => { req.abort(); resolve(); }, 300); } }).catch(() => {});
        });
        await waitFor(() => proxy.stats().active === 0, 1500);
        await waitFor(() => up.slowClosed > closed0, 1500);
    });

    it('unknown token, wrong Host, bad path -> 404; POST -> 405; other Range forms -> 416', async () => {
        const r = await reg();
        const bad = r.url.replace(/\/s\/[0-9a-f]{64}/, '/s/' + '0'.repeat(64));
        assert.strictEqual((await get(bad)).status, 404);
        assert.strictEqual((await get(r.url.replace(/\/s\/.*/, '/x'))).status, 404);
        assert.strictEqual((await get(r.url, { headers: { host: 'evil.fake.test' } })).status, 404);
        const post = await get(r.url, { method: 'POST' });
        assert.strictEqual(post.status, 405);
        assert.strictEqual(post.headers.allow, 'GET, HEAD');
        for (const rg of ['bytes=-500', 'bytes=0-1,5-9', 'items=0-', 'bytes=9-3']) {
            assert.strictEqual((await get(r.url, { headers: { range: rg } })).status, 416, rg);
        }
    });

    it('a revoked token -> 404', async () => {
        const r = await reg();
        assert.ok(proxy.revoke(r.token));
        assert.strictEqual((await get(r.url)).status, 404);
        assert.strictEqual(proxy.revoke(r.token), false);
    });

    it('a token expires after 6 h idle and after the max age; a request in use keeps it', async () => {
        const r = await reg();
        now += 5 * 3600000;
        assert.strictEqual((await get(r.url, { headers: { range: 'bytes=0-9' } })).status, 206, 'used within 6 h');
        now += 5 * 3600000;
        assert.strictEqual((await get(r.url, { headers: { range: 'bytes=0-9' } })).status, 206, '6 h counts from the last use');
        now += 6 * 3600000 + 1;
        assert.strictEqual((await get(r.url)).status, 404, 'idle 6 h');
        const r2 = await reg();
        for (let i = 0; i < 5; i++) { now += 5 * 3600000; await get(r2.url, { headers: { range: 'bytes=0-9' } }); }
        assert.strictEqual((await get(r2.url)).status, 404, 'past maxAgeMs (24 h)');
    });

    it('a wall-clock jump does not end a token or its running relay (default clock is monotonic)', async () => {
        const realNow = Date.now;
        let jump = 0;
        Date.now = () => realNow() + jump;      // before the proxy is created: it may keep a reference
        const p2 = createStreamProxy({ ca: cert.cert, sweepMs: 30 });
        try {
            const r = await p2.register({ url: up.origin + '/hang', headers: { Authorization: AUTH } });
            let ended = false;
            const req = await new Promise((resolve, reject) => get(r.url, {
                headers: { range: 'bytes=0-' },
                onResponse: (res, q) => { res.on('data', () => {}); res.on('error', () => {}); res.on('close', () => { ended = true; }); resolve(q); }
            }).catch(reject));
            jump = 25 * 3600000;
            await new Promise(resolve => setTimeout(resolve, 200));     // several sweeps
            assert.strictEqual(ended, false, 'the relay goes on');
            assert.strictEqual(p2.stats().tokens, 1);
            assert.strictEqual(p2.stats().active, 1);
            req.abort();
        } finally { Date.now = realNow; await p2.close(); }
    });

    it('connections without an accepted request are closed after requestTimeoutMs; a relay is not', async () => {
        const p2 = createStreamProxy({ ca: cert.cert, requestTimeoutMs: 300 });
        try {
            const r = await p2.register({ url: up.origin + '/hang', headers: { Authorization: AUTH } });
            const port = p2.stats().port;
            const relay = await rawConn(port, 'GET ' + r.url.replace(/^http:\/\/[^/]+/, '') + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nRange: bytes=0-\r\n\r\n');
            await waitFor(() => p2.stats().active === 1);
            const silent = await rawConn(port), partial = await rawConn(port, 'GET /s/');
            await waitFor(() => silent.closed_ && partial.closed_, 2000);
            await new Promise(resolve => setTimeout(resolve, 400));
            assert.strictEqual(relay.closed_, false, 'an accepted relay has no such limit');
            assert.strictEqual(p2.stats().active, 1);
            relay.destroy();
        } finally { await p2.close(); }
    });

    it('at most maxPending connections without a request stay open; the player still gets through', async () => {
        const p2 = createStreamProxy({ ca: cert.cert, maxPending: 4 });
        const conns = [];
        try {
            const r = await p2.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
            for (let i = 0; i < 40; i++) conns.push(await rawConn(p2.stats().port));
            await waitFor(() => conns.filter(c => !c.closed_).length <= 4);
            assert.strictEqual(conns[39].closed_, false, 'the oldest are closed, not the newest');
            assert.strictEqual((await get(r.url, { headers: { range: 'bytes=0-9' } })).status, 206);
        } finally { conns.forEach(c => c.destroy()); await p2.close(); }
    });

    it('upstream without Content-Length: never chunked to the player (it refuses chunked)', async () => {
        for (const path of ['/nolen', '/nolen?chunked']) {
            const r = await reg(path);
            let res = await rawGet(r.url, 'bytes=500-');
            assert.ok(/^http\/1\.1 206 /.test(res.head), res.head);
            assert.strictEqual(res.head.indexOf('transfer-encoding'), -1, path);
            assert.ok(res.head.indexOf('\r\ncontent-length: ' + (SIZE - 500)) > 0, 'length from Content-Range: ' + res.head);
            assert.ok(res.body.equals(MEDIA.slice(500)), path + ' 206 bytes differ');
            res = await rawGet(r.url);
            assert.ok(/^http\/1\.1 200 /.test(res.head), res.head);
            assert.strictEqual(res.head.indexOf('transfer-encoding'), -1, path);
            assert.strictEqual(res.head.indexOf('content-length'), -1, path);
            assert.ok(res.body.equals(MEDIA), path + ' 200 bytes differ');
        }
        const short = await rawGet((await reg('/nolen?short')).url, 'bytes=0-');
        assert.ok(short.head.indexOf('\r\ncontent-length: ' + SIZE) > 0);
        assert.strictEqual(short.body.length, SIZE - 100, 'a short body ends early, so the player sees the drop and reconnects');
    });

    it('at most maxPerToken upstream requests per token: the next one gets 503 + Retry-After', async () => {
        const r = await reg('/hang');
        const reqs = [];
        for (let i = 0; i < 2; i++) {
            await new Promise((resolve, reject) => get(r.url, { headers: { range: 'bytes=0-' }, onResponse: (res, req) => { res.on('data', () => {}); res.on('error', () => {}); reqs.push(req); resolve(); } }).catch(reject));
        }
        const res = await get(r.url, { headers: { range: 'bytes=0-' } });
        assert.strictEqual(res.status, 503);
        assert.strictEqual(res.headers['retry-after'], '1');
        const other = await reg();
        assert.strictEqual((await get(other.url, { headers: { range: 'bytes=0-9' } })).status, 206, 'the cap is per token');
        reqs.forEach(q => q.abort());
        await waitFor(() => proxy.stats().active === 0);
    });

    it('revoke() during a relay drops the player connection and the upstream request', async () => {
        const r = await reg('/hang');
        const before = up.hangClosed;
        let closed = false;
        await new Promise((resolve, reject) => get(r.url, {
            headers: { range: 'bytes=0-' },
            onResponse: res => { res.on('data', () => {}); res.on('error', () => {}); res.on('aborted', () => { closed = true; }); res.on('close', () => { closed = true; }); resolve(); }
        }).catch(reject));
        proxy.revoke(r.token);
        await waitFor(() => closed && up.hangClosed > before);
        await waitFor(() => proxy.stats().active === 0);
    });

    it('upstream redirect -> 502; upstream TLS failure (no ca) -> 502', async () => {
        const r = await reg('/redir');
        assert.strictEqual((await get(r.url)).status, 502);
        const p2 = createStreamProxy({ headerTimeoutMs: 3000 });
        try {
            const r2 = await p2.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
            assert.strictEqual((await get(r2.url)).status, 502, 'certificate verification stays on');
        } finally { await p2.close(); }
    });

    it('logs carry no URL, path, token, credentials or headers', async () => {
        const r = await reg();
        await get(r.url, { headers: { range: 'bytes=0-99' } });
        const text = sink.text();
        assert.ok(/stream proxy relay/.test(text), 'relays are logged');
        for (const bad of [r.token, r.token.slice(0, 16), '/stream', 'fake_movie', 'FIXTURE', 'Basic', 'Zml4dHVyZ', '127.0.0.1:' + up.origin.split(':').pop(), 'authorization']) {
            assert.strictEqual(text.indexOf(bad), -1, 'log contains ' + bad);
        }
    });

    it('close() ends every token and stops the listener', async () => {
        const p2 = createStreamProxy({ ca: cert.cert });
        const r = await p2.register({ url: up.origin + UPATH, headers: { Authorization: AUTH } });
        await p2.close();
        const e = await get(r.url).then(() => null, x => x);
        assert.ok(e && e.code === 'ECONNREFUSED', String(e && e.code));
        const e2 = await p2.register({ url: up.origin + UPATH }).then(() => null, x => x);
        assert.ok(e2 && e2.code === 'ECLOSED');
    });
});
