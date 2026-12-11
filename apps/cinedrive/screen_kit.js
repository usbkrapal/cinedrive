// SPDX-License-Identifier: MIT
'use strict';
// Shared building blocks of the CINEDRIVE screens (Midnight Cinema theme, sizes from the viewport the
// renderer reported, never constants for 1920x720): the frame (safe area, navigation rail, toast and
// banner layers), poster cards (the focus ring wraps the poster only, TASKS U-18), card rows with their
// loading / error / empty states, list rows, choice rows, dialogs. Screens get ctx = host.screenCtx()
// with ctx.app (the app's services, cinedrive_app.js).
const ui = require('../../packages/ui');

const RAIL = ['home', 'search', 'movies', 'series', 'cartoons', 'filter', 'library', 'settings'];
const RAIL_LOCKED_MOVING = ['search', 'filter', 'settings'];     // ADR-0020: no search, filter, keyboard or settings in motion (rev 4: unless mode 3 is armed)
// Browse / Search grids stop at 10 pages (200 cards): the scene and the focus graph stay bounded on the head unit.
const MAX_GRID_PAGES = 10;
// Selected section (rail, Settings categories): a fill that is itself a non-text cue of >= 3:1 against the
// rail (surface) and the page (bg), WCAG 1.4.11, with the white bold label on it >= 4.5:1. The theme's
// accentTint (1.27:1 on surface) stays for badges; docs/DESIGN.md §10. Tested in design_review.test.js.
const SELECTED = Object.freeze({ fill: '#3166B5', focusFill: '#356DBD' });

// 280 at 1790 px: the longest label («Мультфильмы», 219 px bold) + rail and item padding fits (test: rail labels fit).
function railWidth(ctx) { return Math.max(200, Math.min(280, Math.round(ctx.view.safe.w * 0.16))); }
/** Width of the main column right of the rail. */
function mainWidth(ctx) { return ctx.view.safe.w - railWidth(ctx); }

/**
 * Rail geometry: all items must be visible in the layer (638 px on the 1920x720 display), so the item
 * height is the layer height shared by the items, between touch.compactMin and touch.minTarget. The items
 * touch each other (no gap): every pixel of the rail is a target, nothing between them is dead. Below
 * compactMin per item (very short layers) the rail scrolls and focus scrolls it (ScrollView).
 */
function railMetrics(ctx) {
    const t = ctx.theme, padY = t.space(1), padX = t.space(1), n = RAIL.length;
    const per = Math.floor((ctx.view.safe.h - 2 * padY) / n);
    const itemH = Math.max(t.touch.compactMin, Math.min(t.touch.minTarget, per));
    return { padY: padY, padX: padX, itemH: itemH, fits: itemH <= per, padIn: t.space(2) };
}
/** Room for a rail label: rail width minus paddings. */
function railLabelRoom(ctx) {
    const r = railMetrics(ctx);
    return railWidth(ctx) - 2 * r.padX - 2 * r.padIn;
}

/**
 * The rail section to highlight for a screen: its own section, else the section of the nearest screen
 * below it on the stack (Details opened from Search highlights «Поиск»), else Home. A screen opened by
 * app.open carries the section it was opened from (fromSection), so a full stack that dropped the section
 * screen still highlights it.
 */
function sectionOf(ctx, screen) {
    const nav = ctx.nav || (ctx.host && ctx.host.nav);
    const entries = nav ? nav.entries : [];
    let i = entries.length - 1;
    if (screen) { for (let k = entries.length - 1; k >= 0; k--) if (entries[k].screen === screen) { i = k; break; } }
    for (; i >= 0; i--) { const sc = entries[i].screen; if (sc.section || sc.fromSection) return sc.section || sc.fromSection; }
    return screen && (screen.section || screen.fromSection) || 'home';
}

/**
 * The toast label's width: undefined (its own) when it fits, else the room the pill has inside the safe area
 * (the main column, or the whole safe width without a rail, less the pill's padding and a margin), so a long
 * unknown-error toast («… · сообщить: Настройки → Диагностика») wraps to two lines instead of running past it.
 */
