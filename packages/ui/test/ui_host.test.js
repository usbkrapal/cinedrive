// SPDX-License-Identifier: MIT
'use strict';
// UiHost on a FAKE link and FAKE clock: placement from the reported viewport, dirty-only frames with a
// 1 s keep-alive, resource uploads, picture drops, controller and touch input, back handling.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { FakeText } = require('./fake_text');
const { FakeLink, fakeClock } = require('./fake_link');

const t = ui.theme;

function harness(linkOpts) {
    const clk = fakeClock(), link = new FakeLink(linkOpts), pressed = [], exits = [], errors = [];
    const images = new ui.ImageCache({ loader: k => ({ w: 4, h: 6, rgba: Buffer.alloc(96, k.length) }) });
    const host = new ui.UiHost({
        link: link, theme: t, text: new FakeText(), images: images, timers: clk.timers, now: clk.now,
        log: { info() {}, warn() {}, error: m => errors.push(m) }, onExit: s => exits.push(s)
    });
    const btn = key => ui.Button({ key: key, label: key.toUpperCase(), width: 150, height: 100, onPress: () => pressed.push(key) }, t);
    const screen = (id, init) => ({
        id: id, initialFocus: init,
        build(ctx) {
            const s = ctx.view.safe;
            const row = ui.ScrollView({ key: 'row', width: 600, gap: 10, focusScope: 'row' });
            for (let i = 0; i < 8; i++) row.add(ui.Button({ key: 'card' + i, width: 150, height: 200, onPress: () => pressed.push('card' + i) }, t).add(ui.Image({ key: 'img' + i, picture: 'p' + i, width: 150, height: 200 })));
            return ui.Screen({ padding: [s.y, ctx.view.w - s.x - s.w, ctx.view.h - s.y - s.h, s.x] }).add(
                ui.Column({ key: id + ':body', fill: true, background: t.colors.bg, gap: 20 }).add(
                    ui.Row({ key: 'top', gap: 10, focusScope: 'top' }).add(btn('a'), btn('b')), row));
        }
    });
    host.attach();
    return { clk: clk, link: link, host: host, images: images, pressed: pressed, exits: exits, errors: errors, screen: screen };
}
function start(h) {
    h.host.push(h.screen('home', 'a'));
    h.host.setVisible(true);
    h.link.becomeReady();
    h.clk.advance(1);
}
const ccu = (k, pb, df) => ({ frontRotaryEncoderOperation: k, frontRotaryEncoderPushButton: pb || 0, frontRotaryEncoderDeflection: df || 0 });

