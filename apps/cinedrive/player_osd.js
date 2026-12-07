// SPDX-License-Identifier: MIT
'use strict';
// The player's on-screen controls (docs/UI.md §2 «Player», docs/DESIGN.md §7):
//   createOsd()  when the panels show. They hide HIDE_MS after the last input, or after playback (re)started,
//                and only while canHide() is true (playing with a picture, nothing to tell the user). The input
//                that finds them hidden only brings them back; Back and the long press are never taken.
//                A tap on the empty picture hides them. The hidden nodes stay in the tree (visible: false): no
//                drawing, no hits, no focus. A new notice() (text without a wait or an error, such as trouble with
//                the car's sound) brings them back for HIDE_MS. Time runs only while the app is on the screen.
//   build()      how they look («Float»): icons and digits straight on the film, one white round play/pause button, a
//                thin progress line, a message in the middle. The film is dimmed only a little (SHADE); what keeps
//                things readable is a dark edge of their own (TEXT_EDGE, EDGES).
// ADR-0020: in mode 3 the off button is its own layer. While moving it stays on screen and takes a touch at
// once, whatever the panels do; a finger on it keeps it there (holdTap: a slip or a label change keeps the tap).
const ui = require('../../packages/ui');
const { Icon } = require('./player_icons');
const { trackList } = require('./player_tracks');

const HIDE_MS = 4000;
// What the eye sees (icons, texts, the off pill) starts EDGE px from the layer's sides; hit boxes reach further out,
// to SIDE.
const EDGE = 40, SIDE = 16;
// The title row, the px above the controls where their shade runs out, the line with the times, the gap under it, the
// main button, the room under it.
const TOP_H = 104, FADE = 36, LINE_H = 36, GAP = 30, MAIN = 104, PAD_BOTTOM = 32;
// How dark the film gets at the very top and bottom (black, so that it does not show on the bars beside the film).
const SHADE = { top: 0.2, bottom: 0.4 };
const BOX = '#000000DB';                                   // a message or the off pill: text on a box of its own
// The dark edge under everything that stands on the film: [px, colour], from a soft outer step to a dense inner one.
// Texts get eight copies of their glyphs per step, three of which meet along a straight side (player_osd.test.js).
const TEXT_EDGE = [[4, '#0000001C'], [2, '#00000066']], EDGES = [[4.5, '#00000024'], [3, '#0000004D'], [1.5, '#00000080']];
const LINE_EDGE = [[3, '#0000002E'], [1.5, '#00000099']];         // the progress line is thin: a lighter one
// Focus: a dark plate under the button and its ring, so both stand out on any picture. The ring ends 8 px outside.
const PLATE = [[12, '#0000002E'], [10, '#000000A6']], RING = 8;
const PRESSED = '#929CAA80', MAIN_PRESSED = '#C9D1DB';
const TRACK = '#F5F7FA59', BUFFERED = '#F5F7FA99', HEAD = 18;
// The progress line as a touch target: BAND px high around the thin line (LINE_SLOP px more at both ends), ending 4 px
// above the main button. While a place is chosen (m.scrub) the dot is HEAD_BIG and a bubble above the line has its time.
const BAND = 88, LINE_SLOP = 16, TIME_W = 140, HEAD_BIG = 30, BUBBLE_W = 200, BUBBLE_H = 56;

/** Gradient stops of a panel h px high, darkest (max) at its outer side, along a curve without a visible edge. On
 *  whole px: the renderer draws a band per pair of stops, and bands that meet inside a pixel show a hairline. */
function shade(h, max, atTop) {
    const out = [];
    for (let i = 0; i <= 8; i++) {
        const y = Math.round(h * i / 8), d = atTop ? 1 - y / h : y / h, a = Math.round(255 * max * d * d * (3 - 2 * d));
        out.push([y / h, '#000000' + ('0' + a.toString(16)).slice(-2).toUpperCase()]);
    }
    return out;
}

/**
 * @param {{app: object, screen: object, canHide: function(): boolean, notice?: function(): string}} o
 */