function toastTextWidth(ctx, text, railed) {
    const t = ctx.theme;
    if (!ctx.text || !ctx.view || !text) return undefined;
    const room = (railed ? mainWidth(ctx) : ctx.view.safe.w) - 4 * t.space(4);
    return Math.ceil(ctx.text.measure(text, t.type.secondary)) > room ? room : undefined;
}
/** Shows a short message at the bottom of the current screen for ms (default 2.5 s). */
function toast(host, text, ms) {
    // The message lives on the host, not only on the scene node: a rebuild that comes right after (the
    // prepare dialog closing, a refreshSoon) re-creates the node from frame(), which reads this state, so
    // the message survives it. 0.1.2 lost every toast raised together with a refresh (car test: the
    // «Открытие…» dialog closed with no visible error).
    host._toastToken = (host._toastToken || 0) + 1;
    const token = host._toastToken;
    host._toast = { text: String(text), token: token };
    const n = host.scene.find('toast'), label = host.scene.find('toast:label');
    if (n && label) { label.set({ text: String(text), width: host.view ? toastTextWidth(host.screenCtx(), String(text), !!host.scene.find('rail')) : undefined }); n.set({ visible: true }); }
    host.later(ms || 2500, () => {
        if (host._toastToken !== token) return;
        host._toast = null;
        const m = host.scene.find('toast');
        if (m) m.set({ visible: false });
        host.invalidate();
    });
    host.invalidate();
}

function rail(ctx, selected) {
    const t = ctx.theme, app = ctx.app, r = railMetrics(ctx);
    const sv = ui.ScrollView({ key: 'rail', direction: 'y', width: railWidth(ctx), background: t.colors.surface, padding: [r.padY, r.padX], gap: 0, align: 'stretch', focusScope: 'rail', focusSide: true, focusDefault: 'rail:' + (selected || 'home') });
    const moving = !!(app.drive && app.drive.restricted());   // ADR-0020 rev 4: open for passengers when mode 3 is armed
    RAIL.forEach(id => {
        const on = id === selected, locked = moving && RAIL_LOCKED_MOVING.indexOf(id) >= 0;
        // selected: SELECTED fill (>= 3:1 non-text cue), bold white label (fill + weight, never colour alone; docs/DESIGN.md §7).
        // locked while moving (ADR-0020): disabled label colour; still focusable, a press explains the lock
        const b = ui.Button({
            key: 'rail:' + id, variant: 'rail', height: r.itemH, minHeight: r.itemH, padding: [0, r.padIn], justify: 'start',
            background: on ? SELECTED.fill : undefined, focusBackground: on ? SELECTED.focusFill : undefined,
            onPress: () => {
                if (RAIL_LOCKED_MOVING.indexOf(id) >= 0 && app.drive.restricted()) { toast(ctx.host, app.t('toast.moving')); return; }
                app.openSection(id);
            }
        }, t);
        b.add(ui.Text({ key: 'rail:' + id + ':label', text: app.t('rail.' + id), style: on ? t.type.bodyStrong : t.type.body, color: locked ? t.colors.textDisabled : on ? t.colors.text : t.colors.textDim }));
        sv.add(b);
    });
    return sv;
}

/**
 * Screen frame: safe-area padding, the rail (railId null: no rail), the main node, a status banner
 * (Core down / offline), the toast and any extra layers (dialogs) on top.
 */
function frame(ctx, railId, main, layers) {
    const v = ctx.view, s = v.safe, t = ctx.theme, app = ctx.app;
    const root = ui.Screen({ key: 'screen', padding: [s.y, v.w - s.x - s.w, v.h - s.y - s.h, s.x] });
    const col = ui.Column({ key: 'main:col', grow: 1, align: 'stretch' });
    const banner = app.bannerText ? app.bannerText() : '';
    col.add(ui.Row({ key: 'banner', visible: !!banner, background: '#3A3017', padding: [t.space(1), t.space(3)] })
        .add(ui.Text({ key: 'banner:text', text: banner || ' ', style: t.type.secondary, color: t.colors.warning })));
    main.props.grow = main.props.grow || 1;
    col.add(main);
    const body = ui.Row({ key: 'body', fill: true, background: t.colors.bg, align: 'stretch' });
    if (railId !== null) body.add(rail(ctx, railId));
    body.add(col);
    root.add(body);
    const ts = app && app.host && app.host._toast;
    const pill = ui.Row({ key: 'toast', visible: !!ts, alignX: 'center', alignY: 'end', padding: [t.space(2), t.space(4)], background: t.colors.surfaceHigh, radius: t.radius.pill, border: { width: 2, color: t.colors.outline } });
    pill.add(ui.Text({ key: 'toast:label', text: ts ? ts.text : ' ', style: t.type.secondary, color: t.colors.text, maxLines: 2, width: toastTextWidth(ctx, ts ? ts.text : '', railId !== null) }));
    root.add(ui.Stack({ key: 'toast-layer', fill: true, padding: [0, 0, t.space(4), railId !== null ? railWidth(ctx) : 0] }).add(pill));
    (layers || []).forEach(l => { if (l) root.add(l); });
    return root;
}

