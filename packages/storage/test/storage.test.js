// SPDX-License-Identifier: MIT
'use strict';
// packages/storage: atomic files, collections (crash safety by truncation and injected faults,
// compaction, migrations, budgets), settings export/import without secrets.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const A = require('../atomic_file');
const { Collection } = require('../collection');
const T = require('../settings_transfer');

const isPosix = process.platform !== 'win32';
const mode = f => fs.statSync(f).mode & 0o777;

function copyDir(from, to) {
    tmp.mkdirp(to);
    fs.readdirSync(from).filter(n => fs.statSync(path.join(from, n)).isFile()).forEach(n => fs.writeFileSync(path.join(to, n), fs.readFileSync(path.join(from, n))));
}
function faultyFs(overrides) { return Object.assign({}, fs, overrides); }
function stateOf(c) { return c.list({ order: 'oldest' }).map(r => [r.k, r.v]); }

let dir;
beforeEach(() => { dir = tmp.mkdtemp('cinedrive-storage-'); });
afterEach(() => { tmp.rmrf(dir); });

describe('storage/atomic_file', () => {
    it('writes 0600 files atomically and replaces content', () => {
        const f = path.join(dir, 'a', 'b', 'config.json');
        A.mkdirPrivate(path.dirname(f));
        A.writeJsonAtomicSync(f, { x: 1 });
        A.writeJsonAtomicSync(f, { x: 2 });
        assert.deepStrictEqual(A.readJsonSync(f), { x: 2 });
        if (isPosix) { assert.strictEqual(mode(f), 0o600); assert.strictEqual(mode(path.dirname(f)), 0o700); }
        assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['config.json']);
    });
    it('a crash before rename keeps the old file; stale tmp files are cleaned', () => {
        const f = path.join(dir, 'config.json');
        A.writeJsonAtomicSync(f, { v: 'old' });
        const broken = faultyFs({ renameSync: () => { throw Object.assign(new Error('power cut'), { code: 'EIO' }); } });
        assert.throws(() => A.writeJsonAtomicSync(f, { v: 'new' }, { fs: broken }), /power cut/);
        assert.deepStrictEqual(A.readJsonSync(f), { v: 'old' });
        fs.writeFileSync(f + '.tmp-1-dead', 'partial');
        assert.strictEqual(A.cleanTempFiles(f), 1);
        assert.deepStrictEqual(fs.readdirSync(dir), ['config.json']);
    });
    it('readJsonSync error codes', () => {
        const f = path.join(dir, 'x.json');
        assert.throws(() => A.readJsonSync(f), e => e.code === 'ENOENT');
        fs.writeFileSync(f, '{"a":');
        assert.throws(() => A.readJsonSync(f), e => e.code === 'EBADJSON');
        fs.writeFileSync(f, '{"a":"' + 'x'.repeat(100) + '"}');
        assert.throws(() => A.readJsonSync(f, { maxBytes: 10 }), e => e.code === 'ETOOBIG');
        if (isPosix) { fs.chmodSync(f, 0o644); A.ensurePrivate(f); assert.strictEqual(mode(f), 0o600); }
    });
});

