// SPDX-License-Identifier: MIT
'use strict';
// dev/emu_patches/video/server.js: the renderer's VIDEO rules in the emulator (path, owner, link,
// 4 videos, 12 MiB), ERROR to the app, frame reads and the HTTP routes the page uses.
const fs = require('fs'), path = require('path'), assert = require('assert');
const { describe, it, before, after } = require('../run');
const tmp = require('../lib/tmp');
const mgvf = require('../../dev/mgvf/mgvf');
const server = require('../../dev/emu_patches/video/server');

function payload(id, p) { return mgvf.encodeVideoMessage(id, p).slice(8); }
function host(dir) {
    const h = { sent: [], logs: [] };
    h.api = server.create({ shmDir: dir, toApp: b => h.sent.push(b), log: (l, s) => h.logs.push([l, s]) });
    h.errors = () => h.sent.filter(b => b.readUInt32LE(0) === 103).map(b => b.slice(8, 8 + b.readUInt32LE(4)).toString('utf8').replace(/\0+$/, ''));
    return h;
}
/** a fake http response collecting status, headers and body */
function fakeRes() {
    const r = { code: 0, headers: null, body: null };
    r.writeHead = (c, hd) => { r.code = c; r.headers = hd; };
    r.end = b => { r.body = b; if (r.onEnd) r.onEnd(); };
    return r;
}

