// SPDX-License-Identifier: MIT
'use strict';
// Disk cache of TMDB JSON answers (FEATURE_PARITY §2: cache ≤ 7 days; ARCHITECTURE §5.1).
//
//   const c = createJsonCache({ dir, maxBytes, clock, log });  c.open();
//   c.get(key)  -> {value, ageMs, fresh(ttlMs) -> bool} | null   (entries older than 7 days: null, deleted)
//   c.put(key, value)
//   c.clear() -> freed bytes;  c.bytes();  c.setMaxBytes(n)
// Keys are request descriptions (method + arguments + language), never the TMDB key or a URL with
// it. Files: <dir>/<sha1(key)>.json = {"k": key, "t": savedAt, "v": value}, 0600, written via a temp
// file + rename (no fsync: losing a cache entry in a power cut is harmless). LRU by last use; the
// index is rebuilt from the directory at open (files that do not parse are deleted).

const fs = require('fs'), path = require('path'), crypto = require('crypto');
const logSilent = require('../log/log').silent;

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

function createJsonCache(opts) {
    const dir = opts.dir;
    const clock = opts.clock || Date.now;
    const log = opts.log || logSilent;
    let maxBytes = opts.maxBytes > 0 ? opts.maxBytes : 32 * 1024 * 1024;
    const index = new Map();          // hash -> {t, bytes}; Map order = LRU
    let total = 0, seq = 0;

    const hashOf = key => crypto.createHash('sha1').update(String(key)).digest('hex');
    const fileOf = h => path.join(dir, h + '.json');

    function mkdirs(d) {
        if (fs.existsSync(d)) return;
        mkdirs(path.dirname(d));
        try { fs.mkdirSync(d, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }

    function open() {
        mkdirs(dir);
        const found = [];
        fs.readdirSync(dir).forEach(n => {
            const f = path.join(dir, n);
            if (/\.tmp$/.test(n)) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } return; }
            const m = /^([0-9a-f]{40})\.json$/.exec(n);
            if (!m) return;
            try {
                const st = fs.statSync(f);
                found.push({ h: m[1], bytes: st.size, used: st.mtime.getTime() });
            } catch (e) { /* gone */ }
        });
        found.sort((a, b) => a.used - b.used).forEach(e => { index.set(e.h, { bytes: e.bytes }); total += e.bytes; });
        evict();
        log.info('tmdb cache open', { entries: index.size, bytes: total });
    }

    function drop(h) {
        const e = index.get(h);
        if (!e) return 0;
        index.delete(h);
        total -= e.bytes;
        try { fs.unlinkSync(fileOf(h)); } catch (err) { /* gone */ }
        return e.bytes;
    }

    function evict() {
        const it = index.keys();
        while (total > maxBytes) {
            const k = it.next().value;
            if (k === undefined) break;
            drop(k);
        }
    }

    function get(key) {
        const h = hashOf(key);
        const e = index.get(h);
        if (!e) return null;
        let doc;
        try { doc = JSON.parse(fs.readFileSync(fileOf(h), 'utf8')); } catch (err) { drop(h); return null; }
        if (!doc || doc.k !== key || typeof doc.t !== 'number') { drop(h); return null; }
        const age = clock() - doc.t;
        if (age > MAX_AGE_MS || age < -MAX_AGE_MS) { drop(h); return null; }       // also a clock that jumped back far
        index.delete(h);
        index.set(h, e);
        return { value: doc.v, ageMs: Math.max(0, age), fresh: ttl => age >= 0 && age <= ttl };
    }

    function put(key, value) {
        const h = hashOf(key);
        const text = JSON.stringify({ k: key, t: clock(), v: value });
        if (Buffer.byteLength(text) > MAX_ENTRY_BYTES) return false;
        drop(h);
        const tmp = path.join(dir, h + '.' + process.pid + '.' + (++seq) + '.tmp');
        try {
            fs.writeFileSync(tmp, text, { mode: 0o600 });
            fs.renameSync(tmp, fileOf(h));
        } catch (e) {
            try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
            log.warn('tmdb cache write failed', { code: String(e.code || 'error').slice(0, 20) });
            return false;
        }
        const bytes = Buffer.byteLength(text);
        index.set(h, { bytes: bytes });
        total += bytes;
        evict();
        return true;
    }

    function clear() {
        let freed = 0;
        Array.from(index.keys()).forEach(h => { freed += drop(h); });
        return freed;
    }

    return {
        open: open, get: get, put: put, clear: clear,
        bytes: () => total, count: () => index.size,
        setMaxBytes: n => { if (n > 0) { maxBytes = n; evict(); } }
    };
}

module.exports = { createJsonCache: createJsonCache, MAX_AGE_MS: MAX_AGE_MS };