function createOsd(o) {
    const app = o.app, host = () => app.host;
    let hidden = false, lastInput = app.now(), since = null, timer = null, told = '';
    const trapped = () => !!host().scene.activeTrap();
    const mayHide = () => host().shown && host().topScreen() === o.screen && o.canHide() && !trapped();
    function stop() { if (timer) { app.timers.clearTimeout(timer); timer = null; } }
    function arm() {
        if (timer || since == null || hidden) return;
        timer = app.timers.setTimeout(() => {
            timer = null;
            if (!mayHide()) { since = null; return; }              // the next sync() or show() starts again
            if (host().finger || host().rotary.level > 0) lastInput = app.now();    // a finger or the knob is still down
            if (app.now() < due()) arm(); else hide();
        }, Math.max(1, due() - app.now()));
        if (timer && timer.unref) timer.unref();
    }
    const due = () => Math.max(lastInput, since) + HIDE_MS;
    function hide() { stop(); hidden = true; host().refresh(o.screen); }
    function show() { hidden = false; since = null; lastInput = app.now(); host().refresh(o.screen); }
    /** From every build: follows canHide() and notice(). */
    function sync() {
        const n = (o.notice && o.notice()) || '';
        if (n && n !== told) { hidden = false; since = null; stop(); }
        told = n;
        if (!o.canHide()) { hidden = false; since = null; stop(); } else if (!hidden) { if (since == null) since = app.now(); arm(); }
        return hidden;
    }
    /** Inside the title row or the controls: a near miss there is not a tap on the picture. */
    function onPanels(y) {
        const top = host().scene.find('pl:top'), bottom = host().scene.find('pl:osd');
        return (top && y < top.frame.y + top.frame.h) || (bottom && y >= bottom.frame.y + FADE);
    }
    function onInput(ev) {
        if (ev.press === 'long' || trapped()) { lastInput = app.now(); return false; }
        if (!hidden) {
            lastInput = app.now();
            // in motion the knob's way from the buttons up to the off switch stays one tilt: past the progress line
            const at = ev.tilt === 'up' && app.drive.moving() && host().scene.find('pl:seek') && host().focus.current();
            if (at && at.key !== 'pl:seek' && at.key !== 'pl:vimOff' && host().focus.focus('pl:vimOff', 'move')) return true;
            if (ev.touch === 'up' && ev.tap && ev.empty && !onPanels(ev.y) && mayHide()) hide();
            return false;
        }
        if (ev.missed) { show(); return false; }                 // the finger slid off the off button
        if (ev.touch === 'up' || (ev.touch && ev.node && ev.node.key === 'pl:vimOff')) return false;   // the off button acts at once
        show();
        // knob: tilting up goes straight to the off button, the next press switches the picture off
        if (ev.tilt === 'up' && app.drive.moving() && host().scene.find('pl:vimOff')) host().focus.focus('pl:vimOff', 'move');
        return true;
    }
    /** A finger is on the off button: it stays as it is until the finger is gone. */
    const holding = () => { const f = host().finger; return !!(f && f.hold && f.node && f.node.key === 'pl:vimOff'); };
    /** A dialog came up over hidden panels. */
    const onRefreshed = () => { if (hidden && trapped()) show(); };
    return { hidden: () => hidden, holding: holding, onRefreshed: onRefreshed, sync: sync, onInput: onInput, show: show, stop: stop };
}

/* ---------------- look ---------------- */
/** Colours of what stands on the film (picture) or on the dark podcast view; dark on the blue of a focused button. */
function inks(t, picture) {
    return { text: { color: t.colors.text, focusColor: t.colors.bg, litWith: true, edge: picture ? TEXT_EDGE : undefined }, icon: { color: t.colors.text, focusColor: t.colors.bg, edge: picture ? EDGES : undefined }, halo: picture ? EDGES : undefined };
}
/** A button without a fill; focused it is a solid blue pill with the ring outside. o: {width, padding, gap, ...}. */
function bare(ctx, key, onPress, o) {
    const t = ctx.theme;
    return ui.Button(Object.assign({ key: key, variant: 'ghost', minWidth: t.touch.minTarget, minHeight: t.touch.minTarget, padding: 0, radius: t.radius.pill, focusBackground: t.colors.accentHi, focusHalo: PLATE, ringGrow: RING, pressBackground: PRESSED, onPress: onPress }, o || {}), t);
}
/** An icon, with a short text beside it when label is given; pad: px at both sides of them. */
function iconButton(ctx, key, name, onPress, ink, label, pad) {
    const b = bare(ctx, key, onPress, label ? { padding: [0, pad], gap: 12 } : null);
    b.add(Icon(Object.assign({ key: key + ':icon', name: name }, ink.icon)));
    if (label) b.add(ui.Text(Object.assign({ key: key + ':label', text: label, style: ctx.theme.type.bodyStrong }, ink.text)));
    return b;
}
const labelWidth = (ctx, label, pad) => Math.ceil(ctx.text.measure(label, ctx.theme.type.bodyStrong)) + 60 + 2 * pad;
/** «ENGLISH 2/5» in w px: the name is cut, the number stays. */
function trackLabel(ctx, s, w) {
    const st = ctx.theme.type.bodyStrong, i = s.lastIndexOf(' '), tail = i > 0 ? s.slice(i) : '';
    return ctx.text.measure(s, st) <= w || !tail ? ctx.text.ellipsize(s, st, w) : ctx.text.ellipsize(s.slice(0, i), st, w - ctx.text.measure(tail, st)) + tail;
}

