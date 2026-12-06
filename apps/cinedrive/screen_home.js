// SPDX-License-Identifier: MIT
'use strict';
// Home: hero banner (the first title with a backdrop from the first TMDB row) and independent rows from
// catalog.home. Every row loads on its own (skeletons while loading, an error with "Повторить" per row,
// the last good page kept for offline display). The "continue" row comes from library.continue.list
// with progress bars; empty library rows are hidden. Core down: a message with automatic reconnect.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');

function homeScreen(app) {
    const m = { status: 'idle', rows: [], rowState: {}, hero: null, error: null };
    const scr = { id: 'home', section: 'home', initialFocus: 'hero:watch' };

    let gen = 0;                      // bumped by load(): answers from an older load (old language) are dropped
    function loadRow(row, page) {
        const st = m.rowState[row.rowId] || (m.rowState[row.rowId] = { status: 'loading', items: [], page: 0, totalPages: 1 });
        const seq = st.seq = (st.seq || 0) + 1, g = gen;
        const stale = () => st.seq !== seq || g !== gen || m.rowState[row.rowId] !== st;
        if (!page || page === 1) { st.status = st.items.length ? st.status : 'loading'; }
        const isContinue = row.rowId === 'continue';
        const p = isContinue ? app.call('library.continue.list', { limit: 20 }) : app.call('catalog.row', { rowId: row.rowId, page: page || 1 });
        return p.then(r => {
            if (stale()) return;
            if (isContinue) {
                st.items = r.items.map(h => ({ tmdbType: h.item.tmdbType, tmdbId: h.item.tmdbId, title: h.title, posterPath: h.posterPath, year: h.year, _progress: h.durationMs ? h.posMs / h.durationMs : 0, _last: h.last }));
                st.page = 1; st.totalPages = 1;
            } else {
                st.items = (page || 1) === 1 ? r.items.slice() : st.items.concat(r.items);
                st.page = r.page; st.totalPages = r.totalPages;
                if (st.page === 1) app.rowCache.set(row.rowId, r);
            }
            st.status = st.items.length ? 'ok' : 'empty';
            st.offline = false;
            if (!m.hero && row.source === 'tmdb') pickHero(st.items);
            U.refreshSoon(app, scr);
        }, e => {
            if (stale()) return;
            const cached = !isContinue && app.rowCache.get(row.rowId);
            if (cached && (!page || page === 1)) { st.items = cached.items.slice(); st.page = 1; st.totalPages = 1; st.status = 'ok'; st.offline = true; }
            else if (!page || page === 1) { st.status = 'error'; st.error = e; }
            U.refreshSoon(app, scr);
        });
    }
    function pickHero(items) {
        const withBackdrop = items.filter(c => c.backdropPath && c.tmdbType !== 'person');
        if (withBackdrop.length) m.hero = withBackdrop[0];
    }
    function load() {
        m.status = 'loading';
        const g = ++gen;
        return app.call('catalog.home', {}).then(r => {
            if (g !== gen) return undefined;
            m.status = 'ok';
            m.rows = r.rows;
            m.rows.forEach(row => { if (!m.rowState[row.rowId]) m.rowState[row.rowId] = { status: 'loading', items: [], page: 0, totalPages: 1 }; });
            U.refreshSoon(app, scr);
            return Promise.all(m.rows.map(row => loadRow(row, 1)));
        }, e => { if (g !== gen) return; m.status = 'error'; m.error = e; U.refreshSoon(app, scr); });
    }
    scr.load = load;
    scr.model = m;
    let staleRows = [];               // library rows changed while Home was covered (e.g. by the player)
    scr.onShow = () => {
        if (m.status === 'idle' && app.core.up) { load(); return; }
        const ids = staleRows; staleRows = [];
        reloadLibraryRows(ids);
    };
    // A library row that is not on Home yet (first «Продолжить» after the first watch, first bookmark) is only
    // listed by catalog.home once the library has entries: ask Core for the row list again and add the new
    // library rows where Core puts them; rows already shown just reload (E2E finding, tests/e2e).
    function reloadLibraryRows(ids) {
        if (!ids.length || m.status !== 'ok') return;
        m.rows.filter(r => ids.indexOf(r.rowId) >= 0).forEach(r => loadRow(r, 1));
        const missing = ids.filter(id => !m.rows.some(r => r.rowId === id));
        if (!missing.length) return;
        const g = gen;
        app.call('catalog.home', {}).then(r => {
            if (g !== gen || m.status !== 'ok') return;
            const add = r.rows.filter(x => missing.indexOf(x.rowId) >= 0 && !m.rows.some(y => y.rowId === x.rowId));
            add.forEach(row => {
                m.rows.splice(Math.min(Math.max(0, r.rows.indexOf(row)), m.rows.length), 0, row);
                if (!m.rowState[row.rowId]) m.rowState[row.rowId] = { status: 'loading', items: [], page: 0, totalPages: 1 };
                loadRow(row, 1);
            });
            if (add.length) U.refreshSoon(app, scr);
        }, () => { missing.forEach(id => { if (staleRows.indexOf(id) < 0) staleRows.push(id); }); });   // asked again on show / Core up
    }
    app.on('core', s => {
        if (s !== 'up') return;
        if (m.status !== 'ok' || Object.keys(m.rowState).some(k => m.rowState[k].status === 'error' || m.rowState[k].offline)) load();
        else if (staleRows.length && app.host.topScreen() === scr) { const ids = staleRows; staleRows = []; reloadLibraryRows(ids); }
    });
    app.on('library', ev => {
        const ids = ev.what === 'bookmarks' ? ['bookmarks'] : ['continue', 'history'];
        if (app.host.topScreen() !== scr) { ids.forEach(id => { if (staleRows.indexOf(id) < 0) staleRows.push(id); }); return; }
        reloadLibraryRows(ids);
    });
    app.on('settings', (v, keys) => { if (keys && keys.some(k => /^(tmdb\.|ui\.language)/.test(k))) { m.hero = null; app.rowCache.clear(); load(); } });

    function openCard(c) {
        if (c.tmdbType === 'person') app.open('person', { personId: c.tmdbId, name: c.title });
        else app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c });
    }

    // Hero: a wide strip (title, meta, one line of overview, buttons on the same line) so that the strip plus
    // one full row and half of the next fit the 638 px layer (design review, docs/DESIGN.md §6).
    function heroHeight(ctx) { return Math.max(160, Math.min(200, Math.round(ctx.view.safe.h * 0.27))); }
    function hero(ctx) {
        const t = ctx.theme, c = m.hero, w = kit.mainWidth(ctx) - 2 * t.space(4), h = heroHeight(ctx);
        const st = ui.Stack({ key: 'hero', height: h, radius: t.radius.lg, background: t.colors.surfaceRaised });
        if (!c) {
            st.add(ui.Skeleton('hero:sk', w, h, t, t.radius.lg));
            return st;
        }
        const pw = Math.min(1024, w), ph = Math.max(1, Math.round(h * pw / w));
        st.add(ui.Image({ key: 'hero:backdrop', fill: true, radius: t.radius.lg, picture: app.pics.key(c.backdropPath, 'w1280', pw, ph, 'cover') || null }));
        // the scrim panel covers the whole strip (no raw backdrop edge on the right)
        const panelW = w, padX = t.space(3);
        const labels = [app.t('home.heroWatch'), app.t('home.heroDetails')];
        const btnsW = labels.reduce((a, l) => a + Math.ceil(ctx.text.measure(l, t.type.bodyStrong)) + 2 * t.space(4), 0) + t.space(2);
        const textW = Math.max(200, panelW - 2 * padX - t.space(3) - btnsW);
        // the title identifies the item: one that does not fit at hero size takes the section size on up to
        // two lines in place of the overview line (same strip height; test: design review, long hero title)
        const long = Math.ceil(ctx.text.measure(c.title || '', t.type.hero)) > textW;
        const panel = ui.Row({ key: 'hero:panel', width: panelW, height: h, background: t.colors.scrim, radius: t.radius.lg, padding: [t.space(2), padX], gap: t.space(3), align: 'center' });
        const text = ui.Column({ key: 'hero:text', width: textW, gap: t.space(0.5) });
        text.add(
            ui.Text({ key: 'hero:title', text: c.title, style: long ? t.type.section : t.type.hero, maxLines: long ? 2 : 1, color: t.colors.text, width: textW }),
            ui.Text({ key: 'hero:meta', text: kit.cardMeta(c), style: t.type.secondary, color: t.colors.textDim, width: textW }),
            ui.Text({ key: 'hero:desc', text: c.overview || '', style: t.type.secondary, color: t.colors.textDim, maxLines: 1, width: textW, visible: !!c.overview && !long }));
        panel.add(text, ui.Row({ key: 'hero:buttons', gap: t.space(2), focusScope: 'hero' }).add(
            ui.Button({ key: 'hero:watch', label: labels[0], variant: 'primary', onPress: () => app.open('details', { tmdbType: c.tmdbType, tmdbId: c.tmdbId, card: c, autoWatch: c.tmdbType === 'movie' }) }, t),
            ui.Button({ key: 'hero:details', label: labels[1], variant: 'secondary', onPress: () => openCard(c) }, t)));
        st.add(panel);
        return st;
    }

    scr.build = function (ctx) {
        const t = ctx.theme;
        if (app.core.state !== 'up' && !m.rows.length) {
            const down = app.core.state === 'down';
            return kit.frame(ctx, 'home', kit.messageBox(ctx, 'home:msg', app.t(down ? 'core.down' : 'core.connecting'), down ? app.t('core.downHint') : '',
                down ? [{ key: 'home:retry', label: app.t('common.retry'), onPress: () => app.core.retry() }] : []));
        }
        if (m.status === 'error' && !m.rows.length) {
            return kit.frame(ctx, 'home', kit.messageBox(ctx, 'home:msg', app.t('home.noRows'), kit.errorText(app, m.error), [{ key: 'home:retry', label: app.t('common.retry'), onPress: () => load() }]));
        }
        const pg = kit.page(ctx, 'home:page', { gap: t.space(2), padding: [t.space(2), t.space(4), t.space(4), t.space(4)] });
        pg.add(hero(ctx));
        // rows: poster 28 % of the layer (179 px at 638), one caption line (title; year and rating are on
        // Details) so the hero, a full row and half of the next one are visible (test: home balance)
        const size = kit.posterSize(ctx, Math.max(150, Math.min(220, Math.round(ctx.view.safe.h * 0.28))));
        const rows = m.rows.length ? m.rows : [];
        if (m.status === 'loading' && !rows.length) pg.add(kit.cardRow(ctx, 'row:loading', app.t('common.loading'), { status: 'loading' }, null, { size: size, lines: 1 }));
        rows.forEach(row => {
            const st = m.rowState[row.rowId] || { status: 'loading' };
            if (row.source === 'library' && st.status === 'empty') return;      // no empty library rows on Home
            const key = 'row:' + row.rowId.replace(/[^a-z0-9_]/g, '_');
            const more = st.status === 'ok' && st.page < st.totalPages && st.page < 5
                ? ui.Button({ key: key + ':more', label: app.t('common.more'), variant: 'secondary', alignSelf: 'center', onPress: () => loadRow(row, st.page + 1) }, t) : null;
            pg.add(kit.cardRow(ctx, key, row.rowId === 'continue' ? app.t('home.continue') : row.title, st, (c, i) =>
                kit.posterCard(ctx, key + ':' + i, c, size, () => openCard(c), { progress: c._progress, meta: '' }), { size: size, lines: 1, onRetry: () => loadRow(row, 1), more: more }));
        });
        return kit.frame(ctx, 'home', pg);
    };
    return scr;
}

module.exports = { homeScreen: homeScreen };
