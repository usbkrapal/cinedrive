// SPDX-License-Identifier: MIT
'use strict';
// Touch against screen rebuilds (host.refresh) and nested scroll views, on a FAKE link and FAKE clock: a
// drag and a tap survive a rebuild, a tap never reaches another item after a re-sort, a list scrolled by
// touch does not jump back to the focused row, the drag direction picks the scroll view.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { FakeText } = require('./fake_text');
const { FakeLink, fakeClock } = require('./fake_link');

const t = ui.theme;

/** A page (y) with a button, a poster row (x) and a list whose keys are positions, as the Sources screen. */
function harness() {
    const clk = fakeClock(), link = new FakeLink(), pressed = [], errors = [];
    const host = new ui.UiHost({ link: link, theme: t, text: new FakeText(), timers: clk.timers, now: clk.now, log: { info() {}, warn() {}, error: m => errors.push(m) } });
    const m = { items: [], cards: 12, head: 0, dialog: false };
    for (let i = 0; i < 20; i++) m.items.push({ id: 'id' + i, title: 'T' + i });
    const scr = {
        id: 'list', initialFocus: 'it:0',
        build(ctx) {
            const s = ctx.view.safe, page = ui.ScrollView({ key: 'page', direction: 'y', fill: true, gap: 10, align: 'stretch' });
            if (m.head) page.add(ui.Container({ key: 'head', height: m.head }));
            page.add(ui.Row({ key: 'top' }).add(ui.Button({ key: 'manual', label: 'M', width: 200, height: 100, onPress: () => pressed.push('manual') }, t)));
            const row = ui.ScrollView({ key: 'row', direction: 'x', gap: 10, focusScope: 'row' });
            for (let i = 0; i < m.cards; i++) row.add(ui.Button({ key: 'card' + i, width: 300, height: 200, onPress: () => pressed.push('card' + i) }, t));
            page.add(row);
            const list = ui.Column({ key: 'list', gap: 10, align: 'stretch', focusScope: 'list' });
            m.items.forEach((it, i) => list.add(ui.Button({ key: 'it:' + i, label: it.title, height: 100, onPress: () => pressed.push(it.id) }, t)));
            page.add(list);
            const root = ui.Screen({ padding: [s.y, ctx.view.w - s.x - s.w, ctx.view.h - s.y - s.h, s.x] }).add(page);
            if (m.dialog) root.add(ui.Dialog('dlg', t, [ui.Button({ key: 'dlg:ok', label: 'OK', onPress: () => pressed.push('ok') }, t)], { width: 400 }));
            return root;
        }
    };
    host.attach();
    host.push(scr);
    host.setVisible(true);
    link.becomeReady();
    clk.advance(1);
    const find = k => host.scene.find(k), scroll = k => { host.scene.layout(); return find(k).state.scroll; };
    const at = k => { host.scene.layout(); const f = find(k).frame; return { x: f.x + 60, y: f.y + 50 }; };
    return { clk: clk, host: host, m: m, scr: scr, pressed: pressed, errors: errors, find: find, scroll: scroll, at: at, refresh: () => host.refresh(scr) };
}
function drag(h, from, dx, dy) {
    h.host.touch(1, from.x, from.y); h.host.touch(2, from.x + dx / 2, from.y + dy / 2); h.host.touch(3, from.x + dx, from.y + dy);
}