describe('storage/collection: basics', () => {
    const make = extra => new Collection(Object.assign({ dir: dir, name: 'bookmarks', schema: 1 }, extra || {}));

    it('put/get/del/list survive reopen; files are private', () => {
        let c = make();
        assert.strictEqual(c.open().count, 0);
        c.put('movie:1', { title: 'A' });
        c.put('movie:2', { title: 'B' });
        c.put('movie:1', { title: 'A2' });
        assert.strictEqual(c.del('movie:2'), true);
        assert.strictEqual(c.del('movie:2'), false);
        c.close();
        c = make();
        const info = c.open();
        assert.strictEqual(info.count, 1);
        assert.deepStrictEqual(c.get('movie:1'), { title: 'A2' });
        if (isPosix) {
            assert.strictEqual(mode(path.join(dir, 'bookmarks.log.jsonl')), 0o600);
            assert.strictEqual(mode(path.join(dir, 'bookmarks.snap.json')), 0o600);
        }
        c.close();
    });
    it('get returns copies; invalid keys/values and oversized records are refused', () => {
        const c = make({ validate: v => typeof v.title === 'string', maxRecordBytes: 100 });
        c.open();
        c.put('k', { title: 'x' });
        c.get('k').title = 'mutated';
        assert.strictEqual(c.get('k').title, 'x');
        assert.throws(() => c.put('', { title: 'x' }), e => e.code === 'EINVAL');
        assert.throws(() => c.put('a\nb', { title: 'x' }), e => e.code === 'EINVAL');
        assert.throws(() => c.put('k2', { other: 1 }), e => e.code === 'EINVAL');
        assert.throws(() => c.put('k3', 'string'), e => e.code === 'EINVAL');
        assert.throws(() => c.put('k4', { title: 'y'.repeat(200) }), e => e.code === 'ETOOBIG');
        c.close();
    });
    it('LRU budget evicts the least recently written records, also after reopen', () => {
        let t = 0;
        let c = make({ budget: 3, clock: () => ++t });
        c.open();
        ['a', 'b', 'c'].forEach(k => c.put(k, { k: k }));
        c.put('a', { k: 'a2' });                       // a is now the newest
        assert.deepStrictEqual(c.put('d', { k: 'd' }).evicted, ['b']);
        assert.deepStrictEqual(c.list().map(r => r.k), ['d', 'a', 'c']);
        assert.deepStrictEqual(c.list({ limit: 1, offset: 1 }).map(r => r.k), ['a']);
        c.close();
        c = make({ budget: 2, clock: () => ++t });   // smaller budget on reopen
        assert.strictEqual(c.open().count, 2);
        assert.deepStrictEqual(c.list().map(r => r.k), ['d', 'a']);
        c.close();
    });
    it('compacts at compactLines: snapshot + .bak, log truncated, data intact', () => {
        let c = make({ compactLines: 4 });
        c.open();
        for (let i = 0; i < 10; i++) c.put('k' + i, { i: i });
        const logLines = fs.readFileSync(path.join(dir, 'bookmarks.log.jsonl'), 'utf8').split('\n').filter(Boolean).length;
        assert.ok(logLines < 4, 'log was compacted, has ' + logLines + ' lines');
        assert.ok(fs.existsSync(path.join(dir, 'bookmarks.snap.json.bak')));
        c.close();
        c = make();
        c.open();
        assert.strictEqual(c.size, 10);
        c.close();
    });
});

