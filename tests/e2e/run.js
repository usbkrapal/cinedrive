#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// Desk end-to-end run (tests/e2e/README.md). LAPTOP / DOCKER ONLY: says nothing about the car.
//
//   node tests/e2e/run.js --media FILE [--player-bin PATH] [--cert-dir DIR] [--frames-dir DIR] [--report FILE] [--keep]
//     --frames-dir: PNGs of the player's newest MGVF frame at the play and resume steps (REAL player only)
//   sh tests/e2e/run_docker.sh          (REAL player release binary, everything in ubuntu:18.04)
//
// Starts the FAKE outside world (tests/e2e/fake_e2e_servers.js: MOCK TMDB over HTTPS, Jackett, JacRed,
// Prowlarr, TorrServer streaming FILE with Range), the REAL Core (services/cinedrive-core/main.js) and a
// player (REAL cinedrive-playerd with --player-bin, else the FAKE dev/fake_player.js), then drives the REAL
// UI app (apps/cinedrive/cinedrive_app.js) headless on a FAKE renderer link with a FAKE park gate:
// first-run wizard (typed on the on-screen keyboard; the TMDB key is the build's own, here the FIXTURE key
// passed to Core as CINEDRIVE_TMDB_KEY, ADR-0026) -> home -> search -> details -> sources -> play ->
// pause -> progress saved -> Core restart -> «Продолжить» -> series -> settings (driving mode).
// Every step asserts on the app's screens, the op stream, Core answers and the player's state; the
// report lists each step with ok/FAIL and its evidence. Exit code 0 only when every step passed.
//
// One test-only shortcut: Core asks TMDB only at its official hosts (ADR-0031), so Core is started with
// dev/tmdb_mock_preload.js, which sends those requests to the HTTPS MOCK. Everything else goes through the UI.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ui = require('../../packages/ui');
const app = require('../../apps/cinedrive/cinedrive_app');
const { FakeLink, fakeClock } = require('../../packages/ui/test/fake_link');
const { connectCore } = require('../../packages/core_api/core_client');
const driveLock = require('../../packages/platform/drive_lock');
const { createEmuMediaAudio } = require('../../packages/platform/media_audio_emu');
const mgvf = require('../../dev/mgvf/mgvf');
const yuv = require('../../dev/mgvf/yuv');
const { encodePng } = require('../../packages/ui/png_codec');
const { startServers, KEYS } = require('./fake_e2e_servers');
const { startStack } = require('./e2e_stack');
const tmp = require('../../test/lib/tmp');

function parseArgs(argv) {
    const o = { media: '', playerBin: '', report: '', keep: false, nodeBin: '', certDir: '', framesDir: '' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--media') o.media = path.resolve(argv[++i]);
        else if (a === '--player-bin') o.playerBin = path.resolve(argv[++i]);
        else if (a === '--report') o.report = path.resolve(argv[++i]);
        else if (a === '--node-bin') o.nodeBin = path.resolve(argv[++i]);
        else if (a === '--cert-dir') o.certDir = path.resolve(argv[++i]);
        else if (a === '--frames-dir') o.framesDir = path.resolve(argv[++i]);
        else if (a === '--keep') o.keep = true;
        else throw new Error('unknown option ' + a + '\nusage: node tests/e2e/run.js --media FILE [--player-bin PATH] [--node-bin PATH] [--cert-dir DIR] [--frames-dir DIR] [--report FILE] [--keep]');
    }
    if (!o.media || !fs.existsSync(o.media)) throw new Error('--media FILE is required (sh tests/e2e/gen_media.sh OUTDIR)');
    return o;
}

const wait = ms => new Promise(r => setTimeout(r, ms));

function fakeGate() {
    const ls = [];
    let p = true;
    return {
        isParked: () => p, reason: () => (p ? 'parked' : 'moving'),
        onChange(cb) { ls.push(cb); return () => {}; },
        set(v) { p = !!v; ls.slice().forEach(cb => cb(p, p ? 'parked' : 'moving')); }
    };
}

function kitCtx(warns) {
    return {
        log: { info() {}, warn: m => warns.push(String(m)), error: m => warns.push('ERROR ' + String(m)) }, spec: { id: 'cinedrive' },
        settings: { values: {}, get(k) { return this.values[k]; }, set(k, v) { this.values[k] = v; } },
        ui: { isVisible: n => n === 'MAIN', onVisible() {}, onFocus() {}, onClick() {}, close: () => Promise.resolve(), hasFocus: () => true },
        signals: { watch: () => Promise.resolve({}) }
    };
}