describe('UiHost: a tap across a rebuild', () => {
    it('the same button still under the finger: pressed once, stays highlighted meanwhile', () => {
        const h = harness(), p = h.at('manual');
        h.host.touch(1, p.x, p.y);
        h.refresh(); h.refresh();
        assert.strictEqual(h.find('manual').pressed, true);
        h.host.touch(3, p.x + 2, p.y);
        assert.deepStrictEqual(h.pressed, ['manual']);
        assert.strictEqual(h.find('manual').pressed, false);
        assert.strictEqual(h.host.focus.currentKey, 'manual');
    });
    it('a re-sorted list: the same key is another item now, nothing is pressed (not even when it sorts back)', () => {
        const h = harness(), p = h.at('it:0');
        h.host.touch(1, p.x, p.y);
        h.m.items.reverse(); h.refresh();
        h.host.touch(3, p.x, p.y);
        assert.deepStrictEqual(h.pressed, []);
        h.host.touch(1, p.x, p.y);
        h.m.items.reverse(); h.refresh();
        h.m.items.reverse(); h.refresh();
        h.host.touch(3, p.x, p.y);
        assert.deepStrictEqual(h.pressed, []);
    });
    it('two items that look the same swap places: the item touched first is the one that runs', () => {
        const h = harness(), p = h.at('it:0');
        h.m.items[1].title = h.m.items[0].title; h.refresh();
        h.host.touch(1, p.x, p.y);
        h.m.items.unshift(h.m.items.splice(1, 1)[0]); h.refresh();
        h.host.touch(3, p.x, p.y);
        assert.deepStrictEqual(h.pressed, ['id0']);
    });
    it('the button moved away from the finger, or a dialog came up over it: nothing is pressed', () => {
        const h = harness(), p = h.at('manual');
        h.host.focus.focus('manual');
        h.host.touch(1, p.x, p.y);
        h.m.head = 150; h.refresh();
        h.host.touch(3, p.x, p.y);
        assert.deepStrictEqual(h.pressed, []);
        h.m.head = 0; h.refresh();
        h.host.touch(1, p.x, p.y);
        h.m.dialog = true; h.refresh();
        h.host.touch(3, p.x, p.y);
        assert.deepStrictEqual(h.pressed, []);
    });
    it('another screen with the same keys came up under the finger: nothing is pressed or scrolled there', () => {
        const h = harness(), p = h.at('manual'), old = h.find('manual');
        h.host.touch(1, p.x, p.y);
        const other = { id: 'other', initialFocus: 'manual', build: h.scr.build };
        h.host.push(other);
        h.host.refresh(other);
        h.host.touch(2, p.x, p.y - 100); h.host.touch(3, p.x, p.y);
        assert.deepStrictEqual(h.pressed, []);
        assert.strictEqual(h.scroll('page'), 0);
        assert.strictEqual(old.pressed, false);
        assert.deepStrictEqual(h.errors, []);
    });
});

describe('UiHost: touch scrolling across a rebuild', () => {
    it('a drag goes on after a rebuild and the list does not jump back to the focused row', () => {
        const h = harness(), p = h.at('it:1');
        assert.strictEqual(h.host.focus.currentKey, 'it:0');
        h.host.touch(1, p.x, p.y);
        h.host.touch(2, p.x, p.y - 400);
        const a = h.scroll('page');
        h.refresh();
        assert.strictEqual(h.scroll('page'), a, 'kept by the rebuild');
        h.host.touch(2, p.x, p.y - 700);
        assert.strictEqual(h.scroll('page'), a + 300, 'the same finger still scrolls');
        h.host.touch(3, p.x, p.y - 700);
        h.refresh(); h.refresh();
        assert.strictEqual(h.scroll('page'), a + 300);
        assert.strictEqual(h.host.focus.currentKey, 'it:0');
        assert.deepStrictEqual(h.pressed, []);
    });
    it('scrolled back to the very top by touch with the focus far below: stays at the top', () => {
        const h = harness();
        h.host.focus.focus('it:15');
        assert.ok(h.scroll('page') > 500);
        drag(h, { x: 600, y: 300 }, 0, 5000);
        assert.strictEqual(h.scroll('page'), 0);
        h.refresh();
        assert.strictEqual(h.scroll('page'), 0);
    });
    it('the knob shows the focused row again, and from then on a rebuild keeps it in view', () => {
        const h = harness();
        drag(h, h.at('it:1'), 0, -900);
        h.refresh();
        h.host.input({ rotate: 1 });
        const seen = () => { h.host.scene.layout(); const f = h.find('it:1').frame, v = h.find('page').frame; return f.y >= v.y && f.y + f.h <= v.y + v.h; };
        assert.strictEqual(h.host.focus.currentKey, 'it:1');
        assert.ok(seen());
        h.m.head = 900; h.refresh();        // content grew above the focused row
        assert.ok(seen());
    });
});