/** back; −30 −10 play/pause +10 +30; subtitles, next episode, audio track. a: actions and state from the player screen. */
function controls(ctx, W, a, ink) {
    const t = ctx.theme, seekW = 128, near = t.space(2), far = t.space(4);
    const side = Math.floor((W - 2 * SIDE - (4 * seekW + MAIN + 2 * near + 2 * far)) / 2);
    const group = (key, justify, gap, width) => ui.Row({ key: key, width: width, gap: gap, align: 'center', justify: justify });
    const left = group('pl:ctl:left', 'start', 0, side), mid = group('pl:ctl:mid', 'center', far), right = group('pl:ctl:right', 'end', t.space(1), side);
    left.add(iconButton(ctx, 'pl:back', 'back', a.back, ink));
    const seek = (key, name, s) => {
        const mark = Icon(Object.assign({ key: key + ':icon', name: name }, ink.icon)), n = ui.Text(Object.assign({ key: key + ':n', text: String(Math.abs(s)), style: t.type.section }, ink.text));
        return bare(ctx, key, () => a.seek(s), { width: seekW, gap: 10 }).add(s < 0 ? [mark, n] : [n, mark]);
    };
    mid.add(group('pl:ctl:rew', 'center', near).add(seek('pl:rew2', 'rewind2', -a.seekBig), seek('pl:rew', 'rewind', -a.seekSmall)),
        bare(ctx, 'pl:toggle', a.toggle, { width: MAIN, height: MAIN, background: t.colors.text, pressBackground: MAIN_PRESSED, halo: ink.halo }).add(
            Icon({ key: 'pl:toggle:icon', name: a.playing ? 'pause' : 'play', width: 52, height: 52, color: t.colors.bg })),
        group('pl:ctl:fwd', 'center', near).add(seek('pl:fwd', 'forward', a.seekSmall), seek('pl:fwd2', 'forward2', a.seekBig)));
    const pad = EDGE - SIDE;                      // the text at the far right ends at EDGE
    let room = side - t.space(2);
    if (a.subs) { right.add(iconButton(ctx, 'pl:subs', 'subs', a.subs.press, ink, a.subs.label, a.next || a.audio ? t.space(2) : pad)); room -= labelWidth(ctx, a.subs.label, t.space(2)) + t.space(1); }
    if (a.next) { right.add(iconButton(ctx, 'pl:next', 'next', a.next, ink)); room -= t.touch.minTarget + t.space(1); }
    if (a.audio) right.add(iconButton(ctx, 'pl:audio', 'audio', a.audio.press, ink, trackLabel(ctx, a.audio.label, Math.min(260, room - labelWidth(ctx, '', pad))), pad));
    return ui.Row({ key: 'pl:ctl', align: 'center' }).add(left, mid, right);
}

