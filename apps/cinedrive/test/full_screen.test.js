// SPDX-License-Identifier: MIT
'use strict';
// ADR-0030 «Видео на весь экран» and ADR-0020 rev 5: the area in both directions, touch claims, hide rules, all
// three driving modes, the setting, the fallbacks, the agreement. FAKE renderer link, gate, Core and player.
// Controls: the player's own OSD when it has one (scr.osd), else a stand-in with the same two calls.
const assert = require('assert');
const { describe, it } = require('../../../test/run');
const { startHarness } = require('./harness');
const ui = require('../../../packages/ui');
const SM = require('../settings_model');
const S = require('../../../packages/core_api/core_api_settings');
const strings = require('../cd_strings');

const SAFE = { x: 108, y: 82, w: 1790, h: 638 }, FULL = { x: 84, y: 0, w: 1836, h: 720 };
const CAPS = { touch: true, controller: true, frontGate: true, video: true };
const XREADY = { caps: CAPS, appArea: SAFE };
const MODE = 'playback.drivingMode', CONSENT = 'playback.vimConsent';

async function until(h, fn, what) {
    for (let i = 0; i < 200; i++) {
        if (fn()) return;
        await new Promise(r => setTimeout(r, 5));
        await h.settle(1);
    }
    assert.fail('timeout: ' + what);
}
/** The player playing a FAKE film with its controls shown. mode: a driving mode chosen while parked. */
async function film(o) {
    o = o || {};
    const h = await startHarness({ player: true, linkOpts: { xready: o.xready || XREADY, screen: o.screen } });
    if (o.mode === 'videoForPassengers') assert.ok(await h.app.driveOn({ [CONSENT]: { version: SM.CONSENT_VERSION }, [MODE]: o.mode }));
    else if (o.mode) assert.ok(await h.app.driveOn({ [MODE]: o.mode }));
    if (o.set) assert.ok(await SM.save(h.app, o.set));
    h.app.open('sources', { item: { tmdbType: 'movie', tmdbId: 900003 }, title: 'FIXTURE', autoplay: true, resume: false });
    await until(h, () => h.top().id === 'player' && h.top().model.state === 'Playing' && h.top().model.videoPath && h.top().model.phase === 'open', 'playing');
    const scr = h.scr = h.top();
    if (!scr.osd) {
        let hidden = false;
        scr.osd = { hidden: () => hidden && h.app.drive.decision().video === true, show() { hidden = false; h.host.refresh(scr); }, standIn() { hidden = true; h.host.refresh(scr); } };
        h.host.refresh(scr);
    }
    h.clk.advance(300);
    return h;
}
/** Controls away, the frame sent. */
function hide(h) {
    if (h.scr.osd.standIn) h.scr.osd.standIn();
    else for (let i = 0; i < 12 && !h.scr.osd.hidden(); i++) h.clk.advance(500);
    h.clk.advance(300);
    assert.strictEqual(h.scr.osd.hidden(), true, 'controls hidden');
}
function show(h) { h.scr.osd.show(); h.clk.advance(300); }
const last = h => { const f = h.link.frames(); return ui.disassemble(f[f.length - 1].words); };
/** What the last frame sent paints: {whole: covers the display, strip: anything above y 82 or left of x 108, video} */
function painted(h) {
    let clip = { x: 0, y: 0, x2: 1920, y2: 720 }, box = { x: 1920, y: 720, x2: 0, y2: 0 }, video = null;
    last(h).forEach(l => {
        const m = /^(RECT|RRECT|CARD|PICTURE|VIDEO|CLIP) (-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)/.exec(l);
        if (l === 'NOCLIP') clip = { x: 0, y: 0, x2: 1920, y2: 720 };
        if (!m) return;
        const r = { x: +m[2], y: +m[3], x2: +m[2] + +m[4], y2: +m[3] + +m[5] };
        if (m[1] === 'CLIP') { clip = r; return; }
        if (m[1] === 'VIDEO') video = [r.x, r.y, r.x2 - r.x, r.y2 - r.y];
        box = { x: Math.min(box.x, Math.max(r.x, clip.x)), y: Math.min(box.y, Math.max(r.y, clip.y)), x2: Math.max(box.x2, Math.min(r.x2, clip.x2)), y2: Math.max(box.y2, Math.min(r.y2, clip.y2)) };
    });
    return { box: [box.x, box.y, box.x2, box.y2], video: video };
}
function assertCovered(h, what) {
    assert.deepStrictEqual(painted(h), { box: [0, 0, 1920, 720], video: [0, 0, 1920, 720] }, what);
    assert.deepStrictEqual(h.link.claims, [FULL], what);
}
/** Today's area: BMW's strip and column see-through, only the safe area claimed. video: undefined = any. */
function assertToday(h, video, what) {
    const p = painted(h);
    assert.ok(p.box[0] >= 108 && p.box[1] >= 82 && p.box[2] <= 1898, (what || '') + ' painted ' + p.box);
    if (video !== undefined) assert.deepStrictEqual(p.video, video, what);
    assert.deepStrictEqual(h.link.claims, [SAFE], what);
}
const CUT = [0, 0, 1920, 720], TODAY = [108, 82, 1790, 638];
const withFilm = (o, fn) => async () => { const h = await film(o); try { await fn(h); } finally { await h.stop(); } };