describe('UiHost: the drag direction picks the scroll view', () => {
    it('a vertical drag on a poster row scrolls the page, a horizontal one the row; locked for the whole drag', () => {
        const h = harness(), p = h.at('card1'), y0 = h.scroll('page');
        h.host.touch(1, p.x, p.y);
        h.host.touch(2, p.x + 5, p.y - 60);
        h.host.touch(2, p.x - 200, p.y - 100);
        h.host.touch(3, p.x - 200, p.y - 100);
        assert.strictEqual(h.scroll('page'), y0 + 100);
        assert.strictEqual(h.scroll('row'), 0);
        const q = h.at('card1'), y1 = h.scroll('page');
        drag(h, q, -300, -40);
        assert.strictEqual(h.scroll('row'), 300);
        assert.strictEqual(h.scroll('page'), y1);
        assert.deepStrictEqual(h.pressed, []);
    });
    it('a row that fits does not take a vertical drag; a sideways start in a plain list still scrolls it', () => {
        const h = harness();
        h.m.cards = 2; h.refresh();
        const y0 = h.scroll('page');
        drag(h, h.at('card1'), 0, -100);
        assert.strictEqual(h.scroll('page'), y0 + 100);
        const p = h.at('it:1');
        h.host.touch(1, p.x, p.y); h.host.touch(2, p.x + 14, p.y); h.host.touch(3, p.x + 14, p.y - 100);
        assert.strictEqual(h.scroll('page'), y0 + 200);
    });
});

describe('UiHost: an open dialog owns touch and knob', () => {
    const tap = (h, p) => { h.host.touch(1, p.x, p.y); h.host.touch(3, p.x, p.y); };
    it('taps and drags beside it do nothing behind it; its button works; closed, the screen reacts again', () => {
        const h = harness(), p = h.at('manual'), q = h.at('it:1');
        h.m.dialog = true; h.refresh();
        tap(h, p); tap(h, q);
        h.host.touch(1, p.x, p.y);
        assert.strictEqual(h.find('manual').pressed, false, 'no press highlight behind the dialog');
        h.host.touch(3, p.x, p.y);
        drag(h, q, 0, -300);
        assert.deepStrictEqual(h.pressed, []);
        assert.strictEqual(h.scroll('page'), 0);
        assert.strictEqual(h.host.focus.currentKey, 'dlg:ok');
        h.host.focus.focus('manual');           // focus put behind the dialog by code: a press must not run it
        h.host.input({ press: 'short' });
        assert.deepStrictEqual(h.pressed, []);
        [{ rotate: 1 }, { rotate: -1 }, { tilt: 'up' }, { tilt: 'down' }, { tilt: 'right' }].forEach(ev => {
            h.host.input(ev);
            assert.strictEqual(h.host.focus.currentKey, 'dlg:ok', JSON.stringify(ev));
        });
        h.host.input({ press: 'short' });
        const ok = h.find('dlg:ok').frame;
        tap(h, { x: ok.x + ok.w / 2, y: ok.y + ok.h / 2 });
        assert.deepStrictEqual(h.pressed, ['ok', 'ok']);
        h.m.dialog = false; h.refresh();
        tap(h, p);
        assert.deepStrictEqual(h.pressed, ['ok', 'ok', 'manual']);
        assert.deepStrictEqual(h.errors, []);
    });
    it('a hidden dialog blocks nothing; shown without a rebuild it cancels the tap under way', () => {
        const h = harness(), p = h.at('manual');
        h.m.dialog = true; h.refresh();
        h.find('dlg').set({ visible: false });
        tap(h, p);
        assert.deepStrictEqual(h.pressed, ['manual']);
        h.host.touch(1, p.x, p.y);
        h.find('dlg').set({ visible: true });
        h.host.touch(3, p.x, p.y);
        assert.deepStrictEqual(h.pressed, ['manual']);
    });
    it('a dialog that comes up during a drag stops the list behind it', () => {
        const h = harness(), p = h.at('it:1');
        h.host.touch(1, p.x, p.y); h.host.touch(2, p.x, p.y - 200);
        const a = h.scroll('page');
        assert.ok(a > 0);
        h.m.dialog = true; h.refresh();
        h.host.touch(2, p.x, p.y - 400); h.host.touch(3, p.x, p.y - 500);
        assert.strictEqual(h.scroll('page'), a);
    });
    it('a list inside the dialog still scrolls by touch, and touch and knob use the same (last) trap', () => {
        const h = harness();
        h.m.dialog = true; h.refresh();
        const sv = ui.ScrollView({ key: 'in', direction: 'y', fill: true });
        for (let i = 0; i < 20; i++) sv.add(ui.Button({ key: 'in' + i, height: 100, width: 400 }, t));
        h.host.scene.root.add(ui.Stack({ key: 'dlg2', fill: true, focusTrap: true }).add(sv));
        drag(h, h.at('in3'), 0, -150);
        assert.strictEqual(h.scroll('in'), 150);
        assert.strictEqual(h.scroll('page'), 0);
        assert.strictEqual(h.host.scene.activeTrap().key, 'dlg2');
        assert.ok(h.host.focus.focusables().every(n => /^in\d/.test(n.key)));
    });
});
