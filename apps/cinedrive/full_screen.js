// SPDX-License-Identifier: MIT
'use strict';
// «Видео на весь экран» (player.fullScreen, ADR-0030): the film over the whole 1920x720 display.
//   - Only the player, only while its picture is on screen. The picture itself is the drive decision's
//     (ADR-0020): parked, or armed mode 3 while moving. No picture (podcast view) = today's area.
//   - Controls hidden: film and black bars over the whole display, BMW's status strip and left column too.
//     Touch is claimed from x 84 on; the column (x 0..84) is never claimed, a tap there is BMW's.
//   - Controls shown: the film keeps its place and size but is cut to today's area, so BMW's strip and column
//     show (clock, warning, call icons) and only today's area is claimed.
//   - After a popup, a call, the camera, CLOSED or a new renderer connection the controls come back first. While the
//     renderer has us off the screen (host.offScreen) nothing is covered, also when the controls hide meanwhile.
//   - What hides the app (focus, yield surfaces, CLOSED, 3 s rule) is not touched here.
// Fallback to today's area for the rest of this app run: two CLOSED within 60 s while covering with MAIN still up
// (this renderer does not give us the strip), a renderer ERROR or a lost connection within 5 s of covering, or an
// exception in this layout (building or drawing it). No full area on this renderer (ui_host fullAreaFor): never full screen.
const ui = require('../../packages/ui');

const CLOSED_WINDOW_MS = 60000, ENTER_MS = 5000;

function createFullScreen(app) {
    let blocked = '', enteredAt = -Infinity, closedAt = -Infinity;
    const enabled = () => !!app.settings && app.settings['player.fullScreen'] === true;
    const area = () => ui.fullAreaFor(app.host.view, app.link.xready, app.link.native);
    function block(why) {
        if (blocked) return;
        blocked = why;
        app.log.warn('full screen off until the app restarts: ' + why);
        app.refreshTop();
    }
    function early(why) { if (app.now() - enteredAt <= ENTER_MS) block(why); }
    app.link.on('renderError', () => early('renderer error'));
    app.link.on('close', () => early('connection lost'));
    app.host.areaHooks = {
        cover(on) { if (on) enteredAt = app.now(); },
        back(why) {
            if (why === 'closed' && app.host.covering) {
                if (app.now() - closedAt <= CLOSED_WINDOW_MS) block('touch outside');
                closedAt = app.now();
            }
            const s = app.host.topScreen();
            if (s && s.osd) s.osd.show();          // shown already: their time starts again
        },
        error() { const r = app.host.scene.root; if (r && r.key === 'full:screen') block('layout error'); }
    };
    /**
     * The player's frame (kit.frame, in the safe area) with the film behind it in the full area.
     * @param {Object} ctx screen ctx
     * @param {{osd?: {hidden: function(): boolean, show: function()}}} scr without osd (controls that never hide): today's area
     * @param {Object} root kit.frame(ctx, null, st) with the nodes 'body', 'pl' and 'pl:video'
     * @param {boolean} picture the picture is drawn now (allowed by the drive decision, and there is one)
     */
    function wrap(ctx, scr, root, picture) {
        if (picture !== true || !scr.osd || blocked || !enabled()) return root;
        try {
            const a = area();
            if (!a) return root;
            const v = ctx.view, s = v.safe, cover = scr.osd.hidden() === true && !app.host.offScreen, n = {};
            root.walk(x => { n[x.key] = x; });
            if (!n.body || !n.pl || !n['pl:video']) throw new Error('player frame without body / pl / pl:video');
            const film = n['pl:video'], cut = cover ? [0, 0, 0, 0] : [s.y, v.w - s.x - s.w, v.h - s.y - s.h, s.x];
            // the window is what we paint; its negative padding keeps the film at the same place in both states
            const win = ui.Stack({ key: 'full:window', fill: true, background: '#000000', padding: cut.map(x => -x) });
            win.clips = true;
            const out = ui.Screen({ key: 'full:screen', claim: cover ? [a.claim] : null });
            const back = ui.Screen({ key: 'full:back', fill: true, padding: cut });
            // nothing above changed the normal frame: an exception there falls back to it whole
            film.parent.children.splice(film.parent.children.indexOf(film), 1);
            n.body.props.background = n.pl.props.background = undefined;
            root.props.fill = true;
            return out.add(back.add(win.add(film)), root);
        } catch (e) {
            app.log.error('full screen: ' + (e && e.stack || e));
            blocked = 'layout error';
            return root;
        }
    }
    return {
        wrap: wrap,
        /** For Diagnostics: 'on', 'off' (setting), 'no area' (renderer) or why it fell back. */
        state() { return blocked || (!enabled() ? 'off' : area() ? 'on' : 'no area'); }
    };
}

module.exports = { createFullScreen: createFullScreen, CLOSED_WINDOW_MS: CLOSED_WINDOW_MS, ENTER_MS: ENTER_MS };
