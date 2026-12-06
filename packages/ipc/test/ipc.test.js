// SPDX-License-Identifier: MIT
'use strict';
// packages/ipc: framing, schema validation, peer check, server/client over a real Unix socket.
const assert = require('assert'), net = require('net'), fs = require('fs'), path = require('path');
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { LineDecoder, encodeLine } = require('../ipc_framing');
const { validate, checkValue } = require('../ipc_schema');
const { createPeerCheck } = require('../ipc_peer');
const { createIpcServer, ipcError } = require('../ipc_server');
const { connectIpc } = require('../ipc_client');
const { createLogger, createMemorySink } = require('../../log/log');

describe('ipc/framing', () => {
    it('decodes lines split across chunks, including a split UTF-8 character', () => {
        const d = new LineDecoder();
        const buf = Buffer.from('{"a":"ж"}\n{"b":2}\r\n\n', 'utf8');
        const out = [];
        for (let i = 0; i < buf.length; i++) {
            const r = d.push(buf.slice(i, i + 1));
            assert.strictEqual(r.error, null);
            r.messages.forEach(m => out.push(m));
        }
        assert.deepStrictEqual(out, [{ a: 'ж' }, { b: 2 }]);
    });
    it('too_long for a long line with and without newline; the decoder then stays dead', () => {
        const d = new LineDecoder({ maxLine: 10 });
        assert.strictEqual(d.push('{"a":"12345678"}\n').error.code, 'too_long');
        assert.strictEqual(d.push('{}\n').error.code, 'too_long');
        const d2 = new LineDecoder({ maxLine: 10 });
        assert.strictEqual(d2.push('{"a":').error, null);
        assert.strictEqual(d2.push('"123456"').error.code, 'too_long');
        const exact = new LineDecoder({ maxLine: 10 });
        assert.deepStrictEqual(exact.push('{"a":"12"}\n').messages, [{ a: '12' }]);   // exactly 10 bytes
    });
    it('bad_json, bad_message, bad_utf8', () => {
        assert.strictEqual(new LineDecoder().push('{nope}\n').error.code, 'bad_json');
        assert.strictEqual(new LineDecoder().push('[1,2]\n').error.code, 'bad_message');
        assert.strictEqual(new LineDecoder().push('null\n').error.code, 'bad_message');
        assert.strictEqual(new LineDecoder().push(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a])).error.code, 'bad_utf8');
        const ok = new LineDecoder().push('{"a":"�"}\n');            // a real U+FFFD is fine
        assert.strictEqual(ok.error, null);
    });
    it('encodeLine adds one newline and enforces the cap', () => {
        assert.strictEqual(encodeLine({ a: 'x\ny' }).toString(), '{"a":"x\\ny"}\n');
        assert.throws(() => encodeLine({ a: 'x'.repeat(100) }, 50), e => e.code === 'too_long');
        assert.throws(() => encodeLine([1]), e => e.code === 'bad_message');
    });
});

