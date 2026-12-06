// SPDX-License-Identifier: MIT
'use strict';
// LRU disk cache of decoded pictures: <dir>/<key>.rgba, raw premultiplied RGBA rows (no header),
// mode 0640 (the UI's group reads them; ARCHITECTURE §6.4). On the car the dir is
// /run/cinedrive/img (tmpfs, group A, prepared by the supervisor); Core never chowns.
//
//   const st = createImageStore({ dir, maxBytes, log });  st.open();
//   st.get(key) -> {key, file, w, h, stride, bytes} | null      (marks it recently used)
//   st.put(key, {w, h}, rgba) -> the same meta; evicts least recently used files over maxBytes
//   st.setMaxBytes(n); st.clear() -> freed bytes; st.bytes(); st.count()
// The index lives in memory: open() deletes every *.rgba / *.tmp left from an earlier run (the
// dimensions of those files are unknown, and on tmpfs they would be gone after a reboot anyway).
// The newest file is never evicted by its own put, so one picture larger than the budget still
// reaches the UI (it is evicted by the next put).

const fs = require('fs'), path = require('path');
const logSilent = require('../log/log').silent;

const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

function createImageStore(opts) {
    const dir = opts.dir;
    if (!dir || !path.isAbsolute(dir)) throw new TypeError('image store needs an absolute dir');
    const log = opts.log || logSilent;
    let maxBytes = opts.maxBytes > 0 ? opts.maxBytes : 96 * 1024 * 1024;
    const index = new Map();         // key -> {w, h, bytes}; Map order = LRU (oldest first)
    let total = 0, tmpSeq = 0;

    const fileOf = key => path.join(dir, key + '.rgba');

    function mkdirs(d) {
        if (fs.existsSync(d)) return;
        mkdirs(path.dirname(d));
        try { fs.mkdirSync(d, 0o750); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }

    function open() {
        mkdirs(dir);
        let removed = 0;
        fs.readdirSync(dir).forEach(n => {
            if (!/\.(rgba|tmp)$/.test(n)) return;
            try { fs.unlinkSync(path.join(dir, n)); removed++; } catch (e) { /* ignore */ }
        });
        if (removed) log.info('image cache emptied at start', { files: removed });
    }

    function meta(key, e) {
        return { key: key, file: fileOf(key), w: e.w, h: e.h, stride: e.w * 4, bytes: e.bytes };
    }

    function drop(key) {
        const e = index.get(key);
        if (!e) return 0;
        index.delete(key);
        total -= e.bytes;
        try { fs.unlinkSync(fileOf(key)); } catch (err) { /* already gone */ }
        return e.bytes;
    }

    function evict(keep) {
        const it = index.keys();
        while (total > maxBytes) {
            const k = it.next().value;
            if (k === undefined || k === keep) break;
            drop(k);
        }
    }

    function get(key) {
        const e = index.get(key);
        if (!e) return null;
        if (!fs.existsSync(fileOf(key))) { index.delete(key); total -= e.bytes; return null; }
        index.delete(key);
        index.set(key, e);
        return meta(key, e);
    }

    function put(key, dims, rgba) {
        if (!KEY_RE.test(key)) throw new TypeError('bad image key');
        if (rgba.length !== dims.w * dims.h * 4) throw new TypeError('rgba size does not match w*h*4');
        drop(key);
        const tmp = path.join(dir, key + '.' + process.pid + '.' + (++tmpSeq) + '.tmp');
        fs.writeFileSync(tmp, rgba, { mode: 0o640 });
        try { fs.chmodSync(tmp, 0o640); fs.renameSync(tmp, fileOf(key)); } catch (e) {
            try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
            throw e;
        }
        const e = { w: dims.w, h: dims.h, bytes: rgba.length };
        index.set(key, e);
        total += e.bytes;
        evict(key);
        return meta(key, e);
    }

    function clear() {
        let freed = 0;
        Array.from(index.keys()).forEach(k => { freed += drop(k); });
        return freed;
    }

    return {
        open: open, get: get, put: put, clear: clear, dir: dir,
        setMaxBytes: n => { if (n > 0) { maxBytes = n; evict(null); } },
        bytes: () => total, count: () => index.size, maxBytes: () => maxBytes
    };
}

module.exports = { createImageStore: createImageStore };