describe('full screen: the area and the touch claims (ADR-0030)', () => {
    it('parked: hidden controls cover the display, shown ones give the strip and the column back, the film stays put', withFilm({}, async h => {
        assertToday(h, CUT, 'shown');
        hide(h); assertCovered(h, 'hidden');
        show(h); assertToday(h, CUT, 'shown again');
        assert.strictEqual(h.link.sent.filter(m => m.type === 'place').length, 1, 'never a second PLACE');
        h.link.sent.filter(m => m.type === 'claim').forEach(m => m.rects.forEach(r => assert.ok(r.x >= 84, 'the column is never claimed')));
    }));
    it('what is covered is ours: the claim goes before the covering frame and shrinks after the next one', withFilm({}, async h => {
        h.link.sent.length = 0;
        hide(h);
        let t = h.link.sent.filter(m => m.type === 'claim' || m.type === 'frame');
        assert.strictEqual(t.filter(m => m.type === 'claim').length, 1);
        assert.deepStrictEqual(t[t.findIndex(m => m.type === 'claim')].rects, [FULL]);
        assert.strictEqual(t[t.findIndex(m => m.type === 'claim') + 1].type, 'frame');
        h.link.sent.length = 0;
        show(h);
        t = h.link.sent.filter(m => m.type === 'claim' || m.type === 'frame');
        assert.deepStrictEqual(t.slice(0, 2).map(m => m.type), ['frame', 'claim']);
    }));
    it('leaving the player (back, or another screen over it) releases the strip', withFilm({}, async h => {
        hide(h);
        h.app.open('diag'); await h.settle();
        assertToday(h, null, 'diagnostics over the player');
        h.host.back('test'); await h.settle();
        assert.strictEqual(h.top(), h.scr);
        hide(h); assertCovered(h);
        h.host.back('long-press'); await h.settle();
        assert.notStrictEqual(h.top().id, 'player');
        assertToday(h, null, 'after the player');
    }));
});

describe('full screen: driving modes (ADR-0020 rev 5)', () => {
    it('mode 3: the film stays full screen while moving, nothing over it with the controls hidden (no off button, rev 6)', withFilm({ mode: 'videoForPassengers' }, async h => {
        hide(h); assertCovered(h, 'parked');
        h.gate.set(false); await h.settle();
        assert.strictEqual(h.app.drive.decision().reason, 'passenger_video');
        if (!h.scr.osd.hidden()) hide(h);
        assertCovered(h, 'moving');
        assert.ok(!h.find('pl:vimOff'), 'no off button');
        show(h); assertToday(h, CUT, 'one tap: BMW\'s strip is visible while moving');
        h.gate.set(true); await h.settle();
        hide(h); assertCovered(h, 'parked again');
    }));
    it('mode 3 switched off while moving («Пауза», app.driveOff as Settings does): no picture and today\'s area in the next frame', withFilm({ mode: 'videoForPassengers' }, async h => {
        h.gate.set(false); await h.settle();
        hide(h); assertCovered(h);
        const n = h.link.frames().length;
        h.app.driveOff({ 'playback.drivingMode': 'pause' }); h.clk.advance(1);
        assert.strictEqual(h.link.frames().length, n + 1, 'the very next frame');
        assertToday(h, null);
    }));
    ['pause', 'audioOnly'].forEach(mode => it(mode + ': the car starts = no picture and today\'s area in the next frame; back at the stop', withFilm({ mode: mode === 'pause' ? null : mode }, async h => {
        hide(h); assertCovered(h, 'parked');
        const n = h.link.frames().length;
        h.gate.set(false); h.clk.advance(1);
        assert.strictEqual(h.link.frames().length, n + 1, 'the very next frame');
        assertToday(h, null, 'moving');
        await h.settle(); h.clk.advance(10000); await h.settle();
        assertToday(h, null, 'still moving');
        h.gate.set(true); await h.settle();
        assert.ok(painted(h).video, 'the picture is back');
    })));
    it('mode 3 with the previous agreement: no picture, today\'s area', withFilm({ mode: 'videoForPassengers' }, async h => {
        hide(h);
        h.app.drive.update({ [CONSENT]: { version: SM.CONSENT_VERSION - 1 } });
        h.gate.set(false); await h.settle();
        assert.strictEqual(h.app.drive.decision().video, false);
        assertToday(h, null);
    }));
});

