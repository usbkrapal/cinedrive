// SPDX-License-Identifier: MIT
'use strict';
// Focus engine: spatial moves, knob order, scopes and memory, traps, scroll-into-view, no actions on focus.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { FakeText } = require('./fake_text');

const t = ui.theme;
/**
 * rail (3 items, left) | hero buttons (2, top) over a scrolling row of 6 cards; presses are counted.
 */
function build() {
    const pressed = [];
    const btn = (key, w, h) => ui.Button({ key: key, width: w, height: h, onPress: () => pressed.push(key) }, t);
    const rail = ui.Column({ key: 'rail', width: 200, gap: 10, focusScope: 'rail', focusDefault: 'r1' }).add(btn('r0', 200, 88), btn('r1', 200, 88), btn('r2', 200, 88));
    const hero = ui.Row({ key: 'hero', gap: 16, focusScope: 'hero' }).add(btn('play', 200, 88), btn('more', 200, 88));
    const row = ui.ScrollView({ key: 'row', width: 600, gap: 20, focusScope: 'row', padding: [8, 8] });
    for (let i = 0; i < 6; i++) row.add(btn('c' + i, 150, 220));
    const main = ui.Column({ key: 'main', gap: 30, padding: 20 }).add(hero, row);
    const root = ui.Screen().add(ui.Row({ key: 'body', fill: true }).add(rail, main));
    const scene = new ui.Scene({ text: new FakeText(), theme: t });
    scene.setRoot(root); scene.setViewport(1920, 720); scene.layout();
    return { scene: scene, fe: new ui.FocusEngine(scene), pressed: pressed };
}

describe('focus engine', () => {
    it('ensure() picks the preferred key, else the first focusable', () => {
        const a = build();
        assert.strictEqual(a.fe.ensure('play'), true);
        assert.strictEqual(a.fe.currentKey, 'play');
        const b = build();
        b.fe.ensure('nope');
        assert.strictEqual(b.fe.currentKey, 'r0');
    });
    it('spatial moves within a scope, then into the nearest scope that way', () => {
        const { fe } = build();
        fe.focus('play');
        assert.strictEqual(fe.move('right'), true); assert.strictEqual(fe.currentKey, 'more');
        assert.strictEqual(fe.move('right'), false, 'nothing right of the last hero button');
        assert.strictEqual(fe.move('down'), true); assert.ok(/^c[0-3]$/.test(fe.currentKey), fe.currentKey);
        fe.focus('c0');
        assert.strictEqual(fe.move('left'), true); assert.strictEqual(fe.currentKey, 'r1', 'rail default (focusDefault) when it remembers nothing');
        assert.strictEqual(fe.move('left'), false, 'left of the rail: nothing (the host treats it as back)');
        assert.strictEqual(fe.move('up'), true); assert.strictEqual(fe.currentKey, 'r0');
    });
    it('focus memory: entering a scope again lands on the node it remembers', () => {
        const { fe } = build();
        fe.focus('c2');
        fe.move('up');
        assert.ok(['play', 'more'].indexOf(fe.currentKey) >= 0);
        fe.move('down');
        assert.strictEqual(fe.currentKey, 'c2');
        fe.move('left'); fe.move('left');                         // c1, c0
        assert.strictEqual(fe.currentKey, 'c0');
        fe.move('left');                                          // rail
        assert.strictEqual(fe.scopeOf(fe.current()), 'rail');
        fe.focus('r2');                                           // level with the row (r0/r1 face the hero)
        fe.move('right');
        assert.strictEqual(fe.currentKey, 'c0', 'back into the row where it left');
    });
    it('the knob steps through the current scope only, clamped at its ends', () => {
        const { fe } = build();
        fe.focus('c0');
        assert.strictEqual(fe.rotate(1), true); assert.strictEqual(fe.currentKey, 'c1');
        assert.strictEqual(fe.rotate(10), true); assert.strictEqual(fe.currentKey, 'c5');
        assert.strictEqual(fe.rotate(1), false); assert.strictEqual(fe.currentKey, 'c5');
        fe.rotate(-100); assert.strictEqual(fe.currentKey, 'c0');
        fe.focus('r2'); fe.rotate(-1); assert.strictEqual(fe.currentKey, 'r1');
    });
    it('focus never triggers actions; activate() does', () => {
        const { fe, pressed } = build();
        fe.ensure(); fe.move('right'); fe.move('down'); fe.rotate(3); fe.focus('more'); fe.move('left');
        assert.deepStrictEqual(pressed, []);
        assert.strictEqual(fe.activate(), true);
        assert.deepStrictEqual(pressed, [fe.currentKey]);
    });
    it('disabled and hidden nodes are skipped; a broken onPress is contained', () => {
        const errors = [];
        const a = build();
        const fe = new ui.FocusEngine(a.scene, { log: { warn() {}, error: m => errors.push(m) } });
        a.scene.find('more').set({ disabled: true });
        a.scene.find('r1').set({ visible: false });
        fe.focus('play');
        assert.strictEqual(fe.move('right'), false);
        assert.strictEqual(fe.focus('more'), false);
        fe.focus('r0'); fe.rotate(1);
        assert.strictEqual(fe.currentKey, 'r2');
        a.scene.find('r2').set({ onPress: () => { throw new Error('boom'); } });
        assert.strictEqual(fe.activate(), true);
        assert.ok(/boom/.test(errors[0]));
    });
    it('scrolls a focused card into view', () => {
        const { scene, fe } = build();
        const row = scene.find('row');
        fe.focus('c0');
        assert.strictEqual(row.state.scroll, 0);
        fe.rotate(5);
        scene.layout();
        const c5 = scene.find('c5').frame, v = row.frame;
        assert.ok(row.state.scroll > 0);
        assert.ok(c5.x + c5.w <= v.x + v.w && c5.x >= v.x, 'c5 inside the row viewport');
        fe.rotate(-5);
        scene.layout();
        assert.strictEqual(row.state.scroll, 0);
    });
    it('a focus trap keeps focus inside the dialog', () => {
        const { scene, fe } = build();
        const dialog = ui.Row({ key: 'dialog', focusTrap: true, focusScope: 'dialog', fill: true }).add(ui.Button({ key: 'ok', width: 100, height: 88 }, t), ui.Button({ key: 'cancel', width: 100, height: 88 }, t));
        scene.root.add(dialog);
        scene.layout();
        fe.ensure('play');
        assert.strictEqual(fe.currentKey, 'ok', 'play is outside the trap');
        fe.move('right'); assert.strictEqual(fe.currentKey, 'cancel');
        assert.strictEqual(fe.move('down'), false);
        dialog.set({ visible: false });
        fe.ensure('play');
        assert.strictEqual(fe.currentKey, 'play');
    });
    it('snapshot / restore keeps the focused key and every scope memory', () => {
        const { fe } = build();
        fe.focus('c3'); fe.focus('more');
        const snap = fe.snapshot();
        fe.focus('r2');
        fe.restore(snap);
        assert.strictEqual(fe.currentKey, 'more');
        fe.move('down');
        assert.strictEqual(fe.currentKey, 'c3');
    });
});