describe('storage/collection: crash safety', () => {
    const make = (d, extra) => new Collection(Object.assign({ dir: d, name: 'timecodes', schema: 1, compactLines: 100000, compactBytes: 1e9 }, extra || {}));

    it('truncating the log at EVERY byte never loses an acknowledged record and never invents one', function () {
        this.timeout(120000);   // ~400 reopen cycles; slow under linux/amd64 emulation
        const c = make(dir);
        c.open();
        const logFile = path.join(dir, 'timecodes.log.jsonl');
        const states = [{ size: fs.statSync(logFile).size, state: stateOf(c) }];
        const ops = [['put', 'movie:1', { posMs: 1 }], ['put', 'tv:2:s1e1', { posMs: 2, title: 'Юникод ✓' }], ['put', 'movie:1', { posMs: 3 }],
            ['del', 'tv:2:s1e1'], ['put', 'movie:3', { posMs: 4 }]];
        ops.forEach(op => {
            if (op[0] === 'put') c.put(op[1], op[2]); else c.del(op[1]);
            states.push({ size: fs.statSync(logFile).size, state: stateOf(c) });
        });
        c.close();
        const full = fs.readFileSync(logFile);
        for (let len = 0; len <= full.length; len++) {
            const d = path.join(dir, 'cut' + len);
            copyDir(dir, d);
            fs.writeFileSync(path.join(d, 'timecodes.log.jsonl'), full.slice(0, len));
            let expect = states[0];
            states.forEach(s => { if (s.size <= len) expect = s; });
            const r = make(d, { fsync: false });   // fsync does not change what is on disk here; speed only
            const info = r.open();
            assert.deepStrictEqual(stateOf(r), expect.state, 'cut at ' + len);
            assert.strictEqual(info.recovered.tornBytes, len - expect.size, 'torn bytes at ' + len);
            r.put('after', { ok: 1 });                         // appends cleanly after recovery
            r.close();
            const again = make(d, { fsync: false });
            again.open();
            assert.deepStrictEqual(again.get('after'), { ok: 1 });
            again.close();
            tmp.rmrf(d);
        }
    });

    it('a failed append (partial write, ENOSPC) is rolled back and later writes stay readable', () => {
        let failNext = false;
        const ffs = faultyFs({
            writeSync: function (fd, buf, off, len) {
                if (failNext) { failNext = false; fs.writeSync(fd, buf, off, Math.floor(len / 2)); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); }
                return fs.writeSync.apply(fs, arguments);
            }
        });
        const c = make(dir, { fs: ffs });
        c.open();
        c.put('a', { v: 1 });
        failNext = true;
        assert.throws(() => c.put('b', { v: 2 }), e => e.code === 'ENOSPC');
        assert.strictEqual(c.has('b'), false);
        c.put('c', { v: 3 });
        c.close();
        const r = make(dir);
        const info = r.open();
        assert.deepStrictEqual(stateOf(r), [['a', { v: 1 }], ['c', { v: 3 }]]);
        assert.strictEqual(info.recovered.badLines, 0);
        r.close();
    });

    it('a crash in the middle of compaction (old snapshot moved to .bak, new one not written) loses nothing', () => {
        let c = make(dir);
        c.open();
        c.put('a', { v: 1 });
        c.compact();
        c.put('b', { v: 2 });
        c.del('a');
        c.close();
        const ffs = faultyFs({ openSync: function (p) { if (/\.tmp-/.test(p)) throw Object.assign(new Error('crash'), { code: 'EIO' }); return fs.openSync.apply(fs, arguments); } });
        c = make(dir, { fs: ffs });
        c.open();
        assert.throws(() => c.compact(), /crash/);
        c.close();
        assert.ok(!fs.existsSync(path.join(dir, 'timecodes.snap.json')));
        const r = make(dir);
        const info = r.open();
        assert.strictEqual(info.recovered.snapshot, 'missing-used-bak');
        assert.deepStrictEqual(stateOf(r), [['b', { v: 2 }]]);
        r.close();
    });

    it('a crash after the new snapshot but before the log truncate does not replay old lines', () => {
        // schema 1 data in the log, then a migration to 2 whose log truncate "crashes"
        let c = make(dir);
        c.open();
        c.put('a', { pos: 1 });
        c.put('b', { pos: 2 });
        c.close();
        const mig = { 2: v => ({ posMs: v.pos * 1000 }) };
        const ffs = faultyFs({ ftruncateSync: () => { throw Object.assign(new Error('crash'), { code: 'EIO' }); } });
        c = make(dir, { fs: ffs, schema: 2, migrations: mig });
        assert.throws(() => c.open(), /crash/);
        c.close();
        assert.strictEqual(A.readJsonSync(path.join(dir, 'timecodes.snap.json')).schema, 2);
        const r = make(dir, { schema: 2, migrations: mig });
        const info = r.open();
        assert.strictEqual(info.migratedFrom, null);
        assert.deepStrictEqual(stateOf(r), [['a', { posMs: 1000 }], ['b', { posMs: 2000 }]]);
        r.close();
    });

    it('garbage lines in the middle are skipped and cleaned by compaction; a corrupt snapshot falls back to .bak', () => {
        let c = make(dir);
        c.open();
        c.put('a', { v: 1 });
        c.compact();
        c.put('b', { v: 2 });
        c.close();
        const logFile = path.join(dir, 'timecodes.log.jsonl');
        fs.writeFileSync(logFile, 'not json\n{"op":"put"}\n' + fs.readFileSync(logFile, 'utf8'));
        c = make(dir);
        let info = c.open();
        assert.strictEqual(info.recovered.badLines, 2);
        assert.deepStrictEqual(stateOf(c), [['a', { v: 1 }], ['b', { v: 2 }]]);
        assert.strictEqual(fs.readFileSync(logFile, 'utf8'), '');    // compacted
        c.close();
        fs.writeFileSync(path.join(dir, 'timecodes.snap.json'), '{"broken');
        c = make(dir);
        info = c.open();
        assert.strictEqual(info.recovered.snapshot, 'corrupt-used-bak');
        assert.ok(fs.readdirSync(dir).some(n => /\.corrupt-/.test(n)), 'corrupt snapshot kept aside');
        assert.deepStrictEqual(c.get('a'), { v: 1 });
        c.close();
    });
});