/** A vertically scrolling page column. */
function page(ctx, key, opts) {
    const t = ctx.theme, o = opts || {};
    return ui.ScrollView(Object.assign({ key: key, direction: 'y', grow: 1, padding: o.padding || [t.space(3), t.space(4), t.space(4), t.space(4)], gap: o.gap != null ? o.gap : t.space(3), align: 'stretch' }, o.props || {}));
}

function heading(ctx, key, text, style) {
    const t = ctx.theme;
    return ui.Text({ key: key, text: text, style: style || t.type.section, color: t.colors.text });
}
function para(ctx, key, text, opts) {
    const t = ctx.theme, o = opts || {};
    return ui.Text({ key: key, text: text, style: o.style || t.type.body, color: o.color || t.colors.textDim, maxLines: o.maxLines || 3, width: o.width });
}

/** Poster card size for a row in the main column: height h, 2:3. */
function posterSize(ctx, h) { return { w: Math.round(h * 2 / 3), h: Math.round(h) }; }

/** "2019 · 7.4" line for a card. */
function cardMeta(card) {
    const a = [];
    if (card.year) a.push(String(card.year));
    if (card.rating) a.push(card.rating.toFixed(1));
    if (card.character) a.push(card.character);
    if (card.knownFor) a.push(card.knownFor);
    return a.join(' · ');
}

/**
 * A focusable poster card: poster (with an optional progress bar), title, meta line. The focus ring wraps
 * the poster only (ringKey), so it never encloses the caption (U-18).
 */
function posterCard(ctx, key, card, size, onPress, opts) {
    const t = ctx.theme, app = ctx.app, o = opts || {};
    const path = card.tmdbType === 'person' ? card.profilePath : card.posterPath;
    const btn = ui.Button({ key: key, variant: 'card', direction: 'column', width: size.w, gap: t.space(1), align: 'stretch', justify: 'start', ringKey: key + ':poster', onPress: onPress, padding: 0 }, t);
    const poster = ui.Stack({ key: key + ':poster', width: size.w, height: size.h, radius: t.radius.md, background: t.colors.surfaceRaised });
    poster.add(ui.Image({ key: key + ':img', fill: true, width: size.w, height: size.h, radius: t.radius.md, picture: app.pics.key(path, size.w > 300 ? 'w500' : 'w342', size.w, size.h, 'cover') || null }));
    if (!path) poster.add(ui.Text({ key: key + ':ph', text: card.title, style: t.type.secondary, color: t.colors.textDim, maxLines: 4, width: size.w - t.space(2), alignX: 'center', alignY: 'center', textAlign: 'center' }));
    if (o.progress > 0) poster.add(ui.Container({ key: key + ':pbar', alignY: 'end', padding: [0, t.space(1), t.space(1), t.space(1)] }).add(ui.ProgressBar(key + ':prog', o.progress, size.w - t.space(2), t)));
    btn.add(poster, ui.Text({ key: key + ':title', text: card.title, style: t.type.secondary, color: t.colors.text, width: size.w }));
    const meta = o.meta != null ? o.meta : cardMeta(card);
    if (meta) btn.add(ui.Text({ key: key + ':meta', text: meta, style: t.type.secondary, color: t.colors.textDim, width: size.w }));
    return btn;
}

/** Height a poster card takes with its caption lines (default 2: title and meta). */
function cardHeight(ctx, size, lines) {
    const t = ctx.theme, lh = ctx.text.metrics(t.type.secondary).lineHeight;
    return size.h + (lines != null ? lines : 2) * (t.space(1) + lh);
}

