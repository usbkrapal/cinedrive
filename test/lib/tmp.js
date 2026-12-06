// SPDX-License-Identifier: MIT
'use strict';
// Temporary folders and files for tests (Node 8: no fs.rmSync, no recursive mkdir/rmdir).
// Adapted from mgu-lampa test/lib/runtime_tmp.js (MIT, ours).
const fs = require('fs'), os = require('os'), path = require('path');

/** @param {string} prefix @returns {string} a new empty directory under the OS temp dir */
function mkdtemp(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function mkdirp(dir) {
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    fs.mkdirSync(dir);
}
function rmrf(target) {
    let st;
    try { st = fs.lstatSync(target); } catch (e) { return; }
    if (st.isDirectory()) {
        for (const name of fs.readdirSync(target)) rmrf(path.join(target, name));
        fs.rmdirSync(target);
    } else fs.unlinkSync(target);
}
/** Writes {relativePath: content} under root, creating folders. */
function writeTree(root, files) {
    Object.keys(files).forEach(rel => {
        const file = path.join(root, rel);
        mkdirp(path.dirname(file));
        fs.writeFileSync(file, files[rel]);
    });
}
module.exports = { mkdtemp: mkdtemp, mkdirp: mkdirp, rmrf: rmrf, writeTree: writeTree };