/** The thin line with a white dot at the position: played (accentHi), buffered, rest; the position on the left, the duration on the right. */
function barParts(m, width) {
    // in px of the dot's centre, which stays HEAD / 2 inside the line at both ends
    const at = ms => (m.durationMs ? HEAD / 2 + Math.round((width - HEAD) * Math.max(0, Math.min(1, ms / m.durationMs))) : 0);
    return { fill: at(m.posMs), buf: at(m.posMs + (m.bufferedMs || 0)), head: at(m.scrub ? m.scrub.ms : m.posMs) };
}
/** The dot (its centre at p.head); bubblePad: the place of the bubble over it in a layer W px wide. */
function dotProps(m) {
    const d = m.scrub ? HEAD_BIG : HEAD;
    return { width: d, height: d, radius: d / 2 };
}
const headPad = (p, m) => [0, 0, 0, p.head - (m.scrub ? HEAD_BIG : HEAD) / 2];
const bubblePad = (p, W) => [0, 0, PAD_BOTTOM + MAIN + GAP + LINE_H / 2 + 38, Math.max(EDGE, Math.min(W - EDGE - BUBBLE_W, EDGE + TIME_W + p.head - BUBBLE_W / 2))];
function bubble(ctx, W, m, shown) {
    const t = ctx.theme, knob = !!m.scrub && m.scrub.by === 'knob', p = barParts(m, W - 2 * EDGE - 2 * TIME_W);
    return ui.Row({ key: 'pl:bubbleLayer', alignX: 'start', alignY: 'end', visible: shown && !!m.scrub, padding: bubblePad(p, W) }).add(
        ui.Row({ key: 'pl:bubble', width: BUBBLE_W, height: BUBBLE_H, radius: BUBBLE_H / 2, align: 'center', justify: 'center', background: knob ? t.colors.accentHi : BOX, halo: knob ? PLATE.map(s => [s[0] - RING, s[1]]) : undefined }).add(
            ui.Text({ key: 'pl:bubble:time', text: ctx.app.fmt.time(m.scrub ? m.scrub.ms : 0), style: t.type.section, color: knob ? t.colors.bg : t.colors.text })));
}
const totalText = (app, m) => (m.durationMs ? app.fmt.time(m.durationMs) : ' ');
/** line: {drag, press} when it takes input (the node pl:seek), else null. */
function progress(ctx, room, m, ink, line) {
    const t = ctx.theme, h = 6, side = TIME_W, width = room - 2 * side, p = barParts(m, width);
    const part = (key, w, c, halo) => ui.Row({ key: key, width: w, height: h, radius: h / 2, alignY: 'center', background: c, visible: w > 0, halo: halo });
    const text = (key, s, align) => ui.Text({ key: key, text: s, style: t.type.bodyStrong, color: t.colors.text, edge: ink.text.edge, width: line ? side - LINE_SLOP : side, textAlign: align });
    const bar = ui.Stack({ key: 'pl:prog', width: width, height: HEAD, radius: HEAD / 2, litWith: !!line, focusHalo: PLATE }).add(
        part('pl:prog:track', width, TRACK, ink.halo && LINE_EDGE), part('pl:prog:buf', p.buf, BUFFERED), part('pl:prog:fill', p.fill, t.colors.accentHi),
        ui.Row({ key: 'pl:prog:head', alignY: 'center', padding: headPad(p, m), visible: p.head > 0 }).add(
            ui.Row(Object.assign({ key: 'pl:prog:dot', background: t.colors.text, halo: [[1.5, '#00000099']] }, dotProps(m)))));
    return ui.Row({ key: 'pl:line', align: 'center', height: line ? BAND : LINE_H }).add(
        text('pl:time', ctx.app.fmt.time(m.posMs), 'left'),
        line ? ui.Button({ key: 'pl:seek', variant: 'card', ringKey: 'pl:prog', ringGrow: RING, width: width + 2 * LINE_SLOP, height: BAND, onDrag: line.drag, onPress: line.press }, t).add(bar) : bar,
        text('pl:left', totalText(ctx.app, m), 'right'));
}
/** The time update in place (no rebuild). */
function updateProgress(app, m) {
    const s = app.host.scene, bar = s.find('pl:prog');
    if (!bar) return;
    const p = barParts(m, bar.props.width);
    s.find('pl:time').set({ text: app.fmt.time(m.posMs) });
    s.find('pl:left').set({ text: totalText(app, m) });
    s.find('pl:prog:fill').set({ width: p.fill, visible: p.fill > 0 });
    const pads = (key, v) => { const n = s.find(key); if (n && String(n.props.padding) !== String(v)) n.set({ padding: v }); };     // no layout for an equal one
    pads('pl:prog:head', headPad(p, m));
    s.find('pl:prog:head').set({ visible: p.head > 0 });
    s.find('pl:prog:dot').set(dotProps(m));
    const b = s.find('pl:bubbleLayer');
    if (b) b.set({ visible: !!m.scrub });
    if (b && m.scrub) { pads('pl:bubbleLayer', bubblePad(p, app.host.view.safe.w)); s.find('pl:bubble:time').set({ text: app.fmt.time(m.scrub.ms) }); }
    s.find('pl:prog:buf').set({ width: p.buf, visible: p.buf > 0 });
}

