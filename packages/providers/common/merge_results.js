// SPDX-License-Identifier: MIT
'use strict';
// Merge (dedupe) and sort of SourceResults (API_COMPATIBILITY §5.4).
// Key: btih:<hex> → url:<torrent URL without secrets> → t:<title|size|tracker> (= sourceId).
// On collision prefer: 1. has magnet/infohash, 2. lower provider rank, 3. newer checkedAt.
// The kept result lists every provider that returned it in `alsoFrom`.

/** @typedef {import('./source_result').SourceResult} SourceResult */

function shallowCopy(r) { return Object.assign({}, r); }

function hasMagnet(r) { return !!(r.uri && (r.uri.infohash || r.uri.magnet)); }

/** @returns {number} < 0 when a is preferred over b */
function preference(a, b) {
    const ma = hasMagnet(a) ? 0 : 1, mb = hasMagnet(b) ? 0 : 1;
    if (ma !== mb) return ma - mb;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return (b.checkedAt || 0) - (a.checkedAt || 0);
}

/**
 * @param {SourceResult[]} list results from any number of providers, in any order
 * @returns {SourceResult[]} one result per key, first-seen order of keys. The returned objects are
 *   shallow copies: the input results (which may already have been shown via onPartial) are not changed.
 */
function mergeResults(list) {
    const byKey = {}, order = [];
    (list || []).forEach(r => {
        if (!r || !r.sourceId) return;
        const prev = byKey[r.sourceId];
        if (!prev) {
            const own = shallowCopy(r);
            own.alsoFrom = [r.providerId];
            byKey[r.sourceId] = own;
            order.push(r.sourceId);
            return;
        }
        const from = prev.alsoFrom.indexOf(r.providerId) < 0 ? prev.alsoFrom.concat([r.providerId]) : prev.alsoFrom;
        // `prev` is already our copy; copy `r` before changing it if it wins
        const winner = preference(r, prev) < 0 ? shallowCopy(r) : prev;
        // keep the best swarm numbers we saw (different trackers report different counts)
        const loser = winner === prev ? r : prev;
        if (winner.seeders === null || (loser.seeders !== null && loser.seeders > winner.seeders)) winner.seeders = loser.seeders;
        if (winner.leechers === null || (loser.leechers !== null && loser.leechers > winner.leechers)) winner.leechers = loser.leechers;
        winner.alsoFrom = from;
        byKey[r.sourceId] = winner;
    });
    return order.map(k => byKey[k]);
}

const SORTS = {
    // default (Lampa global search sorts on seeders); ties: provider rank, then size
    seeders: (a, b) => nz(b.seeders) - nz(a.seeders) || a.rank - b.rank || nz(b.size) - nz(a.size),
    size: (a, b) => nz(b.size) - nz(a.size) || nz(b.seeders) - nz(a.seeders),
    date: (a, b) => dateOf(b) - dateOf(a) || nz(b.seeders) - nz(a.seeders),
    priority: (a, b) => a.rank - b.rank || nz(b.seeders) - nz(a.seeders)
};

function nz(v) { return typeof v === 'number' ? v : -1; }
function dateOf(r) { const t = r.publishDate ? Date.parse(r.publishDate) : NaN; return isFinite(t) ? t : 0; }

/**
 * Stable sort (Node 8's Array.prototype.sort is not stable for > 10 elements).
 * @param {SourceResult[]} list @param {'seeders'|'size'|'date'|'priority'} [by] @returns {SourceResult[]} new array
 */
function sortResults(list, by) {
    const cmp = SORTS[by || 'seeders'] || SORTS.seeders;
    return list.map((r, i) => ({ r: r, i: i })).sort((x, y) => cmp(x.r, y.r) || x.i - y.i).map(x => x.r);
}

module.exports = { mergeResults: mergeResults, sortResults: sortResults, preference: preference };
