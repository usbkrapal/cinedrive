// SPDX-License-Identifier: MIT
'use strict';
// ADR-0034: periodic progress saves ({durable: false}) write without fsync; durable writes, sync() and
// close() fsync; compactions wait while the gate is closed (a film plays), up to half of maxLogBytes.
const assert = require('assert'), fs = require('fs'), path = require('path');
const { describe, it, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { Collection } = require('../collection');
const { createLibrary } = require('../../core/library');
const { createPlayActivity } = require('../../core/play_activity');
const { createSelectionHistory } = require('../../selection/selection_history');

let dir;
beforeEach(() => { dir = tmp.mkdtemp('cinedrive-durable-'); });
afterEach(() => { tmp.rmrf(dir); });

/** a real fs that counts fsyncs */
function countingFs() {
    const c = { fsync: 0 };
    const f = Object.assign({}, fs, { fsyncSync: fd => { c.fsync++; return fs.fsyncSync(fd); } });
    return { fs: f, c: c };
}

describe('storage/collection: durable flag (ADR-0034)', () => {
    it('put {durable:false} writes the line but does not fsync; reopen sees it', () => {
        const k = countingFs();
        const c = new Collection({ dir: dir, name: 'timecodes', schema: 1, fs: k.fs });
        c.open();
        const base = k.c.fsync;
        c.put('movie:1', { posMs: 1000, durationMs: 9000 }, { durable: false });
        c.put('movie:1', { posMs: 2000, durationMs: 9000 }, { durable: false });
        assert.strictEqual(k.c.fsync, base, 'no fsync for lazy writes');
        assert.strictEqual(c.dirty, true);
        assert.strictEqual(c.stats.lazyWrites, 2);
        // the bytes are in the file (page cache): another reader sees them before any fsync
        const other = new Collection({ dir: dir, name: 'timecodes', schema: 1 });
        other.open();
        assert.deepStrictEqual(other.get('movie:1'), { posMs: 2000, durationMs: 9000 });
        other.close();
        c.close();
    });
    it('a durable put fsyncs (and so covers the lazy lines before it); sync() and close() fsync only when dirty', () => {
        const k = countingFs();
        const c = new Collection({ dir: dir, name: 'history', schema: 1, fs: k.fs });
        c.open();
        let base = k.c.fsync;
        c.put('a', { x: 1 }, { durable: false });
        c.put('a', { x: 2 });
        assert.strictEqual(k.c.fsync, base + 1);
        assert.strictEqual(c.dirty, false);
        assert.strictEqual(c.sync(), false, 'nothing to sync');
        c.put('a', { x: 3 }, { durable: false });
        base = k.c.fsync;
        assert.strictEqual(c.sync(), true);
        assert.strictEqual(k.c.fsync, base + 1);
        c.put('a', { x: 4 }, { durable: false });
        base = k.c.fsync;
        c.close();
        assert.strictEqual(k.c.fsync, base + 1, 'close() fsyncs lazy lines');
    });
    it('a torn lazy tail after a power cut is dropped on open (the last durable value survives)', () => {
        const c = new Collection({ dir: dir, name: 'timecodes', schema: 1 });
        c.open();
        c.put('movie:1', { posMs: 1000, durationMs: 9000 });
        c.put('movie:1', { posMs: 2000, durationMs: 9000 }, { durable: false });
        c.close();
        const f = path.join(dir, 'timecodes.log.jsonl');
        const buf = fs.readFileSync(f);
        fs.writeFileSync(f, buf.slice(0, buf.length - 7));          // the kernel wrote only part of the last line
        const r = new Collection({ dir: dir, name: 'timecodes', schema: 1 });
        const info = r.open();
        assert.ok(info.recovered.tornBytes > 0);
        assert.deepStrictEqual(r.get('movie:1'), { posMs: 1000, durationMs: 9000 });
        r.close();
    });
    it('compaction waits while the gate is closed and runs at the next write after it opens', () => {
        const k = countingFs();
        let open = false;
        const c = new Collection({ dir: dir, name: 'timecodes', schema: 1, fs: k.fs, compactLines: 4, compactGate: () => open });
        c.open();
        for (let i = 0; i < 10; i++) c.put('k', { i: i }, { durable: false });
        assert.strictEqual(c.logLines, 10, 'no compaction while closed');
        assert.ok(c.stats.deferredCompactions >= 6);
        open = true;
        c.put('k', { i: 10 });
        assert.strictEqual(c.logLines, 0, 'compacted once the gate opened');
        c.close();
        const r = new Collection({ dir: dir, name: 'timecodes', schema: 1 });
        r.open();
        assert.deepStrictEqual(r.get('k'), { i: 10 });
        r.close();
    });
    it('a closed gate does not hold compaction past half of maxLogBytes', () => {
        const c = new Collection({ dir: dir, name: 'timecodes', schema: 1, compactLines: 2, compactBytes: 1000, maxLogBytes: 2000, compactGate: () => false });
        c.open();
        for (let i = 0; i < 40; i++) c.put('k' + (i % 3), { pad: 'x'.repeat(60), i: i }, { durable: false });
        assert.ok(c.logSize < 1100, 'compacted at the ceiling: ' + c.logSize);
        assert.strictEqual(c.readOnly, false);
        c.close();
    });
    it('maintain() fsyncs lazy lines and runs the compaction the gate deferred, without a write', () => {
        const k = countingFs();
        const c = new Collection({ dir: dir, name: 'timecodes', schema: 1, fs: k.fs, compactLines: 4, compactGate: () => false });
        c.open();
        for (let i = 0; i < 10; i++) c.put('k', { i: i }, { durable: false });
        assert.strictEqual(c.logLines, 10);
        const base = k.c.fsync;
        const r = c.maintain();
        assert.deepStrictEqual(r, { synced: true, compacted: true });
        assert.strictEqual(c.logLines, 0);
        assert.strictEqual(c.dirty, false);
        assert.ok(k.c.fsync > base);
        assert.deepStrictEqual(c.maintain(), { synced: false, compacted: false }, 'nothing to do');
        c.close();
        const re = new Collection({ dir: dir, name: 'timecodes', schema: 1 });
        re.open();
        assert.deepStrictEqual(re.get('k'), { i: 9 });
        re.close();
    });
    it('a throwing gate does not block compaction', () => {
        const c = new Collection({ dir: dir, name: 'timecodes', schema: 1, compactLines: 2, compactGate: () => { throw new Error('x'); } });
        c.open();
        c.put('a', { i: 1 }); c.put('a', { i: 2 });
        assert.strictEqual(c.logLines, 0);
        c.close();
    });
});

describe('core/library: progress saves while playing (ADR-0034)', () => {
    it('durable:false saves timecode and history without fsync; a durable save fsyncs both', () => {
        const real = Collection.prototype._append;
        let fsyncs = 0;
        // library builds its collections with the real fs: count the appends that fsync
        Collection.prototype._append = function (entries, lazy) { if (!lazy) fsyncs++; return real.call(this, entries, lazy); };
        try {
            const lib = createLibrary({ dir: dir });
            lib.open();
            const item = { tmdbType: 'movie', tmdbId: 603 };
            lib.progressSave({ item: item, posMs: 60000, durationMs: 600000, title: 'FIXTURE', durable: false });
            assert.strictEqual(fsyncs, 0);
            assert.strictEqual(lib.storeStats().lazyWrites, 2);
            assert.strictEqual(lib.progressGet({ item: item }).posMs, 60000);
            lib.progressSave({ item: item, posMs: 70000, durationMs: 600000, title: 'FIXTURE' });
            assert.strictEqual(fsyncs, 2);
            lib.close();
        } finally { Collection.prototype._append = real; }
    });
    it('play activity: periodic saves close the compaction gate for the window, a durable save opens it; relays keep it closed', () => {
        let now = 1000, relays = 0;
        const pa = createPlayActivity({ clock: () => now, windowMs: 30000, relayBusy: () => relays > 0 });
        assert.strictEqual(pa.compactGate(), true);
        pa.periodicSave();
        assert.strictEqual(pa.playing(), true);
        now += 29000;
        assert.strictEqual(pa.compactGate(), false);
        now += 2000;
        assert.strictEqual(pa.compactGate(), true, 'window over: the film stopped without a durable save (UI gone)');
        pa.periodicSave(); pa.durableSave();
        assert.strictEqual(pa.compactGate(), true);
        relays = 1;
        assert.strictEqual(pa.compactGate(), false, 'a relayed film (also paused)');
    });
    it('https films: the leave save finds the relay open; maintain() compacts once the relay has closed, not during the next film', () => {
        let now = 1000, relays = 0;
        const pa = createPlayActivity({ clock: () => now, windowMs: 30000, relayBusy: () => relays > 0 });
        const lib = createLibrary({ dir: dir, clock: () => now, compactGate: pa.compactGate });
        lib.open();
        const tc = lib.collections.timecodes, hi = lib.collections.history;
        const item = { tmdbType: 'movie', tmdbId: 603 };
        const idle = () => (pa.compactGate() ? lib.maintain() : 0);    // what Core's timer does
        let compactedIdle = 0, compactedPlaying = 0;
        for (let film = 0; film < 3; film++) {
            relays = 1;
            // 1.5 h at one periodic save per 10 s
            for (let s = 0; s < 540; s++) {
                now += 10000;
                pa.periodicSave();
                const before = tc.logLines + hi.logLines;
                lib.progressSave({ item: item, posMs: s * 10000, durationMs: 5400000, title: 'FIXTURE', durable: false });
                if (tc.logLines + hi.logLines < before) compactedPlaying++;
                compactedIdle += idle();          // the timer also ticks while the film plays: gate closed
            }
            pa.durableSave();
            lib.progressSave({ item: item, posMs: 5400000, durationMs: 5400000, title: 'FIXTURE' });   // leave: relay still open
            compactedIdle += idle();
            relays = 0;                           // c.stop() closed the relay
            compactedIdle += idle();
        }
        assert.strictEqual(compactedPlaying, 0, 'no compaction during a film');
        assert.ok(compactedIdle >= 4, 'compacted between films: ' + compactedIdle);
        assert.ok(tc.logLines < 600 && hi.logLines < 600, 'the logs stay near the 512-line threshold');
        lib.close();
    });
    it('selection history: a record during a periodic save does not fsync; maintain() does', () => {
        const real = Collection.prototype._append;
        let fsyncs = 0, lazy = 0;
        Collection.prototype._append = function (entries, l) { if (l) lazy++; else fsyncs++; return real.call(this, entries, l); };
        try {
            const h = createSelectionHistory({ dir: dir });
            h.open();
            assert.strictEqual(h.record({ tracker: 'fixture-tracker', title: 'Fake.Movie.2020-FIXGRP' }, { durable: false }), true);
            assert.strictEqual(fsyncs, 0);
            assert.strictEqual(lazy, 2);
            assert.strictEqual(h.bonus({ tracker: 'fixture-tracker', title: 'x-FIXGRP' }), 30);
            assert.strictEqual(h.maintain().synced, true);
            h.record({ tracker: 'fixture-tracker' });
            assert.strictEqual(fsyncs, 1, 'a record without the flag is durable');
            h.close();
        } finally { Collection.prototype._append = real; }
    });
});