describe('full screen: what hides the app works as before', () => {
    [true, false].forEach(parked => it('popup, call or camera taking the focus hides at once, ' + (parked ? 'parked' : 'moving') + '; the controls come back first', withFilm({ mode: 'videoForPassengers' }, async h => {
        if (!parked) { h.gate.set(false); await h.settle(); }
        hide(h); assertCovered(h);
        h.link.sent.length = 0;
        h.host.setVisible(false);                         // cinedrive_app sync(): MAIN lost the focus
        assert.deepStrictEqual(h.link.sent.map(m => m.type + ':' + m.on), ['show:false'], 'SHOW 0 in the same call, nothing before it');
        assert.strictEqual(h.link.grabbing, false);
        h.clk.advance(20000);
        assert.strictEqual(h.link.frames().length, 0, 'no frame while hidden');
        h.host.setVisible(true);
        const sent = h.link.sent.filter(m => m.type === 'frame' || m.type === 'show' && m.on).map(m => m.type);
        assert.deepStrictEqual(sent, ['frame', 'show'], 'the new frame is there before SHOW 1');
        assertToday(h, CUT, 'the frame SHOW 1 shows');
        h.clk.advance(1);
        assert.strictEqual(h.scr.osd.hidden(), false);
        assertToday(h, CUT);
    })));
    it('the car starts during a popup in «Пауза»: SHOW 1 finds a frame without the picture, also with a TICK missing', withFilm({}, async h => {
        hide(h);
        h.host.setVisible(false);
        h.gate.set(false); h.clk.advance(2000);
        h.link.waiting = true; h.host.lastSent = h.clk.now();
        h.link.sent.length = 0;
        h.host.setVisible(true);
        assert.deepStrictEqual(h.link.sent.filter(m => m.type === 'frame' || m.type === 'show').map(m => m.type), ['frame', 'show']);
        assertToday(h, null);
    }));
    [true, false].forEach(parked => [true, false].forEach(hidden => it('camera (the renderer hides us itself), ' + (parked ? 'parked' : 'moving') + ', controls ' + (hidden ? 'hidden' : 'shown') + ': nothing covered behind it, the controls first after it', withFilm({ mode: 'videoForPassengers' }, async h => {
        const state = on => h.link.emit('state', { onScreen: on, front: true });
        state(true);
        if (!parked) { h.gate.set(false); await h.settle(); }
        if (hidden) { hide(h); assertCovered(h); } else show(h);
        for (let i = 0; i < 3; i++) {                     // more than two: not counted as CLOSED
            state(false); h.clk.advance(300);
            assertToday(h, CUT, 'uncovered at once');
            if (h.scr.osd.standIn) h.scr.osd.standIn();
            h.clk.advance(15000);
            assertToday(h, CUT, 'the controls\' time ran out behind the camera');
            state(true);
            assert.strictEqual(h.scr.osd.hidden(), false);
            h.clk.advance(3500);
            assert.strictEqual(h.scr.osd.hidden(), false, 'their full time again');
            assertToday(h, CUT, 'back');
            hide(h); assertCovered(h, 'full screen goes on');
        }
        assert.strictEqual(h.app.full.state(), 'on');
    }))));
    it('the renderer\'s first states and a new connection do not hold full screen back', withFilm({}, async h => {
        const state = on => h.link.emit('state', { onScreen: on, front: true });
        state(false); hide(h); assertCovered(h, 'never on the screen yet');
        state(true); assert.strictEqual(h.scr.osd.hidden(), true, 'the first «on screen» is no return');
        state(false);
        h.clk.advance(6000); h.link.emit('close'); h.link.becomeReady(); h.clk.advance(1);
        hide(h); assertCovered(h, 'new connection');
    }));
    it('CLOSED: the knob goes back to the HMI, then the controls come back first', withFilm({}, async h => {
        hide(h);
        h.link.emit('closed');
        assert.strictEqual(h.link.grabbing, false);
        h.clk.advance(701);
        assertToday(h, CUT);
        hide(h); assertCovered(h, 'one CLOSED does not end full screen');
    }));
});

