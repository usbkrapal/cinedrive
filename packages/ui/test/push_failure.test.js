// SPDX-License-Identifier: MIT
'use strict';
// A screen that cannot be built never freezes the UI: the host draws its error frame («Ошибка экрана: …»
// + Назад), and a push whose mount still throws is undone by the NavStack (the previous screen is mounted
// and shown again, the half-pushed one gets onPop) with the error going to the caller. FAKE link and clock.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const ui = require('..');
const { FakeText } = require('./fake_text');
const { FakeLink, fakeClock } = require('./fake_link');

const t = ui.theme;

function harness() {
    const clk = fakeClock(), link = new FakeLink(), errors = [], events = [];
    const host = new ui.UiHost({ link: link, theme: t, text: new FakeText(), timers: clk.timers, now: clk.now, log: { info() {}, warn() {}, error: m => errors.push(m) } });
    host.attach();
    const good = id => ({
        id: id, initialFocus: id + ':b',
        build(ctx) {
            const s = ctx.view.safe;
            return ui.Screen({ padding: [s.y, ctx.view.w - s.x - s.w, ctx.view.h - s.y - s.h, s.x] }).add(
                ui.Column({ key: id + ':body', fill: true }).add(ui.Button({ key: id + ':b', label: id, width: 150, height: 80 }, t)));
        },
        onShow: () => events.push('show ' + id), onHide: () => events.push('hide ' + id), onPop: () => events.push('pop ' + id)
    });
    host.push(good('home'));
    host.setVisible(true);
    link.becomeReady();
    clk.advance(1);
    return { clk: clk, link: link, host: host, errors: errors, events: events, good: good };
}

describe('UiHost: a screen whose build throws', () => {
    it('without buildError: the host error frame with the message and «Назад», which goes back', () => {
        const h = harness();
        h.host.push({ id: 'bad', build() { throw new Error('FIXTURE boom'); } });
        h.clk.advance(1);
        assert.strictEqual(h.host.topScreen().id, 'bad');
        assert.strictEqual(h.host.scene.find('ui:err:bad:text').props.text, 'Ошибка экрана: FIXTURE boom');
        assert.strictEqual(h.host.focus.currentKey, 'ui:err:bad:back', 'focus on «Назад»');
        assert.ok(h.errors.some(e => /build bad/.test(e)), 'logged');
        h.host.scene.find('ui:err:bad:back').props.onPress();
        h.clk.advance(1);
        assert.strictEqual(h.host.topScreen().id, 'home');
        assert.ok(h.host.scene.find('home:b'));
    });
    it('errorStrings: the app can give its own texts (English)', () => {
        const h = harness();
        h.host.errorStrings = { title: 'Screen error: {msg}', back: 'Back' };
        h.host.push({ id: 'bad', build() { throw new Error('x'); } });
        assert.strictEqual(h.host.scene.find('ui:err:bad:text').props.text, 'Screen error: x');
        assert.strictEqual(h.host.scene.find('ui:err:bad:back:label').props.text, 'Back');
    });
    it('buildError throwing: the host error frame instead', () => {
        const h = harness();
        h.host.push({ id: 'bad', build() { throw new Error('FIXTURE build'); }, buildError() { throw new Error('FIXTURE frame'); } });
        assert.strictEqual(h.host.scene.find('ui:err:bad:text').props.text, 'Ошибка экрана: FIXTURE build');
    });
    it('no frame at all (buildError and the error frame throw): push() rethrows, the stack is as before and the previous screen is shown again', () => {
        const h = harness();
        h.host.push(h.good('list'));
        h.host.focus.focus('list:b');
        h.events.length = 0;
        h.host._errorFrame = () => { throw new Error('FIXTURE no frame'); };
        const bad = { id: 'bad', build() { throw new Error('FIXTURE build'); }, buildError() { throw new Error('FIXTURE frame'); }, onPop: () => h.events.push('pop bad') };
        assert.throws(() => h.host.push(bad), /FIXTURE build/);
        assert.strictEqual(h.host.nav.depth, 2);
        assert.strictEqual(h.host.topScreen().id, 'list');
        assert.ok(h.host.scene.find('list:b'), 'list tree mounted again');
        assert.strictEqual(h.host.focus.currentKey, 'list:b', 'focus restored');
        assert.deepStrictEqual(h.events, ['hide list', 'pop bad', 'show list']);
        assert.strictEqual(h.host.scene.root, h.host.nav.top().root, 'the scene shows the list tree');
    });
});

describe('NavStack: a push whose mount throws is undone', () => {
    it('the entry leaves, the one below is mounted again, the error goes to the caller', () => {
        const mounted = [], restored = [];
        const nav = new ui.NavStack({
            mount: (e, why) => { if (e.screen.id === 'bad') throw new Error('FIXTURE mount'); mounted.push(e.screen.id + ':' + why); },
            focus: { snapshot: () => ({ key: 'k1', memory: {} }), restore: s => restored.push(s && s.key) }
        });
        nav.push({ id: 'a' });
        assert.throws(() => nav.push({ id: 'bad' }), /FIXTURE mount/);
        assert.strictEqual(nav.depth, 1);
        assert.strictEqual(nav.top().screen.id, 'a');
        assert.deepStrictEqual(mounted, ['a:push', 'a:pop']);
        assert.deepStrictEqual(restored, [null, 'k1']);
        assert.strictEqual(nav.top().focus, null);
        // the first screen failing: an empty stack, still the error to the caller
        const nav2 = new ui.NavStack({ mount: () => { throw new Error('FIXTURE first'); }, focus: { snapshot: () => null, restore() {} } });
        assert.throws(() => nav2.push({ id: 'x' }), /FIXTURE first/);
        assert.strictEqual(nav2.depth, 0);
    });
});