describe('storage/collection: migrations', () => {
    const make = extra => new Collection(Object.assign({ dir: dir, name: 'history', schema: 1 }, extra));
    function seed() {
        const c = make({});
        c.open();
        c.put('movie:1', { name: 'One', year: '1999' });
        c.put('movie:2', { name: 'Two', year: 'bad' });
        c.close();
    }

    it('runs ordered migrations, drops records mapped to null, writes the new snapshot, keeps .bak', () => {
        seed();
        const c = make({ schema: 3, migrations: {
            2: v => ({ title: v.name, year: v.year }),
            3: v => (/^\d{4}$/.test(v.year) ? { title: v.title, year: Number(v.year) } : null)
        } });
        const info = c.open();
        assert.strictEqual(info.migratedFrom, 1);
        assert.deepStrictEqual(stateOf(c), [['movie:1', { title: 'One', year: 1999 }]]);
        c.put('movie:3', { title: 'Three', year: 2001 });
        c.close();
        assert.strictEqual(A.readJsonSync(path.join(dir, 'history.snap.json')).schema, 3);
        assert.strictEqual(A.readJsonSync(path.join(dir, 'history.snap.json.bak')).schema, 1);
    });

    it('a missing or throwing migration opens read-only and keeps the data', () => {
        seed();
        let c = make({ schema: 2, migrations: {} });
        let info = c.open();
        assert.strictEqual(info.readOnly, true);
        assert.strictEqual(info.readOnlyReason, 'migration_failed');
        assert.throws(() => c.put('x', { a: 1 }), e => e.code === 'EROFS');
        c.close();
        c = make({ schema: 2, migrations: { 2: () => { throw new Error('bug'); } } });
        info = c.open();
        assert.strictEqual(info.readOnly, true);
        c.close();
        c = make({ schema: 1 });
        c.open();
        assert.strictEqual(c.size, 2);
        c.close();
    });

    it('a snapshot newer than the code opens read-only (downgrade)', () => {
        seed();
        let c = make({ schema: 2, migrations: { 2: v => v } });
        c.open();
        c.close();
        c = make({ schema: 1 });
        const info = c.open();
        assert.strictEqual(info.readOnly, true);
        assert.strictEqual(info.readOnlyReason, 'newer_schema');
        assert.strictEqual(c.size, 2);
        assert.throws(() => c.del('movie:1'), e => e.code === 'EROFS');
        c.close();
    });
});