describe('video server (emulator)', () => {
    let dir, w1, w2;
    const conn = { id: 'c1' };
    before(() => {
        dir = tmp.mkdtemp('cinedrive-shm-');
        w1 = new mgvf.Writer(path.join(dir, 'mgu-video-one'), { w: 32, h: 16, nslot: 3, matrix: 1, range: 0 });
        w2 = new mgvf.Writer(path.join(dir, 'mgu-video-big'), { w: 2048, h: 2048, nslot: 1 });
    });
    after(() => { w1.close(); w2.close(); tmp.rmrf(dir); });

    it('accepts a good file: no ERROR, frames read after the first write only', () => {
        const h = host(dir);
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-one'));
        assert.deepStrictEqual(h.errors(), []);
        assert.strictEqual(h.api.read(1, -1).status, 'empty');
        w1.write(Buffer.alloc(mgvf.frameSize(32, 16), 77));
        const r = h.api.read(1, -1);
        assert.strictEqual(r.status, 'frame');
        assert.strictEqual(r.frame[0], 77);
        assert.strictEqual(h.api.read(1, r.header.seq).status, 'unchanged');
        assert.strictEqual(h.api.read(5, -1).status, 'none');
        const st = h.api.state();
        assert.deepStrictEqual([st.videos[0].w, st.videos[0].h, st.videos[0].error], [32, 16, null]);
    });

    const bad = [
        ['a path outside /dev/shm/mgu-video-', '/tmp/mgu-video-one', /path is not/],
        ['a name starting with "."', '/dev/shm/mgu-video-.x', /starts with/],
        ['traversal', '/dev/shm/mgu-video-a/../../x', /outside/],
        ['a missing file', '/dev/shm/mgu-video-none', /no such file/]
    ];
    bad.forEach(c => it('ERROR for ' + c[0] + '; the app stays connected and op 19 draws nothing', () => {
        const h = host(dir);
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, c[1]));
        const e = h.errors();
        assert.strictEqual(e.length, 1);
        assert.ok(c[2].test(e[0]), e[0]);
        assert.strictEqual(h.api.read(1, -1).status, 'failed');
    }));

    it('ERROR for a symbolic link (opened without following links)', function () {
        const link = path.join(dir, 'mgu-video-link');
        try { fs.symlinkSync(path.join(dir, 'mgu-video-one'), link); } catch (e) { this.skip('no symlinks here'); }
        const h = host(dir);
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-link'));
        assert.ok(/symbolic link|cannot open/.test(h.errors()[0]), h.errors()[0]);
    });

    it('ERROR for a directory', () => {
        fs.mkdirSync(path.join(dir, 'mgu-video-dir'));
        const h = host(dir);
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-dir'));
        assert.strictEqual(h.errors().length, 1);
    });

    it('ERROR for a file owned by another uid (not the app, root or nobody)', () => {
        const h = { sent: [] };
        const api = server.create({ shmDir: dir, uid: 4242, toApp: b => h.sent.push(b), log: () => {} });
        api.connection(conn);
        api.video(conn, 1, payload(1, '/dev/shm/mgu-video-one'));
        const own = fs.statSync(path.join(dir, 'mgu-video-one')).uid;
        if (own === 0) return;                                   // (root-owned temp files pass the rule)
        assert.strictEqual(h.sent.length, 1);
        assert.ok(/owned by uid/.test(h.sent[0].toString('utf8')));
    });

    it('at most 4 videos per app; the same id replaces', () => {
        const h = host(dir);
        h.api.connection(conn);
        for (let i = 1; i <= 4; i++) h.api.video(conn, i, payload(i, '/dev/shm/mgu-video-one'));
        h.api.video(conn, 2, payload(2, '/dev/shm/mgu-video-one'));
        assert.deepStrictEqual(h.errors(), []);
        h.api.video(conn, 5, payload(5, '/dev/shm/mgu-video-one'));
        assert.ok(/more than 4/.test(h.errors()[0]));
        h.api.drop(conn, 1);
        h.api.video(conn, 6, payload(6, '/dev/shm/mgu-video-one'));
        assert.strictEqual(h.errors().length, 1);
    });

    it('12 MiB per app: a frame past it is not shown', () => {
        w2.write(Buffer.alloc(mgvf.frameSize(2048, 2048), 1));
        const h = host(dir);
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-big'));
        h.api.video(conn, 2, payload(2, '/dev/shm/mgu-video-one'));
        assert.strictEqual(h.api.read(1, -1).status, 'frame');               // exactly 12 MiB
        const r = h.api.read(2, -1);
        assert.strictEqual(r.status, 'invalid');
        assert.ok(/12 MiB/.test(r.error));
        h.api.drop(conn, 1);
        assert.strictEqual(h.api.read(2, -1).status, 'frame');
    });

    it('a new connection, a closed one and a new PLACE size drop the videos', () => {
        const h = host(dir), c2 = { id: 'c2' };
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-one'));
        h.api.dropAll(conn);
        assert.strictEqual(h.api.read(1, -1).status, 'none');
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-one'));
        h.api.connection(c2);
        assert.strictEqual(h.api.read(1, -1).status, 'none');
        h.api.video(c2, 1, payload(1, '/dev/shm/mgu-video-one'));
        h.api.closed(conn);
        assert.strictEqual(h.api.read(1, -1).status !== 'none', true, 'another connection closing changes nothing');
        h.api.closed(c2);
        assert.strictEqual(h.api.read(1, -1).status, 'none');
    });

    it('HTTP 204 state header stays ASCII when the error has a non-Latin-1 host path', () => {
        const h = { sent: [] }, odd = path.join(dir, '\u0418\u0432\u0430\u043d');
        const api = server.create({ shmDir: odd, toApp: b => h.sent.push(b), log: () => {} });
        api.connection(conn);
        api.video(conn, 1, payload(1, '/dev/shm/mgu-video-none'));
        const r = fakeRes(), url = '/cinedrive/video/1?seq=-1';
        api.http({ url: url }, r, url.split('?')[0]);
        assert.strictEqual(r.code, 204);
        const hv = r.headers['x-cinedrive-video'];
        assert.ok(/^[\x20-\x7e]*$/.test(hv), hv);
        const j = JSON.parse(hv);
        assert.strictEqual(j.status, 'failed');
        assert.ok(j.error.indexOf(odd) >= 0, j.error);
    });

    it('an app-supplied path is cut and escaped in ERROR and the log; failed entries stay bounded', () => {
        const h = host(dir);
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-' + 'x\n'.repeat(5000)));
        const e = h.errors()[0];
        assert.ok(e.length < 400, String(e.length));
        assert.ok(e.indexOf('\n') < 0 && /\\x0a/.test(e) && /10019 chars/.test(e), e);
        h.logs.forEach(l => assert.ok(l[1].indexOf('\n') < 0 && l[1].length < 400, l[1]));
        for (let i = 2; i < 200; i++) h.api.video(conn, i, payload(i, '/dev/shm/mgu-video-none'));
        assert.ok(h.api.state().videos.length <= server.MAX_ENTRIES, String(h.api.state().videos.length));
        h.api.video(conn, 500, payload(500, '/dev/shm/mgu-video-one'));
        assert.strictEqual(h.api.read(500, -1).status === 'none', false, 'a good video still gets in');
    });

    it('HTTP: frames, 204 with state, 404, the state list and the page scripts', () => {
        const h = host(dir);
        h.api.connection(conn);
        h.api.video(conn, 1, payload(1, '/dev/shm/mgu-video-one'));
        w1.write(Buffer.alloc(mgvf.frameSize(32, 16), 9));
        const get = url => { const r = fakeRes(); const handled = h.api.http({ url: url }, r, url.split('?')[0]); return { handled: handled, r: r }; };
        assert.strictEqual(get('/index.html').handled, false);
        const a = get('/cinedrive/video/1?seq=-1').r;
        assert.strictEqual(a.code, 200);
        assert.strictEqual(a.body.length, 64 + mgvf.frameSize(32, 16));
        const hd = mgvf.parseHeader(a.body.slice(0, 64)).header;
        assert.strictEqual(a.body[64], 9);
        const b = get('/cinedrive/video/1?seq=' + hd.seq).r;
        assert.strictEqual(b.code, 204);
        assert.strictEqual(JSON.parse(b.headers['x-cinedrive-video']).status, 'unchanged');
        assert.strictEqual(get('/cinedrive/video/7?seq=-1').r.code, 404);
        assert.strictEqual(get('/cinedrive/video/abc').r.code, 404);
        assert.strictEqual(JSON.parse(get('/cinedrive/videos').r.body).videos.length, 1);
        return Promise.all(Object.keys(server.ASSETS).map(u => new Promise(resolve => {
            const r = fakeRes();
            r.onEnd = () => { assert.strictEqual(r.code, 200, u); assert.ok(/SPDX-License-Identifier: MIT/.test(String(r.body)), u); resolve(); };
            assert.strictEqual(h.api.http({ url: u }, r, u), true);
        })));
    });
});