describe('full screen: setting and fallbacks', () => {
    it('on by default; off in Settings = today\'s picture; switching works during a film', withFilm({}, async h => {
        assert.strictEqual(S.SETTINGS['player.fullScreen'].default, true);
        assert.strictEqual(h.app.full.state(), 'on');
        h.app.open('settings', { cat: 'player' }); await h.settle();
        h.press('set:pl:full'); await h.settle();
        assert.strictEqual(h.fake.settings['player.fullScreen'], false);
        h.host.back('test'); await h.settle();
        hide(h); assertToday(h, TODAY, 'off');
        assert.strictEqual(h.app.full.state(), 'off');
        assert.ok(await SM.save(h.app, { 'player.fullScreen': true }));
        h.host.refresh(h.scr); hide(h); assertCovered(h, 'on again');
    }));
    it('0.1.7: no item for the car\'s media display (always on); a stored legacy player.carInfo changes nothing', async () => {
        const h = await startHarness({});
        try {
            for (const lang of ['ru', 'en']) {
                h.app.setLanguage(lang);
                h.app.settings['player.carInfo'] = true;
                h.app.open('settings', { cat: 'player' }); await h.settle();
                assert.ok(h.find('set:pl:full') && !h.find('set:pl:carInfo'), lang);
                assert.ok(!('settings.player.carInfo' in strings[lang.toUpperCase()]), lang + ': string gone');
                h.host.nav.pop(); h.clk.advance(1);
            }
            h.app.setLanguage('ru');
        } finally { await h.stop(); }
    });
    it('a Core without the key: off', withFilm({}, async h => {
        h.app.settings['player.fullScreen'] = null;
        h.host.refresh(h.scr); hide(h);
        assertToday(h, TODAY);
    }));
    ['touch', 'video', 'frontGate'].forEach(cap => it('a renderer without ' + cap + ': today\'s area', withFilm({ xready: { caps: Object.assign({}, CAPS, { [cap]: false }), appArea: SAFE } }, async h => {
        hide(h); assertToday(h, TODAY);
        assert.strictEqual(h.app.full.state(), 'no area');
    })));
    it('two CLOSED within 60 s while covering: today\'s area until the app restarts; further apart: kept', withFilm({}, async h => {
        const closed = () => { hide(h); h.link.emit('closed'); h.clk.advance(701); };
        closed(); h.clk.advance(61000); closed();
        hide(h); assertCovered(h, '61 s apart');
        h.link.emit('closed'); h.clk.advance(701);
        hide(h); assertToday(h, TODAY, 'the second within 60 s');
        assert.strictEqual(h.app.full.state(), 'touch outside');
        assert.ok(h.k.warns.some(w => /full screen off/.test(w)));
    }));
    it('a tap outside that closes MAIN (BMW\'s back button) does not count', withFilm({}, async h => {
        for (let i = 0; i < 3; i++) {
            hide(h); h.link.emit('closed'); h.host.setVisible(false); h.clk.advance(1000);
            h.host.setVisible(true); h.clk.advance(1);
        }
        hide(h); assertCovered(h);
    }));
    ['renderError', 'close'].forEach(ev => it(ev + ' within 5 s of covering: today\'s area; later: kept', withFilm({}, async h => {
        hide(h); h.clk.advance(5001); h.link.emit(ev);
        if (ev === 'close') { h.link.becomeReady(); h.clk.advance(1); assertToday(h, CUT, 'a new connection starts with the controls'); }
        else show(h);
        hide(h); assertCovered(h, 'late ' + ev);
        show(h); hide(h); h.link.emit(ev);
        if (ev === 'close') h.link.becomeReady();
        h.clk.advance(300); hide(h);
        assertToday(h, TODAY, 'early ' + ev);
    })));
    it('an exception in the full layout: the normal player frame, and no second try', withFilm({}, async h => {
        let n = 0;
        const osd = h.scr.osd;
        h.scr.osd = { hidden() { n++; throw new Error('FIXTURE layout'); }, show() {} };
        h.host.refresh(h.scr); h.clk.advance(300);
        h.host.refresh(h.scr); h.clk.advance(300);
        assertToday(h, TODAY);
        assert.strictEqual(n, 1);
        assert.strictEqual(h.app.full.state(), 'layout error');
        h.scr.osd = osd;
    }));
    it('an exception while drawing the full layout: the normal player frame, full screen off', withFilm({}, async h => {
        hide(h); assertCovered(h);
        const render = h.host.scene.render;
        h.host.scene.render = function () { if (this.root.key === 'full:screen') throw new Error('FIXTURE draw'); return render.call(this); };
        h.host.refresh(h.scr); h.clk.advance(300);
        assertToday(h, TODAY);
        assert.strictEqual(h.app.full.state(), 'layout error');
    }));
    it('nothing can be drawn and the gate closes: an empty frame, kept alive, not the old film', withFilm({}, async h => {
        hide(h); assertCovered(h);
        h.host.scene.render = () => { throw new Error('FIXTURE draw'); };
        h.gate.set(false); h.clk.advance(1);
        const check = () => { assert.deepStrictEqual(last(h), ['CLEAR #00000000']); assert.deepStrictEqual(h.link.claims, [SAFE]); };
        check();
        const n = h.link.frames().length;
        h.clk.advance(5000); check();
        assert.ok(h.link.frames().length > n, 'kept alive');
    }));
});