describe('storage/settings_transfer', () => {
    const defs = { 'ui.language': { type: 'enum', values: ['ru', 'en'] }, 'tmdb.key': { secret: true }, 'parser.timeoutS': { type: 'int' } };
    const check = (def, v) => def.type === 'enum' ? def.values.indexOf(v) >= 0 : Number.isInteger(v);
    it('exports without secrets and imports without secrets, unknown or invalid keys', () => {
        const doc = T.exportSettings({ 'ui.language': 'en', 'tmdb.key': 'FIXTURE-fake-key', 'parser.timeoutS': 30 }, defs, () => 0);
        assert.deepStrictEqual(doc.settings, { 'ui.language': 'en', 'parser.timeoutS': 30 });
        assert.ok(JSON.stringify(doc).indexOf('FIXTURE') < 0);
        doc.settings['tmdb.key'] = 'FIXTURE-injected';
        doc.settings.unknown = 1;
        doc.settings['parser.timeoutS'] = 'x';
        const r = T.importSettings(doc, defs, check);
        assert.deepStrictEqual(r.values, { 'ui.language': 'en' });
        assert.deepStrictEqual(r.skipped.map(s => s.key + ':' + s.reason).sort(), ['parser.timeoutS:invalid', 'tmdb.key:secret', 'unknown:unknown']);
        assert.throws(() => T.importSettings({ format: 'other' }, defs, check), e => e.code === 'EFORMAT');
    });
});

