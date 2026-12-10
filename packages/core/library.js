// SPDX-License-Identifier: MIT
'use strict';
// Library: bookmarks, progress (timecodes) and history in Core's state dir (ADR-0005 collections,
// docs/CORE_API.md §8). Keys (ADR-0005): "movie:603", "tv:1399" (title), "tv:1399:s1e2" (episode).
// Only ids, type, title, poster path and year are stored (TMDB cache rule, FEATURE_PARITY §2).
//
//   const lib = createLibrary({ dir, clock, log, onChange(what, key), compactGate? });  lib.open();
//   lib.bookmarkAdd({item, title, posterPath?, year?}) ... lib.close()
// progressSave({..., durable}): durable false (the UI's periodic save while a film plays) writes timecode
// and history without fsync on Core's loop; pause, stop, end and leaving the player save durable (ADR-0034).
// compactGate () -> bool: false while a film plays or is relayed defers compactions (storage/collection.js).
// Watched = durationMs > 0 && posMs >= 0.9 * durationMs. Continue = history entry with posMs ≥ 30 s,
// not watched. Budgets: bookmarks 5000, timecodes 5000, history 2000 (LRU).

const { Collection } = require('../storage/collection');
const { ipcError } = require('../ipc/ipc_server');
const logSilent = require('../log/log').silent;

const CONTINUE_MIN_MS = 30000;
const MEDIA = ['movie', 'tv'];
const isInt = n => Number.isInteger(n);

function itemKey(item) {
    let k = item.tmdbType + ':' + item.tmdbId;
    if (item.season !== undefined || item.episode !== undefined) k += ':s' + (item.season || 0) + 'e' + (item.episode || 0);
    return k;
}
function titleKey(item) { return item.tmdbType + ':' + item.tmdbId; }
function isWatched(pos, dur) { return dur > 0 && pos >= 0.9 * dur; }
function plainItem(it) {
    const o = { tmdbType: it.tmdbType, tmdbId: it.tmdbId };
    if (isInt(it.season)) o.season = it.season;
    if (isInt(it.episode)) o.episode = it.episode;
    return o;
}
function validItem(it, titleOnly) {
    return !!it && MEDIA.indexOf(it.tmdbType) >= 0 && isInt(it.tmdbId) && it.tmdbId > 0 &&
        (titleOnly ? it.season === undefined && it.episode === undefined : (it.season === undefined || isInt(it.season)) && (it.episode === undefined || isInt(it.episode)));
}
const optStr = v => v === undefined || typeof v === 'string';
const optInt = v => v === undefined || isInt(v);

/** Record validators (also applied to data read from disk). */
const validators = {
    bookmark: v => !!v && MEDIA.indexOf(v.tmdbType) >= 0 && isInt(v.tmdbId) && typeof v.title === 'string' && v.title.length <= 512 &&
        optStr(v.posterPath) && optInt(v.year),
    timecode: v => !!v && isInt(v.posMs) && v.posMs >= 0 && isInt(v.durationMs) && v.durationMs >= 0,
    history: v => !!v && validItem(v.item, true) && validItem(v.last, false) && v.last.tmdbType === v.item.tmdbType && v.last.tmdbId === v.item.tmdbId &&
        typeof v.title === 'string' && v.title.length <= 512 && optStr(v.posterPath) && optInt(v.year)
};

