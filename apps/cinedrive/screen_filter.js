// SPDX-License-Identifier: MIT
'use strict';
// «Фильтр»: find something to watch without typing. On top, always visible: one cell per choice (type, genres, years,
// rating, country, language, order) and the number of titles found. Below, scrolling: ready presets, «Сбросить», the
// posters. A cell opens its list at the right side over the posters; they follow every choice by themselves.
//   - One-of lists close with the choice; genres and the own year range stay open. «Готово», Back, a tilt to the left
//     or a tap beside the list closes it, and the focus goes back to its cell.
//   - The old posters stay until the new answer is there (no flicker); quick choices make one request.
//   - The choices are saved in Core (catalog.filter) and come back at the next start.
//   - While moving the rule of Search applies (ADR-0020 rev 4, drive.restricted()): the section does not open; left open
//     when the car starts, the list closes and nothing here searches; a card already shown still opens.
// The choices themselves, presets and catalog.discover arguments: filter_model.js.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const F = require('./filter_model');
const P = require('./card_pager');

const SEARCH_MS = 300, SAVE_MS = 1500;
const PANEL_W = 800;
// the posters behind an open list stay readable: they show what a choice does (a lighter scrim than a dialog's)
const PANEL_SCRIM = '#080A0E99';
// the cells share the row by the room their values need
const CELLS = [['type', 22], ['genres', 23], ['years', 16], ['rating', 13], ['country', 23], ['language', 21], ['sort', 19]];
const SETTING = 'catalog.filter';