describe('full screen: renderer area and agreement', () => {
    it('fullAreaFor: iDrive 7 with a known app area only; the claim never reaches the back column', () => {
        const f = (w, h, x, native) => ui.fullAreaFor(ui.viewportFor({ w: w, h: h }, x), x, native);
        assert.deepStrictEqual(f(1920, 720, XREADY, true), { film: { x: 0, y: 0, w: 1920, h: 720 }, claim: FULL });
        assert.strictEqual(f(1920, 720, XREADY, false), null, 'upstream dialect');
        assert.strictEqual(f(1920, 720, null, true), null);
        assert.strictEqual(f(1920, 720, { caps: CAPS, appArea: null }, true), null, 'fallback area');
        assert.strictEqual(f(2880, 960, XREADY, true), null, 'another display');
    });
    it('the agreement (version 3) names the covered icons and the instrument cluster, RU and EN', () => {
        assert.strictEqual(SM.CONSENT_VERSION, 3);
        const t = strings.translator('ru');
        assert.ok(/значки/.test(t('consent.p6')) && /приборной панели/.test(t('consent.p6')));
        assert.ok(/warning icons/.test(t('consent.en')) && /instrument cluster/.test(t('consent.en')));
    });
    it('the agreement page shows both texts whole', async () => {
        const h = await startHarness({});
        try {
            h.app.open('consent', { onAccept() {} }); await h.settle();
            for (let i = 0; i < 7; i++) {
                const n = h.find('consent:p' + i);
                assert.ok(n, 'paragraph ' + i);
                assert.strictEqual(n._lines.join(' ').replace(/\s+/g, ' '), n.props.text.replace(/\s+/g, ' '));
            }
        } finally { await h.stop(); }
    });
    it('version 2 stored in Core: mode 3 and arming are dropped, choosing it again needs the new agreement', () => {
        const v = Object.assign(S.defaults(), { [MODE]: 'videoForPassengers', [CONSENT]: { version: 2, acceptedAt: 1 }, 'playback.vimArmed': true });
        const n = S.normalize(Object.assign({}, v), []);
        assert.strictEqual(n[MODE], 'pause');
        assert.strictEqual(n['playback.vimArmed'], false);
        assert.strictEqual(S.crossCheck(v).code, 'bad_state');
    });
});