function createLibrary(opts) {
    const clock = opts.clock || Date.now;
    const log = opts.log || logSilent;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
    const compactGate = typeof opts.compactGate === 'function' ? opts.compactGate : null;
    const mk = (name, budget, validate) => new Collection({ dir: opts.dir, name: name, schema: 1, budget: budget, validate: validate, clock: clock, log: log.child('store'), compactGate: compactGate });
    const bookmarks = mk('bookmarks', 5000, validators.bookmark);
    const timecodes = mk('timecodes', 5000, validators.timecode);
    const history = mk('history', 2000, validators.history);
    const all = { bookmarks: bookmarks, timecodes: timecodes, history: history };

    const writable = coll => { if (coll.readOnly) throw ipcError('read_only', coll.name + ' opened read-only (' + coll.readOnlyReason + ')'); };
    const changed = (what, key) => { try { onChange(what, key); } catch (e) { /* listener errors never break a write */ } };

    function open() {
        Object.keys(all).forEach(name => {
            const i = all[name].open();
            log.info('collection open', { collection: name, count: i.count, readOnly: i.readOnly, migratedFrom: i.migratedFrom, recovered: i.recovered });
        });
    }
    function close() { Object.keys(all).forEach(n => all[n].close()); }

    function progressOf(item) {
        const e = timecodes.getEntry(itemKey(item));
        if (!e) return undefined;
        return { posMs: e.v.posMs, durationMs: e.v.durationMs, watched: isWatched(e.v.posMs, e.v.durationMs), updatedAt: e.t };
    }

    function historyView(r) {
        const h = r.v;
        const p = timecodes.get(itemKey(h.last)) || { posMs: 0, durationMs: 0 };
        const out = { key: r.k, item: plainItem(h.item), last: plainItem(h.last), title: h.title, posMs: p.posMs, durationMs: p.durationMs,
            watched: isWatched(p.posMs, p.durationMs), watchedAt: r.t };
        if (h.posterPath) out.posterPath = h.posterPath;
        if (h.year) out.year = h.year;
        return out;
    }
    function continueEntries(limit) {
        const out = [];
        const list = history.list();
        for (let i = 0; i < list.length && out.length < limit; i++) {
            const v = historyView(list[i]);
            if (!v.watched && v.posMs >= CONTINUE_MIN_MS) out.push(v);
        }
        return out;
    }

    const api = {
        open: open, close: close, collections: all, progressOf: progressOf, itemKey: itemKey, titleKey: titleKey,
        isBookmarked: item => bookmarks.has(titleKey(item)),
        /** last episode played of a show (for details.lastEpisode) */
        lastEpisode: tvId => {
            const h = history.get('tv:' + tvId);
            if (!h || h.last.season === undefined) return undefined;
            const p = timecodes.get(itemKey(h.last)) || { posMs: 0, durationMs: 0 };
            return { season: h.last.season, episode: h.last.episode || 0, posMs: p.posMs, durationMs: p.durationMs, watched: isWatched(p.posMs, p.durationMs) };
        },
        bookmarkAdd: a => {
            writable(bookmarks);
            const key = titleKey(a.item);
            const v = { tmdbType: a.item.tmdbType, tmdbId: a.item.tmdbId, title: a.title };
            if (a.posterPath !== undefined) v.posterPath = a.posterPath;
            if (a.year !== undefined) v.year = a.year;
            const r = bookmarks.put(key, v);
            changed('bookmarks', key);
            return { key: key, count: bookmarks.size, evicted: r.evicted.length };
        },
        bookmarkRemove: a => {
            writable(bookmarks);
            const key = titleKey(a.item);
            const removed = bookmarks.del(key);
            if (removed) changed('bookmarks', key);
            return { removed: removed };
        },
        bookmarkList: a => ({
            total: bookmarks.size,
            items: bookmarks.list({ limit: a.limit, offset: a.offset }).map(r => {
                const o = { key: r.k, item: { tmdbType: r.v.tmdbType, tmdbId: r.v.tmdbId }, title: r.v.title, addedAt: r.t };
                if (r.v.posterPath) o.posterPath = r.v.posterPath;
                if (r.v.year) o.year = r.v.year;
                return o;
            })
        }),
        progressSave: a => {
            writable(timecodes);
            writable(history);
            const key = itemKey(a.item), tk = titleKey(a.item);
            const w = { durable: a.durable !== false };
            timecodes.put(key, { posMs: a.posMs, durationMs: a.durationMs }, w);
            const prev = history.get(tk) || {};
            const bm = bookmarks.get(tk) || {};
            // an episode opened for a few seconds does not take the place of the one being watched
            const kept = a.posMs < CONTINUE_MIN_MS && prev.last && itemKey(prev.last) !== key && (timecodes.get(itemKey(prev.last)) || { posMs: 0 }).posMs >= CONTINUE_MIN_MS;
            const h = { item: { tmdbType: a.item.tmdbType, tmdbId: a.item.tmdbId }, last: kept ? prev.last : plainItem(a.item), title: a.title || prev.title || bm.title || tk };
            const poster = a.posterPath || prev.posterPath || bm.posterPath, year = a.year || prev.year || bm.year;
            if (poster) h.posterPath = poster;
            if (year) h.year = year;
            history.put(tk, h, w);
            changed('history', tk);
            return { key: key, watched: isWatched(a.posMs, a.durationMs) };
        },
        progressGet: a => {
            const key = itemKey(a.item);
            const e = timecodes.getEntry(key);
            if (!e) return { key: key, found: false };
            return { key: key, found: true, posMs: e.v.posMs, durationMs: e.v.durationMs, watched: isWatched(e.v.posMs, e.v.durationMs), updatedAt: e.t };
        },
        historyList: a => ({ total: history.size, items: history.list({ limit: a.limit, offset: a.offset }).map(historyView) }),
        historyRemove: a => {
            writable(history);
            const key = titleKey(a.item);
            const removed = history.del(key);
            if (removed) changed('history', key);
            return { removed: removed };
        },
        continueList: a => ({ items: continueEntries(a.limit) }),
        /** cards for the library rows of catalog.row (no TMDB needed) */
        rowCards: rowId => {
            const card = (item, title, posterPath, year) => {
                const c = { tmdbType: item.tmdbType, tmdbId: item.tmdbId, title: title };
                if (posterPath) c.posterPath = posterPath;
                if (year) c.year = year;
                return c;
            };
            if (rowId === 'bookmarks') return bookmarks.list().map(r => card(r.v, r.v.title, r.v.posterPath, r.v.year));
            if (rowId === 'history') return history.list().map(r => card(r.v.item, r.v.title, r.v.posterPath, r.v.year));
            return continueEntries(50).map(h => card(h.item, h.title, h.posterPath, h.year));
        },
        hasContinue: () => continueEntries(1).length > 0,
        counts: () => ({ bookmarks: bookmarks.size, history: history.size, progress: timecodes.size }),
        /** fsync what periodic saves left in the page cache (also done by close()) */
        sync: () => { Object.keys(all).forEach(n => all[n].sync()); },
        /** no film plays: fsync lazy lines, run deferred compactions -> number of compactions */
        maintain: () => Object.keys(all).reduce((n, k) => n + (all[k].maintain().compacted ? 1 : 0), 0),
        storeStats: () => ({ lazyWrites: timecodes.stats.lazyWrites + history.stats.lazyWrites, deferredCompactions: timecodes.stats.deferredCompactions + history.stats.deferredCompactions + bookmarks.stats.deferredCompactions }),
        readOnly: () => bookmarks.readOnly || timecodes.readOnly || history.readOnly
    };
    return api;
}

module.exports = { createLibrary: createLibrary, itemKey: itemKey, titleKey: titleKey, isWatched: isWatched, validators: validators, CONTINUE_MIN_MS: CONTINUE_MIN_MS };
