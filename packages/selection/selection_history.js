// SPDX-License-Identifier: MIT
'use strict';
// History of successful playback for the Source Selection Engine (docs/SELECTION.md §4).
// A source "played" when the user watched at least PLAYED_MS of it (Core sees that through
// library.progress.save after playback.prepare). We remember the tracker and the release group
// (the "-GROUP" suffix of the release title), never links, hashes or titles of what was watched
// beyond that short label. Later results from the same tracker/group get a small score bonus.
//
//   const h = createSelectionHistory({ dir, clock, log, compactGate? });  h.open();
//   h.record(result, {durable?});  h.bonus(result) -> 0..90;  h.maintain();  h.close()
// record(r, {durable: false}) while a film plays: no fsync on Core's loop (ADR-0034); maintain() fsyncs it
// once no film plays.

const { Collection } = require('../storage/collection');

const PLAYED_MS = 120000;
const LABEL = /^[A-Za-z0-9 ._&+'-]{1,48}$/;

function groupOf(title) {
    const m = /-([A-Za-z0-9]{2,32})(?:\.[A-Za-z0-9]{2,4})?$/.exec(String(title || '').trim());
    return m ? m[1].toLowerCase() : null;
}
function trackerOf(r) {
    const t = String(r && r.tracker || '').trim().toLowerCase().slice(0, 48);
    return LABEL.test(t) ? t : null;
}
function keysOf(r) {
    const out = [];
    const t = trackerOf(r), g = groupOf(r && r.title);
    if (t) out.push('trk:' + t);
    if (g) out.push('grp:' + g);
    return out;
}

function createSelectionHistory(opts) {
    const coll = new Collection({
        dir: opts.dir, name: 'playok', schema: 1, budget: 500, clock: opts.clock, log: opts.log ? opts.log.child('store') : null,
        compactGate: typeof opts.compactGate === 'function' ? opts.compactGate : null,
        validate: v => !!v && Number.isInteger(v.n) && v.n >= 0
    });
    return {
        open: () => coll.open(),
        close: () => coll.close(),
        record: (r, o) => {
            if (coll.readOnly) return false;
            const w = { durable: !(o && o.durable === false) };
            keysOf(r).forEach(k => {
                const prev = coll.get(k);
                coll.put(k, { n: Math.min(1000, (prev ? prev.n : 0) + 1) }, w);
            });
            return true;
        },
        bonus: r => {
            let b = 0;
            keysOf(r).forEach(k => {
                const e = coll.get(k);
                if (!e) return;
                b += Math.min(3, e.n) * (k.indexOf('grp:') === 0 ? 20 : 10);
            });
            return b;
        },
        maintain: () => coll.maintain(),
        size: () => coll.size
    };
}

module.exports = { createSelectionHistory: createSelectionHistory, groupOf: groupOf, PLAYED_MS: PLAYED_MS };