/** Mode 3's off switch, a 56 px pill inside an 88 px target: outlined while it stands alone over the film in motion
 *  (strong), parked a quiet icon and text like the other controls. Focused: the same blue pill and ring as the rest. */
const OFF_ICON = 36, OFF_GAP = 12, OFF_PAD = [20, 24];
function offButton(ctx, label, onPress, focusable, strong, ink) {
    const t = ctx.theme, i = strong ? Object.assign({}, ink, { text: Object.assign({}, ink.text, { edge: undefined }), icon: Object.assign({}, ink.icon, { edge: undefined }) }) : ink;
    const b = ui.Button({ key: 'pl:vimOff', variant: 'card', ringKey: 'pl:vimOff:pill', ringGrow: RING, focusable: focusable, holdTap: true, onPress: onPress, padding: [0, strong ? EDGE - SIDE : 0, 0, 0] }, t);
    return b.add(ui.Row({ key: 'pl:vimOff:pill', litWith: true, height: 56, padding: [0, OFF_PAD[1], 0, OFF_PAD[0]], gap: OFF_GAP, align: 'center', radius: t.radius.pill, background: strong ? BOX : undefined, focusBackground: t.colors.accentHi, focusHalo: PLATE, border: strong ? { width: 2, color: t.colors.textDim } : undefined }).add(
        Icon(Object.assign({ key: 'pl:vimOff:icon', name: 'screenOff' }, i.icon, { width: OFF_ICON, height: OFF_ICON })),
        ui.Text(Object.assign({ key: 'pl:vimOff:label', text: label, style: t.type.secondaryStrong }, i.text))));
}

/**
 * The layers over the picture (or over the podcast view), in paint and knob order: title, off switch, message, controls.
 * v: {hidden, picture, title, episode, status: {text, color, quiet, error}, off: {label, press, moving} | null, row:
 *   the error / stall buttons | null, back, actions (controls), model, list: the open audio list (player_tracks.js) | null}
 */