describe('storage/collection: order, failed compaction, failed repair, .bak after migration', () => {
    const make = extra => new Collection(Object.assign({ dir: dir, name: 'bookmarks', schema: 1 }, extra));

    it('LRU order survives reopen when the clock steps backwards; eviction still drops the oldest write', () => {
        let now = 1000000;
        const clock = () => now;
        let c = make({ clock: clock, budget: 4 });
        c.open();
        c.put('a', { x: 1 }); now++;
        c.put('b', { x: 1 }); now++;
        c.put('c', { x: 1 });
        now -= 500000;                                  // RTC / time sync steps back
        c.put('d', { x: 1 });
        c.compact();
        c.close();
        c = make({ clock: clock, budget: 4 });
        c.open();
        assert.deepStrictEqual(c.list().map(r => r.k), ['d', 'c', 'b', 'a']);
        now++;
        assert.deepStrictEqual(c.put('e', { x: 1 }).evicted, ['a']);
        c.close();
    });

    it('30 records written in the same millisecond keep their order after reopen', () => {
        let c = make({ clock: () => 5000 });
        c.open();
        const keys = [];
        for (let i = 0; i < 30; i++) { keys.push('k' + i); c.put('k' + i, { i: i }); }
        c.compact();
        c.close();
        c = make({ clock: () => 5000 });
        c.open();
        assert.deepStrictEqual(c.list({ order: 'oldest' }).map(r => r.k), keys);
        c.close();
    });

    it('a failed compaction after a durable put does not fail the put; it retries on the next write', () => {
        let failSnap = true;
        const ffs = faultyFs({ openSync: function (p) { if (failSnap && /\.tmp-/.test(p)) throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); return fs.openSync.apply(fs, arguments); } });
        const warns = [];
        let c = make({ fs: ffs, compactLines: 3, log: { warn: (m, f) => warns.push([m, f]) } });
        failSnap = false; c.open(); failSnap = true;    // the fresh-collection snapshot at open succeeds
        c.put('a', { v: 1 });
        c.put('b', { v: 2 });
        c.put('c', { v: 3 });                           // reaches compactLines -> snapshot write fails
        assert.ok(warns.some(w => /compaction failed/.test(w[0])));
        c.put('d', { v: 4 });                           // still fine; backoff skips this attempt
        failSnap = false;
        c.put('e', { v: 5 });                           // retry succeeds
        assert.strictEqual(fs.readFileSync(path.join(dir, 'bookmarks.log.jsonl'), 'utf8'), '');
        c.close();
        c = make({});
        c.open();
        assert.deepStrictEqual(c.list({ order: 'oldest' }).map(r => r.k), ['a', 'b', 'c', 'd', 'e']);
        c.close();
    });

    it('when an append fails and the repair truncate fails too, the collection turns read-only (no merged line)', () => {
        let fail = false;
        const ffs = faultyFs({
            writeSync: function (fd, buf, off, len) {
                if (fail) { fs.writeSync(fd, buf, off, Math.floor(len / 2)); throw Object.assign(new Error('io'), { code: 'EIO' }); }
                return fs.writeSync.apply(fs, arguments);
            },
            ftruncateSync: function () { if (fail) throw Object.assign(new Error('io'), { code: 'EIO' }); return fs.ftruncateSync.apply(fs, arguments); }
        });
        let c = make({ fs: ffs });
        c.open();
        c.put('a', { v: 1 });
        fail = true;
        assert.throws(() => c.put('b', { v: 2 }), e => e.code === 'EIO');
        fail = false;
        assert.strictEqual(c.readOnly, true);
        assert.strictEqual(c.readOnlyReason, 'write_failed');
        assert.throws(() => c.put('c', { v: 3 }), e => e.code === 'EROFS');
        c.close();
        c = make({});
        const info = c.open();
        assert.ok(info.recovered.tornBytes > 0);
        assert.deepStrictEqual(c.list({ order: 'oldest' }).map(r => r.k), ['a']);
        c.put('c', { v: 3 });
        c.close();
        c = make({});
        c.open();
        assert.deepStrictEqual(c.list({ order: 'oldest' }).map(r => r.k), ['a', 'c']);
        c.close();
    });

    it('falling back to an old-schema .bak migrates only old values, not log values written in the new shape', () => {
        let c = make({});
        c.open();
        c.put('a', { n: 1 });
        c.compact();                                    // 'a' in the schema-1 snapshot
        c.close();
        let runs = 0;
        const mig = { 2: v => { runs++; return { m: v.n * 10 }; } };
        c = make({ schema: 2, migrations: mig });
        c.open();                                       // migrates a; schema-1 snapshot becomes .bak
        c.put('b', { m: 7 });                           // new shape, in the log
        c.close();
        fs.writeFileSync(path.join(dir, 'bookmarks.snap.json'), '{"broken');   // lose the migrated snapshot
        runs = 0;
        c = make({ schema: 2, migrations: mig });
        const info = c.open();
        assert.strictEqual(info.recovered.snapshot, 'corrupt-used-bak');
        assert.strictEqual(info.migratedFrom, 1);
        assert.strictEqual(runs, 1);                    // only 'a' from the .bak
        assert.deepStrictEqual(c.get('a'), { m: 10 });
        assert.deepStrictEqual(c.get('b'), { m: 7 });
        c.close();
    });

    it('a log value written by a newer schema opens read-only', () => {
        let c = make({ schema: 2, migrations: { 2: v => v } });
        c.open();
        c.put('a', { v: 1 });
        c.close();
        fs.writeFileSync(path.join(dir, 'bookmarks.snap.json'), JSON.stringify({ schema: 1, collection: 'bookmarks', count: 0, seq: 0, records: [] }));
        c = make({ schema: 1 });
        const info = c.open();
        assert.strictEqual(info.readOnly, true);
        assert.strictEqual(info.readOnlyReason, 'newer_schema');
        c.close();
    });
});

