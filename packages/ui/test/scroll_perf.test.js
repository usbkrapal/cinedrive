// SPDX-License-Identifier: MIT
'use strict';
// Scrolling without a layout and the text layout memo (0.1.3): a scroll moves the content's frames by the
// change of the whole-px offset, and the result (frames, ops, hit testing, focus ring) is exactly what a full
// layout at that offset gives. A layout re-measures, wraps or ellipsizes a text only when its text, style,
// maxLines or width changed.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { FakeText } = require('./fake_text');
const { FakeLink, fakeClock } = require('./fake_link');

const t = ui.theme;

/** FakeText that counts the calls layout makes. */
class CountingText extends FakeText {
    constructor() { super(); this.calls = { measure: 0, wrap: 0, ellipsize: 0 }; }
    measure(s, st) { this.calls.measure++; return super.measure(s, st); }
    wrap(s, st, w, n) { this.calls.wrap++; return super.wrap(s, st, w, n); }
    ellipsize(s, st, w) { this.calls.ellipsize++; return super.ellipsize(s, st, w); }
    total() { return this.calls.measure + this.calls.wrap + this.calls.ellipsize; }
}

/** A page: a vertical scroll view of n rows (title wrapped to 2 lines, badges, a long ellipsized line), each
 *  row holding a horizontal scroll view of chips (nested scrolling). */
function listScene(n, text) {
    const s = new ui.Scene({ text: text || new FakeText(), theme: t });
    const sv = ui.ScrollView({ key: 'sv', direction: 'y', grow: 1, gap: 8, padding: [8, 16] });
    for (let i = 0; i < n; i++) {
        const b = ui.Button({ key: 'r' + i, variant: 'secondary', direction: 'column', align: 'stretch', padding: [6, 12], gap: 4 }, t);
        b.add(ui.Text({ key: 'r' + i + ':t', text: 'Row ' + i + ' a release title long enough to wrap onto a second line of the row', style: t.type.secondary, maxLines: 2, width: 600 }));
        const chips = ui.ScrollView({ key: 'r' + i + ':chips', direction: 'x', gap: 6, width: 400 });
        for (let k = 0; k < 6; k++) chips.add(ui.Button({ key: 'r' + i + ':c' + k, label: 'chip ' + k, variant: 'ghost', focusable: false }, t));
        b.add(chips);
        b.add(ui.Text({ key: 'r' + i + ':e', text: 'an ellipsized tracker line that does not fit the row at all ' + i, style: t.type.secondary }));
        sv.add(b);
    }
    const root = ui.Screen({ key: 'root' }).add(ui.Row({ key: 'page', fill: true, align: 'stretch' }).add(ui.Column({ key: 'side', width: 200 }), ui.Column({ key: 'main', grow: 1, align: 'stretch' }).add(sv)));
    s.setRoot(root);
    s.setViewport(1200, 700);
    return s;
}

/** Frames of every node and the ops of a frame, for comparing two scenes. */
function state(s) {
    const frames = [];
    s.root.walk(n => frames.push(n.key + ' ' + n.frame.x + ',' + n.frame.y + ' ' + n.frame.w + 'x' + n.frame.h));
    return { frames: frames, words: Array.from(s.render().words), ring: JSON.stringify(s.ring.rect) };
}

/** The same scene laid out from scratch at the scroll offsets s has now. */
function fresh(s) {
    const r = listScene(s.root.children[0].children[1].children[0].children.length);
    s.root.walk(n => { if (n.kind === 'scroll') r.find(n.key).state.scroll = n.state.scroll; });
    if (s.focusTarget) r.setFocusTarget(r.find(s.focusTarget.key));
    r.layout();
    return r;
}

