// SPDX-License-Identifier: MIT
'use strict';
// Library (docs/CORE_API.md §8): tabs Продолжить (library.continue.list, with progress), Закладки
// (library.bookmark.list) and История (library.history.list, with «Убрать из истории»). Everything is
// stored by Core; the tabs reload on library.changed.
const ui = require('../../packages/ui');
const kit = require('./screen_kit');
const U = require('./screen_util');

const TABS = ['continue', 'bookmarks', 'history'];

function libraryScreen(app) {
    const m = { tab: 'continue', slots: { continue: { status: 'idle' }, bookmarks: { status: 'idle' }, history: { status: 'idle' } } };
    const scr = { id: 'library', section: 'library', initialFocus: 'lib:tab:continue', model: m };
    const calls = { continue: ['library.continue.list', { limit: 50 }], bookmarks: ['library.bookmark.list', { limit: 100, offset: 0 }], history: ['library.history.list', { limit: 100, offset: 0 }] };
    function load(tab) { const c = calls[tab]; return U.load(app, scr, m.slots[tab], c[0], c[1], { keep: true }); }
    scr.load = load;
    scr.onShow = () => { if (m.slots[m.tab].status === 'idle') load(m.tab); };
    U.listen(app, scr, 'library', () => TABS.forEach(tab => { if (m.slots[tab].status !== 'idle') load(tab); }));
    U.listen(app, scr, 'core', s => { if (s === 'up') load(m.tab); });

    function open(entry) { app.open('details', { tmdbType: entry.item.tmdbType, tmdbId: entry.item.tmdbId, card: { title: entry.title } }); }
    function remove(entry) {
        app.call('library.history.remove', { item: { tmdbType: entry.item.tmdbType, tmdbId: entry.item.tmdbId } }).then(() => load('history'), e => kit.toastError(app, e, 'library.history.remove'));
    }

    scr.build = function (ctx) {
        const t = ctx.theme, pg = kit.page(ctx, 'lib:page', { gap: t.space(2) });
        pg.add(kit.heading(ctx, 'lib:title', app.t('library.title')));
        const tabs = ui.Row({ key: 'lib:tabs', gap: t.space(1.5), focusScope: 'lib:tabs' });
        TABS.forEach(tab => tabs.add(ui.Button({ key: 'lib:tab:' + tab, label: app.t('library.' + tab), variant: m.tab === tab ? 'primary' : 'secondary', onPress: () => {
            if (m.tab === tab) return;
            m.tab = tab; if (m.slots[tab].status === 'idle') load(tab); app.host.refresh(scr);
        } }, t)));
        pg.add(tabs);
        const slot = m.slots[m.tab];
        if (slot.status === 'idle' || (slot.status === 'loading' && !slot.data)) pg.add(kit.cardRow(ctx, 'lib:loading', app.t('common.loading'), { status: 'loading' }, null, {}));
        else if (slot.status === 'error') pg.add(kit.errorBox(ctx, 'lib:msg', app.t('home.rowError'), slot.error, [{ key: 'lib:retry', label: app.t('common.retry'), onPress: () => load(m.tab) }], null, { op: 'library.' + m.tab }));
        else {
            const items = slot.data.items || [];
            if (!items.length) pg.add(kit.para(ctx, 'lib:empty', app.t('library.empty.' + m.tab)));
            else if (m.tab === 'history') {
                const list = ui.Column({ key: 'lib:hist', gap: t.space(1), align: 'stretch' });
                items.forEach((h, i) => {
                    const r = ui.Row({ key: 'lib:h' + i, gap: t.space(2), align: 'center', focusScope: 'lib:h' + i });
                    const label = h.title + (h.last && h.last.episode !== undefined ? ' · S' + h.last.season + 'E' + h.last.episode : '') + (h.year ? ' (' + h.year + ')' : '');
                    const right = h.watched ? app.t('details.watched') : h.durationMs ? app.fmt.time(h.posMs) + ' / ' + app.fmt.time(h.durationMs) : '';
                    const main = kit.choiceRow(ctx, 'lib:h' + i + ':open', label, right, () => open(h));
                    main.props.grow = 1;
                    r.add(main, ui.Button({ key: 'lib:h' + i + ':rm', label: app.t('library.removeHistory'), variant: 'secondary', onPress: () => remove(h) }, t));
                    list.add(r);
                });
                pg.add(list);
            } else {
                const size = kit.posterSize(ctx, Math.max(180, Math.min(240, Math.round(ctx.view.safe.h * 0.34))));
                const innerW = kit.mainWidth(ctx) - 2 * t.space(4), gap = t.space(3);
                const grid = ui.Grid({ key: 'lib:grid', columns: Math.max(2, Math.floor((innerW + gap) / (size.w + gap))), cellWidth: size.w, cellHeight: kit.cardHeight(ctx, size), gap: gap, rowGap: t.space(3), focusScope: 'lib:grid' });
                items.forEach((e, i) => {
                    const card = { tmdbType: e.item.tmdbType, tmdbId: e.item.tmdbId, title: e.title, posterPath: e.posterPath, year: e.year };
                    const prog = m.tab === 'continue' && e.durationMs ? e.posMs / e.durationMs : 0;
                    const meta = m.tab === 'continue' && e.last && e.last.episode !== undefined ? 'S' + e.last.season + 'E' + e.last.episode + ' · ' + app.fmt.time(e.posMs) : undefined;
                    grid.add(kit.posterCard(ctx, 'lib:c' + i, card, size, () => open(e), { progress: prog, meta: meta }));
                });
                pg.add(grid);
            }
        }
        return kit.frame(ctx, 'library', pg);
    };
    return scr;
}

module.exports = { libraryScreen: libraryScreen };
