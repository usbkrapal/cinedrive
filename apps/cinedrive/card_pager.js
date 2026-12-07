// SPDX-License-Identifier: MIT
'use strict';
// Up to 50 cards in a Home row or a section's grid without a press (TMDB pages hold 20). One pager per list:
//
//   const p = createPager({app, fetch: page -> Promise<Page>, maxPages, changed(first, byUser)});
//   p.first(page)   page 1 arrived (a list that already starts with the same titles keeps its later pages)
//   p.items         the cards shown (no title twice); p.hasMore: there are more, «Ещё» stays after the last card
//   p.auto(pos)     called after a frame in which the list is on screen, pos = scroll offset: loads the next page
//   p.more()        «Ещё»: the next page, after 50 cards 20 more each time
// changed(first, byUser): cards were added from index `first` on; the screen appends them in place.
// - In the background at most one page is on its way in the whole app (app.pageLoading), after the
//   first pages (the screen asks only then). The first screen is as fast as before.
// - A background page that fails changes nothing on screen. It is asked again once the user has scrolled the
//   list (3 s later at the earliest) or the connection state has changed.
const AUTO_CARDS = 50, STEP = 20, RETRY_MS = 3000;

const idOf = c => c.tmdbType + ':' + c.tmdbId;

function createPager(o) {
    const app = o.app;
    let all = [], seen = {}, page = 0, pages = 1, cap = AUTO_CARDS, gen = 0, busy = false, failed = null;
    const p = { items: [] };
    const canLoad = () => page > 0 && page < Math.min(pages, o.maxPages);
    const now = () => app.host.now();

    function take(r) {
        r.items.forEach(c => { const id = idOf(c); if (!seen[id]) { seen[id] = true; all.push(c); } });
        page = r.page; pages = r.totalPages;
    }
    function show() {
        const from = p.items.length;
        p.items = all.slice(0, cap);
        p.hasMore = all.length > p.items.length || canLoad();
        return from;
    }
    function load(byUser, pos) {
        const g = gen;
        busy = true;
        if (!byUser) app.pageLoading = p;
        return o.fetch(page + 1).then(r => {
            if (g !== gen) return;
            busy = false; failed = null;
            take(r);
            o.changed(show(), byUser);
        }, e => {
            if (g !== gen) return;
            busy = false;
            failed = { pos: pos, at: now(), since: app.net.since };
            if (byUser) { cap = Math.max(AUTO_CARDS, cap - STEP); if (o.failed) o.failed(e); }
        }).then(() => {
            if (app.pageLoading === p) app.pageLoading = null;
            app.timers.setTimeout(() => app.host._tell('onDrawn'), 0);      // the next list may load now
        });
    }
    p.first = r => {
        const same = all.length > r.items.length && r.items.every((c, i) => all[i] && idOf(c) === idOf(all[i]) && c.title === all[i].title);
        if (same) { pages = r.totalPages; show(); return; }
        gen++;
        all = []; seen = {}; cap = AUTO_CARDS; busy = false; failed = null;
        take(r);
        show();
    };
    p.clear = () => { gen++; all = []; seen = {}; page = 0; pages = 1; cap = AUTO_CARDS; busy = false; failed = null; p.items = []; p.hasMore = false; };
    p.auto = pos => {
        if (busy || app.pageLoading || p.items.length >= AUTO_CARDS || !canLoad()) return;
        if (failed && failed.since === app.net.since && (failed.pos === pos || now() - failed.at < RETRY_MS)) return;
        load(false, pos);
    };
    p.more = () => {
        if (busy) return Promise.resolve();
        if (p.items.length >= cap) cap += STEP;
        if (all.length >= cap || !canLoad()) { o.changed(show(), true); return Promise.resolve(); }
        return load(true, -1);
    };
    Object.defineProperty(p, 'busy', { get: () => busy });
    Object.defineProperty(p, 'page', { get: () => page });
    Object.defineProperty(p, 'totalPages', { get: () => pages });
    p.clear();
    return p;
}

/**
 * Puts new card nodes into a list on screen, before `more` («Ещё», null: none), without rebuilding the screen: the
 * offset, the focus and a finger on the list stay. Focus on «Ещё» goes to the first new card, which is where
 * «Ещё» was. keepMore false: «Ещё» goes away.
 */
function appendCards(app, list, nodes, more, keepMore) {
    const focus = app.host.focus, onMore = !!more && focus.currentKey === more.key;
    list.insert(nodes, more && more.parent === list ? more : null);
    if (more && !keepMore) more.parent.remove(more);
    if (onMore && nodes.length) { const s = focus.snapshot(); s.key = nodes[0].key; focus.restore(s); }
    app.host.invalidate();
}

/**
 * Posters just outside the view are fetched ahead (not uploaded to the renderer), a few at a time and only when
 * nothing that is on screen still waits.
 * @param {Object[]} cards card nodes of one list @param {{x,y,w,h}} view what is visible of it @param {number} margin px
 */
function prefetchNear(app, cards, view, margin) {
    for (let i = 0; i < cards.length && app.pics.inflight < 4; i++) {
        const f = cards[i].frame, out = f.x + f.w <= view.x || f.x >= view.x + view.w || f.y + f.h <= view.y || f.y >= view.y + view.h;
        if (!out || f.x + f.w <= view.x - margin || f.x >= view.x + view.w + margin || f.y + f.h <= view.y - margin || f.y >= view.y + view.h + margin) continue;
        const img = app.host.scene.find(cards[i].key + ':img'), key = img && img.props.picture;
        if (key && !app.images.idFor(key)) app.pics.prefetch(key);
    }
}

module.exports = { createPager: createPager, appendCards: appendCards, prefetchNear: prefetchNear, AUTO_CARDS: AUTO_CARDS, RETRY_MS: RETRY_MS };