function filterScreen(app) {
    const m = { f: F.fromSaved(app.settings && app.settings[SETTING]), genres: {}, panel: null, items: [], page: 0, totalPages: 1, total: 0, status: 'idle', error: null, searching: false, seq: 0, gen: 0, touched: false, want: false };
    const scr = { id: 'filter', section: 'filter', initialFocus: 'flt:c0', model: m };
    let searchTimer = null, saveTimer = null;
    const refresh = () => app.host.refresh(scr);
    const thisYear = () => F.currentYear(app.now());
    const kind = () => F.TYPES[m.f.type].tmdbType;
    const genres = () => m.genres[kind()] || [];

    /* ---------- results: up to 50 posters in the background, then «Показать ещё» (card_pager.js), as in Browse ---------- */
    // setFilter() and load() clear the pager: until the answer for the new choices is there no page is asked, and a page
    // of the old ones that is still on its way is dropped. m.items (on screen) keeps the old posters meanwhile.
    const pager = P.createPager({ app: app, maxPages: kit.MAX_GRID_PAGES, fetch: page => discover(page), changed: grown, failed: e => { kit.toastError(app, e, 'catalog.discover'); U.refreshSoon(app, scr); } });
    const discover = page => app.call('catalog.discover', F.discoverArgs(m.f, page, genres(), thisYear()));
    function sync() { m.items = pager.items; m.page = pager.page; m.totalPages = pager.totalPages; }
    function loadFirst() {
        const seq = ++m.seq;
        m.searching = true;
        return discover(1).then(r => {
            if (seq !== m.seq) return;
            pager.first(r); sync();
            m.gen++; toTop();
            m.total = r.totalResults; m.status = 'ok'; m.searching = false;
            U.refreshSoon(app, scr);
        }, e => {
            if (seq !== m.seq) return;
            m.searching = false; m.status = 'error'; m.error = e;
            U.refreshSoon(app, scr);
        });
    }
    /** More posters: into the grid on screen, or with the next build. */
    function grown(from) {
        sync();
        const s = app.host.scene, grid = s.find('flt:grid:' + m.gen), more = s.find('flt:more');
        if (app.host.topScreen() !== scr || !grid || !s.find('flt:c' + (from - 1)) || s.find('flt:c' + from) || !more || m.page >= kit.MAX_GRID_PAGES) { U.refreshSoon(app, scr); return; }
        const ctx = app.host.screenCtx(), size = cardSize(ctx);
        P.appendCards(app, grid, m.items.slice(from).map((c, i) => gridCard(ctx, c, from + i, size)), more, pager.hasMore);
    }
    const cardSize = ctx => kit.posterSize(ctx, Math.max(180, Math.min(260, Math.round(ctx.view.safe.h * 0.36))));
    const gridCard = (ctx, c, i, size) => kit.posterCard(ctx, 'flt:c' + i, c, size, () => app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c }));
    /** After every frame, as in Browse; nothing while a search runs or while driving is restricted (ADR-0020 rev 4). */
    scr.onDrawn = () => {
        const s = app.host.scene, pg = s.find('flt:page'), grid = s.find('flt:grid:' + m.gen);
        if (!pg || !grid || m.status !== 'ok' || m.searching || app.drive.restricted()) return;
        if (pg.state.max - pg.state.scroll < 1.5 * pg.state.viewport) pager.auto(pg.state.scroll);
        P.prefetchNear(app, grid.children, pg.frame, cardSize(app.host.screenCtx()).h);
    };
    /** The genre list of this kind (once), then the first page. Genres the other kind does not have are dropped. */
    function load() {
        if (searchTimer) { app.timers.clearTimeout(searchTimer); searchTimer = null; }
        m.want = app.drive.restricted();
        if (m.want) { m.searching = false; return Promise.resolve(); }                // goes on when it may (onDrive)
        const k = kind(), seq = ++m.seq;
        pager.clear();
        m.searching = true;
        if (m.status !== 'ok') m.status = 'loading';
        const list = m.genres[k] ? Promise.resolve() : app.call('catalog.genres', { tmdbType: k }).then(r => { m.genres[k] = r.genres; }, () => {});
        return list.then(() => {
            if (seq !== m.seq) return;
            if (app.drive.restricted()) { m.want = true; m.searching = false; U.refreshSoon(app, scr); return; }       // the car started meanwhile
            const known = m.genres[k], ids = m.f.genreIds;
            if (known) m.f.genreIds = ids.filter(id => known.some(g => g.id === id));
            if (m.f.genreIds.length !== ids.length && m.touched) saveSoon();
            U.refreshSoon(app, scr);
            return loadFirst();
        });
    }
    /** New results start at the top, also when the old ones were scrolled. */
    function toTop() { const e = app.host.nav.entryOf(scr); if (e && e.root) e.root.walk(n => { if (n.key === 'flt:page') { n.state.scroll = 0; n.state.touched = false; } }); }

    /* ---------- choices ---------- */
    function save() {
        if (saveTimer) app.timers.clearTimeout(saveTimer);
        saveTimer = null;
        app.call('settings.set', { values: { [SETTING]: JSON.parse(JSON.stringify(m.f)) } }).catch(e => app.log.warn('filter not saved: ' + (e && (e.code || e.message))));
    }
    function saveSoon() {
        if (app.settings) app.settings[SETTING] = m.f;         // this UI session, also without Core
        if (saveTimer) app.timers.clearTimeout(saveTimer);
        saveTimer = app.timers.setTimeout(save, SAVE_MS);
    }
    function setFilter(f) {
        m.f = f;
        m.touched = true;
        m.seq++;                                                   // an answer for the old choices no longer counts
        pager.clear();
        m.searching = true;
        if (searchTimer) app.timers.clearTimeout(searchTimer);
        searchTimer = app.timers.setTimeout(load, SEARCH_MS);
        saveSoon();
        refresh();
    }
    const change = patch => setFilter(Object.assign({}, m.f, patch));
    function guard(fn) {                                           // ADR-0020 rev 4, as in Search
        return () => { if (app.drive.restricted()) { app.toast(app.t('toast.moving')); return; } fn(); };
    }
    function openPanel(id) {
        m.panel = id;
        refresh();
        const first = app.host.focus.focusables();
        app.host.focus.focus(first.filter(n => n.props.autofocus)[0] || first[0], 'panel');
    }
    function closePanel() {
        const id = m.panel;
        m.panel = null;
        refresh();
        app.host.focus.focus('flt:cell:' + id, 'panel');
    }
    scr.load = load;
    scr.setFilter = setFilter;
    scr.onBack = () => { if (!m.panel) return false; closePanel(); return true; };
    scr.onShow = () => { if (m.status === 'idle') load(); };
    scr.onPop = () => { if (searchTimer) app.timers.clearTimeout(searchTimer); if (saveTimer) save(); };
    U.listen(app, scr, 'core', s => { if (s === 'up' && m.status !== 'ok') load(); });
    U.listen(app, scr, 'drive', () => { if (app.drive.restricted()) { if (m.panel) closePanel(); } else if (m.want) load(); });
    // opened before Core told the settings: take the saved choices unless something was chosen meanwhile
    U.listen(app, scr, 'settings', () => {
        const f = F.fromSaved(app.settings && app.settings[SETTING]);
        if (m.touched || F.same(f, m.f)) return;
        m.f = f;
        load();
    });

    /* ---------- texts ---------- */
    const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
    const genreName = id => { const g = genres().filter(x => x.id === id)[0]; return g ? cap(g.name) : ''; };
    function yearsText(y) {
        if (!y) return app.t('filter.any.years');
        if (y.from === y.to) return String(y.from);
        if (y.from === F.MIN_YEAR) return app.t('filter.before', { y: y.to + 1 });
        return y.from % 10 === 0 && y.to === y.from + 9 ? app.t('filter.decade', { y: y.from }) : y.from + '–' + y.to;
    }
    const ratingText = r => r ? app.t('filter.ratingFrom', { n: r }) : app.t('filter.any.rating');
    /** [value, narrowed (drawn highlighted), fixed (no choice)] of a cell. */
    function cellValue(id) {
        const f = m.f, g = f.genreIds;
        if (id === 'type') return [app.t('filter.type.' + f.type), false];
        if (id === 'genres') return [!g.length ? app.t('filter.any.genres') : (genreName(g[0]) || app.t('common.loading')) + (g.length > 1 ? ' +' + (g.length - 1) : ''), g.length > 0];
        if (id === 'years') return [yearsText(F.years(f, thisYear())), f.period !== 'any'];
        if (id === 'rating') return [ratingText(f.minRating), f.minRating > 0];
        if (id === 'country') return [f.country ? app.t('filter.c.' + f.country) : app.t('filter.any.country'), !!f.country];
        const fixed = F.TYPES[f.type].language, lang = fixed || f.language;
        if (id === 'language') return [lang ? app.t('filter.l.' + lang) : app.t('filter.any.language'), !!f.language, !!fixed];
        return [app.t('filter.sort.' + f.sortBy), f.sortBy !== 'popularity'];
    }
    function countText() {
        if (m.searching) return app.t('filter.searching');
        return m.status === 'ok' ? app.t('filter.found', { n: String(m.total).replace(/\B(?=(\d{3})+$)/g, app.lang === 'en' ? ',' : ' ') }) : ' ';
    }

    /* ---------- the top ---------- */
    function cells(ctx) {
        const t = ctx.theme, gap = t.space(1), room = kit.mainWidth(ctx) - 2 * t.space(4) - (CELLS.length - 1) * gap, sum = CELLS.reduce((a, c) => a + c[1], 0);
        const row = ui.Row({ key: 'flt:cells', gap: gap, focusScope: 'cells' });
        CELLS.forEach(c => {
            const id = c[0], v = cellValue(id), w = Math.floor(room * c[1] / sum), key = 'flt:cell:' + id, inner = w - 2 * t.space(1.5);
            const b = ui.Button({ key: key, variant: 'secondary', direction: 'column', align: 'start', justify: 'center', width: w, height: t.touch.minTarget, radius: t.radius.md, padding: [0, t.space(1.5)], gap: 2, autofocus: id === 'type',
                background: v[2] ? t.colors.transparent : v[1] ? t.colors.accentTint : undefined, focusBackground: v[1] ? t.colors.accentTintHi : undefined, border: v[2] ? { width: 2, color: t.colors.outline } : undefined, disabled: !!v[2],
                onPress: guard(() => openPanel(id)) }, t);
            b.add(ui.Text({ key: key + ':name', text: app.t('filter.' + id), style: t.type.secondary, color: v[1] ? t.colors.text : t.colors.textDim, width: inner }),
                ui.Text({ key: key + ':value', text: v[0], style: t.type.secondaryStrong, color: v[2] ? t.colors.textDim : v[1] ? t.colors.accentHi : t.colors.text, width: inner }));
            row.add(b);
        });
        return row;
    }
    function presets(ctx) {
        const t = ctx.theme, row = ui.Row({ key: 'flt:presets', gap: t.space(1.5), focusScope: 'presets' });
        F.PRESETS.forEach(p => {
            const on = F.same(m.f, F.preset(p.id, genres()));
            row.add(ui.Button({ key: 'flt:preset:' + p.id, label: app.t('filter.preset.' + p.id), labelStyle: on ? t.type.bodyStrong : t.type.body, padding: [0, t.space(3)], variant: on ? 'primary' : 'secondary', onPress: guard(() => setFilter(F.preset(p.id, genres()))) }, t));
        });
        row.add(ui.Container({ key: 'flt:sp', grow: 1 }));
        row.add(ui.Button({ key: 'flt:reset', label: app.t('filter.reset'), labelStyle: t.type.body, variant: 'ghost', padding: [0, t.space(3)], border: { width: 2, color: t.colors.outline }, onPress: guard(() => setFilter(F.make())) }, t));
        return row;
    }

    /* ---------- the list at the side ---------- */
    /** o: {id, label, on, press, mode}; mode: a switch above the list (its own fill, never the first focus). */
    function option(ctx, o, w, center) {
        const t = ctx.theme, key = 'flt:o:' + o.id, on = o.on, sel = on && o.mode;
        const b = ui.Button({ key: key, variant: on && !sel ? 'primary' : 'secondary', background: sel ? kit.SELECTED.fill : undefined, focusBackground: sel ? kit.SELECTED.focusFill : undefined, radius: t.radius.md, justify: center ? 'center' : 'start', padding: [0, t.space(center ? 1 : 2)], width: w, height: t.touch.minTarget, autofocus: on && !sel, onPress: guard(o.press) }, t);
        return b.add(ui.Text({ key: key + ':label', text: o.label, style: on ? t.type.bodyStrong : t.type.body, color: on && !sel ? t.colors.bg : t.colors.text, shrink: 1 }));
    }
    function optionGrid(ctx, key, list, columns) {
        const t = ctx.theme, gap = t.space(1), w = Math.floor((PANEL_W - 2 * t.space(3) - (columns - 1) * gap) / columns);
        const grid = ui.Grid({ key: key, columns: columns, cellWidth: w, cellHeight: t.touch.minTarget, gap: gap, rowGap: gap });
        list.forEach(o => grid.add(option(ctx, o, w, columns > 2)));
        return grid;
    }
    /** One of several values: the choice closes the list. */
    function oneOf(field, values, text) {
        return values.map(v => ({ id: v || 'any', label: text(v), on: (m.f[field] || '') === (v || ''), press: () => { change({ [field]: v || undefined }); closePanel(); } }));
    }
    const note = (ctx, key, text) => ui.Text({ key: key, text: text, style: ctx.theme.type.secondary, color: ctx.theme.colors.textDim, maxLines: 2, width: PANEL_W - 2 * ctx.theme.space(3) });
    const line = ctx => ui.Container({ key: 'flt:line', height: 2, background: ctx.theme.colors.outline });
    const PANELS = {
        type: (ctx, p) => p.add(optionGrid(ctx, 'flt:list', oneOf('type', Object.keys(F.TYPES), v => app.t('filter.type.' + v)).map(o => Object.assign(o, {
            press: () => { change({ type: o.id, language: F.TYPES[o.id].language ? undefined : m.f.language }); closePanel(); }
        })), 2)),
        genres: (ctx, p) => {
            const animation = F.TYPES[m.f.type].animation, ids = m.f.genreIds, hidden = animation ? F.genreRole('animation', genres()) : 0;
            if (animation) p.add(note(ctx, 'flt:match:note', app.t('filter.match.note')));
            else p.add(optionGrid(ctx, 'flt:match', ['all', 'any'].map(v => ({ id: 'match:' + v, label: app.t('filter.match.' + v), on: m.f.genreMatch === v, mode: true, press: () => change({ genreMatch: v }) })), 2));
            p.add(line(ctx));
            const list = [{ id: 'any', label: app.t('filter.any.genres'), on: !ids.length, press: () => change({ genreIds: [] }) }];
            genres().filter(g => g.id !== hidden).forEach(g => {
                const on = ids.indexOf(g.id) >= 0;
                list.push({ id: g.id, label: cap(g.name), on: on, press: () => {
                    if (!on && ids.length >= F.MAX_GENRES) { app.toast(app.t('filter.maxGenres', { n: F.MAX_GENRES })); return; }
                    change({ genreIds: on ? ids.filter(x => x !== g.id) : ids.concat(g.id) });
                } });
            });
            p.add(optionGrid(ctx, 'flt:list', list, 2));
        },
        years: (ctx, p) => {
            const t = ctx.theme, now = thisYear(), y = F.years(m.f, now), gap = t.space(1);
            const pick = patch => () => { change(patch); closePanel(); };
            p.add(optionGrid(ctx, 'flt:list', [{ id: 'any', label: app.t('filter.any.years'), on: !y, press: pick({ period: 'any', yearFrom: undefined, yearTo: undefined }) }].concat(
                F.yearChoices(now).map(c => ({ id: c.from + '-' + c.to, label: yearsText(c), on: !!y && y.from === c.from && y.to === c.to, press: pick(F.period(c.from, c.to, now)) }))), 5));
            p.add(line(ctx));
            const shown = y || { from: now - 10, to: now }, labelW = 200, w = Math.floor((PANEL_W - 2 * t.space(3) - labelW - 4 * gap) / 4);
            ['from', 'to'].forEach(side => {
                const row = ui.Row({ key: 'flt:own:' + side, gap: gap, align: 'center' });
                row.add(ui.Text({ key: 'flt:own:' + side + ':label', text: y ? app.t('filter.own.' + side, { y: shown[side] }) : app.t('filter.own.any.' + side), style: y ? t.type.bodyStrong : t.type.body, color: y ? t.colors.text : t.colors.textDim, width: labelW }));
                [-10, -1, 1, 10].forEach(d => row.add(option(ctx, { id: side + d, label: (d < 0 ? '−' : '+') + Math.abs(d), press: () => change(F.stepYears(m.f, side, d, thisYear())) }, w, true)));
                p.add(row);
            });
        },
        rating: (ctx, p) => {
            const f = m.f, votes = F.minVotes(Object.assign({}, f, { minRating: f.minRating || 5 }));
            p.add(optionGrid(ctx, 'flt:list', F.RATINGS.map(r => ({ id: r || 'any', label: ratingText(r), on: f.minRating === r, press: () => { change({ minRating: r }); closePanel(); } })), 2));
            p.add(note(ctx, 'flt:votes', app.t('filter.votes', { n: votes })));
        },
        country: (ctx, p) => p.add(optionGrid(ctx, 'flt:list', oneOf('country', [''].concat(F.COUNTRIES), v => app.t(v ? 'filter.c.' + v : 'filter.any.country')), 2)),
        language: (ctx, p) => p.add(optionGrid(ctx, 'flt:list', oneOf('language', [''].concat(F.LANGUAGES), v => app.t(v ? 'filter.l.' + v : 'filter.any.language')), 2)),
        sort: (ctx, p) => p.add(optionGrid(ctx, 'flt:list', oneOf('sortBy', F.SORTS, v => app.t('filter.sort.' + v)), 2))
    };
    function panelLayer(ctx) {
        const t = ctx.theme, pad = t.space(3);
        const layer = ui.Stack({ key: 'flt:layer', fill: true, background: PANEL_SCRIM, focusTrap: true, onPress: closePanel });
        // its own onPress: a tap between two buttons must not count as a tap beside the list
        const panel = ui.Column({ key: 'flt:panel', alignX: 'end', width: PANEL_W, height: ctx.view.safe.h, background: t.colors.surface, align: 'stretch', onPress: () => {} });
        const head = ui.Row({ key: 'flt:panel:head', padding: [t.space(2), pad, t.space(1), pad], gap: t.space(3), align: 'center' });
        head.add(kit.heading(ctx, 'flt:panel:title', app.t(m.panel === 'language' ? 'filter.language.title' : 'filter.' + m.panel)),
            ui.Text({ key: 'flt:panel:count', text: countText(), style: t.type.secondary, color: t.colors.textDim, grow: 1 }),
            ui.Button({ key: 'flt:done', label: app.t('common.done'), variant: 'secondary', onPress: closePanel }, t));
        const body = ui.ScrollView({ key: 'flt:opts:' + m.panel, direction: 'y', grow: 1, padding: [t.space(1), pad, t.space(2), pad], gap: t.space(1), align: 'stretch', focusScope: 'opts' });
        PANELS[m.panel](ctx, body);
        return layer.add(panel.add(head, body));
    }

    /* ---------- the screen ---------- */
    function results(ctx, pg) {
        const t = ctx.theme, size = cardSize(ctx);
        if (m.status === 'loading' || m.status === 'idle') pg.add(kit.cardRow(ctx, 'flt:loading', app.t('common.loading'), { status: 'loading' }, null, { size: size }));
        else if (m.status === 'error') pg.add(kit.errorBox(ctx, 'flt:msg', app.t('home.rowError'), m.error, [{ key: 'flt:retry', label: app.t('common.retry'), onPress: guard(load) }], null, { op: 'catalog.discover' }));
        else if (!m.items.length) {
            const ways = F.loosen(m.f).slice(0, 4);
            pg.add(kit.messageBox(ctx, 'flt:empty', app.t('browse.empty'), ways.length ? app.t('filter.loosen') : '', ways.map(w => ({ key: 'flt:loosen:' + w.id, label: app.t('filter.loosen.' + w.id), onPress: guard(() => change(w.patch)) }))));
        } else {
            const innerW = kit.mainWidth(ctx) - 2 * t.space(4), gap = t.space(3);
            // a new key per answer: the knob enters new results at their first card, not where it was in the old ones
            const grid = ui.Grid({ key: 'flt:grid:' + m.gen, columns: Math.max(2, Math.floor((innerW + gap) / (size.w + gap))), cellWidth: size.w, cellHeight: kit.cardHeight(ctx, size), gap: gap, rowGap: t.space(3), focusScope: 'grid' });
            m.items.forEach((c, i) => grid.add(gridCard(ctx, c, i, size)));
            pg.add(grid);
            if (m.searching) return;
            if (m.page >= kit.MAX_GRID_PAGES && m.page < m.totalPages) pg.add(kit.para(ctx, 'flt:limit', app.t('browse.limit', { n: m.items.length })));
            else if (pager.hasMore) pg.add(ui.Button({ key: 'flt:more', label: app.t('browse.loadMore'), variant: 'secondary', alignSelf: 'center', onPress: guard(() => { pager.more(); }) }, t));
        }
    }
    scr.build = function (ctx) {
        const t = ctx.theme, moving = app.drive.restricted();
        const main = ui.Column({ key: 'flt:main', align: 'stretch' });
        main.add(ui.Column({ key: 'flt:top', padding: [t.space(2), t.space(4), t.space(1), t.space(4)], gap: t.space(1), align: 'stretch' }).add(
            cells(ctx), ui.Text({ key: 'flt:count', text: moving ? app.t('toast.moving') : countText(), style: t.type.secondary, color: moving ? t.colors.warning : t.colors.textDim })));
        const pg = kit.page(ctx, 'flt:page', { gap: t.space(2), padding: [t.space(1), t.space(4), t.space(4), t.space(4)] });
        pg.add(presets(ctx));
        results(ctx, pg);
        main.add(pg);
        return kit.frame(ctx, 'filter', main, [m.panel ? panelLayer(ctx) : null]);
    };
    return scr;
}

module.exports = { filterScreen: filterScreen };