function build(ctx, W, v) {
    const t = ctx.theme, c = t.colors, pad = t.space(4), shown = !v.hidden, out = [], ink = inks(t, v.picture), st = v.status;
    const off = v.off ? offButton(ctx, v.off.label, v.off.press, shown, v.off.moving, ink) : null;
    const offW = off ? Math.ceil(ctx.text.measure(v.off.label, t.type.secondaryStrong)) + OFF_ICON + OFF_GAP + OFF_PAD[0] + OFF_PAD[1] + t.space(3) : 0;
    const textW = W - 2 * EDGE - offW;
    const status = (style, width, extra) => ui.Text(Object.assign({ key: 'pl:status', text: st.text || ' ', style: style, color: st.color, visible: !!st.text, width: width }, extra || {}));

    const top = ui.Row({ key: 'pl:top', alignY: 'start', width: W, height: TOP_H, visible: shown, padding: [0, EDGE], gap: t.space(3), align: 'center', gradient: v.picture ? shade(TOP_H, SHADE.top, true) : undefined });
    // the podcast view has the title in large type itself: the bar tells why there is no picture
    if (!v.picture) top.add(status(t.type.body, textW));
    else {
        // a long title is cut, the episode never; 3 px down: both on one baseline
        const ep = v.episode ? Math.ceil(ctx.text.measure(v.episode, t.type.bodyStrong)) + t.space(3) : 0;
        top.add(ui.Text({ key: 'pl:title', text: ctx.text.ellipsize(v.title, t.type.section, textW - ep), style: t.type.section, color: c.text, edge: TEXT_EDGE }));
        if (ep) top.add(ui.Row({ key: 'pl:episodeBox', padding: [6, 0, 0, 0] }).add(ui.Text({ key: 'pl:episode', text: v.episode, style: t.type.bodyStrong, color: c.text, edge: TEXT_EDGE })));
    }
    out.push(top);
    const offLayer = off && ui.Row({ key: 'pl:offLayer', alignX: 'end', alignY: 'start', visible: shown || v.off.moving, padding: [t.space(1), SIDE, 0, 0] }).add(off);
    if (off && !v.list) out.push(offLayer);

    if (v.picture) {
        // the message in the middle of the picture; an error or a stall is a card like a dialog, with its buttons
        const box = ui.Column({ key: 'pl:statusBox', alignX: 'center', alignY: 'center', visible: shown && !(v.row && v.list) && (!!v.row || (!!st.text && !st.quiet)), background: v.row ? c.surface : BOX, border: v.row ? { width: 2, color: c.outline } : undefined, radius: v.row ? t.radius.lg : t.radius.pill, padding: v.row ? t.space(4) : [t.space(2), pad], gap: t.space(3), align: 'center' });
        const line = ui.Row({ key: 'pl:statusLine', gap: t.space(2), align: 'center' });
        if (v.row) line.add(Icon({ key: 'pl:statusIcon', name: 'alert', width: 44, height: 44, color: st.error ? c.danger : c.warning }));
        const s = { color: c.text, maxLines: 2, textAlign: 'center' }, style = v.row ? t.type.bodyStrong : t.type.body;
        line.add(status(style, statusWidth(ctx.text, st.text, style, W, st.error ? 1 : 48), s));
        out.push(box.add(line, v.row));
    }
    // an error or a stall: no seek buttons. Over the picture its buttons are in the card, and the line moves down beside
    // «back», clear of the card; in the podcast view they take the place of the controls.
    const low = !!v.row && v.picture, BTN = t.touch.minTarget, inner = W - 2 * SIDE;
    // the line's touch band reaches into the room above and below it: nothing moves
    const knob = !!v.model.scrub && v.model.scrub.by === 'knob';
    const line = v.row ? null : v.actions.line, more = line ? (BAND - LINE_H) / 2 : 0;
    const bottom = ui.Column({ key: 'pl:osd', alignY: 'end', width: W, visible: shown, padding: [FADE - more, SIDE, PAD_BOTTOM, SIDE], gap: GAP - more, align: 'stretch', gradient: v.picture ? shade(FADE + MAIN + PAD_BOTTOM + (low ? 0 : LINE_H + GAP), SHADE.bottom, false) : undefined });
    const bar = room => progress(ctx, room, v.model, ink, line), back = v.row ? iconButton(ctx, 'pl:back', 'back', v.back, ink) : null;
    if (low) bottom.add(ui.Row({ key: 'pl:lowRow', height: MAIN, align: 'center', gap: t.space(3) }).add(back, bar(inner - BTN - t.space(3) - (EDGE - SIDE))));
    else {
        bottom.add(ui.Row({ key: 'pl:lineBox', padding: [0, EDGE - SIDE] }).add(bar(W - 2 * EDGE)));
        if (v.row) { v.row.props.grow = 1; bottom.add(ui.Row({ key: 'pl:lowRow', height: MAIN, align: 'center', gap: t.space(2) }).add(back, v.row)); } else if (knob) {
            // the seek mode: what the knob does now, in place of the buttons it does not reach
            bottom.add(ui.Row({ key: 'pl:seekHint', height: MAIN, align: 'center', justify: 'center' }).add(ui.Text({ key: 'pl:seekHint:text', text: ctx.app.t('player.seekHint'), style: t.type.bodyStrong, color: c.text, edge: ink.text.edge })));
        } else bottom.add(controls(ctx, W, Object.assign({ back: v.back }, v.actions), ink));
    }
    out.push(bottom);
    if (line) out.push(bubble(ctx, W, v.model, shown));
    // the list of audio tracks: a focus trap that takes the off switch in (player_tracks.js)
    if (v.list) out.push(trackList(ctx, Object.assign({ off: offLayer }, v.list)));
    return out;
}
/** Room for the message; a ticking one in 48 px steps, so the box does not twitch with every new digit. */
function statusWidth(text, s, style, W, step) { return Math.min(W - 300, Math.ceil(text.measure(s || ' ', style) / step) * step); }
/** The box around the waiting seconds (the screen sets their text), in place (no rebuild). */
function updateStatus(host, text, quiet, hasRow) {
    const scene = host.scene;
    const n = scene.find('pl:status'), box = scene.find('pl:statusBox');
    if (n && box) n.set({ width: statusWidth(host.text, text, n.props.style, host.view.safe.w, 48) });
    if (box) box.set({ visible: hasRow ? !scene.find('pl:list') : !!text && !quiet });
}

module.exports = { createOsd: createOsd, build: build, updateProgress: updateProgress, updateStatus: updateStatus, HIDE_MS: HIDE_MS, EDGE: EDGE, BOX: BOX, SHADE: SHADE, shade: shade, TEXT_EDGE: TEXT_EDGE, EDGES: EDGES, LINE_EDGE: LINE_EDGE, PLATE: PLATE };
