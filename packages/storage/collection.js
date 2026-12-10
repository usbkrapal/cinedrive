// SPDX-License-Identifier: MIT
'use strict';
// Append-only JSON-lines collection with snapshot + log, compaction, migrations, LRU budget
// (ADR-0005, ARCHITECTURE §8). Synchronous on purpose: a put() that returned is on disk
// (write + fsync), and the order of file operations is easy to reason about. Data is small.
//
//   const c = new Collection({ dir, name: 'bookmarks', schema: 1, budget: 5000,
//                              migrations: { 2: (value, key) => newValue | null }, validate: v => bool });
//   const info = c.open();   // {count, schema, readOnly, migratedFrom, recovered:{tornBytes, badLines, snapshot}}
//   c.put(key, value, {durable?}) -> {evicted: [keys]};  c.del(key) -> bool;  c.get(key);  c.getEntry(key) -> {v, t};  c.has(key)
//   c.list({limit, offset, order: 'recent' | 'oldest'}) -> [{k, v, t}];  c.size;  c.compact();  c.sync();  c.close()
//   c.maintain() -> {synced, compacted}: fsync lazy lines and run a due compaction (call it only when no film plays)
//
// Durability (ADR-0034): put(k, v) writes and fsyncs before it returns. put(k, v, {durable: false})
// writes the line into the page cache only (no fsync on the caller's thread: Core's single event loop);
// it is on disk after the kernel's writeback (Linux default about 30 s) or after the next durable write,
// sync() or close(), which fsync the same file. A power cut may lose the non-durable lines written
// since then; open() drops a torn tail as before. opts.compactGate () -> bool: false defers a due
// compaction (4 fsyncs) until a later write finds the gate open, or the log is past half of maxLogBytes,
// or until maintain() runs while the gate is open (Core does that every few seconds once a film has ended:
// for an https film the leave save still finds the gate closed, ADR-0034).
//
// Files in dir (0600; dir 0700):
//   <name>.snap.json   {"schema":S,"collection":name,"count":n,"seq":q,"records":[{"k","v","t"}, ...]}
//                      written atomically; records in LRU order (oldest first).
//   <name>.snap.json.bak   the previous snapshot (one kept).
//   <name>.log.jsonl   one op per line: {"op":"put","k","v","t","n","s"} | {"op":"del","k","t","n"};
//                      n is a sequence number; lines with n <= snapshot.seq are already in the
//                      snapshot and are skipped (makes "snapshot written, log not yet truncated"
//                      crash-safe). s is the schema the value was written with (lines without s
//                      count as the snapshot's schema), so a fallback to an older .bak migrates
//                      only values that are really older, never ones already written in the new shape.
// Order: records keep the snapshot's array order (LRU, oldest first) and log order; `t` is the
// wall-clock write time for display only (clocks step backwards in cars; never sort by it).
// Load: snapshot (or .bak when the snapshot is missing/corrupt) + log replay. Invalid lines are
// skipped; a torn or invalid tail is truncated to the end of the last good line; invalid lines in
// the middle force a compaction so the file is clean again.
// Compaction: when the log reaches compactLines (512) or compactBytes (256 KiB): snapshot -> .bak,
// new snapshot, truncate log. Migrations: when snapshot.schema < schema, each migration s
// (schema+1 ... target) maps every record (return null to drop it); the result is written as a new
// snapshot before anything else; a missing or throwing migration opens the collection read-only.
// A snapshot newer than the code opens read-only (downgrade). Writes in read-only mode throw EROFS.
// Budget: more than `budget` records evicts the least recently written ones (logged as deletes).
// A failed append truncates the log back to its last good size, so a partial line never stays
// in front of the next one; if that truncate fails too, the collection turns read-only
// ('write_failed') until it is reopened (open() then drops the torn tail).
// Compaction that fails after a write (e.g. ENOSPC on the snapshot) is logged and retried with a
// backoff (1, 2, 4 ... 256 writes later, warnings on failures 1, 2, 4, ...); the write itself already
// is durable in the log and reports success. Past maxLogBytes (8 x compactBytes) with compaction
// still failing the collection turns read-only ('log_full'). open() refuses to replay a log larger
// than maxLogReadBytes (64 MiB): read-only 'log_too_big'. A corrupt snapshot is moved aside with
// atomic_file.moveAside (0600, unique name, newest 2 kept).

const realFs = require('fs'), path = require('path');
const A = require('./atomic_file');

const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_KEY = 256;

