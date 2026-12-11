// SPDX-License-Identifier: MIT
'use strict';
// Search: a query field (press: the on-screen keyboard), kind chips (Всё / Фильмы / Сериалы / Люди),
// recent queries (this session; Core has no search-history store in API 1.0), results as a poster grid
// with "Показать ещё". A running search is canceled when a new one starts or the screen closes.
// Not available while moving (ADR-0020: no keyboard in motion), except for passengers when mode 3 is armed
// (ADR-0020 rev 4, drive.restricted()). Left open when the car starts: nothing here searches any more (field,
// chips, history, retry, more); opening a card already listed stays, like browsing from Home.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const { createCancelSource } = require('../../packages/networking/cancel_token');

const KINDS = ['multi', 'movie', 'tv', 'person'];
const MAX_HISTORY = 10;

function searchScreen(app) {
    const m = { query: '', kind: 'multi', status: 'idle', items: [], page: 0, totalPages: 0, error: null, cancel: null };
    const scr = { id: 'search', section: 'search', initialFocus: 'search:field' };

    /** toResults: from the field or the history, the knob goes on with the first result. */
    function run(page, toResults) {
        if (page > kit.MAX_GRID_PAGES) return Promise.resolve();
        if (!m.query) { m.status = 'idle'; U.refreshSoon(app, scr); return Promise.resolve(); }
        if (m.cancel) m.cancel.cancel('new search');
        const src = createCancelSource();
        m.cancel = src;
        if (page === 1) { m.status = 'loading'; m.items = []; }
        const seq = m.seq = (m.seq || 0) + 1;
        U.refreshSoon(app, scr);
        return app.call('catalog.search', { query: m.query, page: page, kind: m.kind }, { signal: src.token }).then(r => {
            if (seq !== m.seq) return;
            m.items = page === 1 ? r.items.slice() : m.items.concat(r.items);
            m.page = r.page; m.totalPages = r.totalPages; m.status = 'ok';
            if (!toResults || app.host.topScreen() !== scr) { U.refreshSoon(app, scr); return; }
            app.host.refresh(scr);
            if (app.host.focus.currentKey === 'search:field') app.host.focus.focus('search:c0', 'results');
        }, e => {
            if (seq !== m.seq || (e && e.code === 'canceled')) return;
            m.status = 'error'; m.error = e;
            U.refreshSoon(app, scr);
        });
    }
    function setQuery(q) {
        q = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 256);
        m.query = q;
        if (q) {
            const h = app.searchHistory, i = h.indexOf(q);
            if (i >= 0) h.splice(i, 1);
            h.unshift(q);
            if (h.length > MAX_HISTORY) h.length = MAX_HISTORY;
        }
        return run(1, true);
    }
    scr.setQuery = setQuery;
    scr.model = m;
    scr.onPop = () => { if (m.cancel) m.cancel.cancel('screen closed'); };

    function guard(fn) {                                                             // ADR-0020 rev 4
        return () => { if (app.drive.restricted()) { app.toast(app.t('toast.moving')); return; } fn(); };
    }
    const openKeyboard = guard(() => {
        app.open('keyboard', { title: app.t('search.field'), value: m.query, mode: 'text', maxLength: 256, onDone: v => setQuery(v) });
    });

    scr.build = function (ctx) {
        const t = ctx.theme;
        const pg = kit.page(ctx, 'search:page', { gap: t.space(2) });
        const field = ui.Button({ key: 'search:field', autofocus: true, variant: 'secondary', radius: t.radius.md, justify: 'start', padding: [0, t.space(3)], onPress: openKeyboard }, t);
        field.add(ui.Text({ key: 'search:field:text', text: m.query || app.t('search.field'), style: t.type.body, color: m.query ? t.colors.text : t.colors.textDim, width: kit.mainWidth(ctx) - t.space(16) }));
        pg.add(field);
        if (app.drive.restricted()) pg.add(ui.Text({ key: 'search:moving', text: app.t('toast.moving'), style: t.type.secondary, color: t.colors.warning }));
        const chips = ui.Row({ key: 'search:kinds', gap: t.space(1.5), focusScope: 'kinds' });
        KINDS.forEach(k => chips.add(ui.Button({ key: 'search:kind:' + k, label: app.t('search.kind.' + k), variant: m.kind === k ? 'primary' : 'secondary', onPress: guard(() => { m.kind = k; run(1); }) }, t)));
        pg.add(chips);
        if (!m.query) {
            if (app.searchHistory.length) {
                pg.add(ui.Text({ key: 'search:hist:title', text: app.t('search.history'), style: t.type.secondaryStrong, color: t.colors.text }));
                const list = ui.Column({ key: 'search:hist', gap: t.space(1), align: 'stretch', focusScope: 'hist' });
                app.searchHistory.forEach((q, i) => list.add(kit.choiceRow(ctx, 'search:h' + i, q, '', guard(() => setQuery(q)))));
                pg.add(list);
            } else pg.add(kit.para(ctx, 'search:hint', app.t('search.hint')));
        } else if (m.status === 'loading') {
            pg.add(kit.cardRow(ctx, 'search:loading', app.t('common.loading'), { status: 'loading' }, null, {}));
        } else if (m.status === 'error') {
            pg.add(kit.errorBox(ctx, 'search:msg', app.t('home.rowError'), m.error, [{ key: 'search:retry', label: app.t('common.retry'), onPress: guard(() => run(1)) }], null, { op: 'catalog.search' }));
        } else if (m.status === 'ok' && !m.items.length) {
            pg.add(kit.para(ctx, 'search:none', app.t('search.none', { q: m.query })));
        } else if (m.status === 'ok') {
            const size = kit.posterSize(ctx, Math.max(180, Math.min(240, Math.round(ctx.view.safe.h * 0.34))));
            const innerW = kit.mainWidth(ctx) - 2 * t.space(4), gap = t.space(3);
            const grid = ui.Grid({ key: 'search:grid', columns: Math.max(2, Math.floor((innerW + gap) / (size.w + gap))), cellWidth: size.w, cellHeight: kit.cardHeight(ctx, size), gap: gap, rowGap: t.space(3), focusScope: 'grid' });
            m.items.forEach((c, i) => grid.add(kit.posterCard(ctx, 'search:c' + i, c, size, () => {
                if (c.tmdbType === 'person') app.open('person', { personId: c.tmdbId, name: c.title });
                else app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c });
            })));
            pg.add(grid);
            if (m.page >= kit.MAX_GRID_PAGES && m.page < m.totalPages) pg.add(kit.para(ctx, 'search:limit', app.t('browse.limit', { n: m.items.length })));
            else if (m.page < m.totalPages) pg.add(ui.Row({ key: 'search:moreRow', justify: 'center', focusScope: 'more' }).add(ui.Button({ key: 'search:more', label: app.t('browse.loadMore'), variant: 'secondary', onPress: guard(() => run(m.page + 1)) }, t)));
        }
        return kit.frame(ctx, 'search', pg);
    };
    return scr;
}

module.exports = { searchScreen: searchScreen, KINDS: KINDS };
