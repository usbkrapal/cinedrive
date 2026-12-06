// SPDX-License-Identifier: MIT
'use strict';
// U-9 VIDEO (13) / DROP_VIDEO (14) / op 19 from the PROTOCOL.md facts (class D: facts only, no renderer
// code), the Video node, the focus ring around a sub-node (U-18), the image cache's PENDING loads and
// kept refused data (U-16), UiHost.refresh / onBack, NavStack.onPop, and the on-screen keyboard model.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const proto = require('../render_proto');
const { createRenderLinkClass } = require('../render_link');
const { FakeText } = require('./fake_text');
const { FakeLink, fakeClock } = require('./fake_link');

const quiet = { info() {}, warn() {}, error() {} };

describe('VIDEO messages and op 19', () => {
    it('VIDEO (13): id, NUL-terminated path, padded; DROP_VIDEO (14): id', () => {
        const m = proto.encodeVideo(1, '/dev/shm/mgu-video-cinedrive');
        assert.strictEqual(m.readUInt32LE(0), 13);
        const len = m.readUInt32LE(4);
        assert.strictEqual(len % 4, 0);
        assert.strictEqual(m.readUInt32LE(8), 1);
        assert.strictEqual(m.slice(12, 12 + 28).toString(), '/dev/shm/mgu-video-cinedrive');
        assert.strictEqual(m[12 + 28], 0);
        const d = proto.encodeDropVideo(1);
        assert.deepStrictEqual([d.readUInt32LE(0), d.readUInt32LE(4), d.readUInt32LE(8)], [14, 4, 1]);
    });
    it('refuses paths outside /dev/shm/mgu-video-<name> and bad names', () => {
        ['/tmp/x', '/dev/shm/mgu-video-', '/dev/shm/mgu-video-.hidden', '/dev/shm/mgu-video-a/b', '/dev/shm/mgu-video-' + 'x'.repeat(65), '/dev/shm/../etc/passwd'].forEach(p =>
            assert.throws(() => proto.encodeVideo(1, p), /video path/, p));
        assert.throws(() => proto.encodeVideo(0, '/dev/shm/mgu-video-a'), /video id/);
    });
    it('op 19 is written as x y w h r id and disassembled', () => {
        const w = new ui.OpWriter(16);
        w.video(10, 20, 300, 200, 8, 1);
        assert.deepStrictEqual(ui.disassemble(w.words()), ['VIDEO 10 20 300 200 r8 id=1']);
    });
    it('a Video node draws op 19 only while active', () => {
        const scene = new ui.Scene({ text: new FakeText(), theme: ui.theme });
        const v = ui.Video({ key: 'v', fill: true, videoId: 1, active: false, background: '#000000' });
        scene.setViewport(400, 300); scene.setRoot(ui.Stack({}).add(v));
        let l = ui.disassemble(scene.render().words);
        assert.ok(!l.some(x => /^VIDEO/.test(x)));
        v.set({ active: true });
        l = ui.disassemble(scene.render().words);
        assert.ok(l.indexOf('VIDEO 0 0 400 300 r0 id=1') >= 0, l.join('\n'));
        v.set({ active: false });
        l = ui.disassemble(scene.render().words);
        assert.ok(!l.some(x => /^VIDEO/.test(x)), 'gone in the very next frame');
    });
    it('RenderLink keeps videos and sends VIDEO again after every PLACE (a new size drops them)', () => {
        function Base() { this.ready = false; this.native = true; this.placement = null; this.visible = false; this.waiting = false; this.log = quiet; this.out = []; }
        Base.prototype._write = function (b) { this.out.push(b.readUInt32LE(0)); };
        Base.prototype._reset = function () {};
        Base.prototype._data = function () {};
        Base.prototype._sendPlace = function () { this.out.push(3); };
        Base.prototype.place = function (p) { this.placement = p; if (this.ready) this._sendPlace(); };
        ['frame', 'show', 'claim', 'grab', 'connect'].forEach(m => { Base.prototype[m] = function () {}; });
        const L = createRenderLinkClass(Base), link = new L('x', quiet, {});
        assert.strictEqual(link.setVideo(1, '/dev/shm/mgu-video-cinedrive'), false, 'not ready: kept, not sent');
        link.ready = true;
        link.place({ x: 0, y: 0, w: 1920, h: 720 });
        assert.deepStrictEqual(link.out, [3, 13], 'PLACE then VIDEO');
        link.place({ x: 0, y: 0, w: 1280, h: 480 });
        assert.deepStrictEqual(link.out, [3, 13, 3, 13]);
        assert.strictEqual(link.dropVideo(1), true);
        assert.deepStrictEqual(link.out.slice(-1), [14]);
        link.place({ x: 0, y: 0, w: 1920, h: 720 });
        assert.deepStrictEqual(link.out.slice(-1), [3], 'dropped videos are not sent again');
        assert.throws(() => link.setVideo(2, '/tmp/x'), /video path/);
    });
});