describe('UiHost: viewport and frames', () => {
    it('viewport from READY + X_READY app area; fallback leaves the HMI back column', () => {
        assert.deepStrictEqual(ui.viewportFor({ w: 1920, h: 720 }, { appArea: { x: 108, y: 82, w: 1790, h: 638 } }).safe, { x: 108, y: 82, w: 1790, h: 638 });
        const fb = ui.viewportFor({ w: 1920, h: 720 }, null);
        assert.deepStrictEqual(fb.safe, { x: 84, y: 0, w: 1836, h: 720 });
        assert.strictEqual(fb.source, 'fallback');
        assert.strictEqual(ui.viewportFor({ w: 1280, h: 480 }, { appArea: { x: 0, y: 0, w: 5000, h: 10 } }).source, 'fallback', 'an area outside the screen is ignored');
    });
    it('places full screen at scale 1, claims the safe area, sends one frame with its resources', () => {
        const h = harness();
        start(h);
        assert.deepStrictEqual(h.link.placement, { x: 0, y: 0, w: 1920, h: 720, scale: 1, ox: 0, oy: 0 });
        assert.deepStrictEqual(h.link.claims, [{ x: 108, y: 82, w: 1790, h: 638 }]);
        const types = h.link.sent.map(m => m.type);
        assert.strictEqual(h.link.frames().length, 1);
        assert.ok(types.indexOf('atlas') < types.indexOf('frame') && types.indexOf('image') < types.indexOf('frame'));
        assert.strictEqual(h.host.focus.currentKey, 'a');
        const lines = ui.disassemble(h.link.frames()[0].words);
        assert.strictEqual(lines[0], 'CLEAR #00000000', 'see-through outside the app area');
        assert.ok(lines.indexOf('RECT 108 82 1790 638 #080a0eff') > 0);
    });
    it('no frames while nothing changes, except the keep-alive once a second', () => {
        const h = harness();
        start(h);
        h.clk.advance(990);
        assert.strictEqual(h.link.frames().length, 1);
        h.clk.advance(600);
        assert.strictEqual(h.link.frames().length, 2);
        assert.deepStrictEqual(Array.from(h.link.frames()[1].words), Array.from(h.link.frames()[0].words));
        h.clk.advance(10000);
        const n = h.link.frames().length;
        assert.ok(n >= 8 && n <= 12, 'about 1 frame/s idle: ' + n);
        assert.strictEqual(h.host.stats.keepalives, n - 1);
    });
    it('hidden: no frames at all; shown again: a fresh frame', () => {
        const h = harness();
        start(h);
        h.host.setVisible(false);
        const n = h.link.frames().length;
        h.host.invalidate(); h.clk.advance(5000);
        assert.strictEqual(h.link.frames().length, n);
        assert.strictEqual(h.link.visible, false);
        h.host.setVisible(true); h.clk.advance(1);
        assert.strictEqual(h.link.frames().length, n + 1);
    });
    it('waits for the renderer\'s TICK (250 ms safety net)', () => {
        const h = harness();
        start(h);
        h.link.waiting = true;
        h.host.controller(ccu(0)); h.host.controller(ccu(0, 0, 4));    // tilt right: a change
        h.clk.advance(1);
        const n = h.link.frames().length;
        h.link.waiting = false; h.link.emit('tick'); h.clk.advance(1);      // (the kit clears waiting on TICK)
        assert.strictEqual(h.link.frames().length, n + 1);
    });
    it('a new connection uploads the resources again; evicted pictures are dropped', () => {
        const h = harness();
        start(h);
        const count = ty => h.link.sent.filter(m => m.type === ty).length;
        const atlases = count('atlas'), pictures = count('image');
        assert.ok(atlases > 0 && pictures > 0);
        h.link.becomeReady(); h.clk.advance(1);
        assert.strictEqual(count('atlas'), 2 * atlases);
        assert.strictEqual(count('image'), 2 * pictures);
        h.images.invalidate('p0');
        assert.ok(!h.link.sent.some(m => m.type === 'drop'), 'not before a FRAME');
        h.host.invalidate(); h.clk.advance(1);
        assert.ok(h.link.sent.some(m => m.type === 'drop'));
    });
    it('DROP_IMAGE goes out after the FRAME that stops using the picture', () => {
        const h = harness();
        h.images.maxSlots = 4;                       // 4 cards on screen use the 4 slots
        start(h);
        h.link.sent.length = 0;
        h.host.focus.focus('card0');
        for (let i = 0; i < 4; i++) h.host.input({ rotate: 1 });   // scroll the row: other cards need slots
        h.clk.advance(1);
        const types = h.link.sent.map(m => m.type);
        assert.ok(types.indexOf('drop') > 0, types.join(','));
        assert.ok(types.indexOf('frame') < types.indexOf('drop'), types.join(','));
    });
    it('one TICK safety-net timer at a time; detach() stops timers and removes the link listeners', () => {
        const h = harness();
        start(h);
        h.link.waiting = true;
        const jobs = h.clk.pending();
        for (let i = 0; i < 5; i++) { h.host.invalidate(); h.clk.advance(1); h.host.flush(); }
        assert.ok(h.clk.pending() <= jobs + 1, h.clk.pending() + ' > ' + (jobs + 1));
        h.host.detach();
        assert.strictEqual(h.clk.pending(), 0);
        ['ready', 'tick', 'touch', 'ccu', 'close', 'closed'].forEach(ev => assert.strictEqual(h.link.listenerCount(ev), 0, ev));
    });
    it('an older renderer (upstream dialect) gets placeholders, no pictures', () => {
        const h = harness();
        h.link.native = false;
        start(h);
        assert.strictEqual(h.link.sent.filter(m => m.type === 'image').length, 0);
        const ops = ui.disassemble(h.link.frames()[0].words);
        assert.ok(!ops.some(o => / id=\d+$/.test(o)), 'no picture ops');
        assert.ok(ops.length > 3);
        h.link.native = true; h.link.becomeReady(); h.clk.advance(1);
        assert.ok(h.link.sent.filter(m => m.type === 'image').length > 0, 'pictures again on mgu-render/1');
    });
});