function err(code, message) { return Object.assign(new Error(message), { code: code }); }
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function validKey(k) { return typeof k === 'string' && k.length > 0 && k.length <= MAX_KEY && !/[\u0000-\u001f\u007f]/.test(k); }

class Collection {
    constructor(opts) {
        opts = opts || {};
        if (!opts.dir || typeof opts.dir !== 'string') throw new TypeError('Collection needs dir');
        if (!NAME_RE.test(opts.name || '')) throw new TypeError('Collection name must match ' + NAME_RE);
        if (!(opts.schema >= 1) || Math.floor(opts.schema) !== opts.schema) throw new TypeError('schema must be an integer >= 1');
        this.dir = opts.dir;
        this.name = opts.name;
        this.schema = opts.schema;
        this.migrations = opts.migrations || {};
        this.validate = typeof opts.validate === 'function' ? opts.validate : null;
        this.budget = opts.budget > 0 ? Math.floor(opts.budget) : Infinity;
        this.compactLines = opts.compactLines > 0 ? opts.compactLines : 512;
        this.compactBytes = opts.compactBytes > 0 ? opts.compactBytes : 256 * 1024;
        this.maxRecordBytes = opts.maxRecordBytes > 0 ? opts.maxRecordBytes : 16 * 1024;
        // hard ceiling of the log while compaction keeps failing (then read-only 'log_full'), and the
        // largest log open() reads into memory (above it: read-only 'log_too_big', log not replayed)
        this.maxLogBytes = opts.maxLogBytes > 0 ? opts.maxLogBytes : 8 * this.compactBytes;
        this.maxLogReadBytes = opts.maxLogReadBytes > 0 ? opts.maxLogReadBytes : 64 * 1024 * 1024;
        this.compactFailures = 0;
        this.compactSkip = 0;
        this.doFsync = opts.fsync !== false;
        this.compactGate = typeof opts.compactGate === 'function' ? opts.compactGate : null;
        this.dirty = false;             // lines written without fsync since the last fsync of the log
        this.stats = { lazyWrites: 0, deferredCompactions: 0 };
        this.clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
        this.fs = opts.fs || realFs;
        this.log = opts.log || null;
        this.snapFile = path.join(this.dir, this.name + '.snap.json');
        this.bakFile = this.snapFile + '.bak';
        this.logFile = path.join(this.dir, this.name + '.log.jsonl');
        this.map = new Map();
        this.seq = 0;
        this.fd = null;
        this.logSize = 0;
        this.logLines = 0;
        this.readOnly = false;
        this.readOnlyReason = null;
        this.opened = false;
    }

    get size() { return this.map.size; }

    _warn(msg, fields) { if (this.log && this.log.warn) this.log.warn(msg, Object.assign({ collection: this.name }, fields || {})); }

    _readSnapshot(file) {
        let s;
        try { s = A.readJsonSync(file, { fs: this.fs, maxBytes: 64 * 1024 * 1024 }); } catch (e) {
            return e.code === 'ENOENT' ? { missing: true } : { bad: e.code || 'error' };
        }
        const okShape = s && typeof s === 'object' && s.collection === this.name && Number.isInteger(s.schema) && s.schema >= 1 &&
            Number.isInteger(s.seq) && s.seq >= 0 && Array.isArray(s.records) && s.count === s.records.length &&
            s.records.every(r => r && validKey(r.k) && typeof r.t === 'number' && r.v !== undefined);
        return okShape ? { snap: s } : { bad: 'shape' };
    }