describe('scrolling without a layout', () => {
    it('scrollBy moves the content and the result equals a full layout at that offset', () => {
        const s = listScene(30);
        s.render();
        const L = s.stats.layouts;
        [120, 37, -15, 400, 1e6, -250].forEach(d => {
            assert.ok(ui.scrollBy(s.find('sv'), d));
            assert.strictEqual(s.needsLayout, false, 'no layout scheduled');
            const a = state(s), b = state(fresh(s));
            assert.deepStrictEqual(a.frames, b.frames, 'frames after ' + d);
            assert.deepStrictEqual(a.words, b.words, 'ops after ' + d);
        });
        assert.strictEqual(s.stats.layouts, L, 'scrolling ran no layout');
        assert.ok(s.stats.scrolls >= 6);
    });
    it('fractional (touch drag) deltas: content at the rounded offset, same as a layout', () => {
        const s = listScene(30);
        s.render();
        const L = s.stats.layouts;
        for (let i = 0; i < 40; i++) {
            ui.scrollBy(s.find('sv'), 7.3 + (i % 3) * 0.45);
            const a = state(s), b = state(fresh(s));
            assert.deepStrictEqual(a.frames, b.frames, 'frames at ' + s.find('sv').state.scroll);
            assert.deepStrictEqual(a.words, b.words);
        }
        assert.ok(s.find('sv').state.scroll % 1 !== 0, 'the offset itself keeps its fraction');
        assert.strictEqual(s.stats.layouts, L);
    });
    it('nested scroll views, the focus ring, its clip and hit testing follow the moved content', () => {
        const s = listScene(30), fe = new ui.FocusEngine(s);
        s.render();
        fe.focus('r0');
        ui.scrollBy(s.find('r3:chips'), 90);
        const L = s.stats.layouts;
        for (let i = 1; i < 20; i++) {
            assert.ok(fe.rotate(1));
            const a = state(s), b = state(fresh(s));
            assert.deepStrictEqual(a.frames, b.frames, 'frames at r' + i);
            assert.deepStrictEqual(a.words, b.words, 'ops at r' + i);
            assert.strictEqual(a.ring, b.ring, 'ring at r' + i);
            const f = s.find('r' + i).frame;
            assert.strictEqual(s.hitTest(f.x + 3, f.y + 3), s.find('r' + i), 'hit r' + i);
        }
        assert.ok(s.find('sv').state.scroll > 0, 'scrolled into view');
        assert.strictEqual(s.stats.layouts, L, 'focus moves in the list ran no layout');
        const c = s.find('r3:c5').frame, before = c.x;
        ui.scrollBy(s.find('r3:chips'), -40);
        assert.strictEqual(s.find('r3:c5').frame.x, before + 40, 'inner scroll moved its own content only');
    });
    it('a scroll while a layout is pending (or before the first) falls back to the layout', () => {
        const s = listScene(10);
        ui.scrollBy(s.find('sv'), 50);                 // never laid out: no max yet, offset kept
        assert.strictEqual(s.find('sv').state.scroll, 50);
        s.render();
        assert.strictEqual(s.find('sv').state.applied, 50);
        s.find('r0:t').set({ text: 'changed' });
        const L = s.stats.layouts;
        ui.scrollBy(s.find('sv'), 30);
        s.render();
        assert.strictEqual(s.stats.layouts, L + 1);
        assert.strictEqual(s.find('sv').state.applied, 80);
        assert.strictEqual(s.find('r0').frame.y, fresh(s).find('r0').frame.y);
    });
});