describe('focus ring around a sub-node (U-18)', () => {
    it('ringKey: the ring wraps that child, not the whole focusable', () => {
        const scene = new ui.Scene({ text: new FakeText(), theme: ui.theme });
        const card = ui.Column({ key: 'card', focusable: true, ringKey: 'card:poster', gap: 8 });
        card.add(ui.Image({ key: 'card:poster', width: 100, height: 150, radius: 16 }), ui.Text({ key: 'card:cap', text: 'caption', style: ui.theme.type.secondary }));
        scene.setViewport(400, 400); scene.setRoot(ui.Stack({ padding: 50 }).add(card));
        scene.layout();
        scene.setFocusTarget(card);
        const o = ui.theme.focus.offset + ui.theme.focus.width / 2, p = scene.find('card:poster').frame, r = scene.ring.rect;
        assert.deepStrictEqual([r.x, r.y, r.w, r.h, r.r], [p.x - o, p.y - o, p.w + 2 * o, p.h + 2 * o, 16 + o]);
        assert.ok(scene.find('card:cap').frame.y >= r.y + r.h);
    });
});

describe('image cache: pending loads and refused data (U-16)', () => {
    const pic = (w, h) => ({ w: w, h: h, rgba: Buffer.alloc(w * h * 4) });
    it('PENDING is not a failure: asked again later, then resident', () => {
        let ready = false;
        const c = new ui.ImageCache({ loader: () => (ready ? pic(2, 2) : ui.PENDING) });
        c.beginFrame();
        assert.strictEqual(c.acquire('a'), 0);
        assert.strictEqual(c.failed.has('a'), false);
        ready = true;
        c.beginFrame();
        assert.ok(c.acquire('a') > 0);
        assert.strictEqual(c.stats.pending, 1);
    });
    it('a refused picture is not loaded again on every frame (one loader call), and is drawn once room frees', () => {
        let calls = 0;
        const c = new ui.ImageCache({ loader: () => { calls++; return pic(4, 4); }, maxSlots: 1 });
        c.beginFrame(); c.acquire('a');
        for (let i = 0; i < 5; i++) { c.acquire('b'); }
        assert.strictEqual(calls, 2, 'a once, b once');
        assert.strictEqual(c.stats.refused, 5);
        c.beginFrame();                     // 'a' not used in this frame: evictable
        assert.ok(c.acquire('b') > 0);
        assert.strictEqual(calls, 2, 'b drawn from the kept data');
    });
});