describe('ipc/schema', () => {
    const fields = {
        title: { type: 'string', max: 5 },
        n: { type: 'int', min: 1, max: 3 },
        id: { type: 'uint32', optional: true },
        on: { type: 'bool', default: false },
        kind: { type: 'enum', values: ['movie', 'tv'] },
        url: { type: 'url', allowEmpty: true, optional: true },
        tags: { type: 'array', of: { type: 'string', max: 3 }, max: 2, optional: true },
        rect: { type: 'object', fields: { w: { type: 'int', min: 1 } }, strict: true, optional: true }
    };
    const base = { title: 'abc', n: 2, kind: 'tv' };
    const bad = (patch, field) => {
        const r = validate(fields, Object.assign({}, base, patch));
        assert.strictEqual(r.ok, false, JSON.stringify(patch));
        assert.strictEqual(r.field, field);
    };
    it('accepts valid input, fills defaults, drops unknown fields', () => {
        const r = validate(fields, Object.assign({ extra: 1, __proto__x: 2 }, base, { tags: ['a'], rect: { w: 3 } }));
        assert.deepStrictEqual(r, { ok: true, value: { title: 'abc', n: 2, on: false, kind: 'tv', tags: ['a'], rect: { w: 3 } } });
    });
    it('refuses wrong types without coercion, ranges, lengths, controls, enums, URLs, nested', () => {
        bad({ title: 5 }, 'title');
        bad({ title: 'toolong' }, 'title');
        bad({ title: 'a\u0000b' }, 'title');
        bad({ n: '2' }, 'n');
        bad({ n: 2.5 }, 'n');
        bad({ n: 4 }, 'n');
        bad({ id: -1 }, 'id');
        bad({ on: 'true' }, 'on');
        bad({ kind: 'person' }, 'kind');
        bad({ url: 'ftp://x/' }, 'url');
        bad({ url: 'http://user:pw@h/' }, 'url');
        bad({ url: 'http://h/ x' }, 'url');
        bad({ tags: ['a', 'b', 'c'] }, 'tags');
        bad({ tags: ['long'] }, 'tags[0]');
        bad({ rect: { w: 0 } }, 'rect.w');
        bad({ rect: { w: 1, h: 2 } }, 'rect.h');
        bad({ title: undefined }, 'title');
        assert.strictEqual(validate(fields, Object.assign({ x: 1 }, base), { strict: true }).ok, false);
        assert.strictEqual(checkValue({ type: 'url', httpsOnly: true }, 'http://h/').ok, false);
    });
});

describe('ipc/peer', () => {
    it('fails closed', () => {
        assert.strictEqual(createPeerCheck({ expectedUid: 5 })({}), false);
        assert.strictEqual(createPeerCheck({ expectedUid: 5, getPeerUid: () => 5 })({}), true);
        assert.strictEqual(createPeerCheck({ expectedUid: 5, getPeerUid: () => 6 })({}), false);
        assert.strictEqual(createPeerCheck({ expectedUid: 5, getPeerUid: () => { throw new Error('x'); } })({}), false);
        assert.strictEqual(createPeerCheck({ expectedUid: 5, getPeerUid: () => '5' })({}), false);
        assert.strictEqual(createPeerCheck({ expectedUid: [5, 7], getPeerUid: () => 7 })({}), true);
        assert.strictEqual(createPeerCheck({ allowUnchecked: true })({}), true);
    });
});

