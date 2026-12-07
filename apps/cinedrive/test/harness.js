// SPDX-License-Identifier: MIT
'use strict';
// Test harness: the real app (cinedrive_app.js) on a FAKE renderer link and FAKE timers, talking to the
// FAKE Core (dev/fake_core.js, synthetic FIXTURE catalogue) and optionally the FAKE player over loopback
// Unix sockets in an OS temp folder. A FAKE park gate the test flips. No network, no kit.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ui = require('../../../packages/ui');
const app = require('../cinedrive_app');
const { FakeLink, fakeClock } = require('../../../packages/ui/test/fake_link');
const { createFakeCore } = require('../../../dev/fake_core');
const { createFakePlayer } = require('../../../dev/fake_player');
const { connectCore } = require('../../../packages/core_api/core_client');
const driveLock = require('../../../packages/platform/drive_lock');
const tmp = require('../../../test/lib/tmp');

function fakeGate(parked) {
    const ls = [];
    let p = parked !== false;
    return {
        isParked: () => p, reason: () => (p ? 'parked' : 'moving'),
        onChange(cb) { ls.push(cb); return () => {}; },
        set(v) { p = !!v; ls.slice().forEach(cb => cb(p, p ? 'parked' : 'moving')); }
    };
}

function fakeKitCtx() {
    const vis = { MAIN: true }, clicks = {}, closed = [], watched = {}, warns = [], errors = [];
    const ctx = {
        log: { info() {}, warn: m => warns.push(String(m)), error: m => errors.push(String(m)) }, spec: { id: 'cinedrive' },
        settings: { values: {}, get(k) { return this.values[k]; }, set(k, v) { this.values[k] = v; } },
        ui: { isVisible: n => !!vis[n], onVisible() {}, onFocus() {}, onClick: (n, fn) => { clicks[n] = fn; }, close: n => { closed.push(n); return Promise.resolve(); }, hasFocus: () => true },
        signals: { watch: (iface, inst, h) => { watched[iface] = h; return Promise.resolve({}); } }
    };
    return { ctx: ctx, clicks: clicks, closed: closed, warns: warns, errors: errors };
}

/**
 * @param {{profile?: 'demo'|'empty', player?: boolean, parked?: boolean, xready?: object, screen?: object, netFault?: string}} [o]
 * netFault: dev/fake_core.js --net-fault (none|dns|cached|tls|clock|refused)
 * reportRelay: dev/fake_core.js --report-relay (configured|none|offline|reject)
 */
async function startHarness(o) {
    o = o || {};
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-ui-'));
    const sock = path.join(dir, 'core.sock'), psock = path.join(dir, 'player.sock'), ctl = path.join(dir, 'ctl.sock');
    let player = null;
    if (o.player) {
        player = createFakePlayer({ sockPath: psock, ctlPath: ctl, shmDir: path.join(dir, 'shm'), durationMs: o.durationMs || 600000, stepMs: 0 });
        await player.start();
    }
    const fake = createFakeCore({ socketPath: sock, imgDir: path.join(dir, 'img'), profile: o.profile || 'demo', latencyMs: 0, playerCtlPath: o.player ? ctl : undefined, seed: 1, clock: o.clock, builtinTmdbKey: o.builtinTmdbKey, builtinTmdbKeyError: o.builtinTmdbKeyError, netFault: o.netFault, quad9Fails: o.quad9Fails, reportRelay: o.reportRelay });
    await fake.start();
    const core = await connectCore({ path: sock, version: 'test' });
    const k = fakeKitCtx(), clk = fakeClock(), link = new FakeLink(o.linkOpts || {});
    const gate = fakeGate(o.parked);
    const platform = { name: 'test', createDriveLock: lo => driveLock.create(lo) };
    const r = app.start(k.ctx, {}, { link: link, timers: clk.timers, now: clk.now, env: { CINEDRIVE_PLAYER_SOCK: psock }, core: core, gate: gate, platform: platform });
    link.becomeReady();
    const h = {
        dir: dir, fake: fake, player: player, core: core, k: k, clk: clk, link: link, gate: gate, host: r.host, app: r.app,
        /** Waits until Core calls and picture reads are done and the fake clock has drawn. */
        async settle(rounds) {
            for (let i = 0; i < (rounds || 6); i++) {
                await r.app.idle();
                await new Promise(res => setImmediate(res));
                clk.advance(40);
            }
            await r.app.idle();
            clk.advance(40);
        },
        top() { return r.host.topScreen(); },
        find(key) { return r.host.scene.find(key); },
        press(key) { const n = r.host.scene.find(key); assert.ok(n, 'no node ' + key); r.host.focus.focus(n, 'test'); r.host.focus.activate(n); clk.advance(1); },
        frame() { r.host.scene.dirty = true; r.host.lastWords = null; clk.advance(1); const f = link.frames(); return f[f.length - 1]; },
        lines() { return ui.disassemble(h.frame().words); },
        async stop() {
            try { r.host.detach(); } catch (e) { /* ignore */ }
            try { core.close(); } catch (e) { /* ignore */ }
            try { r.app.player.close(); } catch (e) { /* ignore */ }
            await fake.stop();
            if (player) await player.stop();
            tmp.rmrf(dir);
        }
    };
    await h.settle();
    return h;
}