    open() {
        if (this.opened) throw err('EBUSY', 'collection already open');
        const fs = this.fs;
        A.mkdirPrivate(this.dir, fs);
        A.cleanTempFiles(this.snapFile, fs);
        const recovered = { tornBytes: 0, badLines: 0, snapshot: null };
        let fresh = false, snap;
        const main = this._readSnapshot(this.snapFile);
        if (main.snap) snap = main.snap;
        else {
            if (main.bad) {
                recovered.snapshot = 'corrupt';
                A.moveAside(this.snapFile, { fs: fs, keep: 2, clock: this.clock });
                this._warn('snapshot unreadable, kept aside', { reason: main.bad });
            }
            const bak = this._readSnapshot(this.bakFile);
            if (bak.snap) { snap = bak.snap; recovered.snapshot = recovered.snapshot ? 'corrupt-used-bak' : 'missing-used-bak'; }
            else { snap = { schema: this.schema, collection: this.name, count: 0, seq: 0, records: [] }; fresh = true; }
        }
        if (snap.schema > this.schema) {
            this.readOnly = true;
            this.readOnlyReason = 'newer_schema';
        }
        // array order is the LRU order (oldest first): keep it, do not sort by wall-clock t
        snap.records.forEach(r => { this.map.delete(r.k); this.map.set(r.k, { v: r.v, t: r.t, s: snap.schema }); });
        this.seq = snap.seq;
        let newestValueSchema = snap.schema;

        // replay the log
        let needCompact = false, buf = null;
        let logSt = null;
        try { logSt = fs.statSync(this.logFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (logSt && logSt.size > this.maxLogReadBytes) {
            // never pull an unbounded log into Core's memory; the files stay as they are
            this.readOnly = true;
            this.readOnlyReason = 'log_too_big';
            this._warn('log too large to replay, opened read-only', { bytes: logSt.size });
        } else if (logSt) {
            try { buf = fs.readFileSync(this.logFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
        if (buf && buf.length) {
            let start = 0, goodEnd = 0, lines = 0, badMid = 0;
            while (start < buf.length) {
                const nl = buf.indexOf(10, start);
                if (nl < 0) { recovered.tornBytes = buf.length - start; break; }
                const line = buf.slice(start, nl).toString('utf8');
                start = nl + 1;
                lines++;
                const op = parseOp(line);
                if (!op) { recovered.badLines++; badMid++; continue; }
                goodEnd = start;
                if (op.n <= snap.seq) continue;
                if (op.op === 'put') {
                    const s = op.s === undefined ? snap.schema : op.s;
                    if (s > newestValueSchema) newestValueSchema = s;
                    this.map.delete(op.k);
                    this.map.set(op.k, { v: op.v, t: op.t, s: s });
                }
                else this.map.delete(op.k);
                if (op.n > this.seq) this.seq = op.n;
            }
            badMid -= countTailBad(buf, goodEnd);
            if (badMid > 0) needCompact = true;
            this.logLines = lines;
            this.logSize = buf.length;
            if (goodEnd < buf.length && !this.readOnly) {
                const fd = fs.openSync(this.logFile, 'r+');
                try { fs.ftruncateSync(fd, goodEnd); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
                this.logSize = goodEnd;
                this._warn('log tail dropped', { bytes: buf.length - goodEnd });
            }
        }

        if (!this.readOnly && newestValueSchema > this.schema) {
            this.readOnly = true;
            this.readOnlyReason = 'newer_schema';
        }
        // migrations (per record, from the schema it was written with)
        let migratedFrom = null, oldest = Infinity;
        this.map.forEach(rec => { if (rec.s < oldest) oldest = rec.s; });
        if (oldest === Infinity) oldest = Math.min(snap.schema, this.schema);     // empty: just restamp
        if (!this.readOnly && oldest < this.schema) {
            try {
                this._migrate();
                migratedFrom = oldest;
            } catch (e) {
                this.readOnly = true;
                this.readOnlyReason = 'migration_failed';
                this._warn('migration failed, opened read-only', { err: e });
            }
        }
        // values from disk are checked like new ones
        if (this.validate && !this.readOnly) {
            const bad = [];
            this.map.forEach((rec, k) => { if (!this._valueOk(rec.v)) bad.push(k); });
            if (bad.length) { bad.forEach(k => this.map.delete(k)); recovered.badLines += bad.length; needCompact = true; }
        }
        if (!this.readOnly) {
            while (this.map.size > this.budget) { this.map.delete(this.map.keys().next().value); needCompact = true; }
            this.fd = fs.openSync(this.logFile, 'a', 0o600);
            A.ensurePrivate(this.logFile, fs);
            A.ensurePrivate(this.snapFile, fs);
            if (fresh || needCompact || migratedFrom !== null) this.compact();
        }
        this.opened = true;
        return { count: this.map.size, schema: this.readOnly ? snap.schema : this.schema, readOnly: this.readOnly,
            readOnlyReason: this.readOnlyReason, migratedFrom: migratedFrom, recovered: recovered };
    }

    _migrate() {
        const out = new Map();
        const entries = [];
        this.map.forEach((rec, k) => entries.push([k, rec]));
        for (const pair of entries) {
            for (let s = pair[1].s + 1; s <= this.schema; s++) {
                if (typeof this.migrations[s] !== 'function') throw err('ENOMIGRATION', 'no migration to schema ' + s);
            }
        }
        for (const pair of entries) {
            let v = clone(pair[1].v);
            for (let s = pair[1].s + 1; s <= this.schema && v !== null && v !== undefined; s++) v = this.migrations[s](v, pair[0]);
            if (v !== null && v !== undefined) out.set(pair[0], { v: v, t: pair[1].t, s: this.schema });
        }
        this.map = out;
    }

    _valueOk(v) {
        if (!this.validate) return true;
        try { return this.validate(v) === true; } catch (e) { return false; }
    }

    _checkWritable() {
        if (!this.opened) throw err('ECLOSED', 'collection not open');
        if (this.readOnly) throw err('EROFS', 'collection ' + this.name + ' is read-only (' + this.readOnlyReason + ')');
        if (this.fd === null) throw err('ECLOSED', 'collection not open');
    }

    _append(entries, lazy) {
        const buf = Buffer.from(entries.map(e => JSON.stringify(e) + '\n').join(''), 'utf8');
        try {
            A.writeAll(this.fs, this.fd, buf);
            if (this.doFsync && !lazy) { this.fs.fsyncSync(this.fd); this.dirty = false; }
            else if (lazy) { this.dirty = true; this.stats.lazyWrites++; }
        } catch (e) {
            try { this.fs.ftruncateSync(this.fd, this.logSize); } catch (e2) {
                // A partial line may still be in the file; appending after it would merge the next
                // acknowledged record into a corrupt line. Stop writing; open() drops the torn tail.
                this.readOnly = true;
                this.readOnlyReason = 'write_failed';
                this._warn('log append and repair failed, collection read-only until reopened', { code: e2 && e2.code });
            }
            throw e;
        }
        this.logSize += buf.length;
        this.logLines += entries.length;
    }

    /** @param {{durable?: boolean}} [opts] durable false: no fsync now (see the header) */
    put(k, v, opts) {
        this._checkWritable();
        if (!validKey(k)) throw err('EINVAL', 'invalid key');
        let json;
        try { json = JSON.stringify(v); } catch (e) { throw err('EINVAL', 'value is not JSON'); }
        if (json === undefined || v === null || typeof v !== 'object') throw err('EINVAL', 'value must be an object');
        if (Buffer.byteLength(json) > this.maxRecordBytes) throw err('ETOOBIG', 'record larger than ' + this.maxRecordBytes + ' bytes');
        const value = JSON.parse(json);
        if (!this._valueOk(value)) throw err('EINVAL', 'value rejected by schema');
        const t = this.clock();
        const ops = [{ op: 'put', k: k, v: value, t: t, n: this.seq + 1, s: this.schema }];
        const evicted = [];
        if (!this.map.has(k) && this.map.size >= this.budget) {
            const it = this.map.keys();
            for (let i = this.map.size + 1 - this.budget; i > 0; i--) {
                const old = it.next().value;
                evicted.push(old);
                ops.push({ op: 'del', k: old, t: t, n: this.seq + 1 + ops.length });
            }
        }
        this._append(ops, !!opts && opts.durable === false);
        this.seq += ops.length;
        this.map.delete(k);
        this.map.set(k, { v: value, t: t, s: this.schema });
        evicted.forEach(old => this.map.delete(old));
        this._maybeCompact();
        return { evicted: evicted };
    }

    del(k) {
        this._checkWritable();
        if (!this.map.has(k)) return false;
        this._append([{ op: 'del', k: k, t: this.clock(), n: this.seq + 1 }]);
        this.seq++;
        this.map.delete(k);
        this._maybeCompact();
        return true;
    }

    has(k) { return this.map.has(k); }

    get(k) {
        const rec = this.map.get(k);
        return rec ? clone(rec.v) : undefined;
    }

    /** @returns {?{v:Object, t:number}} value copy and last write time */
    getEntry(k) {
        const rec = this.map.get(k);
        return rec ? { v: clone(rec.v), t: rec.t } : null;
    }

    /** @returns {Array<{k:string, v:Object, t:number}>} */
    list(opts) {
        opts = opts || {};
        const all = [];
        this.map.forEach((rec, k) => all.push({ k: k, v: rec.v, t: rec.t }));
        if (opts.order !== 'oldest') all.reverse();
        const offset = opts.offset > 0 ? Math.floor(opts.offset) : 0;
        const limit = opts.limit > 0 ? Math.floor(opts.limit) : all.length;
        return all.slice(offset, offset + limit).map(r => ({ k: r.k, v: clone(r.v), t: r.t }));
    }

    // After a write that is already durable: a failed compaction must not turn that write into an
    // error (IPC would reply 'internal' for a stored record). Snapshot/.bak/log stay consistent
    // (see compact()). After a failure the next attempts back off (1, 2, 4 ... 256 writes later), the
    // warning is written only on failure 1, 2, 4, 8 ..., and a log past maxLogBytes turns the
    // collection read-only ('log_full') instead of growing without bound.
    _maybeCompact() {
        if (this.logLines < this.compactLines && this.logSize < this.compactBytes) return;
        if (this.compactGate && this.logSize < this.maxLogBytes / 2) {
            let open = true;
            try { open = this.compactGate() !== false; } catch (e) { open = true; }
            if (!open) { this.stats.deferredCompactions++; return; }
        }
        if (this.compactSkip > 0 && this.logSize < this.maxLogBytes) { this.compactSkip--; return; }
        try { this.compact(); } catch (e) {
            this.compactFailures++;
            this.compactSkip = Math.min(256, Math.pow(2, Math.min(this.compactFailures, 8)) - 1);
            if ((this.compactFailures & (this.compactFailures - 1)) === 0) {
                this._warn('compaction failed, will retry later', { code: e && e.code, failures: this.compactFailures });
            }
            if (this.logSize >= this.maxLogBytes) {
                this.readOnly = true;
                this.readOnlyReason = 'log_full';
                this._warn('log reached its ceiling and compaction fails, collection read-only until reopened', { bytes: this.logSize });
            }
            return;
        }
        this.compactFailures = 0;
        this.compactSkip = 0;
    }

    compact() {
        if (this.readOnly) throw err('EROFS', 'collection ' + this.name + ' is read-only');
        const fs = this.fs;
        const records = [];
        this.map.forEach((rec, k) => records.push({ k: k, v: rec.v, t: rec.t }));
        const snap = { schema: this.schema, collection: this.name, count: records.length, seq: this.seq, records: records };
        // Keep the current snapshot as .bak. If we crash before the new one is in place, open()
        // falls back to .bak + the (not yet truncated) log, which together hold everything.
        try { fs.renameSync(this.snapFile, this.bakFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        A.writeJsonAtomicSync(this.snapFile, snap, { fs: fs });
        if (this.fd !== null) {
            fs.ftruncateSync(this.fd, 0);
            if (this.doFsync) fs.fsyncSync(this.fd);
            this.dirty = false;
        }
        this.logSize = 0;
        this.logLines = 0;
    }

    /**
     * Idle work: fsync lazy lines and run a compaction that is due (deferred by the gate). The caller
     * calls it only while no film plays; the gate is not asked again.
     * @returns {{synced:boolean, compacted:boolean}}
     */
    maintain() {
        if (!this.opened || this.fd === null || this.readOnly) return { synced: false, compacted: false };
        const synced = this.sync();
        if (this.logLines < this.compactLines && this.logSize < this.compactBytes) return { synced: synced, compacted: false };
        const gate = this.compactGate;
        this.compactGate = null;
        const before = this.logLines;
        try { this._maybeCompact(); } finally { this.compactGate = gate; }
        return { synced: synced, compacted: this.logLines < before };
    }

    /** fsync lines written with {durable: false}. @returns {boolean} true when there were some */
    sync() {
        if (!this.dirty || this.fd === null) return false;
        try { if (this.doFsync) this.fs.fsyncSync(this.fd); } catch (e) { this._warn('log fsync failed', { code: e && e.code }); return false; }
        this.dirty = false;
        return true;
    }

    close() {
        if (this.fd !== null) this.sync();
        if (this.fd !== null) { try { this.fs.closeSync(this.fd); } catch (e) { /* ignore */ } }
        this.fd = null;
        this.opened = false;
    }
}

function parseOp(line) {
    let o;
    try { o = JSON.parse(line); } catch (e) { return null; }
    if (!o || typeof o !== 'object' || !validKey(o.k) || !Number.isInteger(o.n) || o.n < 1 || typeof o.t !== 'number') return null;
    if (o.s !== undefined && !(Number.isInteger(o.s) && o.s >= 1)) return null;
    if (o.op === 'put') return o.v && typeof o.v === 'object' ? o : null;
    return o.op === 'del' ? o : null;
}

// Bad complete lines after the last good line (they are truncated, not counted as "middle").
function countTailBad(buf, goodEnd) {
    let n = 0;
    for (let i = goodEnd; i < buf.length; i++) if (buf[i] === 10) n++;
    return n;
}

module.exports = { Collection: Collection };
