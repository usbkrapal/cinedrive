// SPDX-License-Identifier: MIT
'use strict';
// Movies / Series / Cartoons / Anime: catalog.discover with genre chips and a sort mode, shown as a
// poster grid with "Показать ещё". Cartoons = movies of the animation genre, Anime = TV of the
// animation genre with original language Japanese (TMDB has no anime genre). The animation genre id
// is found by name in catalog.genres (TMDB's own id is 16; used when the list has no match).
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');

const SECTIONS = {
    movies: { tmdbType: 'movie' },
    series: { tmdbType: 'tv' },
    cartoons: { tmdbType: 'movie', animation: true },
    anime: { tmdbType: 'tv', animation: true, originalLanguage: 'ja' }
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
        if (sec.originalLanguage) a.originalLanguage = sec.originalLanguage;
        return a;
    }
    function loadPage(page) {
        if (page > kit.MAX_GRID_PAGES) return Promise.resolve();
        if (page === 1) { m.status = 'loading'; m.items = []; }
        else m.moreLoading = true;
        const seq = m.seq = (m.seq || 0) + 1;
        return app.call('catalog.discover', args(page)).then(r => {
            if (seq !== m.seq) return;
            m.items = page === 1 ? r.items.slice() : m.items.concat(r.items);
            m.page = r.page; m.totalPages = r.totalPages; m.status = 'ok'; m.moreLoading = false;
            U.refreshSoon(app, scr);
        }, e => { if (seq !== m.seq) return; m.moreLoading = false; if (page === 1) { m.status = 'error'; m.error = e; } else app.toast(kit.errorText(app, e)); U.refreshSoon(app, scr); });
    }
    function load() {
        m.genres.status = 'loading';
        return app.call('catalog.genres', { tmdbType: sec.tmdbType }).then(r => {
            m.genres = { status: 'ok', list: r.genres };
            const anim = r.genres.filter(g => ANIMATION_RE.test(g.name))[0];
            m.animationId = anim ? anim.id : null;
            return loadPage(1);
        }, e => { m.genres = { status: 'error', list: [] }; return loadPage(1); });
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
            m.sort = SORTS[(SORTS.indexOf(m.sort) + 1) % SORTS.length]; loadPage(1); U.refreshSoon(app, scr);
        } }, t));
        const genres = (m.genres.list || []).filter(g => !(sec.animation && g.id === m.animationId));
        if (genres.length) {
            chips.add(ui.Button({ key: 'browse:g:all', label: app.t('browse.all'), variant: m.genreId ? 'secondary' : 'primary', onPress: () => { m.genreId = null; loadPage(1); U.refreshSoon(app, scr); } }, t));
            genres.forEach(g => chips.add(ui.Button({ key: 'browse:g:' + g.id, label: g.name, variant: m.genreId === g.id ? 'primary' : 'secondary', onPress: () => { m.genreId = m.genreId === g.id ? null : g.id; loadPage(1); U.refreshSoon(app, scr); } }, t)));
        }
        pg.add(chips);
        const size = kit.posterSize(ctx, Math.max(180, Math.min(260, Math.round(ctx.view.safe.h * 0.36))));
        const innerW = kit.mainWidth(ctx) - 2 * t.space(4), gap = t.space(3);
        const cols = Math.max(2, Math.floor((innerW + gap) / (size.w + gap)));
        if (m.status === 'loading' || m.status === 'idle') {
            pg.add(kit.cardRow(ctx, 'browse:loading', app.t('common.loading'), { status: 'loading' }, null, { size: size }));
        } else if (m.status === 'error') {
            pg.add(kit.messageBox(ctx, 'browse:msg', app.t('home.rowError'), kit.errorText(app, m.error), [{ key: 'browse:retry', label: app.t('common.retry'), onPress: () => load() }]));
        } else if (!m.items.length) {
            pg.add(kit.para(ctx, 'browse:empty', app.t('browse.empty')));
        } else {
            const grid = ui.Grid({ key: 'browse:grid', columns: cols, cellWidth: size.w, cellHeight: kit.cardHeight(ctx, size), gap: gap, rowGap: t.space(3), focusScope: 'grid' });
            m.items.forEach((c, i) => grid.add(kit.posterCard(ctx, 'browse:c' + i, c, size, () => app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c }))));
            pg.add(grid);
            if (m.page >= kit.MAX_GRID_PAGES && m.page < m.totalPages) pg.add(kit.para(ctx, 'browse:limit', app.t('browse.limit', { n: m.items.length })));
            else if (m.page < m.totalPages) pg.add(ui.Button({ key: 'browse:more', label: m.moreLoading ? app.t('common.loading') : app.t('browse.loadMore'), variant: 'secondary', alignSelf: 'center', onPress: () => { if (!m.moreLoading) loadPage(m.page + 1); U.refreshSoon(app, scr); } }, t));
        }
        return kit.frame(ctx, sectionId, pg);
    };
    return scr;
}

module.exports = { browseScreen: browseScreen, SECTIONS: SECTIONS, SORTS: SORTS };