describe('storage: review fixes (sec-store-core-2, sec-store-core-3)', () => {
    const make = extra => new Collection(Object.assign({ dir: dir, name: 'bookmarks', schema: 1 }, extra));

    it('moveAside: 0600 before the rename, unique names when the clock repeats, newest 2 kept; purgeAside', () => {
        const f = path.join(dir, 'config.json');
        const names = [];
        for (let i = 0; i < 4; i++) {
            fs.writeFileSync(f, 'copy ' + i, { mode: 0o644 });
            if (isPosix) fs.chmodSync(f, 0o644);
            names.push(A.moveAside(f, { clock: () => 42 }));       // same clock value every time
        }
        assert.strictEqual(new Set(names).size, 4, 'never replaces an earlier copy');
        const left = fs.readdirSync(dir).filter(n => /^config\.json\.corrupt-42-[0-9a-f]{8}$/.test(n));
        assert.strictEqual(left.length, 2, left.join());
        assert.ok(left.indexOf(path.basename(names[3])) >= 0, 'the newest copy is kept');
        if (isPosix) left.forEach(n => assert.strictEqual(mode(path.join(dir, n)), 0o600));
        assert.strictEqual(A.purgeAside(f), 2);
        assert.strictEqual(fs.readdirSync(dir).filter(n => /corrupt-/.test(n)).length, 0);
        assert.strictEqual(A.moveAside(path.join(dir, 'missing.json')), null);
    });

    it('a corrupt snapshot goes aside with a unique 0600 name even when the clock repeats', () => {
        for (let i = 0; i < 3; i++) {
            const c = make({ clock: () => 7 });
            c.open(); c.put('k' + i, { v: i }); c.compact(); c.close();
            fs.writeFileSync(path.join(dir, 'bookmarks.snap.json'), '{"broken', { mode: 0o644 });
            const c2 = make({ clock: () => 7 });
            c2.open(); c2.close();
        }
        const aside = fs.readdirSync(dir).filter(n => /^bookmarks\.snap\.json\.corrupt-7-/.test(n));
        assert.strictEqual(aside.length, 2, aside.join());
        if (isPosix) aside.forEach(n => assert.strictEqual(mode(path.join(dir, n)), 0o600));
    });

    it('persistent compaction failure: backoff, rate-limited warnings, read-only log_full at the ceiling', () => {
        let attempts = 0;
        const ffs = faultyFs({ openSync: function (p) {
            if (/\.tmp-/.test(p) && started) { attempts++; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); }
            return fs.openSync.apply(fs, arguments);
        } });
        let started = false;
        const warns = [];
        const c = make({ fs: ffs, compactLines: 4, compactBytes: 1e9, maxLogBytes: 20000, log: { warn: (m, f) => warns.push([m, f]) } });
        c.open();
        started = true;
        let n = 0, err = null;
        try { for (; n < 2000; n++) c.put('k' + n, { v: n, pad: 'x'.repeat(40) }); } catch (e) { err = e; }
        assert.ok(err && err.code === 'EROFS', 'writes stop at the ceiling: ' + (err && err.code));
        assert.strictEqual(c.readOnlyReason, 'log_full');
        assert.ok(c.logSize < 20000 + 200, 'log stays near the ceiling: ' + c.logSize);
        assert.ok(attempts < n / 4, 'compaction attempts back off: ' + attempts + ' for ' + n + ' writes');
        const failWarns = warns.filter(w => /compaction failed/.test(w[0])).length;
        assert.ok(failWarns <= Math.ceil(Math.log2(attempts + 1)) + 1, 'warnings rate-limited: ' + failWarns + ' for ' + attempts);
        c.close();
        // everything acknowledged is still there after a reopen with a working disk
        const c2 = make({});
        c2.open();
        assert.strictEqual(c2.size, n);
        c2.close();
    });

    it('open() does not read a log larger than maxLogReadBytes: read-only log_too_big', () => {
        const c = make({ compactLines: 1e6, compactBytes: 1e9 });
        c.open();
        for (let i = 0; i < 50; i++) c.put('k' + i, { v: i });
        c.close();
        const big = make({ maxLogReadBytes: 500 });
        const info = big.open();
        assert.strictEqual(info.readOnly, true);
        assert.strictEqual(info.readOnlyReason, 'log_too_big');
        assert.throws(() => big.put('x', { v: 1 }), e => e.code === 'EROFS');
        big.close();
        const ok = make({});
        ok.open();
        assert.strictEqual(ok.size, 50, 'files untouched');
        ok.close();
    });
});