describe('text layout memo', () => {
    it('a second layout of unchanged texts measures, wraps and ellipsizes nothing', () => {
        const ft = new CountingText(), s = listScene(20, ft);
        s.render();
        assert.ok(ft.total() > 0);
        const before = ft.total();
        s.needsLayout = true; s.render();
        assert.strictEqual(ft.total(), before, JSON.stringify(ft.calls));
        // only the changed text is laid out again
        s.find('r4:t').set({ text: 'a new title' });
        s.render();
        assert.ok(ft.total() > before && ft.total() - before <= 4, 'one text again: ' + (ft.total() - before));
        assert.deepStrictEqual(s.find('r4:t')._lines, ['a new title']);
    });
    it('width, style and maxLines changes recompute the lines', () => {
        const ft = new FakeText(), s = new ui.Scene({ text: ft, theme: t });
        const str = 'one two three four five six', st20 = { size: 20, weight: 'regular' }, st10 = { size: 10, weight: 'regular' };
        const tx = ui.Text({ key: 'x', text: str, style: st20, maxLines: 2, width: 100 });
        s.setRoot(ui.Screen().add(ui.Column({ key: 'c' }).add(tx))); s.setViewport(800, 400); s.render();
        assert.deepStrictEqual(tx._lines, ft.wrap(str, st20, 100, 2));
        tx.set({ width: 60 }); s.render();
        assert.deepStrictEqual(tx._lines, ft.wrap(str, st20, 60, 2));
        assert.notDeepStrictEqual(ft.wrap(str, st20, 60, 2), ft.wrap(str, st20, 100, 2));
        tx.set({ maxLines: 1 }); s.render();
        assert.deepStrictEqual(tx._lines, [ft.ellipsize(str, st20, 60)]);
        tx.set({ style: st10 }); s.render();
        assert.deepStrictEqual(tx._lines, [ft.ellipsize(str, st10, 60)]);
        tx.set({ width: 1000 }); s.render();
        assert.deepStrictEqual(tx._lines, [str]);
        tx.set({ text: 'other' }); s.render();
        assert.deepStrictEqual(tx._lines, ['other']);
    });
    it('UiHost.refresh hands the text memo to the rebuilt nodes of the same key; a touch drag runs no layout', () => {
        const ft = new CountingText(), clk = fakeClock(), link = new FakeLink();
        const host = new ui.UiHost({ link: link, theme: t, text: ft, timers: clk.timers, now: clk.now, log: { info() {}, warn() {}, error(m) { throw new Error(m); } } });
        let changed = false;
        const scr = {
            id: 'list', initialFocus: 'r0',
            build() {
                const sv = ui.ScrollView({ key: 'sv', direction: 'y', height: 500, gap: 8 });
                for (let i = 0; i < 30; i++) {
                    const b = ui.Button({ key: 'r' + i, variant: 'secondary', direction: 'column', align: 'stretch' }, t);
                    b.add(ui.Text({ key: 'r' + i + ':t', text: (changed && i === 3 ? 'new ' : '') + 'row ' + i + ' a title that wraps onto two lines of text', style: t.type.secondary, maxLines: 2, width: 300 }));
                    b.add(ui.Text({ key: 'r' + i + ':e', text: 'a line too long for the row that is cut with an ellipsis ' + i, style: t.type.secondary, width: 250 }));
                    sv.add(b);
                }
                return ui.Screen({ key: 'scr' }).add(sv);
            }
        };
        host.attach(); host.push(scr); host.setVisible(true); link.becomeReady(); clk.advance(1);
        const lay = () => ft.calls.wrap + ft.calls.ellipsize;
        let before = lay();
        assert.ok(before > 0);
        host.refresh(scr); clk.advance(1);
        assert.strictEqual(lay(), before, 'same texts: nothing wrapped or ellipsized again');
        changed = true;
        host.refresh(scr); clk.advance(1);
        assert.ok(lay() - before >= 1 && lay() - before <= 2, 'only the changed text: ' + (lay() - before));
        assert.strictEqual(host.scene.find('r3:t')._lines[0].indexOf('new row 3'), 0);
        // a drag over the list scrolls it without a layout
        const L = host.scene.stats.layouts, f = host.scene.find('sv').frame;
        host.touch(1, f.x + 20, f.y + 400);
        for (let y = 390; y > 100; y -= 13.5) host.touch(2, f.x + 20, f.y + y);
        host.touch(3, f.x + 20, f.y + 100);
        clk.advance(1);
        assert.ok(host.scene.find('sv').state.scroll > 250);
        assert.strictEqual(host.scene.stats.layouts, L, 'dragging ran no layout');
    });
});
