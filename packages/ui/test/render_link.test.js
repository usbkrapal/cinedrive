// SPDX-License-Identifier: MIT
'use strict';
// Renderer messages (PROTOCOL.md facts) and RenderLink on the pinned kit's RenderClient against a
// FAKE renderer on a loopback Unix socket. The RenderLink part is skipped without .kit/
// (python3 tools/fetch_kit.py).
const fs = require('fs'), path = require('path'), net = require('net'), os = require('os'), assert = require('assert');
const { describe, it, before, after } = require('../../../test/run');
const proto = require('../render_proto');
const { createRenderLinkClass } = require('../render_link');

const KIT_RENDERD = path.resolve(__dirname, '..', '..', '..', '.kit', 'kit', 'runtime', 'renderd.js');
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const u32 = (b, i) => b.readUInt32LE(i * 4);

describe('render protocol messages', () => {
    it('frames are type, length, payload padded to 4 bytes', () => {
        const m = proto.frame(7, Buffer.from([1, 2, 3]));
        assert.deepStrictEqual(Array.from(m), [7, 0, 0, 0, 4, 0, 0, 0, 1, 2, 3, 0]);
    });
    it('IMAGE (10): id, w, h, premultiplied RGBA; size limits 1..1024', () => {
        const m = proto.encodeImage(9, 2, 1, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
        assert.deepStrictEqual([u32(m, 0), u32(m, 1), u32(m, 2), u32(m, 3), u32(m, 4)], [10, 20, 9, 2, 1]);
        assert.throws(() => proto.encodeImage(1, 1025, 1, Buffer.alloc(1025 * 4)), /picture size/);
        assert.throws(() => proto.encodeImage(1, 2, 2, Buffer.alloc(4)), /picture bytes/);
    });
    it('ATLAS (4), DROP_IMAGE (11), FPS (12), FRAME (7)', () => {
        const a = proto.encodeAtlas(77, 3, 1, Buffer.from([1, 2, 3]));
        assert.deepStrictEqual([u32(a, 0), u32(a, 1), u32(a, 2), u32(a, 3), u32(a, 4)], [4, 16, 77, 3, 1]);
        assert.throws(() => proto.encodeAtlas(1, 4097, 1, Buffer.alloc(4097)), /atlas size/);
        assert.deepStrictEqual([u32(proto.encodeDropImage(5), 0), u32(proto.encodeDropImage(5), 2)], [11, 5]);
        assert.strictEqual(u32(proto.encodeFps(5000), 2), 1000);
        const f = proto.encodeFrame(new Uint32Array([1, 0]));
        assert.deepStrictEqual([u32(f, 0), u32(f, 1), u32(f, 2), u32(f, 3)], [7, 8, 1, 0]);
    });
    it('decodes X_READY including the app area; short payloads leave fields out', () => {
        const words = [1, 1, 1 | 2 | 8, 0, 0, 0, 0, 108, 82, 1790, 638, 2048, 60000];
        const p = Buffer.alloc(words.length * 4);
        words.forEach((w, i) => p.writeInt32LE(w, i * 4));
        const x = proto.decodeXReady(p);
        assert.deepStrictEqual(x.appArea, { x: 108, y: 82, w: 1790, h: 638 });
        assert.deepStrictEqual([x.caps.touch, x.caps.controller, x.caps.frontGate, x.caps.pixmaps, x.caps.video], [true, true, false, true, false]);
        assert.strictEqual(x.maxPixmap, 2048);
        const short = proto.decodeXReady(p.slice(0, 12));
        assert.strictEqual(short.appArea, null);
        assert.strictEqual(proto.decodeXReady(Buffer.alloc(4)), null);
    });
    it('parse() reassembles messages split across chunks', () => {
        const all = Buffer.concat([proto.encodeFps(30), proto.encodeDropImage(3)]), st = {};
        assert.deepStrictEqual(proto.parse(st, all.slice(0, 5)), []);
        const got = proto.parse(st, all.slice(5));
        assert.deepStrictEqual(got.map(m => m.type), [12, 11]);
    });
    it('parse() stops on a length over LIMITS.maxMessage instead of buffering without bound', () => {
        const st = {}, bogus = Buffer.alloc(8);
        bogus.writeUInt32LE(0x4d520101, 0); bogus.writeUInt32LE(proto.LIMITS.maxMessage + 1, 4);
        assert.throws(() => proto.parse(st, bogus), /over/);
        assert.strictEqual(st.broken, true);
        assert.strictEqual(st.buf, null);
        assert.deepStrictEqual(proto.parse(st, proto.encodeFps(1)), [], 'a broken scan takes no more bytes');
    });
});

describe('RenderLink on the kit RenderClient (fake renderer socket)', () => {
    let server, sockPath, conn, got = [], link, skip = false;
    before(function (done) {
        if (!fs.existsSync(KIT_RENDERD)) { skip = true; return done(); }
        sockPath = path.join(os.tmpdir(), 'cd-ui-' + process.pid + '.sock');
        try { fs.unlinkSync(sockPath); } catch (e) { /* none */ }
        server = net.createServer(s => {
            conn = s;
            const st = {};
            s.on('data', d => proto.parse(st, d).forEach(m => {
                got.push(m);
                if (m.type === 1) {
                    const xr = Buffer.alloc(52);
                    [1, 1, 1 | 2, 0, 0, 0, 0, 108, 82, 1790, 638, 2048, 60000].forEach((w, i) => xr.writeInt32LE(w, i * 4));
                    const rd = Buffer.alloc(16);
                    [4, 1920, 720, 1].forEach((w, i) => rd.writeUInt32LE(w, i * 4));
                    s.write(Buffer.concat([proto.frame(proto.T.X_READY, xr), proto.frame(101, rd)]));
                }
            }));
            s.on('error', () => {});
        });
        server.listen(sockPath, done);
    });
    after(() => { if (link) link.close(); if (server) server.close(); try { fs.unlinkSync(sockPath); } catch (e) { /* gone */ } });

    it('refuses a class without the kit methods it relies on', () => {
        assert.throws(() => createRenderLinkClass(function Nope() {}), /lacks _write/);
    });
    it('refuses a kit client instance without the fields it relies on', () => {
        function Bare() { this.ready = false; this.native = false; this.placement = null; this.visible = false; }   // no 'waiting'
        ['_write', '_reset', '_data', '_sendPlace', 'frame', 'place', 'show', 'claim', 'grab', 'connect'].forEach(m => { Bare.prototype[m] = function () {}; });
        const L = createRenderLinkClass(Bare);
        assert.throws(() => new L('x', quiet, {}), /instance lacks waiting/);
    });
    it('speaks mgu-render/1, reads the app area, uploads atlases and pictures, sends frames', function (done) {
        if (skip) return this.skip('no .kit/ (python3 tools/fetch_kit.py)');
        const { RenderClient } = require(KIT_RENDERD);
        const RenderLink = createRenderLinkClass(RenderClient);
        link = new RenderLink('cinedrive', quiet, { socket: sockPath });
        let errors = 0;
        link.on('renderError', () => errors++);
        link.on('ready', screen => {
            try {
                assert.deepStrictEqual(screen, { w: 1920, h: 720 });
                link._data(Buffer.from([103, 0, 0, 0, 4, 0, 0, 0, 70, 65, 75, 69]));        // ERROR "FAKE"
                assert.strictEqual(errors, 1, 'ERROR is reported');
                assert.strictEqual(link.native, true);
                assert.deepStrictEqual(link.xready.appArea, { x: 108, y: 82, w: 1790, h: 638 });
                link.place({ x: 0, y: 0, w: 1920, h: 720, scale: 1, ox: 0, oy: 0 });
                link.show(true);
                link.claim([{ x: 108, y: 82, w: 1790, h: 638 }]);
                assert.strictEqual(link.sendAtlas(1001, 2, 2, Buffer.from([0, 64, 128, 255])), true);
                assert.strictEqual(link.hasAtlas(1001), true);
                assert.strictEqual(link.sendImage(5, 1, 1, Buffer.from([10, 20, 30, 255])), true);
                link.sendFrame(new Uint32Array([1, 0]));
                assert.strictEqual(link.dropImage(5), true);
                assert.strictEqual(link.dropImage(5), false, 'only once');
                link.sendImage(6, 1, 1, Buffer.alloc(4));
                link.place({ x: 0, y: 0, w: 1280, h: 480, scale: 1, ox: 0, oy: 0 });
                assert.strictEqual(link.hasAtlas(1001), false, 'a new size drops the renderer resources');
                assert.strictEqual(link.hasImage(6), false);
            } catch (e) { return done(e); }
            setTimeout(() => {
                try {
                    const types = got.map(m => m.type);
                    const hello = got[0].payload.toString('latin1');
                    assert.ok(/^cinedrive\0proto=mgu-render\/1/.test(hello), hello);
                    [0x4d520001, 2, 3, 9, 4, 10, 7, 11].forEach(ty => assert.ok(types.indexOf(ty) >= 0, 'type ' + ty + ' in ' + types.join(',')));
                    assert.ok(types.indexOf(4) < types.indexOf(7) && types.indexOf(10) < types.indexOf(7), 'resources before the frame');
                    const img = got.filter(m => m.type === 10)[0].payload;
                    assert.deepStrictEqual([img.readUInt32LE(0), img.readUInt32LE(4), img.readUInt32LE(8)], [5, 1, 1]);
                    done();
                } catch (e) { done(e); }
            }, 100);
        });
        link.connect();
    });
});