/**
 * Compact, deterministic text of a frame's ops for snapshots: glyph runs keep atlas, colour, count and the
 * first glyph position (not every quad), so a snapshot shows layout and colours, not font internals.
 */
function compact(lines) {
    return lines.map(l => {
        const m = /^GLYPHS (atlas=\d+) (#[0-9a-f]+) (n=\d+) \[([^ ]+)/.exec(l);
        return m ? 'GLYPHS ' + m[1] + ' ' + m[2] + ' ' + m[3] + ' @' + m[4] : l;
    });
}

const SNAP_DIR = path.join(__dirname, 'snapshots');
const UPDATE = process.env.CINEDRIVE_UPDATE_SNAPSHOTS === '1';
/** Compares lines with test/snapshots/<name> (CINEDRIVE_UPDATE_SNAPSHOTS=1 writes it). */
function checkSnapshot(name, lines) {
    const text = compact(lines).join('\n') + '\n', file = path.join(SNAP_DIR, name);
    if (UPDATE) { if (!fs.existsSync(SNAP_DIR)) fs.mkdirSync(SNAP_DIR); fs.writeFileSync(file, text); return; }
    assert.ok(fs.existsSync(file), 'missing snapshot ' + name + ' (CINEDRIVE_UPDATE_SNAPSHOTS=1 to create)');
    const want = fs.readFileSync(file, 'utf8');
    if (want !== text) {
        const a = want.split('\n'), b = text.split('\n');
        let i = 0;
        while (i < a.length && a[i] === b[i]) i++;
        assert.fail(name + ' differs at line ' + (i + 1) + ':\n  want ' + String(a[i]).slice(0, 160) + '\n  got  ' + String(b[i]).slice(0, 160));
    }
}

/** What every drawing op shows (its rect cut by the clip in effect) lies inside the safe area. */
function assertInsideSafe(lines, safe) {
    let clip = null;
    lines.forEach(l => {
        const m = /^(RECT|RRECT|RSTROKE|CARD|PICTURE|VIDEO|CLIP) (-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)/.exec(l);
        if (l === 'NOCLIP') { clip = null; return; }
        if (!m) return;
        let x = +m[2], y = +m[3], x2 = x + +m[4], y2 = y + +m[5];
        if (m[1] === 'CLIP') { clip = { x: x, y: y, x2: x2, y2: y2 }; return; }
        if (m[1] === 'RSTROKE') { const lw = +(/ lw([\d.]+)/.exec(l) || [0, 0])[1]; x -= lw / 2; y -= lw / 2; x2 += lw / 2; y2 += lw / 2; }
        if (clip) { x = Math.max(x, clip.x); y = Math.max(y, clip.y); x2 = Math.min(x2, clip.x2); y2 = Math.min(y2, clip.y2); }
        if (x2 <= x || y2 <= y) return;                                       // fully clipped away
        assert.ok(x >= safe.x - 0.5 && y >= safe.y - 0.5 && x2 <= safe.x + safe.w + 0.5 && y2 <= safe.y + safe.h + 0.5, 'outside the safe area: ' + l);
    });
}

module.exports = { startHarness: startHarness, fakeGate: fakeGate, fakeKitCtx: fakeKitCtx, compact: compact, checkSnapshot: checkSnapshot, assertInsideSafe: assertInsideSafe };