/** «Не удалось загрузить ряд: <reason>» (a known error's text, or «Неизвестная ошибка: <code>»). */
function rowErrorText(app, e) {
    return app.t('home.rowErrorWhy', { msg: errorText(app, e || {}) });
}

/**
 * A titled horizontal row. state: {status: 'loading'|'ok'|'error'|'empty', items, errorText, offline}.
 * renderItem(item, i) -> node. onRetry for the error state.
 */
function cardRow(ctx, key, title, state, renderItem, opts) {
    const t = ctx.theme, app = ctx.app, o = opts || {}, size = o.size || posterSize(ctx, 240);
    const col = ui.Column({ key: key, gap: t.space(1.5), align: 'stretch' });
    const head = ui.Row({ key: key + ':head', gap: t.space(2), align: 'center' });
    head.add(ui.Text({ key: key + ':title', text: title, style: t.type.secondaryStrong, color: t.colors.text }));
    if (state.offline) head.add(ui.Badge(key + ':offline', app.t('common.offlineCached'), 'warn', t));
    col.add(head);
    const sv = ui.ScrollView({ key: key + ':scroll', direction: 'x', gap: t.space(3), focusScope: key, padding: [t.space(1), t.space(1.5)], minHeight: cardHeight(ctx, size, o.lines) + t.space(2) });
    if (state.status === 'loading') {
        for (let i = 0; i < (o.skeletons || 7); i++) sv.add(ui.Column({ key: key + ':sk' + i, gap: t.space(1) }).add(ui.Skeleton(key + ':skp' + i, size.w, size.h, t), ui.Skeleton(key + ':skt' + i, Math.round(size.w * 0.7), 20, t, t.radius.sm)));
    } else if (state.status === 'error') {
        // the error rule: an UNKNOWN error also offers «Сообщить разработчику» beside «Повторить»
        const info = errorInfo(app, state.error || {});
        const acts = ui.Row({ key: key + ':errActs', gap: t.space(2), align: 'center' });
        if (o.onRetry) acts.add(ui.Button({ key: key + ':retry', label: app.t('common.retry'), variant: 'secondary', onPress: o.onRetry }, t));
        if (!state.errorText && state.error && !info.known) acts.add(reportControl(ctx, key + ':report', o.report || (() => errorReport(app, topScreenId(ctx), o.op || 'row', state.error, { prefix: 'row.error', title: title })), null, { width: Math.min(700, mainWidth(ctx) - t.space(12)) }));
        sv.add(ui.Column({ key: key + ':err', gap: t.space(2), padding: [t.space(2), 0] }).add(
            ui.Text({ key: key + ':errText', text: state.errorText || rowErrorText(app, state.error), style: t.type.body, color: t.colors.danger }),
            acts.children.length ? acts : null));
    } else if (!state.items || !state.items.length) {
        sv.add(ui.Text({ key: key + ':empty', text: o.emptyText || app.t('home.rowEmpty'), style: t.type.body, color: t.colors.textDim }));
    } else {
        state.items.forEach((it, i) => sv.add(renderItem(it, i)));
        if (o.more) sv.add(o.more);
    }
    col.add(sv);
    return col;
}

/** A full-width list button: label left, value right. */
function choiceRow(ctx, key, label, value, onPress, opts) {
    const t = ctx.theme, o = opts || {};
    const b = ui.Button({ key: key, variant: 'secondary', radius: t.radius.md, justify: 'spaceBetween', padding: [t.space(1), t.space(3)], gap: t.space(3), onPress: onPress, disabled: o.disabled === true, minHeight: t.touch.minTarget }, t);
    b.add(ui.Text({ key: key + ':label', text: label, style: t.type.body, color: o.disabled ? t.colors.textDim : t.colors.text, maxLines: 1 }));
    if (value != null && value !== '') b.add(ui.Text({ key: key + ':value', text: String(value), style: t.type.body, color: o.disabled ? t.colors.textDim : o.valueColor || t.colors.accentHi }));
    return b;
}

/**
 * Badges (chips) wrapped into as many rows as the width needs; a label wider than one row is truncated
 * with an ellipsis. items: [{key, text, tone}]. Not focusable (status only).
 */