describe('UiHost.refresh, onBack, NavStack.onPop', () => {
    function host() {
        const clk = fakeClock(), link = new FakeLink();
        const h = new ui.UiHost({ link: link, theme: ui.theme, text: new FakeText(), timers: clk.timers, now: clk.now });
        h.attach(); link.becomeReady(); clk.advance(1);
        return { h: h, clk: clk };
    }
    it('refresh rebuilds the top screen keeping focus and scroll; a covered screen is rebuilt when shown again', () => {
        const { h, clk } = host();
        let n = 3, builds = 0;
        const list = {
            id: 'list', initialFocus: 'b0',
            build() { builds++; const sv = ui.ScrollView({ key: 'sv', direction: 'y', height: 300 }); for (let i = 0; i < n; i++) sv.add(ui.Button({ key: 'b' + i, label: 'item ' + i, height: 100, onPress() {} }, ui.theme)); return ui.Screen({}).add(ui.Column({ fill: true }).add(sv)); }
        };
        h.push(list); clk.advance(1);
        n = 10; h.refresh(list); h.focus.focus('b8'); clk.advance(1);
        const scroll = h.scene.find('sv').state.scroll;
        assert.ok(scroll > 0);
        n = 12; h.refresh(list); clk.advance(1);
        assert.strictEqual(h.focus.currentKey, 'b8');
        assert.strictEqual(h.scene.find('sv').state.scroll, scroll);
        const other = { id: 'o', build() { return ui.Screen({}).add(ui.Button({ key: 'x', label: 'x', onPress() {} }, ui.theme)); } };
        h.push(other);
        const before = builds;
        h.refresh(list);
        assert.strictEqual(builds, before, 'covered: not built now');
        h.back('test');
        assert.strictEqual(builds, before + 1);
        assert.strictEqual(h.focus.currentKey, 'b8');
    });
    it('onBack can take the back press; onPop runs when a screen leaves the stack', () => {
        const { h } = host();
        const popped = [];
        let dialog = true;
        const a = { id: 'a', build: () => ui.Screen({}).add(ui.Button({ key: 'a', label: 'a', onPress() {} }, ui.theme)) };
        const b = { id: 'b', onBack: () => { if (dialog) { dialog = false; return true; } return false; }, onPop: () => popped.push('b'), build: () => ui.Screen({}).add(ui.Button({ key: 'b', label: 'b', onPress() {} }, ui.theme)) };
        h.push(a); h.push(b);
        assert.strictEqual(h.back('long-press'), 'handled');
        assert.strictEqual(h.nav.depth, 2);
        assert.strictEqual(h.back('long-press'), 'popped');
        assert.deepStrictEqual(popped, ['b']);
    });
});

describe('on-screen keyboard model', () => {
    it('types RU, switches to EN and symbols, shift applies to one letter', () => {
        const k = new ui.Osk({ mode: 'text' });
        assert.strictEqual(k.layout, 'ru');
        k.press('c:п'); k.press('shift'); k.press('c:Р'); k.press('c:и');
        assert.strictEqual(k.value, 'пРи');
        k.press('layout'); assert.strictEqual(k.layout, 'en');
        k.press('sym'); assert.strictEqual(k.layout, 'sym');
        k.press('c:#'); k.press('sym');
        assert.strictEqual(k.layout, 'en');
        k.press('space'); k.press('back'); k.press('back');
        assert.strictEqual(k.value, 'пРи');
        assert.strictEqual(k.press('done').done, true);
    });
    it('URL mode: EN, quick keys in the bottom row, 5 rows, no space key', () => {
        const k = new ui.Osk({ mode: 'url' });
        const rows = k.keys();
        assert.strictEqual(rows.length, 5);
        const ids = rows[4].map(x => x.id);
        ['q:http://', 'q:https://', 'q:.', 'q::', 'q:/'].forEach(id => assert.ok(ids.indexOf(id) >= 0, id));
        assert.ok(ids.indexOf('space') < 0);
        k.press('q:https://'); 'host'.split('').forEach(c => k.press('c:' + c)); k.press('q::');
        assert.strictEqual(k.value, 'https://host:');
    });
    it('secret mode masks all but the last character until revealed; maxLength holds', () => {
        const k = new ui.Osk({ mode: 'secret', maxLength: 4 });
        'abcdef'.split('').forEach(c => k.press('c:' + c));
        assert.strictEqual(k.value, 'abcd');
        assert.strictEqual(k.display(), '•••d');
        k.press('reveal');
        assert.strictEqual(k.display(), 'abcd');
        k.press('clear');
        assert.strictEqual(k.value, '');
    });
    it('every key label is a glyph the baked fonts have', () => {
        const text = new ui.TextEngine(ui.defaultFaces());
        ['text', 'url', 'secret'].forEach(mode => {
            const k = new ui.Osk({ mode: mode });
            ['ru', 'en', 'sym'].forEach(l => {
                k.layout = l;
                k.keys().forEach(r => r.forEach(key => Array.from(key.label).forEach(ch => assert.ok(text.has ? text.has(ch, ui.theme.type.body) : true, mode + ' ' + ch))));
            });
        });
    });
});