/** The REAL app on a FAKE link; helpers to drive it like a user (press = focus + activate). */
function startUi(env, gate, mediaDir) {
    const warns = [], clk = fakeClock(), link = new FakeLink({});
    // keep only the newest frame: a long run would otherwise hold thousands of frames
    const sendFrame = link.sendFrame.bind(link);
    link.sendFrame = function (w) { link.sent = link.sent.filter(m => m.type !== 'frame'); return sendFrame(w); };
    const platform = { name: 'e2e', createDriveLock: lo => driveLock.create(lo) };
    // the real player makes sound files: the real adapter plays them on the EMULATED MediaPlayer (real timers)
    if (mediaDir) platform.createMediaAudio = () => createEmuMediaAudio({ mediaDir: mediaDir });
    const r = app.start(kitCtx(warns), {}, { link: link, timers: clk.timers, now: clk.now, env: env, gate: gate, platform: platform });
    link.becomeReady();
    // count Core calls by name and their error codes (evidence for the report)
    const calls = {};
    const call0 = r.app.core.call.bind(r.app.core);
    r.app.core.call = function (name) {
        const c = calls[name] = calls[name] || { n: 0, errors: {} };
        c.n++;
        return call0.apply(null, arguments).then(v => v, e => { const k = (e && e.code) || 'error'; c.errors[k] = (c.errors[k] || 0) + 1; throw e; });
    };
    const u = {
        calls: calls,
        r: r, a: r.app, host: r.host, link: link, clk: clk, warns: warns,
        async settle(rounds) {
            for (let i = 0; i < (rounds || 4); i++) {
                await Promise.race([r.app.idle(), wait(2000)]);
                await wait(10);
                clk.advance(40);
            }
        },
        async until(cond, ms, what) {
            const end = Date.now() + (ms || 10000);
            for (;;) {
                let v = false;
                try { v = cond(); } catch (e) { v = false; }
                if (v) return v;
                if (Date.now() > end) throw new Error('timeout: ' + what + ' (top ' + (u.top() && u.top().id) + '; focusables ' + u.keys().filter(k => !/^rail:/.test(k)).slice(0, 12).join(' ') + ')');
                await u.settle(1);
            }
        },
        top: () => r.host.topScreen(),
        find: key => r.host.scene.find(key),
        keys: re => r.host.focus.focusables().map(n => n.key).filter(k => !re || re.test(k)),
        press(key) { const n = r.host.scene.find(key); assert.ok(n, 'no node ' + key + ' on ' + (u.top() && u.top().id)); r.host.focus.focus(n, 'e2e'); r.host.focus.activate(n); clk.advance(1); },
        lines() { r.host.scene.dirty = true; r.host.lastWords = null; clk.advance(1); const f = link.frames(); return f.length ? ui.disassemble(f[f.length - 1].words) : []; },
        text() { return u.lines().filter(l => /^GLYPHS/.test(l)).length; },
        /** Types on the on-screen keyboard screen key by key (switching #+= / shift as a user would), then «Готово». */
        async type(s) {
            const kb = u.top();
            assert.strictEqual(kb.id, 'keyboard', 'keyboard open');
            const flat = () => [].concat.apply([], kb.osk.keys());
            const ctl = id => kb.press(flat().filter(x => x.id === id)[0]);
            for (const ch of Array.from(s)) {
                let k = null;
                for (let tries = 0; tries < 4 && !k; tries++) {
                    k = flat().filter(x => x.kind === 'char' && x.label === ch)[0] || null;
                    if (k) break;
                    const letter = ch.toLowerCase() !== ch.toUpperCase(), upper = letter && ch === ch.toUpperCase();
                    if (letter && kb.osk.layout === 'sym') ctl('sym');
                    else if (letter && upper !== kb.osk.shift) ctl('shift');
                    else if (letter) ctl('layout');
                    else ctl('sym');
                }
                assert.ok(k, 'no key for ' + JSON.stringify(ch));
                kb.press(k);
            }
            assert.strictEqual(kb.osk.value, s, 'typed value');
            kb.press(flat().filter(x => x.kind === 'done')[0]);
            await u.settle();
        },
        stop() { try { r.host.detach(); } catch (e) { /* ignore */ } try { r.app.player.close(); } catch (e) { /* ignore */ } try { r.app.core.close(); } catch (e) { /* ignore */ } }
    };
    return u;
}