function chipRows(ctx, key, items, maxW) {
    const t = ctx.theme, gap = t.space(1), padX = t.space(1.5), st = t.type.secondary;
    const col = ui.Column({ key: key, gap: gap, align: 'start' });
    let row = null, used = 0, n = 0;
    items.forEach(it => {
        const text = ctx.text.ellipsize(it.text, st, maxW - 2 * padX);
        const w = Math.ceil(ctx.text.measure(text, st)) + 2 * padX;
        if (!row || used + gap + w > maxW) { row = ui.Row({ key: key + ':r' + (n++), gap: gap, align: 'center' }); col.add(row); used = -gap; }
        row.add(ui.Badge(it.key, text, it.tone, t));
        used += gap + w;
    });
    return col;
}

/**
 * ui.Button with a distinct disabled look: no fill, an outline border and the disabled label colour
 * (a disabled secondary button looked exactly like an enabled one, design review). Not focusable either way.
 */
function button(ctx, props) {
    const t = ctx.theme, p = Object.assign({ variant: 'secondary' }, props);
    if (p.disabled === true) {
        p.background = t.colors.transparent; p.focusBackground = t.colors.transparent;
        p.labelColor = t.colors.textDisabled; p.border = { width: 2, color: t.colors.outline };
    }
    return ui.Button(p, t);
}

/**
 * «← Назад» of a nested screen (Details, Person, Sources, Files, the Settings editors, Diagnostics, the
 * report preview): the same as the HMI's back, for touch and for the knob. Touch target height
 * (touch.minTarget); never on the rail sections (their back is the rail) or the player (pl:back).
 */
function backButton(ctx, key) {
    const t = ctx.theme, app = ctx.app;
    return ui.Button({ key: key || 'hdr:back', label: app.t('common.backArrow'), variant: 'secondary', minHeight: t.touch.minTarget, padding: [0, t.space(3)], onPress: () => app.host.back('button') }, t);
}
/** Header row of a nested screen: «← Назад», the title (optional), then extra nodes (buttons). */
function header(ctx, key, title, extras, opts) {
    const t = ctx.theme, o = opts || {};
    const r = ui.Row({ key: key, gap: o.gap != null ? o.gap : t.space(3), align: 'center' });
    r.add(backButton(ctx));
    if (title) r.add(heading(ctx, key + ':title', title, o.style));
    (extras || []).forEach(n => { if (n) r.add(n); });
    // a long title (Sources: «Источники: <title> · SxEy») gives way to the back button and the
    // extras and is ellipsized to what is left of the row (layout shrink), instead of running past it
    r.children.forEach(c => { if (c.kind === 'text' && c.props.shrink == null) c.props.shrink = 1; });
    return r;
}

/**
 * Why «Сообщить разработчику» (ADR-0028) cannot be offered now: '' = it can; 'moving' (the UI's park gate
 * does not read parked; Core does not read vehicle signals; unknown counts as moving), 'core' (Core is not
 * up), 'unsupported' (a Core without the report command: no caps 'report', API < 1.2).
 */
function reportBlocker(app) {
    if (!app || !app.core) return 'core';
    if (app.drive && app.drive.moving()) return 'moving';
    if (!app.core.up) return 'core';
    const caps = app.core.hello && app.core.hello.caps;
    return Array.isArray(caps) && caps.indexOf('report') >= 0 ? '' : 'unsupported';
}
function canReport(app) { return reportBlocker(app) === ''; }
/** The short dim line that says why the report button is not there (never a silent gap, owner's 0.1.6 car report). */
function reportWhyText(app, why) {
    if (why === 'moving') {
        let r = '';
        try { r = app.drive && app.drive.reason ? String(app.drive.reason() || '') : ''; } catch (e) { r = ''; }
        // the gate's reason in words (no raw English token on screen): «нет сигнала скорости от машины»
        const g = r ? app.t('report.why.gate.' + r) : '';
        return g && g !== 'report.why.gate.' + r ? app.t('report.why.movingReason', { r: g }) : app.t('report.why.moving');
    }
    return app.t('report.why.' + (why || 'core'));
}
/** The report button's props for a button row (messageBox, buttonRow); null when it cannot be offered. */
function reportSpec(ctx, key, reportArgs, label) {
    const app = ctx.app;
    if (!canReport(app)) return null;
    return { key: key, label: label || app.t('report.button'), onPress: () => app.openReport(typeof reportArgs === 'function' ? reportArgs() : reportArgs) };
}
/** The report button for a failure shown on persistent UI (never a toast); null when not offered. */
function reportButton(ctx, key, reportArgs, label) {
    const p = reportSpec(ctx, key, reportArgs, label);
    return p ? button(ctx, p) : null;
}
/**
 * The report button, or (when it cannot be offered) a short dim note with the reason, key + ':why'. The
 * reason is logged once per change (ui_log), so a report sent later shows why the button was missing.
 */