describe('navigation stack', () => {
    function stackHarness() {
        const { scene, fe } = build();
        const mounted = [], exits = [];
        const screen = (id, init) => ({ id: id, initialFocus: init, build: () => null, shows: 0, onShow() { this.shows++; } });
        const nav = new ui.NavStack({ mount: e => mounted.push(e.screen.id), focus: fe, onExit: s => exits.push(s), maxDepth: 3 });
        return { scene: scene, fe: fe, nav: nav, mounted: mounted, exits: exits, screen: screen };
    }
    it('push / back restores the focus the screen had (focus memory on back)', () => {
        const h = stackHarness();
        h.nav.push(h.screen('home', 'play'));
        assert.strictEqual(h.fe.currentKey, 'play');
        h.fe.focus('c4');
        h.nav.push(h.screen('details', 'more'));      // (same tree in this harness)
        assert.strictEqual(h.fe.currentKey, 'more');
        assert.strictEqual(h.nav.back('long-press'), 'popped');
        assert.strictEqual(h.fe.currentKey, 'c4');
        assert.deepStrictEqual(h.mounted, ['home', 'details', 'home']);
    });
    it('back at the root exits with its source', () => {
        const h = stackHarness();
        h.nav.push(h.screen('home', 'play'));
        assert.strictEqual(h.nav.back('hmi-button'), 'exit');
        assert.deepStrictEqual(h.exits, ['hmi-button']);
        assert.strictEqual(h.nav.depth, 1);
    });
    it('depth limit drops the oldest entry above the root', () => {
        const h = stackHarness();
        ['a', 'b', 'c', 'd'].forEach(id => h.nav.push(h.screen(id)));
        assert.deepStrictEqual(h.nav.entries.map(e => e.screen.id), ['a', 'c', 'd']);
    });
    it('reset() starts over; rebuild() remounts the top and keeps focus', () => {
        const h = stackHarness();
        h.nav.push(h.screen('a')); h.nav.push(h.screen('b'));
        h.nav.reset(h.screen('home', 'more'));
        assert.strictEqual(h.nav.depth, 1);
        h.fe.focus('c1');
        h.nav.entries[0].root = {};
        h.nav.rebuild();
        assert.strictEqual(h.nav.entries[0].root, null);
        assert.strictEqual(h.fe.currentKey, 'c1');
        assert.strictEqual(h.mounted[h.mounted.length - 1], 'home');
    });
});
