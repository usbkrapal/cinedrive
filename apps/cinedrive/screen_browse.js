// SPDX-License-Identifier: MIT
'use strict';
// Movies / Series / Cartoons: catalog.discover with genre chips and a sort mode, shown as a poster grid: up to 50
// cards in the background as the user scrolls (card_pager.js), then "Показать ещё". Cartoons = movies of the
// animation genre (anime is in «Фильтр», screen_filter.js). The animation genre id
// is found by name in catalog.genres (TMDB's own id is 16; used when the list has no match).
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const P = require('./card_pager');

const SECTIONS = {
    movies: { tmdbType: 'movie' },
    series: { tmdbType: 'tv' },
    cartoons: { tmdbType: 'movie', animation: true }
};
const SORTS = ['popularity', 'rating', 'release', 'votes'];
const ANIMATION_RE = /анимац|мульт|animation/i;
const TMDB_ANIMATION_ID = 16;

function browseScreen(app, sectionId) {
    if (!SECTIONS[sectionId]) sectionId = 'movies';               // an unknown section id never breaks the UI
    const sec = SECTIONS[sectionId];
    const m = { genres: { status: 'idle' }, genreId: null, sort: 'popularity', items: [], page: 0, totalPages: 1, status: 'idle', error: null, animationId: null };
    const scr = { id: 'browse:' + sectionId, section: sectionId, initialFocus: 'browse:c0' };

    function args(page) {
        const a = { tmdbType: sec.tmdbType, page: page, sortBy: m.sort };
        const ids = [];
        if (sec.animation) ids.push(m.animationId || TMDB_ANIMATION_ID);
        if (m.genreId && ids.indexOf(m.genreId) < 0) ids.push(m.genreId);
        if (ids.length) a.genreIds = ids;
        return a;
    }
    const pager = P.createPager({ app: app, maxPages: kit.MAX_GRID_PAGES, fetch: page => app.call('catalog.discover', args(page)), changed: grown, failed: e => { kit.toastError(app, e, 'catalog.discover'); U.refreshSoon(app, scr); } });
    function sync() { m.items = pager.items; m.page = pager.page; m.totalPages = pager.totalPages; m.status = 'ok'; }
    /** More cards: into the grid on screen, or with the next build. */
    function grown(from) {
        sync();
        const s = app.host.scene, grid = s.find('browse:grid'), more = s.find('browse:more');
        if (app.host.topScreen() !== scr || !grid || !s.find('browse:c' + (from - 1)) || s.find('browse:c' + from) || !more || m.page >= kit.MAX_GRID_PAGES) { U.refreshSoon(app, scr); return; }
        const ctx = app.host.screenCtx(), size = cardSize(ctx);
        P.appendCards(app, grid, m.items.slice(from).map((c, i) => gridCard(ctx, c, from + i, size)), more, pager.hasMore);
    }
    function cardSize(ctx) { return kit.posterSize(ctx, Math.max(180, Math.min(260, Math.round(ctx.view.safe.h * 0.36)))); }
    function gridCard(ctx, c, i, size) { return kit.posterCard(ctx, 'browse:c' + i, c, size, () => app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c })); }
    function loadFirst() {
        m.status = 'loading'; m.items = [];
        pager.clear();
        const seq = m.seq = (m.seq || 0) + 1;
        return app.call('catalog.discover', args(1)).then(r => {
            if (seq !== m.seq) return;
            pager.first(r); sync();
            U.refreshSoon(app, scr);
        }, e => { if (seq !== m.seq) return; m.status = 'error'; m.error = e; U.refreshSoon(app, scr); });
    }
    /** After every frame: the next page when the end of the grid is less than 1.5 screens away. */
    scr.onDrawn = () => {
        const s = app.host.scene, pg = s.find('browse:page'), grid = s.find('browse:grid');
        if (!pg || !grid || m.status !== 'ok') return;
        if (pg.state.max - pg.state.scroll < 1.5 * pg.state.viewport) pager.auto(pg.state.scroll);
        P.prefetchNear(app, grid.children, pg.frame, cardSize(app.host.screenCtx()).h);
    };
    function load() {
        m.genres.status = 'loading';
        return app.call('catalog.genres', { tmdbType: sec.tmdbType }).then(r => {
            m.genres = { status: 'ok', list: r.genres };
            const anim = r.genres.filter(g => ANIMATION_RE.test(g.name))[0];
            m.animationId = anim ? anim.id : null;
            return loadFirst();
        }, e => { m.genres = { status: 'error', list: [] }; return loadFirst(); });
    }
    scr.load = load;
    scr.model = m;
    scr.onShow = () => { if (m.status === 'idle') load(); };
    U.listen(app, scr, 'core', s => { if (s === 'up' && m.status !== 'ok') load(); });

    scr.build = function (ctx) {
        const t = ctx.theme;
        const pg = kit.page(ctx, 'browse:page', { gap: t.space(2) });
        pg.add(kit.heading(ctx, 'browse:title', app.t('rail.' + sectionId)));
        const chips = ui.ScrollView({ key: 'browse:chips', direction: 'x', gap: t.space(1.5), focusScope: 'chips', padding: [t.space(1), t.space(1)] });
        chips.add(ui.Button({ key: 'browse:sort', label: app.t('browse.sort', { name: app.t('browse.sort.' + m.sort) }), variant: 'secondary', onPress: () => {
            m.sort = SORTS[(SORTS.indexOf(m.sort) + 1) % SORTS.length]; loadFirst(); U.refreshSoon(app, scr);
        } }, t));
        const genres = (m.genres.list || []).filter(g => !(sec.animation && g.id === m.animationId));
        if (genres.length) {
            chips.add(ui.Button({ key: 'browse:g:all', label: app.t('browse.all'), variant: m.genreId ? 'secondary' : 'primary', onPress: () => { m.genreId = null; loadFirst(); U.refreshSoon(app, scr); } }, t));
            genres.forEach(g => chips.add(ui.Button({ key: 'browse:g:' + g.id, label: g.name, variant: m.genreId === g.id ? 'primary' : 'secondary', onPress: () => { m.genreId = m.genreId === g.id ? null : g.id; loadFirst(); U.refreshSoon(app, scr); } }, t)));
        }
        pg.add(chips);
        const size = cardSize(ctx);
        const innerW = kit.mainWidth(ctx) - 2 * t.space(4), gap = t.space(3);
        const cols = Math.max(2, Math.floor((innerW + gap) / (size.w + gap)));
        if (m.status === 'loading' || m.status === 'idle') {
            pg.add(kit.cardRow(ctx, 'browse:loading', app.t('common.loading'), { status: 'loading' }, null, { size: size }));
        } else if (m.status === 'error') {
            pg.add(kit.errorBox(ctx, 'browse:msg', app.t('home.rowError'), m.error, [{ key: 'browse:retry', label: app.t('common.retry'), onPress: () => load() }], null, { op: 'catalog.discover' }));
        } else if (!m.items.length) {
            pg.add(kit.para(ctx, 'browse:empty', app.t('browse.empty')));
        } else {
            const grid = ui.Grid({ key: 'browse:grid', columns: cols, cellWidth: size.w, cellHeight: kit.cardHeight(ctx, size), gap: gap, rowGap: t.space(3), focusScope: 'grid' });
            m.items.forEach((c, i) => grid.add(gridCard(ctx, c, i, size)));
            pg.add(grid);
            if (m.page >= kit.MAX_GRID_PAGES && m.page < m.totalPages) pg.add(kit.para(ctx, 'browse:limit', app.t('browse.limit', { n: m.items.length })));
            else if (pager.hasMore) pg.add(ui.Button({ key: 'browse:more', label: app.t('browse.loadMore'), variant: 'secondary', alignSelf: 'center', onPress: () => { pager.more(); } }, t));
        }
        return kit.frame(ctx, sectionId, pg);
    };
    return scr;
}

module.exports = { browseScreen: browseScreen, SECTIONS: SECTIONS, SORTS: SORTS };