function reportControl(ctx, key, reportArgs, label, opts) {
    const app = ctx.app, o = opts || {}, t = ctx.theme;
    const b = reportButton(ctx, key, reportArgs, label);
    if (b) return b;
    const why = reportBlocker(app), text = reportWhyText(app, why);
    if (app && app.log) {
        const seen = app._reportWhy || (app._reportWhy = Object.create(null));
        if (seen[key] !== why) { seen[key] = why; try { app.log.info('report button ' + key + ' not offered: ' + why); } catch (e) { /* log gone */ } }
    }
    return ui.Text({ key: key + ':why', text: text, style: t.type.secondary, color: t.colors.textDim, maxLines: 2, width: o.width, shrink: o.width ? undefined : 1 });
}

/** A row of buttons. */
function buttonRow(ctx, key, buttons, opts) {
    const t = ctx.theme, o = opts || {};
    const r = ui.Row({ key: key, gap: t.space(2), align: 'center', focusScope: o.scope ? key : undefined });
    buttons.forEach(b => { if (b) r.add(button(ctx, b)); });
    return r;
}

/**
 * A drawn radio mark (a ring, with a dot when on), not a glyph: the baked «○» at body size read like a
 * Latin «O» before the label (design review). color: ring and dot colour.
 */
function radio(ctx, key, on, color) {
    // 36 px: clearly taller than the 30 px label's capitals, so it reads as a control, not a letter
    const t = ctx.theme, d = 36, c = color || t.colors.text;
    const ring = ui.Stack({ key: key, width: d, height: d, radius: t.radius.pill, border: { width: 3, color: c } });
    if (on) ring.add(ui.Container({ key: key + ':dot', width: 18, height: 18, radius: t.radius.pill, background: c, alignX: 'center', alignY: 'center' }));
    return ring;
}

/**
 * The status banner text for a net.state (contract 1.1): «saved data» only when Core really served TMDB
 * answers from its cache (cached: true), else «Нет связи с TMDB (DNS)»; degraded: «с перебоями». A
 * certificate date problem adds the clock hint. A 1.0 Core (no `cached`) gets the plain offline text.
 */
function netBannerText(app, net) {
    const n = net || {};
    if (n.state !== 'offline' && n.state !== 'degraded') return '';
    let s;
    if (n.state === 'degraded') s = app.t('net.degraded');
    else if (n.cached === true) s = app.t('common.offlineCached');
    else {
        const r = n.reason ? app.t('net.reason.' + n.reason) : '';
        s = r && r !== 'net.reason.' + n.reason ? app.t('net.offlineReason', { r: r }) : app.t('net.offline');
    }
    if (n.clockSuspect === true) s += ' · ' + app.t('net.clock');
    return s;
}

/** A centred message with optional buttons (loading, error, empty screens). */
function messageBox(ctx, key, title, text, buttons) {
    const t = ctx.theme;
    const col = ui.Column({ key: key, grow: 1, justify: 'center', align: 'center', gap: t.space(3), padding: t.space(6) });
    col.add(ui.Text({ key: key + ':title', text: title, style: t.type.section, color: t.colors.text, textAlign: 'center' }));
    if (text) col.add(ui.Text({ key: key + ':text', text: text, style: t.type.body, color: t.colors.textDim, maxLines: 4, width: Math.min(1100, mainWidth(ctx) - t.space(12)), textAlign: 'center' }));
    if (buttons && buttons.length) col.add(buttonRow(ctx, key + ':buttons', buttons));
    return col;
}

/** A dialog layer (focus trapped). buttons: [{key, label, variant, onPress}]. */
function dialog(ctx, key, title, text, buttons, opts) {
    const t = ctx.theme, o = opts || {};
    const kids = [ui.Text({ key: key + ':title', text: title, style: t.type.section, color: t.colors.text })];
    if (text) kids.push(ui.Text({ key: key + ':text', text: text, style: t.type.body, color: t.colors.textDim, maxLines: 6, width: (o.width || 1000) - t.space(8) }));
    if (o.extra) kids.push(o.extra);
    kids.push(buttonRow(ctx, key + ':buttons', buttons));
    return ui.Dialog(key, t, kids, { visible: o.visible, width: o.width });
}