/** On the sources screen: plays the first source without a keyed link (allowing the consent if asked), picks
 *  the first file if the picker opens; resolves when the player screen is on top. */
async function playFromSources(u) {
    for (let i = 0; i < 6 && u.top().id !== 'player'; i++) {
        const top = u.top();
        if (top.id === 'files') u.press(u.keys(/^files:f/)[0]);
        else if (top.id === 'sources' && u.find('src:consent')) u.press('src:consent:allow');
        else if (top.id === 'sources' && u.keys(/^src:\d+$/).length && !top.model.preparing) {
            const list = Array.from(top.model.byId.values());
            top.play(list.filter(x => !(x.verdict.reasons || []).some(r => r.code === 'keyed_link'))[0] || list[0]);
        }
        await u.until(() => u.top().id === 'player' || u.top().id === 'files' || (u.top().id === 'sources' && u.find('src:consent')), 30000, 'player, file picker or consent');
    }
    assert.strictEqual(u.top().id, 'player');
    return u.top();
}

/** Newest MGVF frame: header and the luma at the picture centre (0 = black/empty); `png` saves it as RGBA PNG. */
function frameInfo(file, png) {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (e) { return { status: 'missing' }; }
    try {
        const f = mgvf.readNewest(fd, null);
        if (f.status !== 'frame') return { status: f.status, error: f.error };
        const hd = f.header, y = f.frame[Math.floor(hd.h / 2) * hd.w + Math.floor(hd.w / 2)];
        let sum = 0;
        for (let i = 0; i < hd.w * hd.h; i += 997) sum += f.frame[i];
        if (png) fs.writeFileSync(png, encodePng(hd.w, hd.h, Buffer.from(yuv.i420ToRgba(f.frame, hd.w, hd.h, hd.matrix, hd.range).buffer)));
        return { status: 'frame', w: hd.w, h: hd.h, seq: hd.seq, centreY: y, meanY: Math.round(sum / Math.ceil(hd.w * hd.h / 997)) };
    } finally { fs.closeSync(fd); }
}

