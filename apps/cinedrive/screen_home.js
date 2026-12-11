// SPDX-License-Identifier: MIT
'use strict';
// Home: hero banner (the first title with a backdrop from the first TMDB row) and independent rows from
// catalog.home. Every row loads on its own (skeletons while loading, an error with "Повторить" per row,
// the last good page kept for offline display). The "continue" row comes from library.continue.list
// with progress bars (up to 50). TMDB rows grow to 50 cards in the background while they are on screen, then «Ещё»
// (card_pager.js; at most 5 TMDB pages); empty library rows are hidden. Core down: a message with automatic reconnect.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');
const SM = require('./settings_model');
const P = require('./card_pager');

const MAX_ROW_PAGES = 5;

function homeScreen(app) {
    const m = { status: 'idle', rows: [], rowState: {}, hero: null, error: null };
    const scr = { id: 'home', section: 'home', initialFocus: 'hero:watch' };

    let gen = 0;                      // bumped by load(): answers from an older load (old language) are dropped
    const rowKey = row => 'row:' + row.rowId.replace(/[^a-z0-9_]/g, '_');
    function stateOf(row) {
        let st = m.rowState[row.rowId];
        if (st) return st;
        st = m.rowState[row.rowId] = { status: 'loading', items: [] };
        st.pager = P.createPager({ app: app, maxPages: MAX_ROW_PAGES, fetch: page => app.call('catalog.row', { rowId: row.rowId, page: page }), changed: from => grown(row, st, from) });
        return st;
    }
    /** More cards of a row: into the row on screen, or with the next build of Home. */
    function grown(row, st, from) {
        if (m.rowState[row.rowId] !== st) return;
        st.items = st.pager.items;
        const key = rowKey(row), list = app.host.scene.find(key + ':scroll'), more = app.host.scene.find(key + ':more');
        if (app.host.topScreen() !== scr || !list || !app.host.scene.find(key + ':' + (from - 1)) || app.host.scene.find(key + ':' + from)) { U.refreshSoon(app, scr); return; }
        const ctx = app.host.screenCtx(), size = rowSize(ctx);
        P.appendCards(app, list, st.items.slice(from).map((c, i) => rowCard(ctx, key, c, from + i, size)), more, st.pager.hasMore);
    }
    function loadRow(row) {
        const st = stateOf(row);
        const seq = st.seq = (st.seq || 0) + 1, g = gen;
        const stale = () => st.seq !== seq || g !== gen || m.rowState[row.rowId] !== st;
        st.status = st.items.length ? st.status : 'loading';
        const isContinue = row.rowId === 'continue';
        const p = isContinue ? app.call('library.continue.list', { limit: 50 }) : app.call('catalog.row', { rowId: row.rowId, page: 1 });
        return p.then(r => {
            if (stale()) return;
            if (isContinue) {
                st.items = r.items.map(h => ({ tmdbType: h.item.tmdbType, tmdbId: h.item.tmdbId, title: h.title, posterPath: h.posterPath, year: h.year, _progress: h.durationMs ? h.posMs / h.durationMs : 0, _last: h.last }));
            } else {
                st.pager.first(r);
                st.items = st.pager.items;
                app.rowCache.set(row.rowId, r);
            }
            st.status = st.items.length ? 'ok' : 'empty';
            st.offline = false;
            if (!m.hero && row.source === 'tmdb') pickHero(st.items);
            U.refreshSoon(app, scr);
        }, e => {
            if (stale()) return;
            const cached = !isContinue && app.rowCache.get(row.rowId);
            if (cached) { if (!st.pager.items.length) st.pager.first(cached); st.items = st.pager.items; st.status = 'ok'; st.offline = true; }
            else { st.pager.clear(); st.status = 'error'; st.error = e; }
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
            m.rows.forEach(stateOf);
            U.refreshSoon(app, scr);
            return Promise.all(m.rows.map(loadRow));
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
        m.rows.filter(r => ids.indexOf(r.rowId) >= 0).forEach(loadRow);
        const missing = ids.filter(id => !m.rows.some(r => r.rowId === id));
        if (!missing.length) return;
        const g = gen;
        app.call('catalog.home', {}).then(r => {
            if (g !== gen || m.status !== 'ok') return;
            const add = r.rows.filter(x => missing.indexOf(x.rowId) >= 0 && !m.rows.some(y => y.rowId === x.rowId));
            add.forEach(row => {
                m.rows.splice(Math.min(Math.max(0, r.rows.indexOf(row)), m.rows.length), 0, row);
                loadRow(row);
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
    app.on('settings', (v, keys) => { if (keys && keys.some(k => /^(tmdb\.|ui\.language)/.test(k))) {
        // another DNS for TMDB brings the same answers: only ask again
        if (!keys.every(k => k === 'tmdb.dns')) { m.hero = null; app.rowCache.clear(); }
        load();
    } });
    /** No TMDB row has loaded and one failed for a reason another DNS may fix (ADR-0031): offer the switch. */
    function dnsOffer() {
        const rows = m.rows.filter(r => r.source === 'tmdb').map(r => m.rowState[r.rowId] || {});
        if (rows.some(st => st.status === 'ok')) return false;
        const cause = app.net && app.net.tmdb === 'offline' ? app.net.cause : undefined;
        return rows.some(st => st.status === 'error' && st.error && SM.dnsMayHelp(app, st.error.code, cause));
    }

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
            // no title to show: loading, or why not (no TMDB key, no answer), never an empty box
            const rows = m.rows.filter(r => r.source === 'tmdb').map(r => m.rowState[r.rowId] || { status: 'loading' });
            const loading = m.status !== 'ok' || rows.some(x => x.status === 'loading'), bad = rows.filter(x => x.status === 'error')[0];
            if (!loading && !bad && rows.length) return null;            // titles without a backdrop: the rows have them
            const err = bad ? bad.error : { code: 'not_configured', detail: 'tmdb' }, info = loading ? null : kit.errorInfo(app, err);
            const why = info ? info.text : '';
            const box = ui.Row({ key: 'hero:none', fill: true, align: 'center', justify: 'spaceBetween', gap: t.space(3), padding: [t.space(2), t.space(3)] });
            const text = ui.Column({ key: 'hero:none:text', gap: t.space(1), grow: 1 }).add(ui.Text({ key: 'hero:none:title', text: app.t(loading ? 'home.catalogLoading' : 'home.catalogDown'), style: t.type.section, color: loading ? t.colors.textDim : t.colors.text }));
            if (why) text.add(ui.Text({ key: 'hero:none:why', text: why, style: t.type.body, color: t.colors.warning, maxLines: 2, width: w - 360 }));
            box.add(text);
            if (!loading) {
                const acts = ui.Row({ key: 'hero:acts', gap: t.space(2), align: 'center' });
                acts.add(ui.Button({ key: 'hero:retry', label: app.t('common.retry'), variant: 'secondary', autofocus: true, onPress: () => load() }, t));
                // the error rule: an UNKNOWN error also offers «Сообщить разработчику»; when it cannot be offered
                // (moving, Core down) a dim line says why, never a silent gap
                if (info && !info.known) acts.add(kit.reportControl(ctx, 'hero:report', () => kit.errorReport(app, 'home', 'catalog.row', err), null, { width: 500 }));
                box.add(acts);
            }
            return st.add(box);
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

    // rows: poster 28 % of the layer (179 px at 638), one caption line (title; year and rating are on
    // Details) so the hero, a full row and half of the next one are visible (test: home balance)
    function rowSize(ctx) { return kit.posterSize(ctx, Math.max(150, Math.min(220, Math.round(ctx.view.safe.h * 0.28)))); }
    function rowCard(ctx, key, c, i, size) { return kit.posterCard(ctx, key + ':' + i, c, size, () => openCard(c), { progress: c._progress, meta: '' }); }

    /**
     * After every frame: a row on screen (or half a screen away) whose end is less than 1.5 row widths away gets
     * its next page. Only when every first page is there, one page at a time.
     */
    scr.onDrawn = () => {
        const s = app.host.scene, page = s.find('home:page');
        if (!page || m.status !== 'ok') return;
        const waiting = m.rows.some(r => (m.rowState[r.rowId] || {}).status === 'loading'), v = page.frame;
        m.rows.forEach(row => {
            const st = m.rowState[row.rowId], sv = s.find(rowKey(row) + ':scroll');
            if (!sv || !st || st.status !== 'ok' || !s.find(rowKey(row) + ':0')) return;      // (cards not built yet)
            const f = sv.frame, near = v.h / 2;
            if (f.y + f.h <= v.y - near || f.y >= v.y + v.h + near) return;
            if (!waiting && !st.offline && sv.state.max - sv.state.scroll < 1.5 * sv.state.viewport) st.pager.auto(sv.state.scroll);
            if (f.y + f.h > v.y && f.y < v.y + v.h) P.prefetchNear(app, sv.children, f, 2 * rowSize(app.host.screenCtx()).w);
        });
    };

    scr.build = function (ctx) {
        const t = ctx.theme;
        if (app.core.state !== 'up' && !m.rows.length) {
            const down = app.core.state === 'down';
            return kit.frame(ctx, 'home', kit.messageBox(ctx, 'home:msg', app.t(down ? 'core.down' : 'core.connecting'), down ? app.t('core.downHint') : '',
                down ? [{ key: 'home:retry', label: app.t('common.retry'), onPress: () => app.core.retry() }] : []));
        }
        if (m.status === 'error' && !m.rows.length) {
            return kit.frame(ctx, 'home', kit.errorBox(ctx, 'home:msg', app.t('home.noRows'), m.error, [{ key: 'home:retry', label: app.t('common.retry'), onPress: () => load() }], null, { op: 'catalog.home' }));
        }
        const pg = kit.page(ctx, 'home:page', { gap: t.space(2), padding: [t.space(2), t.space(4), t.space(4), t.space(4)] });
        if (dnsOffer()) {
            pg.add(ui.Row({ key: 'home:dns', gap: t.space(3), align: 'center' }).add(
                ui.Text({ key: 'home:dns:text', text: app.t('dns.offer'), style: t.type.body, color: t.colors.text }),
                ui.Button({ key: 'home:dns:try', label: app.t('dns.try'), variant: 'primary', onPress: () => SM.tryOtherDns(app) }, t)));
        }
        pg.add(hero(ctx));
        const size = rowSize(ctx);
        const rows = m.rows.length ? m.rows : [];
        if (m.status === 'loading' && !rows.length) pg.add(kit.cardRow(ctx, 'row:loading', app.t('common.loading'), { status: 'loading' }, null, { size: size, lines: 1 }));
        rows.forEach(row => {
            const st = m.rowState[row.rowId] || { status: 'loading' };
            if (row.source === 'library' && st.status === 'empty') return;      // no empty library rows on Home
            const key = rowKey(row);
            const more = st.status === 'ok' && st.pager && st.pager.hasMore
                ? ui.Button({ key: key + ':more', label: app.t('common.more'), variant: 'secondary', alignSelf: 'center', onPress: () => st.pager.more() }, t) : null;
            pg.add(kit.cardRow(ctx, key, row.rowId === 'continue' ? app.t('home.continue') : row.title, st, (c, i) =>
                rowCard(ctx, key, c, i, size), { size: size, lines: 1, onRetry: () => loadRow(row), more: more }));
        });
        return kit.frame(ctx, 'home', pg);
    };
    return scr;
}

module.exports = { homeScreen: homeScreen };