/*
 * The error rule (owner, 0.1.6 car report; docs/UI.md «Errors»): an error the UI shows in a window, panel or
 * note is either KNOWN (a mapped code: the user reads what happened and, where obvious, what to do) or
 * UNKNOWN (internal faults, unexpected codes, exceptions: «Неизвестная ошибка: <code>» plus «Сообщить
 * разработчику», which opens the report preview; ADR-0028: parked only, sent only by «Отправить»).
 * One table: the err.* strings of cd_strings.js (player-only codes also player.errorCode.*); the codes
 * below are UNKNOWN even when a string exists for them.
 */
const UNKNOWN_CODES = ['internal', 'player_down', 'bad_args', 'bad_state', 'unknown_cmd', 'too_large', 'read_only', 'too_long', 'ECONFIG', 'ui_build', 'player_timeout',
    'bad_url', 'decoder_init', 'out_of_memory', 'bad_json', 'bad_request', 'not_implemented', 'hello_required', 'short_audio', 'no_audio'];
const CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
/**
 * upstream is a remote server's error only when Core names its HTTP status ('parser:p1 HTTP 502'). Without one
 * it is Core's catch-all (core_errors.toIpcError default): an exception in CINEDRIVE's own client code, an
 * answer it could not read, 'relay', 'player <code>', so UNKNOWN even with a service name ('tmdb', 'torrserver:<id>').
 */
function upstreamKnown(detail) {
    return /HTTP \d{3}/.test(String(detail || ''));
}
/**
 * Error -> {code, known, text}. text: the localized message (known) or «Неизвестная ошибка: <code>».
 * @param {Object} app
 * @param {{code?: string, detail?: string}} e
 */
function errorInfo(app, e) {
    const raw = e && e.code, code = typeof raw === 'string' && CODE_RE.test(raw) ? raw : 'internal';
    const t = k => { const s = app.t(k); return s !== k ? s : null; };
    let text = null;
    if (UNKNOWN_CODES.indexOf(code) < 0) {
        if (code === 'not_configured') text = (e.detail && t('err.not_configured.' + String(e.detail).split(':')[0])) || t('err.not_configured');
        else if (code === 'upstream') {
            if (upstreamKnown(e.detail)) { const h = /HTTP (\d{3})/.exec(String(e.detail)); text = t('err.upstream') + (h ? ' (HTTP ' + h[1] + ')' : ''); }
        } else text = t('err.' + code);
    }
    if (text) return { code: code, known: true, text: text };
    return { code: code, known: false, text: app.t('err.unknown', { code: code }) };
}
/** Localized error text for a Core / player error (known: its message; unknown: «Неизвестная ошибка: <code>»). */
function errorText(app, e) { return errorInfo(app, e).text; }

/**
 * An error that only a toast shows (no persistent place on its screen: a failed save, a pager page, a player
 * command): an UNKNOWN one is kept as app.lastError, so Diagnostics shows it with «Отправить отчёт» (which
 * then carries it), and its toast says where to report it. Returns the error's info.
 */
function noteError(app, e, op) {
    const info = errorInfo(app, e);
    if (!info.known && app) {
        const top = app.host && app.host.topScreen ? app.host.topScreen() : null;
        app.lastError = { code: 'toast:' + info.code, op: String(op || '').slice(0, 64) || undefined, screen: top && top.id || 'unknown', at: Date.now(), message: info.text, detail: e && e.detail ? String(e.detail).slice(0, 200) : undefined };
        if (e && typeof e.cause === 'string') app.lastError.cause = e.cause;
        try { if (app.log) app.log.warn('unknown error ' + info.code + (op ? ' in ' + op : '') + ' (Diagnostics offers the report)'); } catch (x) { /* log gone */ }
    }
    return info;
}
/** An UNKNOWN toast-only error is kept this long for Diagnostics and its manual report (then it is stale). */
const LAST_ERROR_MS = 30 * 60 * 1000;
/** app.lastError while it is fresh (younger than LAST_ERROR_MS); an older one is dropped. */
function lastError(app) {
    const le = app && app.lastError;
    if (!le) return null;
    const now = Date.now();                      // noteError stamps Date.now() too
    if (!(le.at > 0) || now - le.at > LAST_ERROR_MS || now < le.at - 60000) { app.lastError = null; return null; }
    return le;
}
/** A report that carried app.lastError went out (sent or queued): it is not attached to the next one. */
function reportDone(app, args) {
    if (app && args && args.error && app.lastError && args.error === app.lastError) app.lastError = null;
}
/** The short toast for an error (noteError: an UNKNOWN one adds «сообщить: Настройки → Диагностика»). text: the toast's own text. */
function toastError(app, e, op, text, ms) {
    const info = noteError(app, e, op);
    const msg = text || info.text;
    app.toast(info.known ? msg : app.t('err.toastUnknown', { msg: msg }), ms || (info.known ? undefined : 4000));
    return info;
}