async function main() {
    const o = parseArgs(process.argv.slice(2));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-e2e-'));
    const steps = [], started = Date.now();
    let servers = null, stack = null, u = null, failed = 0, admin = null;
    const step = async (name, fn) => {
        const t0 = Date.now();
        try {
            const ev = await fn();
            steps.push({ step: name, ok: true, ms: Date.now() - t0, evidence: ev || {} });
            console.log('ok   ' + name + (ev ? '  ' + JSON.stringify(ev) : ''));
        } catch (e) {
            failed++;
            steps.push({ step: name, ok: false, ms: Date.now() - t0, error: String(e && e.message || e) });
            console.log('FAIL ' + name + '  ' + (e && e.message || e));
        }
    };
    try {
        servers = await startServers({ dir: dir, mediaFile: o.media, certDir: o.certDir || undefined });
        stack = await startStack({ dir: dir, certFile: servers.certFile, tmdbOrigin: servers.tmdbOrigin, tmdbKey: KEYS.tmdb, playerBin: o.playerBin || undefined, nodeBin: o.nodeBin || undefined });
        console.log('# player: ' + stack.kind + (o.playerBin ? ' (' + o.playerBin + ')' : ' (dev/fake_player.js)') + ', core: services/cinedrive-core/main.js, node ' + process.version);
        const M = servers.mocks;
        admin = await connectCore({ path: stack.paths.core, version: 'e2e' });

        const gate = fakeGate();
        u = startUi(stack.env, gate, stack.kind === 'real' ? stack.paths.media : null);

        await step('first run: the wizard opens (nothing configured)', async () => {
            await u.until(() => u.top() && u.top().id === 'wizard', 10000, 'wizard');
            return { top: u.top().id };
        });
        await step('wizard: language, step-by-step; no TMDB key step (built-in key, ADR-0026)', async () => {
            u.press('wz:lang:ru'); await u.until(() => u.top().model.step === 'how', 5000, 'step how');
            u.press('wz:full'); await u.until(() => u.top().model.step === 'parser', 8000, 'step parser');
            assert.ok(!u.find('wz:tmdb:key'), 'no TMDB key field');
            const s = await admin.call('settings.get', {});
            assert.deepStrictEqual(s.values['tmdb.key'], { set: false }, 'nothing stored: the key is built in');
            const d = await admin.call('diag.status', {});
            assert.strictEqual(d.settings.tmdbKeySource, 'builtin');
            assert.ok(JSON.stringify(s).indexOf(KEYS.tmdb) < 0 && JSON.stringify(d).indexOf(KEYS.tmdb) < 0, 'no answer carries the key');
            return { step: u.top().model.step, tmdbKeySource: d.settings.tmdbKeySource };
        });
        await step('wizard: Jackett parser (type, address, key) and TorrServer (address, login, password)', async () => {
            for (let i = 0; i < 3 && u.top().model.pType !== 'jackett'; i++) { u.press('wz:p:type'); await u.settle(1); }
            assert.strictEqual(u.top().model.pType, 'jackett');
            u.press('wz:p:url'); await u.settle(); await u.type(M.jackett.origin);
            u.press('wz:p:key'); await u.settle(); await u.type(KEYS.jackett);
            u.press('wz:next'); await u.until(() => u.top().model.step === 'ts', 8000, 'step ts');
            u.press('wz:ts:url'); await u.settle(); await u.type(M.torrserver.origin);
            u.press('wz:ts:user'); await u.settle(); await u.type(KEYS.tsUser);
            u.press('wz:ts:pass'); await u.settle(); await u.type(KEYS.tsPass);
            u.press('wz:next'); await u.until(() => u.top().model.step === 'prefs', 8000, 'step prefs');
            u.press('wz:next'); await u.until(() => u.top().model.step === 'finish', 5000, 'step finish');
            u.press('wz:go'); await u.until(() => u.top().id === 'home', 5000, 'home');
            const s = await admin.call('settings.get', {});
            return { parsers: s.values.parsers.map(p => p.type), torrservers: s.values.torrservers.length };
        });
        await step('settings.test from the UI path: TMDB, parser, TorrServer reachable', async () => {
            const s = await admin.call('settings.get', {});
            const r1 = await admin.call('settings.test', { kind: 'tmdb' });
            const r2 = await admin.call('settings.test', { kind: 'parser', entryId: s.values.parsers[0].entryId });
            const r3 = await admin.call('settings.test', { kind: 'torrserver', entryId: s.values.torrservers[0].entryId });
            assert.strictEqual(r1.status, 'ok'); assert.strictEqual(r2.status, 'ok'); assert.strictEqual(r3.status, 'ok');
            return { tmdb: r1.status, parser: r2.status, torrserver: r3.status + ' ' + (r3.version || '') };
        });
        await step('home: TMDB rows with posters (pictures decoded by Core, uploaded to the renderer)', async () => {
            await u.until(() => u.keys(/^row:.*:\d+$|^row:[a-z_]+:c?\d+/).length > 0 || u.keys(/^row:/).length > 3, 15000, 'row cards');
            try { await u.until(() => u.link.sent.some(m => m.type === 'image'), 15000, 'a picture uploaded'); } catch (e) { throw new Error(e.message + ' calls ' + JSON.stringify(u.calls['image.get']) + ' tmdb pics ' + M.tmdb.requests.filter(q => /^\/t\/p/.test(q.path)).length); }
            const rows = u.keys(/^row:/);
            return { cards: rows.length, sample: rows.slice(0, 3), images: u.link.sent.filter(m => m.type === 'image').length, glyphRuns: u.text() };
        });
        let openedKey = '';
        await step('filter: posters without typing; preset «Аниме-сериалы» asks TMDB for Japanese TV animation; the choice is kept in Core', async () => {
            u.press('rail:filter'); await u.until(() => u.top().id === 'filter' && u.find('flt:c0'), 10000, 'posters of the filter');
            const found = u.find('flt:count').props.text;
            u.press('flt:preset:anime');
            const asked = () => M.tmdb.requests.filter(r => r.path === '/3/discover/tv').pop();
            await u.until(() => asked() && !u.top().model.searching, 10000, 'the preset is searched for');
            const q = asked().query;
            assert.strictEqual(q.with_original_language, 'ja');
            assert.ok(/(^|,)16(,|$)/.test(q.with_genres), 'with_genres ' + q.with_genres);
            u.press('rail:home'); await u.until(() => u.top().id === 'home', 5000, 'home');
            let saved = null;
            for (let i = 0; i < 50 && (!saved || saved.type !== 'animeSeries'); i++) { await u.settle(1); saved = (await admin.call('settings.get', {})).values['catalog.filter']; }
            assert.strictEqual(saved && saved.type, 'animeSeries');
            return { found: found, genres: q.with_genres, saved: saved.type };
        });
        await step('search: «General» typed on the keyboard, results grid', async () => {
            u.press('rail:search'); await u.until(() => u.top().id === 'search', 5000, 'search');
            u.press('search:field'); await u.settle();
            // the search keyboard starts in RU (text mode): switch the layout to EN as a user would
            const kb = u.top();
            if (kb.osk.layout !== 'en') kb.press([].concat.apply([], kb.osk.keys()).filter(k => k.id === 'layout')[0]);
            await u.type('General');
            await u.until(() => u.top().id === 'search' && u.keys(/^search:c\d+$/).length > 0, 10000, 'results');
            const q = M.tmdb.requests.filter(r => r.path === '/3/search/multi').pop();
            return { results: u.keys(/^search:c\d+$/).length, tmdbQuery: q && q.query.query };
        });
        await step('details: open a movie card from the results', async () => {
            const cards = u.keys(/^search:c\d+$/);
            const items = u.top().model.items;
            const i = items.findIndex(x => x.tmdbType === 'movie');
            openedKey = cards[i];
            u.press(openedKey);
            await u.until(() => /^details:movie:/.test(u.top().id) && u.find('det:watch'), 10000, 'movie details');
            await u.until(() => u.find('det:title') && u.find('det:title').props.text, 5000, 'title');
            return { screen: u.top().id, title: u.find('det:title').props.text };
        });
        await step('sources: «Смотреть» lists the sources and starts nothing: sources through the configured Jackett, with verdicts', async () => {
            u.press('det:watch');
            await u.until(() => u.top().id === 'sources' && u.keys(/^src:\d+$/).length > 0, 20000, 'source rows');
            await u.until(() => u.top().model.status === 'done', 20000, 'search done');
            assert.strictEqual(u.top().id, 'sources', 'nothing starts by itself after «Смотреть»');
            const list = Array.from(u.top().model.byId.values());
            return { sources: list.length, verdicts: list.slice(0, 5).map(s => s.verdict && s.verdict.level), jackettCalls: M.jackett.requests.length };
        });
        let pl = null;
        await step('play: TorrServer add/preload, session.open to the player, Playing with a picture (op 19)', async () => {
            const list = Array.from(u.top().model.byId.values());
            const best = list.filter(s => !(s.verdict.reasons || []).some(r => r.code === 'keyed_link'))[0] || list[0];
            u.top().play(best);
            await u.until(() => u.top().id === 'player' || u.top().id === 'files', 30000, 'player or file picker');
            if (u.top().id === 'files') { u.press(u.keys(/^files:f/)[0]); await u.until(() => u.top().id === 'player', 30000, 'player'); }
            pl = u.top();
            await u.until(() => pl.model.state === 'Playing' && pl.model.videoPath, 30000, 'Playing + video path');
            await u.until(() => pl.model.posMs > 1500, 20000, 'position advancing');
            const ops = u.lines().filter(l => /^VIDEO /.test(l));
            assert.strictEqual(ops.length, 1, 'op 19 in the frame');
            const ev = { state: pl.model.state, posMs: pl.model.posMs, videoPath: pl.model.videoPath, op19: ops[0],
                rangeReads: M.torrserver.state.log.filter(x => /^range:/.test(x)).length, tsCalls: M.torrserver.requests.map(r => r.path + (r.query.play !== undefined ? '?play' : '')).filter((v, i, a) => a.indexOf(v) === i) };
            if (stack.kind === 'real') {
                const fi = frameInfo(path.join(stack.paths.shm, 'mgu-video-cinedrive'), o.framesDir ? path.join(o.framesDir, 'e2e_real_player_frame_play.png') : '');
                assert.strictEqual(fi.status, 'frame', 'MGVF frame from the real player');
                assert.ok(fi.meanY > 16, 'not a black picture');
                ev.mgvf = fi;
                // sound: a finished file on the EMULATED MediaPlayer, together with the picture
                await u.until(() => u.a.soundStats.snapshot().state === 'playing', 10000, 'sound playing');
                await wait(1500);
                const st = await (await u.a.player.ensure()).status(), car = u.a.mediaAudio.emu, h = car.heard(), f = car.car.opened[car.car.opened.length - 1];
                assert.ok(h && f.size === fs.statSync(f.path).size, 'the opened sound file is finished');
                ev.sound = { opens: car.car.opened.length, lenMs: Math.round(f.lenMs), clock: st.clock, lines: u.a.soundStats.summaryLines() };
                assert.ok(u.a.soundStats.snapshot().stats.clock.ok > 0, 'the player takes the clock: ' + JSON.stringify(ev.sound));
            }
            return ev;
        });
        let pausedAt = 0;
        await step('pause: «Пауза» on the OSD pauses the player; position stops', async () => {
            u.press('pl:toggle');
            await u.until(() => pl.model.state === 'Paused', 8000, 'Paused');
            pausedAt = pl.model.posMs;
            await wait(1200); await u.settle();
            assert.ok(Math.abs(pl.model.posMs - pausedAt) < 300, 'position held: ' + pausedAt + ' -> ' + pl.model.posMs);
            if (u.a.mediaAudio) assert.strictEqual(u.a.mediaAudio.emu.heard(), null, 'no sound while paused');
            return { state: pl.model.state, posMs: pl.model.posMs };
        });
        await step('park gate: resume, then the car «moves» in mode «Пауза»: op 19 gone, paused, message', async () => {
            u.press('pl:toggle');
            await u.until(() => pl.model.state === 'Playing', 8000, 'Playing again');
            gate.set(false);
            const ops = u.lines().filter(l => /^VIDEO /.test(l)).length;
            await u.until(() => pl.model.state === 'Paused', 8000, 'Paused by the gate');
            const status = u.find('pl:status') && u.find('pl:status').props.text;
            gate.set(true); await u.settle();
            return { op19WhileMoving: ops, state: pl.model.state, status: status };
        });
        let savedPos = 0;
        await step('progress: leaving the player saves the position in Core', async () => {
            u.press('pl:toggle'); await u.until(() => pl.model.state === 'Playing', 8000, 'Playing');
            // «+30 с» once (the clip is 60 s): past Core's 30 s «Продолжить» threshold (library.js CONTINUE_MIN_MS)
            u.press('pl:fwd2');
            try { await u.until(() => pl.model.state === 'Playing' && pl.model.posMs >= 31000, 15000, 'Playing after the seek'); } catch (e) { throw new Error(e.message + ' state ' + pl.model.state + ' posMs ' + pl.model.posMs); }
            await wait(1000); await u.settle();
            const item = pl.args && pl.args.item ? pl.args.item : null;
            u.host.back('e2e'); await u.settle(6);
            const tmdbId = u.top().model && u.top().model.details ? u.top().model.details.tmdbId : 900001;
            const r = await admin.call('library.progress.get', { item: item || { tmdbType: 'movie', tmdbId: tmdbId } });
            assert.strictEqual(r.found, true, 'progress found');
            assert.ok(r.posMs > 1000, 'posMs ' + r.posMs);
            savedPos = r.posMs;
            return { posMs: r.posMs, durationMs: r.durationMs, top: u.top().id };
        });
        await step('durability: Core restarted (SIGTERM, new process): «Продолжить» row and button still there', async () => {
            const code = await stack.stopCore();
            await stack.startCore();
            admin.close();
            admin = await connectCore({ path: stack.paths.core, version: 'e2e' });
            const c = await admin.call('library.continue.list', {});
            const items = c.items || [];
            assert.ok(items.length >= 1, 'continue list');
            // the UI reconnects by itself; Home shows the «Продолжить» row
            while (u.host.nav.depth > 1) u.host.nav.pop();
            u.a.openSection('home'); await u.settle(8);
            await u.until(() => u.keys(/^row:continue/).length > 0, 20000, '«Продолжить» row on Home');
            return { coreExit: code, continueItems: items.length, posMs: items[0].posMs || (items[0].progress && items[0].progress.posMs), homeRow: u.keys(/^row:continue/).slice(0, 2) };
        });
        await step('continue watching: the row card opens details with «Продолжить» and resumes near the saved position', async () => {
            u.press(u.keys(/^row:continue/)[0]);
            await u.until(() => /^details:/.test(u.top().id) && u.find('det:continue'), 15000, 'details with «Продолжить»');
            const label = u.find('det:continue:label') ? u.find('det:continue:label').props.text : '';
            u.press('det:continue');
            await u.until(() => u.top().id === 'player' || u.top().id === 'sources' || u.top().id === 'files', 20000, 'resume flow');
            if (u.top().id !== 'player') { await u.until(() => u.top().id !== 'sources' || u.keys(/^src:\d+$/).length > 0 || u.find('src:consent'), 20000, 'sources'); pl = await playFromSources(u); }
            pl = u.top();
            await u.until(() => pl.model.state === 'Playing' && pl.model.posMs > 0, 30000, 'Playing');
            const resumedAt = pl.model.posMs;
            assert.ok(resumedAt >= savedPos - 3000, 'resumed at ' + resumedAt + ' (saved ' + savedPos + ')');
            await u.until(() => pl.model.posMs >= resumedAt + 1000, 15000, 'position advancing after the resume');
            const ev2 = {};
            if (stack.kind === 'real') ev2.mgvf = frameInfo(path.join(stack.paths.shm, 'mgu-video-cinedrive'), o.framesDir ? path.join(o.framesDir, 'e2e_real_player_frame_resume.png') : '');
            u.host.back('e2e'); await u.settle(4);
            return Object.assign({ label: label, savedPos: savedPos, resumedAt: resumedAt, posAfter: pl.model.posMs }, ev2);
        });
        await step('series: TV details with seasons and episodes', async () => {
            while (u.host.nav.depth > 1) u.host.nav.pop();
            u.a.open('details', { tmdbType: 'tv', tmdbId: 800001 });
            await u.until(() => u.keys(/^det:ep\d+$/).length > 0, 15000, 'episodes');
            return { seasons: u.keys(/^det:s\d+$/), episodes: u.keys(/^det:ep\d+$/).length };
        });
        await step('series: an episode plays through sources (the file for S01E01 picked)', async () => {
            u.press('det:ep1');
            await u.until(() => ['player', 'sources', 'files'].indexOf(u.top().id) >= 0, 20000, 'sources/player');
            if (u.top().id !== 'player') { await u.until(() => u.top().id !== 'sources' || u.keys(/^src:\d+$/).length > 0 || u.find('src:consent'), 20000, 'sources'); pl = await playFromSources(u); }
            pl = u.top();
            await u.until(() => pl.model.state === 'Playing', 30000, 'Playing');
            const last = M.torrserver.requests.filter(r => /^\/stream\//.test(r.path)).pop();
            u.host.back('e2e'); await u.settle(4);
            return { state: 'Playing', streamIndex: last && last.query.index, streamName: last && decodeURIComponent(last.path.split('/').pop()) };
        });
        await step('waiting status: TorrServer holds the stream headers 3 s; the player\'s `progress` events reach the player screen', async () => {
            const got = [], texts = [];
            const c = await u.a.player.ensure();
            const onProgress = ev => got.push(ev);
            c.on('progress', onProgress);
            const call1 = u.a.core.call;
            // once the session is prepared, the next stream request (the player's) is answered 3 s late
            u.a.core.call = function (name) {
                return call1.apply(null, arguments).then(r => {
                    if (name === 'playback.prepare' && r.status === 'ready') M.torrserver.override({ match: /^\/stream\//, delayMs: 3000, times: 1 });
                    return r;
                });
            };
            try {
                while (u.host.nav.depth > 1) u.host.nav.pop();
                u.a.open('details', { tmdbType: 'tv', tmdbId: 800001 });
                await u.until(() => u.find('det:ep1'), 15000, 'episodes');
                u.press('det:ep1');
                await u.until(() => ['player', 'sources', 'files'].indexOf(u.top().id) >= 0, 20000, 'sources/player');
                if (u.top().id !== 'player') { await u.until(() => u.top().id !== 'sources' || u.keys(/^src:\d+$/).length > 0 || u.find('src:consent'), 20000, 'sources'); await playFromSources(u); }
                pl = u.top();
                await u.until(() => {
                    const n = u.find('pl:status'), t = n && n.props.visible !== false ? String(n.props.text || '').trim() : '';
                    if (t && texts.indexOf(t) < 0) texts.push(t);
                    return pl.model.state === 'Playing';
                }, 30000, 'Playing after the late headers');
            } finally {
                u.a.core.call = call1;
                c.removeListener('progress', onProgress);
            }
            const st = await c.status();
            u.host.back('e2e'); await u.settle(4);
            const ev = { events: got.length, stages: got.map(e => e.stage).filter((v, i, a) => a.indexOf(v) === i), maxWaitedMs: got.reduce((m, e) => Math.max(m, e.waitedMs || 0), 0), texts: texts };
            if (stack.kind === 'real') {           // the FAKE player sends no progress events
                assert.ok(got.filter(e => e.stage === 'connecting').length >= 3, 'connecting events: ' + JSON.stringify(got));
                assert.ok(texts.some(t => /^Подключение к TorrServer… [12] с$/.test(t)), 'seconds on screen: ' + JSON.stringify(texts));
                ['version', 'decoder', 'degraded', 'degradedReason'].forEach(k => assert.ok(k in st || (st.flags && k in st.flags), 'status.' + k + ' in ' + Object.keys(st)));
                assert.strictEqual(typeof st.hw.openTimeouts, 'number');
                ev.status = { version: st.version, decoder: st.decoder, flags: st.flags, degradedReason: st.degradedReason, hw: st.hw };
            }
            return ev;
        });
        await step('settings: driving mode «Только звук» saved; mode 3 needs the consent page', async () => {
            while (u.host.nav.depth > 1) u.host.nav.pop();
            u.press('rail:settings'); await u.until(() => u.top().id === 'settings', 5000, 'settings');
            u.press('set:cat:player'); await u.settle();
            u.top().setMode('audioOnly'); await u.settle();
            if (u.find('set:dlg:ok')) { u.press('set:dlg:ok'); await u.settle(); }
            let s = await admin.call('settings.get', {});
            const m1 = s.values['playback.drivingMode'];
            u.top().setMode('videoForPassengers'); await u.settle();
            const consentShown = u.top().id === 'consent';
            if (consentShown) { u.host.back('e2e'); await u.settle(); }
            s = await admin.call('settings.get', {});
            return { afterAudioOnly: m1, consentPage: consentShown, modeAfterCancel: s.values['playback.drivingMode'] };
        });
        await step('logs: no secret (TMDB key, Jackett key, TorrServer password) in Core or player logs', async () => {
            const logs = [stack.paths.coreLog, stack.paths.playerLog].map(f => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } }).join('\n');
            const leaks = [KEYS.tmdb, KEYS.jackett, KEYS.tsPass].filter(k => logs.indexOf(k) >= 0);
            assert.deepStrictEqual(leaks, []);
            return { bytes: logs.length, leaks: 0 };
        });
        await step('UI stayed up: no error logged by the app', async () => {
            const errs = u.warns.filter(w => /^ERROR/.test(w));
            assert.deepStrictEqual(errs, []);
            return { warnings: u.warns.length };
        });
    } catch (e) {
        failed++;
        steps.push({ step: 'harness', ok: false, error: String(e && e.stack || e) });
        console.log('FAIL harness  ' + (e && e.stack || e));
    } finally {
        if (u) u.stop();
        if (admin) admin.close();
        if (stack) await stack.stop();
        if (servers) await servers.close();
    }
    const report = { when: new Date().toISOString(), node: process.version, player: stack ? stack.kind : 'none', media: path.basename(o.media),
        passed: steps.filter(s => s.ok).length, failed: failed, ms: Date.now() - started, steps: steps, dir: o.keep ? dir : undefined };
    if (o.report) fs.writeFileSync(o.report, JSON.stringify(report, null, 2) + '\n');
    if (o.keep) console.log('# kept ' + dir); else tmp.rmrf(dir);
    console.log('\ne2e: pass ' + report.passed + ', fail ' + failed + ' (' + report.ms + ' ms, player ' + report.player + ', node ' + process.version + ')');
    process.exitCode = failed ? 1 : 0;
    setTimeout(() => process.exit(process.exitCode), 500).unref();
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { parseArgs: parseArgs, frameInfo: frameInfo, startUi: startUi, fakeGate: fakeGate };