describe('ipc/server + client', () => {
    let dir, sock, srv, sink, aborted;
    const SECRET = 'FIXTURE-ipc-secret';
    function start(extra) {
        sink = createMemorySink();
        aborted = 0;
        srv = createIpcServer(Object.assign({
            path: sock, version: '9.9', caps: ['x'], allowAnyPeer: true, requestTimeoutMs: 300,
            log: createLogger({ name: 'test', level: 'TRACE', sink: sink }),
            commands: {
                echo: { schema: { text: { type: 'string', max: 100 } }, handle: a => ({ text: a.text }) },
                fail: { schema: {}, handle: () => { throw ipcError('not_found', 'no item'); } },
                crash: { schema: {}, handle: () => { throw new Error('internal detail ' + SECRET); } },
                slow: { schema: {}, handle: (a, ctx) => new Promise(r => { ctx.signal.addEventListener('abort', () => { aborted++; r(); }); }) },
                big: { schema: {}, handle: () => ({ s: 'x'.repeat(70000) }) },
                secret: { schema: { password: { type: 'string', max: 100 } }, handle: () => ({ set: true }) }
            }
        }, extra || {}));
        return srv.listen();
    }
    function rawConnect() {
        return new Promise((resolve, reject) => {
            const s = net.connect(sock);
            const lines = [];
            let buf = '';
            s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
            s.closedP = new Promise(r => s.on('close', r));
            s.lines = lines;
            s.on('error', () => {});
            s.on('connect', () => resolve(s));
            s.on('error', reject);
        });
    }
    beforeEach(() => { dir = tmp.mkdtemp('cd-ipc-'); sock = path.join(dir, 'c.sock'); });
    afterEach(async () => { if (srv) await srv.close(); srv = null; tmp.rmrf(dir); });

    it('hello, request/reply with ids, socket file is 0600', async () => {
        await start();
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(sock).mode & 0o777, 0o600);
        const c = await connectIpc({ path: sock, app: 'test', version: '1' });
        assert.deepStrictEqual([c.hello.proto, c.hello.version, c.hello.caps], [1, '9.9', ['x']]);
        const rs = await Promise.all([c.request('echo', { text: 'a' }), c.request('echo', { text: 'b' })]);
        assert.deepStrictEqual(rs, [{ text: 'a' }, { text: 'b' }]);
        c.close();
    });

    it('bad_args, unknown_cmd, handler codes, internal errors and timeouts keep the connection', async () => {
        await start();
        const c = await connectIpc({ path: sock });
        const codeOf = p => p.then(() => 'resolved', e => e.code + (e.detail ? ' ' + e.detail : ''));
        assert.strictEqual(await codeOf(c.request('echo', { text: 5 })), 'bad_args text: not a string');
        assert.strictEqual(await codeOf(c.request('nope', {})), 'unknown_cmd');
        assert.strictEqual(await codeOf(c.request('fail', {})), 'not_found no item');
        assert.strictEqual(await codeOf(c.request('crash', {})), 'internal');
        assert.strictEqual(await codeOf(c.request('slow', {})), 'timeout');
        assert.strictEqual(await codeOf(c.request('big', {})), 'too_large');
        assert.strictEqual(await codeOf(c.request('hello', { proto: 1 })), 'bad_state hello already done');
        assert.deepStrictEqual(await c.request('echo', { text: 'still up' }), { text: 'still up' });
        await c.request('secret', { password: SECRET });
        assert.ok(sink.text().indexOf(SECRET) < 0, 'arguments and handler errors are not logged in clear');
        assert.ok(sink.text().indexOf('ipc request') >= 0);
        c.close();
    });

    it('an oversize line closes the connection with too_long', async () => {
        await start();
        const s = await rawConnect();
        s.write('{"cmd":"hello","proto":1}\n');
        s.write('{"id":1,"cmd":"echo","text":"' + 'x'.repeat(70 * 1024) + '"}\n');
        await s.closedP;
        assert.deepStrictEqual(s.lines.map(l => l.ev + ':' + (l.code || '')), ['hello:', 'error:too_long']);
    });

    it('invalid JSON, a non-object, a missing id and no-hello-first close the connection', async () => {
        await start();
        const cases = [
            ['{"cmd":"hello","proto":1}\n{oops\n', 'bad_json'],
            ['{"cmd":"hello","proto":1}\n[1]\n', 'bad_message'],
            ['{"cmd":"hello","proto":1}\n{"cmd":"echo","text":"a"}\n', 'bad_message'],
            ['{"id":1,"cmd":"echo","text":"a"}\n', 'proto'],
            ['{"cmd":"hello","proto":2}\n', 'proto'],
            ['{"cmd":7}\n', 'bad_message']
        ];
        for (const pair of cases) {
            const s = await rawConnect();
            s.write(pair[0]);
            await s.closedP;
            const last = s.lines[s.lines.length - 1];
            assert.strictEqual(last.ev + ':' + last.code, 'error:' + pair[1], pair[0]);
        }
    });

    it('hello timeout closes idle peers', async () => {
        await start({ helloTimeoutMs: 100 });
        const s = await rawConnect();
        await s.closedP;
        assert.strictEqual(s.lines[0].code, 'hello_timeout');
    });

    it('a refused peer is closed before anything is read or answered', async () => {
        let asked = 0;
        await start({ allowAnyPeer: false, checkPeer: () => { asked++; return Promise.resolve(false); } });
        const s = await rawConnect();
        s.write('{"cmd":"hello","proto":1}\n');
        await s.closedP;
        assert.strictEqual(asked, 1);
        assert.deepStrictEqual(s.lines, []);
        srv.close(); srv = null;
        await start({ allowAnyPeer: false });            // no checkPeer at all: fail closed
        let e = null;
        try { await connectIpc({ path: sock, timeoutMs: 2000 }); } catch (x) { e = x; }
        assert.strictEqual(e.code, 'ECLOSED');
    });

    it('events carry seq; broadcast reaches ready clients; disconnect aborts running handlers', async () => {
        await start({ requestTimeoutMs: 5000 });
        const c = await connectIpc({ path: sock });
        const got = [];
        c.on('event', (name, m) => got.push(name + ':' + m.seq + ':' + m.v));
        srv.broadcast('status', { v: 1 });
        srv.broadcast('status', { v: 2 });
        await new Promise(r => setTimeout(r, 50));
        assert.deepStrictEqual(got, ['status:1:1', 'status:2:2']);
        c.request('slow', {}).catch(() => {});
        await new Promise(r => setTimeout(r, 50));
        c.close();
        await new Promise(r => setTimeout(r, 100));
        assert.strictEqual(aborted, 1);
    });

    it('a client that does not read is closed as slow_consumer; coalesced events do not pile up', async () => {
        await start({ maxQueue: 4 });
        const s = await rawConnect();
        s.write('{"cmd":"hello","proto":1}\n');
        await new Promise(r => setTimeout(r, 50));
        s.pause();
        const payload = 'y'.repeat(60000);
        const conn = Array.from(srv.connections)[0];
        for (let i = 0; i < 200 && !conn.closed; i++) conn.event('time', { p: payload }, { coalesce: true });
        assert.strictEqual(conn.closed, false, 'coalesced events replace each other');
        assert.ok(conn.queue.length <= 1);
        for (let i = 0; i < 200 && !conn.closed; i++) conn.event('log', { p: payload });
        assert.strictEqual(conn.closed, true);
        s.destroy();
    });

    it('coalescing keeps seq increasing on the wire (the newer event moves to the tail)', async () => {
        await start({ maxQueue: 50 });
        const s = await rawConnect();
        s.write('{"cmd":"hello","proto":1}\n');
        await new Promise(r => setTimeout(r, 50));
        s.pause();
        const conn = Array.from(srv.connections)[0];
        const payload = 'z'.repeat(60000);
        for (let i = 0; i < 100 && !conn.congested; i++) conn.event('fill', { p: payload });
        assert.ok(conn.congested);
        const base = conn.queue.length;
        conn.event('time', { t: 1 }, { coalesce: true });
        conn.event('status', { st: 'x' });
        conn.event('time', { t: 2 }, { coalesce: true });
        const tail = conn.queue.slice(base).map(q => JSON.parse(q.buf.toString()));
        assert.deepStrictEqual(tail.map(m => m.ev), ['status', 'time']);
        assert.strictEqual(tail[1].t, 2);
        assert.ok(tail[0].seq < tail[1].seq);
        s.resume();
        const seqs = [];
        await new Promise(r => { const t = setInterval(() => { if (s.lines.some(l => l.ev === 'time')) { clearInterval(t); r(); } }, 20); });
        s.lines.forEach(l => { if (typeof l.seq === 'number') seqs.push(l.seq); });
        for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'seq ' + seqs[i] + ' after ' + seqs[i - 1]);
        s.destroy();
    });

    it('a request timeout aborts the handler signal and keeps its slot until the handler settles', async () => {
        let release = null, reason = null;
        await start({ maxInflight: 1, commands: {
            echo: { schema: { text: { type: 'string', max: 100 } }, handle: a => ({ text: a.text }) },
            stuck: { schema: {}, handle: (a, ctx) => new Promise(r => {
                ctx.signal.addEventListener('abort', () => { reason = ctx.signal.reason; });
                release = r;                           // ignores the abort on purpose
            }) }
        } });
        const c = await connectIpc({ path: sock });
        const codeOf = p => p.then(() => 'resolved', e => e.code);
        assert.strictEqual(await codeOf(c.request('stuck', {})), 'timeout');
        assert.strictEqual(reason, 'timeout');
        assert.strictEqual(await codeOf(c.request('echo', { text: 'a' })), 'busy');
        release();
        await new Promise(r => setTimeout(r, 20));
        assert.deepStrictEqual(await c.request('echo', { text: 'b' }), { text: 'b' });
        c.close();
    });
});