/**
 * report.preview arguments for an error shown on a screen (screen_report.previewArgs sanitizes them).
 * origin: where the button is; the contract has sources / player / settings / diagnostics (CORE_API §9.2):
 * any other screen goes as 'diagnostics', its id in error.screen and app.screen.
 */
function errorReport(app, screen, op, e, extra) {
    const info = errorInfo(app, e), x = extra || {}, base = String(screen || 'unknown').split(':')[0];
    const origin = ['sources', 'player', 'settings'].indexOf(base) >= 0 ? base : 'diagnostics';
    const err = { code: (x.prefix || base + '.error') + ':' + info.code, op: op || undefined, screen: base, at: Date.now(), message: x.message || info.text };
    if (e && typeof e.cause === 'string') err.cause = e.cause;
    if (e && e.detail) err.detail = String(e.detail).slice(0, 200);
    if (x.title) err.title = x.title;
    return { kind: 'error', origin: origin, error: err };
}

/** The id of the screen on top (for report arguments). */
function topScreenId(ctx) { const h = ctx.host || (ctx.app && ctx.app.host), s = h && h.topScreen ? h.topScreen() : null; return s && s.id || 'unknown'; }

/**
 * messageBox for an error (load failures of whole screens): title, the error's text, buttons; an UNKNOWN
 * error adds «Сообщить разработчику» to the buttons (or a dim line why it is not offered).
 */
function errorBox(ctx, key, title, err, buttons, reportArgs, opts) {
    const app = ctx.app, t = ctx.theme, o = opts || {}, info = errorInfo(app, err);
    const list = (buttons || []).slice();
    const rep = info.known ? null : reportSpec(ctx, key + ':report', reportArgs || (() => errorReport(app, topScreenId(ctx), o.op || '', err)));
    if (rep) list.push(rep);
    const box = messageBox(ctx, key, title, info.text, list);
    if (!info.known && !rep) box.add(reportControl(ctx, key + ':report', null, null, { width: Math.min(1100, mainWidth(ctx) - t.space(12)) }));
    return box;
}

module.exports = {
    RAIL: RAIL, RAIL_LOCKED_MOVING: RAIL_LOCKED_MOVING, MAX_GRID_PAGES: MAX_GRID_PAGES, railWidth: railWidth, mainWidth: mainWidth, railMetrics: railMetrics, railLabelRoom: railLabelRoom, sectionOf: sectionOf, toast: toast, frame: frame, page: page,
    heading: heading, para: para, posterSize: posterSize, posterCard: posterCard, cardHeight: cardHeight, cardMeta: cardMeta, cardRow: cardRow,
    choiceRow: choiceRow, buttonRow: buttonRow, button: button, backButton: backButton, header: header, canReport: canReport, reportBlocker: reportBlocker, reportWhyText: reportWhyText, reportSpec: reportSpec, reportButton: reportButton, reportControl: reportControl, radio: radio, netBannerText: netBannerText, SELECTED: SELECTED, chipRows: chipRows, messageBox: messageBox, dialog: dialog, errorText: errorText,
    errorInfo: errorInfo, errorReport: errorReport, lastError: lastError, reportDone: reportDone, LAST_ERROR_MS: LAST_ERROR_MS, noteError: noteError, toastError: toastError, errorBox: errorBox, UNKNOWN_CODES: UNKNOWN_CODES
};