describe('UiHost: CLOSED from the renderer', () => {
    it('releases the grab, sends nothing, ignores input; shows again after 700 ms while still wanted', () => {
        const h = harness();
        start(h);
        assert.strictEqual(h.link.grabbing, true);
        h.link.visible = false; h.link.emit('closed');            // (the kit sets visible false and emits)
        assert.strictEqual(h.link.grabbing, false);
        assert.strictEqual(h.host.shown, false);
        const n = h.link.frames().length;
        h.host.controller(ccu(0)); h.host.controller(ccu(3));
        h.host.invalidate(); h.clk.advance(600);
        assert.strictEqual(h.link.frames().length, n, 'no frames while hidden by the renderer');
        h.clk.advance(200);
        assert.strictEqual(h.link.visible, true);
        assert.strictEqual(h.link.grabbing, true);
        assert.strictEqual(h.host.shown, true);
        assert.strictEqual(h.link.frames().length, n + 1, 'a fresh frame');
    });
    it('stays hidden when MAIN went away meanwhile; setVisible(true) shows at once', () => {
        const h = harness();
        start(h);
        h.link.visible = false; h.link.emit('closed');
        h.host.setVisible(false);
        h.clk.advance(2000);
        assert.strictEqual(h.link.visible, false);
        assert.strictEqual(h.link.grabbing, false);
        h.host.setVisible(true); h.clk.advance(1);
        assert.strictEqual(h.link.visible, true);
        assert.strictEqual(h.link.grabbing, true);
    });
});

describe('UiHost: input', () => {
    it('knob rotates within the scope, tilt moves between scopes, press activates', () => {
        const h = harness();
        start(h);
        h.host.controller(ccu(100));
        h.host.controller(ccu(101));
        assert.strictEqual(h.host.focus.currentKey, 'b');
        h.host.controller(ccu(101, 0, 7)); h.host.controller(ccu(101, 0, 0));     // tilt down
        assert.ok(/^card/.test(h.host.focus.currentKey));
        h.host.controller(ccu(104));                                               // three steps
        assert.deepStrictEqual(h.pressed, [], 'focus moves never press');
        h.host.controller(ccu(104, 1)); h.host.controller(ccu(104, 0));            // short press
        assert.deepStrictEqual(h.pressed, [h.host.focus.currentKey]);
        assert.ok(h.host.scene.find('row').state.scroll > 0, 'scrolled into view');
    });
    it('long press (level 2, or held 800 ms) is back; at the root it exits', () => {
        const h = harness();
        start(h);
        h.host.push(h.screen('details', 'b'));
        assert.strictEqual(h.host.nav.depth, 2);
        h.host.controller(ccu(0)); h.host.controller(ccu(0, 2)); h.host.controller(ccu(0, 0));
        assert.strictEqual(h.host.nav.depth, 1);
        assert.deepStrictEqual(h.pressed, [], 'the long press is not also a short press');
        h.host.controller(ccu(0, 1));
        h.clk.advance(900);                                                         // held: the time fallback
        h.host.controller(ccu(0, 0));
        assert.deepStrictEqual(h.exits, ['long-press']);
    });
    it('tilt left with nothing to the left is back', () => {
        const h = harness();
        start(h);
        h.host.push(h.screen('details', 'a'));
        h.host.controller(ccu(0)); h.host.controller(ccu(0, 0, 10)); h.host.controller(ccu(0, 0, 0));
        assert.strictEqual(h.host.nav.depth, 1);
        assert.strictEqual(h.host.focus.currentKey, 'a', 'focus restored on the screen below');
    });
    it('touch: a tap focuses and presses; a drag scrolls and presses nothing', () => {
        const h = harness();
        start(h);
        const b = h.host.scene.find('b').frame;
        h.host.touch(1, b.x + 5, b.y + 5); h.host.touch(3, b.x + 6, b.y + 5);
        assert.deepStrictEqual(h.pressed, ['b']);
        assert.strictEqual(h.host.focus.currentKey, 'b');
        const c = h.host.scene.find('card1').frame;
        h.host.touch(1, c.x + 10, c.y + 10);
        h.host.touch(2, c.x - 40, c.y + 10);
        h.host.touch(2, c.x - 90, c.y + 10);
        h.host.touch(3, c.x - 90, c.y + 10);
        assert.deepStrictEqual(h.pressed, ['b']);
        h.host.scene.layout();
        assert.strictEqual(h.host.scene.find('row').state.scroll, 100);
    });
    it('a throwing handler is logged, the host keeps running', () => {
        const h = harness();
        start(h);
        h.host.scene.find('a').set({ onPress: () => { throw new Error('boom'); } });
        h.host.focus.focus('a');
        h.host.controller(ccu(0, 1)); h.host.controller(ccu(0, 0));
        h.link.emit('touch', 1, NaN, NaN);
        h.clk.advance(2000);
        assert.ok(h.errors.some(e => /boom/.test(e)));
        assert.ok(h.link.frames().length >= 2);
    });
});
