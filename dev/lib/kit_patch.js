// SPDX-License-Identifier: MIT
'use strict';
// Exact-text patches for the staged development kit (.dev/kit). Never used for the shipped app.
// A patch replaces one exact occurrence of `original` with `patched` in `file` (relative to the
// staged kit dir). It is idempotent (already patched: no change) and refuses to touch a file
// that matches neither form, so a kit bump fails loudly instead of half-patching.
// Adapted from mgu-lampa dev/emu.js applyPatch (MIT, ours).
const fs = require('fs'), path = require('path');

function count(text, needle) {
    let n = 0, at = 0;
    for (;;) {
        at = text.indexOf(needle, at);
        if (at < 0) return n;
        n++;
        at += needle.length;
    }
}

/**
 * @param {string} kitDir staged kit directory (.dev/kit)
 * @param {{file: string, original: string, patched: string, what: string}} p
 * @returns {boolean} true when the file was changed
 */
function applyPatch(kitDir, p) {
    const file = path.join(kitDir, p.file), text = fs.readFileSync(file, 'utf8');
    const o = count(text, p.original), d = count(text, p.patched);
    if (o === 0 && d === 1) return false;
    if (o !== 1 || d !== 0) throw new Error('unexpected ' + p.file + ' for patch "' + p.what + '"; refusing to patch');
    fs.writeFileSync(file, text.replace(p.original, function () { return p.patched; }));
    return true;
}

module.exports = { applyPatch: applyPatch, count: count };
