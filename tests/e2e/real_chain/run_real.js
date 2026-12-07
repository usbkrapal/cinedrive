#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// DESK TEST ONLY, never a car (tests/e2e/real_chain/README.md). Runs inside the `app` container started by
// tests/e2e/real_chain/run_real_chain.sh (ubuntu:18.04 + Node 8.16.2) and drives the whole chain:
//   REAL UI app (headless, FAKE renderer link, as tests/e2e/run.js) -> REAL Core (services/cinedrive-core)
//   -> REAL TorrServer MatriX.152 (other container) <- BitTorrent <- REAL seeder (aria2, other container)
//   -> REAL release player (other container, sockets on a shared volume) -> MGVF frames read back here.
// MOCK: TMDB (HTTPS) and the parser (a Jackett-shaped MOCK returning the FIXTURE torrents' magnets).
// Between Core and the player sits ctl_proxy.js (timing only; it can also delay the player's session.open
// reply or drop Core's connection, for the timeout experiments).
//
//   node tests/e2e/real_chain/run_real.js --phase full|slow --manifest FILE --ts-url URL --run-dir DIR
//        --cert-dir DIR --out DIR [--node-bin PATH] [--label TEXT]
const fs = require('fs'), path = require('path'), cp = require('child_process'), assert = require('assert');
const { connectCore } = require('../../../packages/core_api/core_client');
const { startUi, fakeGate, frameInfo } = require('../run');
const { startServers, KEYS } = require('../fake_e2e_servers');
const { startMock, fixtureJson } = require('../../contract/mock_servers');
const { waitSocket } = require('../e2e_stack');
const { startCtlProxy } = require('./ctl_proxy');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const wait = ms => new Promise(r => setTimeout(r, ms));
const MOVIE = { tmdbType: 'movie', tmdbId: 900001 };

function parseArgs(argv) {
    const o = { phase: 'full', nodeBin: process.execPath, label: '' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], v = argv[i + 1];
        if (a === '--phase') { o.phase = v; i++; }
        else if (a === '--manifest') { o.manifest = v; i++; }
        else if (a === '--ts-url') { o.tsUrl = v; i++; }
        else if (a === '--run-dir') { o.runDir = v; i++; }
        else if (a === '--cert-dir') { o.certDir = v; i++; }
        else if (a === '--out') { o.out = v; i++; }
        else if (a === '--node-bin') { o.nodeBin = v; i++; }
        else if (a === '--label') { o.label = v; i++; }
        else if (a === '--extra-ca') { o.extraCa = v; i++; }
        else throw new Error('unknown option ' + a);
    }
    ['manifest', 'tsUrl', 'runDir', 'certDir', 'out'].forEach(k => { if (!o[k]) throw new Error('missing --' + k); });
    if (['full', 'slow', 'https'].indexOf(o.phase) < 0) throw new Error('--phase full|slow|https');
    return o;
}

/** Jackett-shaped MOCK answer for the FIXTURE releases (shape of fixtures/providers/jackett/results_ok.json). */
function parserResults(manifest) {
    const tpl = fixtureJson('jackett/results_ok.json').Results[0];
    return manifest.releases.map((r, i) => {
        const x = JSON.parse(JSON.stringify(tpl));
        x.Title = r.title; x.Tracker = 'FIXTURE local tracker'; x.TrackerId = 'fixture-a'; x.TrackerType = 'public';
        x.Guid = 'fixture-guid-' + r.id; x.Details = null; x.Link = null; x.Size = r.size; x.Files = r.files.length;
        x.Seeders = r.seeders; x.Peers = 1; x.InfoHash = r.infohash; x.Languages = [];
        x.MagnetUri = 'magnet:?xt=urn:btih:' + r.infohash + '&dn=' + encodeURIComponent(r.name) + '&tr=' + encodeURIComponent(manifest.announce);
        x.PublishDate = '2024-0' + (i + 1) + '-01T00:00:00';
        return x;
    });
}

function summary(nums) {
    const a = nums.filter(n => typeof n === 'number').sort((x, y) => x - y);
    if (!a.length) return null;
    return { n: a.length, min: a[0], median: a[Math.floor(a.length / 2)], max: a[a.length - 1] };
}

async function main() {
    const o = parseArgs(process.argv.slice(2));
    const manifest = JSON.parse(fs.readFileSync(o.manifest, 'utf8'));
    try { fs.mkdirSync(o.out); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const dir = path.join(o.out, 'work');
    fs.mkdirSync(dir);
    const steps = [], plays = [], started = Date.now();
    let failed = 0;
    const step = async (name, fn) => {
        const t0 = Date.now();
        try {
            const ev = await fn();
            steps.push({ step: name, ok: true, ms: Date.now() - t0, evidence: ev || {} });
            console.log('ok   ' + name + (ev ? '  ' + JSON.stringify(ev) : ''));
            return ev;
        } catch (e) {
            failed++;
            steps.push({ step: name, ok: false, ms: Date.now() - t0, error: String(e && e.message || e) });
            console.log('FAIL ' + name + '  ' + (e && e.message || e));
            return null;
        }
    };
    const runDir = o.runDir;
    const P = { player: path.join(runDir, 'player.sock'), ctl: path.join(runDir, 'player-ctl.sock'), mgvf: path.join(runDir, 'shm', 'mgu-video-cinedrive') };
    let servers = null, parser = null, proxy = null, core = null, u = null, admin = null;
    try {
        // ---- MOCK TMDB (+ unused contract mocks) and the MOCK parser with the real torrents ----
        servers = await startServers({ dir: dir, mediaFile: o.manifest, certDir: o.certDir });
        const results = parserResults(manifest);
        parser = await startMock('jackett', { apiKey: KEYS.jackett, host: '127.0.0.1', extra: (req, res, ctx) => {
            if (!/^\/api\/v2\.0\/indexers\/[^/]+\/results$/.test(ctx.path)) return false;
            const key = ctx.query.apikey !== undefined ? ctx.query.apikey : ctx.query.passkey;
            if (key !== KEYS.jackett) { res.writeHead(401); res.end(); return true; }
            // a parser takes a moment
            setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ Results: results, Indexers: [] })); }, 1200);
            return true;
        } });

        // ---- the REAL TorrServer must answer HTTP before the run starts (any status: auth is on) ----
        const tsUp = await (async () => {
            const http = require('http'), until = Date.now() + 90000;
            for (;;) {
                const r = await new Promise(res => {
                    const mod = /^https:/.test(o.tsUrl) ? require('https') : http;
                    const q = mod.get(Object.assign(require('url').parse(o.tsUrl + '/echo'), { rejectUnauthorized: false }), x => { x.resume(); res(x.statusCode); });
                    q.on('error', e => res(e.code)); q.setTimeout(3000, () => { q.abort(); res('timeout'); });
                });
                if (typeof r === 'number') return r;
                if (Date.now() > until) throw new Error('TorrServer not reachable: ' + r);
                await wait(500);
            }
        })();
        console.log('# TorrServer /echo answered HTTP ' + tsUp);

        // ---- player (other container) and the timing proxy ----
        await waitSocket(P.player, 60000); await waitSocket(P.ctl, 60000);
        const proxyPath = path.join(dir, 'ctl-proxy.sock');
        proxy = await startCtlProxy(proxyPath, P.ctl);

        // ---- REAL Core ----
        const st = path.join(dir, 'state'); fs.mkdirSync(st);
        // Core trusts the TMDB MOCK certificate and (phase https) the desk TorrServer's certificate
        const caFile = path.join(dir, 'fake_ca_bundle.pem');
        fs.writeFileSync(caFile, fs.readFileSync(servers.certFile, 'utf8') + '\n' + (o.extraCa ? fs.readFileSync(o.extraCa, 'utf8') : ''));
        const coreSock = path.join(dir, 'core.sock');
        const coreLog = path.join(o.out, 'core.log');
        const out = fs.openSync(coreLog, 'a');
        core = cp.spawn(o.nodeBin, ['-r', path.join(ROOT, 'dev', 'tmdb_mock_preload.js'), path.join(ROOT, 'services', 'cinedrive-core', 'main.js')], {
            env: Object.assign({}, process.env, { CINEDRIVE_PLATFORM: 'emu', CINEDRIVE_STATE_DIR: st, CINEDRIVE_CORE_SOCK: coreSock,
                CINEDRIVE_PLAYER_CTL_SOCK: proxyPath, CINEDRIVE_LOG_LEVEL: 'DEBUG', NODE_EXTRA_CA_CERTS: caFile, CINEDRIVE_TMDB_KEY: KEYS.tmdb, CINEDRIVE_DEV_TMDB_MOCK: servers.tmdbOrigin }),
            stdio: ['ignore', out, out]
        });
        fs.closeSync(out);
        await waitSocket(coreSock, 30000);
        admin = await connectCore({ path: coreSock, version: 'real-chain' });
        if (o.phase !== 'full') {
            // the wizard is covered by the full phase; here only playback matters
            await admin.call('settings.set', { values: { 'ui.language': 'ru',
                parsers: [{ entryId: 'p-fixture-jackett', type: 'jackett', name: 'FIXTURE Jackett', url: parser.origin, apiKey: KEYS.jackett, enabled: true, priority: 0 }],
                torrservers: [Object.assign({ entryId: 'ts-real', name: 'TorrServer MatriX.152 (desk)', url: o.tsUrl, primary: true },
                    o.phase === 'https' ? {} : { user: KEYS.tsUser, password: KEYS.tsPass })] } });
        }
        console.log('# phase ' + o.phase + (o.label ? ' (' + o.label + ')' : '') + ', node ' + process.version + ', TorrServer ' + o.tsUrl + ', releases ' + manifest.releases.map(r => r.id + '=' + r.infohash.slice(0, 8)).join(' '));

        // ---- REAL UI ----
        const gate = fakeGate();
        u = startUi({ CINEDRIVE_CORE_SOCK: coreSock, CINEDRIVE_PLAYER_SOCK: P.player }, gate);
        const progress = [];
        u.a.core.on('playback.progress', ev => progress.push(Object.assign({ t: Date.now() }, ev)));
        const prepares = [];
        const call1 = u.a.core.call;
        u.a.core.call = function (name, a) {
            if (name !== 'playback.prepare') return call1.apply(null, arguments);
            const rec = { t0: Date.now(), sourceId: a && a.sourceId, fileIndex: a && a.fileIndex };
            prepares.push(rec);
            return call1.apply(null, arguments).then(r => { rec.t1 = Date.now(); rec.status = r.status; rec.file = r.file && r.file.name; rec.files = r.files; return r; },
                e => { rec.t1 = Date.now(); rec.err = (e && e.code) || 'error'; throw e; });
        };
        /** Which FIXTURE release a prepared file belongs to (by the file name in the torrent). */
        const relOfFile = name => manifest.releases.filter(r => r.files.some(f => name && (f.path === name || name.slice(-f.path.length) === f.path || f.path.slice(-name.length) === name)))[0];

        /** Timeline of the last playback.prepare: stages from Core's events, the session.open as the proxy saw it. */
        function timeline() {
            const rec = prepares[prepares.length - 1];
            if (!rec) return null;
            const t1 = rec.t1 || Date.now();
            const evs = progress.filter(e => e.t >= rec.t0 - 5 && e.t <= t1 + 50 && e.sourceId === rec.sourceId);
            const first = {};
            evs.forEach(e => { if (first[e.stage] === undefined) first[e.stage] = e.t - rec.t0; });
            const pre = evs.filter(e => e.stage === 'preloading');
            const open = proxy.state.opens.filter(x => x.tReq >= rec.t0 && x.tReq <= t1 + 50).pop();
            const opening = evs.filter(e => e.stage === 'opening').pop();
            const r = {
                result: rec.err ? 'error ' + rec.err : rec.status, prepareMs: t1 - rec.t0, stagesAtMs: first,
                preload: pre.length ? { events: pre.length, maxPercent: Math.max.apply(null, pre.map(e => e.percent || 0)), maxPeers: Math.max.apply(null, pre.map(e => e.peers || 0)), maxSpeedBps: Math.max.apply(null, pre.map(e => e.speedBps || 0)) } : null
            };
            if (open) {
                r.sessionOpen = { playerReplyMs: open.tPlayer ? open.tPlayer - open.tReq : null, injectedDelayMs: open.injectedDelayMs || 0, ok: open.ok, err: open.err || undefined };
                if (opening) r.sessionOpen.openingEventToReplyMs = open.tRep ? open.tRep - opening.t : null;
                r.sessionOpen.replyToPrepareResultMs = open.tRep ? t1 - open.tRep : null;
            } else r.sessionOpen = null;
            return r;
        }
        function toDetails() {
            for (let i = 0; i < 6 && !/^details:movie:/.test((u.top() || {}).id || ''); i++) u.host.back('e2e');
            if (!/^details:movie:/.test(u.top().id)) u.a.open('details', MOVIE);
            return u.until(() => /^details:movie:/.test(u.top().id) && u.find('det:watch'), 15000, 'movie details');
        }
        /** Waits for the player screen (picking `fileName` or the first video in the file picker on the way). */
        async function toPlayer(fileName, ms) {
            await u.until(() => u.top().id === 'player' || u.top().id === 'files' || (u.top().id === 'sources' && !u.top().model.prep && prepares.length && prepares[prepares.length - 1].err), ms || 120000, 'player or file picker');
            if (u.top().id === 'sources') throw new Error('playback.prepare failed: ' + prepares[prepares.length - 1].err + ' ' + JSON.stringify(timeline()));
            let picked = null;
            if (u.top().id === 'files') {
                const keys = u.keys(/^files:f\d+$/);
                const files = u.top().id === 'files' ? keys : [];
                picked = files[0];
                if (fileName) {
                    // the picker lists what playback.prepare answered with status choose_file
                    const offered = (prepares[prepares.length - 1].files || []).filter(f => f.isVideo && f.name.indexOf(fileName) >= 0)[0];
                    const want = offered && files.indexOf('files:f' + offered.fileIndex) >= 0 ? 'files:f' + offered.fileIndex : null;
                    if (!want) throw new Error('file ' + fileName + ' not in the picker: ' + files.join(','));
                    picked = want;
                }
                u.press(picked);
                await u.until(() => u.top().id === 'player' || (prepares.length && prepares[prepares.length - 1].err), ms || 120000, 'player after the file pick');
                if (u.top().id !== 'player') throw new Error('playback.prepare failed: ' + prepares[prepares.length - 1].err + ' ' + JSON.stringify(timeline()));
            }
            return { pl: u.top(), picked: picked };
        }
        /** Playing + picture + position advancing; evidence with the MGVF frame. */
        async function playingCheck(pl, label, t0) {
            await u.until(() => pl.model.state === 'Playing' && pl.model.videoPath, 90000, label + ': Playing + video path (state ' + pl.model.state + ', phase ' + pl.model.phase + ', error ' + JSON.stringify(pl.model.error) + ')');
            const tPlaying = Date.now();
            const p0 = pl.model.posMs;
            await u.until(() => pl.model.posMs >= p0 + 1500, 30000, label + ': position advancing from ' + p0);
            const ops = u.lines().filter(l => /^VIDEO /.test(l));
            const fi = frameInfo(P.mgvf, path.join(o.out, 'frame_' + label.replace(/[^a-z0-9]+/gi, '_') + '.png'));
            assert.strictEqual(fi.status, 'frame', 'MGVF frame from the real player');
            assert.ok(fi.meanY > 16, 'not a black picture (meanY ' + fi.meanY + ')');
            assert.strictEqual(ops.length, 1, 'op 19 in the frame');
            // decode rate over 3 s from the player's own counters (UI socket status): the clock runs on even
            // when a starved decoder drops frames, so the position alone does not prove the picture keeps up
            const st = () => u.a.player.ensure().then(c => c.status()).catch(e => ({ error: e && e.code }));
            const s1 = await st(), ta = Date.now(); await wait(3000); const s2 = await st(), tb = Date.now();
            const fr = (s, k) => (s && s.frames && typeof s.frames[k] === 'number' ? s.frames[k] : null);
            const rate = k => (fr(s1, k) !== null && fr(s2, k) !== null ? Math.round((fr(s2, k) - fr(s1, k)) * 10000 / (tb - ta)) / 10 : null);
            const decode = { shownFps: rate('shown'), decodedFps: rate('decoded'), droppedPerS: rate('dropped'), frames: s2.frames, decoder: s2.decoder, bufferedMs: s2.bufferedMs, error: s2.error };
            return { pressToPlayingMs: t0 ? tPlaying - t0 : undefined, posFrom: p0, posNow: pl.model.posMs, durationMs: pl.model.durationMs, mgvf: fi, decode: decode };
        }
        /** Since 0.1.4 «Смотреть» / «Продолжить» only list the sources: wait for the list, check that nothing starts. */
        async function listOnly(button) {
            const n0 = prepares.length;
            u.press(button);
            await u.until(() => u.top().id === 'sources', 20000, 'sources');
            assert.ok(!u.find('src:manual'), 'no «Выбрать вручную»: nothing is about to start by itself');
            await u.until(() => u.top().model.status === 'done' && u.keys(/^src:\d+$/).length > 0, 30000, 'source rows');
            await wait(1000); await u.settle(2);
            assert.strictEqual(u.top().id, 'sources', 'still the list 1 s after the search');
            assert.strictEqual(prepares.length, n0, 'no playback.prepare without a press');
        }
        /** «Смотреть», then the first source of the list, as a viewer. */
        async function watchFirst(label) {
            await toDetails();
            await listOnly('det:watch');
            const t0 = Date.now(), n0 = prepares.length;
            u.press('src:0');
            await u.until(() => prepares.length > n0, 30000, 'the press started a playback.prepare');
            const tp = await toPlayer(null);
            const tl = timeline();
            const file = prepares[prepares.length - 1].file;
            const rel = relOfFile(file);
            const chk = await playingCheck(tp.pl, label, t0);
            const rec = { label: label, release: rel ? rel.id : '?', file: file, timeline: tl, play: chk, picked: tp.picked };
            plays.push(rec);
            return rec;
        }
        async function manual(label, relId, fileName, before) {
            await toDetails();
            const rel = manifest.releases.filter(r => r.id === relId)[0];
            await listOnly('det:watch');
            const top = u.top();
            const s = Array.from(top.model.byId.values()).filter(x => x.title === rel.title)[0];
            assert.ok(s, 'release ' + relId + ' in the list');
            if (before) await before();
            const t0 = Date.now();
            top.play(s);
            const tp = await toPlayer(fileName);
            const tl = timeline();
            const chk = await playingCheck(tp.pl, label, t0);
            const rec = { label: label, release: relId, file: prepares[prepares.length - 1].file, timeline: tl, play: chk, picked: tp.picked };
            plays.push(rec);
            return rec;
        }
        async function seekTo(pl, targetMs) {
            // like a user: «+30»/«+10»/«−30»/«−10» presses until within 10 s of the target
            for (let i = 0; i < 12; i++) {
                const d = targetMs - pl.model.posMs;
                if (Math.abs(d) < 8000) break;
                u.press(d >= 30000 ? 'pl:fwd2' : d > 0 ? 'pl:fwd' : d <= -30000 ? 'pl:rew2' : 'pl:rew');
                await wait(150); await u.settle(1);
            }
            await u.until(() => pl.model.state === 'Playing', 30000, 'Playing after the seek (state ' + pl.model.state + ')');
            const p = pl.model.posMs;
            await u.until(() => pl.model.posMs >= p + 1000, 20000, 'position advancing after the seek');
            return pl.model.posMs;
        }
        const ping = async (n, every) => {
            const r = [];
            for (let i = 0; i < n; i++) { r.push(await proxy.ping(10000)); await wait(every); }
            return { samples: r.length, latencyMs: summary(r.map(x => x.ms)), errors: r.filter(x => x.error).length, states: r.map(x => x.state).filter((v, i, a) => a.indexOf(v) === i) };
        };
        const back = async () => { u.host.back('e2e'); await u.settle(4); };

        if (o.phase === 'full') {
            await step('first run: the wizard opens', async () => {
                await u.until(() => u.top() && u.top().id === 'wizard', 15000, 'wizard');
                return { top: u.top().id };
            });
            await step('wizard: Jackett-shaped MOCK parser + the REAL TorrServer (address, login, password typed) -> Home', async () => {
                u.press('wz:lang:ru'); await u.until(() => u.top().model.step === 'how', 5000, 'step how');
                u.press('wz:full'); await u.until(() => u.top().model.step === 'parser', 8000, 'step parser');
                for (let i = 0; i < 3 && u.top().model.pType !== 'jackett'; i++) { u.press('wz:p:type'); await u.settle(1); }
                u.press('wz:p:url'); await u.settle(); await u.type(parser.origin);
                u.press('wz:p:key'); await u.settle(); await u.type(KEYS.jackett);
                u.press('wz:next'); await u.until(() => u.top().model.step === 'ts', 15000, 'step ts');
                u.press('wz:ts:url'); await u.settle(); await u.type(o.tsUrl);
                u.press('wz:ts:user'); await u.settle(); await u.type(KEYS.tsUser);
                u.press('wz:ts:pass'); await u.settle(); await u.type(KEYS.tsPass);
                u.press('wz:next'); await u.until(() => u.top().model.step === 'prefs', 20000, 'step prefs (wizard checks the TorrServer)');
                u.press('wz:next'); await u.until(() => u.top().model.step === 'finish', 5000, 'step finish');
                u.press('wz:go'); await u.until(() => u.top().id === 'home', 5000, 'home');
                const s = await admin.call('settings.get', {});
                return { parsers: s.values.parsers.map(p => p.type), torrserver: s.values.torrservers[0].url };
            });
        } else {
            await step(o.phase + ' phase: configured through settings.set (wizard covered by the full phase); Home', async () => {
                await u.until(() => u.top() && u.top().id === 'home', 20000, 'home');
                return { top: u.top().id };
            });
        }
        await step('settings.test: TMDB MOCK, parser MOCK, REAL TorrServer', async () => {
            const s = await admin.call('settings.get', {});
            const r1 = await admin.call('settings.test', { kind: 'tmdb' });
            const r2 = await admin.call('settings.test', { kind: 'parser', entryId: s.values.parsers[0].entryId });
            const r3 = await admin.call('settings.test', { kind: 'torrserver', entryId: s.values.torrservers[0].entryId });
            assert.strictEqual(r3.status, 'ok', 'torrserver ' + JSON.stringify(r3));
            const d = await admin.call('diag.status', {});
            return { tmdb: r1.status, parser: r2.status, torrserver: r3.status, torrserverVersion: r3.version, latencyMs: r3.latencyMs, playerCtl: d.player && d.player.ctl };
        });
        if (o.phase === 'full') {
            await step('home: TMDB rows with posters', async () => {
                await u.until(() => u.keys(/^row:/).length > 3, 20000, 'row cards');
                await u.until(() => u.link.sent.some(m => m.type === 'image'), 20000, 'a picture uploaded');
                return { cards: u.keys(/^row:/).length };
            });
            await step('search «General» -> Details of the movie', async () => {
                u.press('rail:search'); await u.until(() => u.top().id === 'search', 5000, 'search');
                u.press('search:field'); await u.settle();
                const kb = u.top();
                if (kb.osk.layout !== 'en') kb.press([].concat.apply([], kb.osk.keys()).filter(k => k.id === 'layout')[0]);
                await u.type('General');
                await u.until(() => u.top().id === 'search' && u.keys(/^search:c\d+$/).length > 0, 15000, 'results');
                const items = u.top().model.items, cards = u.keys(/^search:c\d+$/);
                u.press(cards[items.findIndex(x => x.tmdbType === 'movie' && x.tmdbId === MOVIE.tmdbId)]);
                await u.until(() => /^details:movie:/.test(u.top().id) && u.find('det:watch'), 15000, 'movie details');
                await u.until(() => u.find('det:title') && u.find('det:title').props.text, 5000, 'title');
                return { screen: u.top().id, title: u.find('det:title').props.text };
            });
            let first = null;
            await step('«Смотреть», the first source: add -> metadata -> preload from the REAL swarm -> session.open -> Playing, frame, position', async () => {
                first = await watchFirst('first_1');
                return first;
            });
            const pl = () => u.top();
            await step('pause / resume on the OSD', async () => {
                assert.strictEqual(pl().id, 'player');
                u.press('pl:toggle'); await u.until(() => pl().model.state === 'Paused', 10000, 'Paused');
                const at = pl().model.posMs; await wait(1500); await u.settle();
                assert.ok(Math.abs(pl().model.posMs - at) < 400, 'position held ' + at + ' -> ' + pl().model.posMs);
                u.press('pl:toggle'); await u.until(() => pl().model.state === 'Playing', 10000, 'Playing');
                const p = pl().model.posMs; await u.until(() => pl().model.posMs >= p + 1000, 15000, 'advancing after resume');
                return { pausedAt: at, resumedTo: pl().model.posMs };
            });
            await step('seek forward +30 s and back −30 s (OSD buttons)', async () => {
                const p0 = pl().model.posMs;
                u.press('pl:fwd2'); await wait(200); await u.settle(1);
                await u.until(() => pl().model.state === 'Playing' && pl().model.posMs >= p0 + 25000, 30000, 'after +30 (pos ' + pl().model.posMs + ', state ' + pl().model.state + ')');
                const fwd = pl().model.posMs;
                const f1 = frameInfo(P.mgvf, path.join(o.out, 'frame_after_fwd.png'));
                u.press('pl:rew2'); await wait(200); await u.settle(1);
                await u.until(() => pl().model.state === 'Playing' && pl().model.posMs <= fwd - 20000, 30000, 'after −30 (pos ' + pl().model.posMs + ')');
                const bk = pl().model.posMs;
                await u.until(() => pl().model.posMs >= bk + 1000, 15000, 'advancing after −30');
                return { from: p0, afterFwd: fwd, afterBack: bk, frameAfterFwd: { meanY: f1.meanY, seq: f1.seq } };
            });
            let saved = 0;
            await step('stop at ~40 s (Back): progress saved in Core', async () => {
                // past Core's 30 s «Продолжить» threshold (library.js CONTINUE_MIN_MS) with a margin
                await seekTo(pl(), 42000);
                await u.until(() => pl().model.posMs >= 34000, 20000, 'position past 34 s (now ' + pl().model.posMs + ')');
                await wait(800); await u.settle();
                await back();
                const r = await admin.call('library.progress.get', { item: MOVIE });
                assert.strictEqual(r.found, true); saved = r.posMs;
                return { posMs: r.posMs, durationMs: r.durationMs, top: u.top().id };
            });
            await step('resume from the saved position («Продолжить» on Details)', async () => {
                await toDetails();
                await u.until(() => u.find('det:continue'), 15000, '«Продолжить»');
                await listOnly('det:continue');
                const t0 = Date.now(), n0 = prepares.length;
                u.press('src:0');
                await u.until(() => prepares.length > n0, 30000, 'the press started a playback.prepare');
                const tp = await toPlayer(null);
                const tl = timeline();
                await u.until(() => tp.pl.model.state === 'Playing' && tp.pl.model.posMs > 0, 90000, 'Playing');
                const at = tp.pl.model.posMs;
                assert.ok(at >= saved - 3000, 'resumed at ' + at + ' (saved ' + saved + ')');
                const chk = await playingCheck(tp.pl, 'resume', t0);
                plays.push({ label: 'resume', timeline: tl, play: chk });
                return { saved: saved, resumedAt: at, timeline: tl, play: chk };
            });
            await step('seek near the end (MP4 with moov at the end if the first source is A) -> Ended', async () => {
                const p = pl(), dur = p.model.durationMs;
                assert.ok(dur > 30000, 'duration ' + dur);
                const at = await seekTo(p, dur - 12000);
                await u.until(() => p.model.state === 'Ended' || p.model.phase === 'ended', 40000, 'Ended (pos ' + p.model.posMs + '/' + dur + ', state ' + p.model.state + ')');
                return { release: first && first.release, durationMs: dur, seekedTo: at, end: p.model.state };
            });
            await step('repeat open twice in a row («Смотреть», Back, «Смотреть», Back)', async () => {
                await back();
                const a = await watchFirst('repeat_1'); await back();
                const b = await watchFirst('repeat_2'); await back();
                return { first: a.timeline, second: b.timeline, firstPressToPlayingMs: a.play.pressToPlayingMs, secondPressToPlayingMs: b.play.pressToPlayingMs };
            });
            const doneRel = {};
            await step('«Смотреть» -> MKV release (B)', async () => { const r = await manual('manual_B_mkv', 'B'); doneRel.B = 1; await back(); return r; });
            await step('manual path: two-file release (C) -> file picker -> Part 2 (smaller than the preload size: no stall wait)', async () => {
                const r = await manual('manual_C_part2', 'C', 'Part.2');
                await back();
                assert.ok(r.timeline.prepareMs < 10000, 'prepare ' + JSON.stringify(r.timeline));
                return r;
            });
            await step('manual path: MP4 with moov at the end (A): play, seek near the end', async () => {
                const r = await manual('manual_A_mp4', 'A');
                const p = pl();
                const at = await seekTo(p, p.model.durationMs - 12000);
                const fi = frameInfo(P.mgvf, path.join(o.out, 'frame_A_near_end.png'));
                await u.until(() => p.model.state === 'Ended', 40000, 'Ended (pos ' + p.model.posMs + ')');
                await back();
                return { timeline: r.timeline, pressToPlayingMs: r.play.pressToPlayingMs, nearEndPos: at, nearEndFrameMeanY: fi.meanY, end: 'Ended' };
            });
        }

        if (o.phase === 'https') {
            const pl = () => u.top();
            await step('https TorrServer (address by IP, no login, like the car): «Смотреть» plays through Core\'s relay', async () => {
                const r = await watchFirst('https_first');
                const d = await admin.call('diag.status', {});
                assert.strictEqual(d.player.lastPrepare.code, 'ok');
                assert.strictEqual(d.player.lastPrepare.relay, true, 'lastPrepare.relay');
                return { play: r, lastPrepare: d.player.lastPrepare };
            });
            await step('https: Range passes through the relay: same status, Content-Range and bytes as TorrServer itself', async () => {
                const file = prepares[prepares.length - 1].file, rel = relOfFile(file);
                const size = rel.files.filter(f => f.path === file || f.path.slice(-file.length) === file || file.slice(-f.path.length) === f.path)[0].length;
                const read = (url, from, to) => new Promise((resolve, reject) => {
                    const q = require(/^https:/.test(url) ? 'https' : 'http').get(Object.assign(require('url').parse(url), { agent: false, ca: o.extraCa ? fs.readFileSync(o.extraCa) : undefined, headers: { Range: 'bytes=' + from + '-' + to } }), res => {
                        const c = []; res.on('data', x => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, range: res.headers['content-range'], body: Buffer.concat(c) })); res.on('error', reject);
                    });
                    q.on('error', reject);
                });
                const direct = o.tsUrl + '/stream/x?link=' + rel.infohash + '&index=1&play';
                const ev = [];
                for (const from of [0, 1234567, size - 5000]) {
                    const a = await read(proxy.state.lastUrl, from, from + 4095), b = await read(direct, from, from + 4095);
                    assert.strictEqual(a.status, 206);
                    assert.strictEqual(a.range, 'bytes ' + from + '-' + (from + 4095) + '/' + size);
                    assert.strictEqual(b.range, a.range);
                    assert.ok(a.body.length === 4096 && a.body.equals(b.body), 'same bytes at ' + from);
                    ev.push(a.range);
                }
                return { ranges: ev };
            });
            await step('https: seek +30 s and −30 s, then near the end -> Ended', async () => {
                const p0 = pl().model.posMs;
                u.press('pl:fwd2'); await wait(200); await u.settle(1);
                await u.until(() => pl().model.state === 'Playing' && pl().model.posMs >= p0 + 25000, 30000, 'after +30 (pos ' + pl().model.posMs + ')');
                const fwd = pl().model.posMs, f1 = frameInfo(P.mgvf, path.join(o.out, 'frame_https_after_fwd.png'));
                assert.ok(f1.meanY > 16, 'not a black picture after the seek');
                u.press('pl:rew2'); await wait(200); await u.settle(1);
                await u.until(() => pl().model.state === 'Playing' && pl().model.posMs <= fwd - 20000, 30000, 'after −30 (pos ' + pl().model.posMs + ')');
                const bk = pl().model.posMs;
                const at = await seekTo(pl(), pl().model.durationMs - 12000);
                await u.until(() => pl().model.state === 'Ended', 40000, 'Ended (pos ' + pl().model.posMs + ')');
                await back();
                return { from: p0, afterFwd: fwd, frameAfterFwd: { meanY: f1.meanY, seq: f1.seq }, afterBack: bk, nearEnd: at };
            });
            await step('https: MP4 with moov at the end (A) through the relay', async () => {
                const r = await manual('https_manual_A_mp4', 'A');
                await back();
                return r;
            });
            await step('https: the player never got an https URL or credentials, only Core\'s loopback relay', async () => {
                const l = proxy.state.opens;
                assert.ok(l.length >= 2, 'session.open calls ' + l.length);
                l.forEach(x => assert.ok(x.scheme === 'http' && x.loopback && !x.auth && x.ok, JSON.stringify({ scheme: x.scheme, loopback: x.loopback, auth: x.auth, err: x.err })));
                assert.ok(fs.readFileSync(coreLog, 'utf8').indexOf(proxy.state.lastUrl.split('/')[4]) < 0, 'relay token in the Core log');
                return { opens: l.length };
            });
        }
        // ---- ctl timeout paths (full and slow) ----
        if (o.phase !== 'https') {
        await step('ctl connection made by the sources-screen warmup (timeoutMs 1500): prepare', async () => {
            const c0 = proxy.state.connections;
            proxy.dropClient(); await wait(300);
            const r = await manual('warmup_path', 'A', null, async () => {
                assert.ok(proxy.state.connections > c0, 'sources.find warmup reconnected before the prepare (connections ' + c0 + ' -> ' + proxy.state.connections + ')');
            });
            await back();
            return { connectionsBefore: c0, connectionsAfter: proxy.state.connections, timeline: r.timeline, pressToPlayingMs: r.play.pressToPlayingMs };
        });
        await step('ctl connection made by playback.prepare itself (timeoutMs 3000): prepare', async () => {
            const r = await manual('prepare_connect_path', 'A', null, async () => { proxy.dropClient(); await wait(300); });
            await back();
            return { connections: proxy.state.connections, timeline: r.timeline, pressToPlayingMs: r.play.pressToPlayingMs };
        });
        await step('player control-loop latency while playing (status pings on the live ctl connection, every 200 ms)', async () => {
            const r = await manual('ping_session', 'B');
            const lat = await ping(25, 200);
            await back();
            const lat2 = await ping(10, 100);
            return { whilePlaying: lat, afterStop: lat2, pressToPlayingMs: r.play.pressToPlayingMs };
        });
        await step('quick re-open: Back from a playing session and «Смотреть» at once (stop + session.open race)', async () => {
            const a = await manual('quick_reopen_1', 'B');
            u.host.back('e2e'); u.host.back('e2e');               // player, sources: straight to Details, no settling
            const b = await watchFirst('quick_reopen_2');
            await back();
            return { first: a.timeline.sessionOpen, second: b.timeline, secondPressToPlayingMs: b.play.pressToPlayingMs };
        });
        if (o.phase === 'full') {
            // artificial: the proxy holds the player's reply to session.open (shows the budget each path has)
            const probe = async (label, delay, viaPrepare) => {
                proxy.state.delayOpenReplyMs = 0;
                await toDetails();
                const rel = manifest.releases.filter(r => r.id === 'A')[0];
                if (!viaPrepare) { proxy.dropClient(); await wait(300); }
                await listOnly('det:watch');
                if (viaPrepare) { proxy.dropClient(); await wait(300); }
                proxy.state.delayOpenReplyMs = delay;
                const top = u.top(), n0 = prepares.length;
                top.play(Array.from(top.model.byId.values()).filter(x => x.title === rel.title)[0]);
                await u.until(() => prepares.length > n0 && prepares[prepares.length - 1].t1, 60000, 'prepare answered');
                const tl = timeline();
                proxy.state.delayOpenReplyMs = 0;
                await u.settle(2);
                const toast = u.top().id === 'sources' ? (u.top().model.note || '') : '';
                if (u.top().id === 'player') await back();
                await back();
                return { label: label, delayMs: delay, result: tl.result, prepareMs: tl.prepareMs, sessionOpen: tl.sessionOpen, uiNote: toast };
            };
            await step('ARTIFICIAL delay of the player reply: which session.open budget each path really has', async () => {
                const r = [];
                r.push(await probe('warmup conn, reply +1200 ms', 1200, false));
                r.push(await probe('warmup conn, reply +2000 ms', 2000, false));
                r.push(await probe('prepare conn, reply +2000 ms', 2000, true));
                r.push(await probe('prepare conn, reply +3500 ms', 3500, true));
                return { probes: r };
            });
        } else {
            await step('three «Смотреть» in a row on the slow player', async () => {
                const r = [];
                for (let i = 1; i <= 3; i++) { const x = await watchFirst('slow_repeat_' + i); r.push({ timeline: x.timeline, pressToPlayingMs: x.play.pressToPlayingMs, meanY: x.play.mgvf.meanY }); await back(); }
                return { runs: r };
            });
        }
        }
        await step('logs: no secret (TMDB key, parser key, TorrServer password) in the Core log', async () => {
            const logs = fs.readFileSync(coreLog, 'utf8');
            const leaks = [KEYS.tmdb, KEYS.jackett, KEYS.tsPass].filter(k => logs.indexOf(k) >= 0);
            assert.deepStrictEqual(leaks, []);
            return { bytes: logs.length };
        });
        await step('UI stayed up: no error logged by the app', async () => {
            const errs = u.warns.filter(w => /^ERROR/.test(w));
            assert.deepStrictEqual(errs, []);
            return { warnings: u.warns.length, sample: u.warns.slice(0, 5) };
        });
    } catch (e) {
        failed++;
        steps.push({ step: 'harness', ok: false, error: String(e && e.stack || e) });
        console.log('FAIL harness  ' + (e && e.stack || e));
    } finally {
        if (u) u.stop();
        if (admin) admin.close();
        if (core && core.exitCode === null) { core.kill('SIGTERM'); await wait(500); }
        if (proxy) await proxy.close();
        if (parser) await parser.close();
        if (servers) await servers.close();
    }
    const opens = proxy ? proxy.state.opens.map(x => ({ playerReplyMs: x.tPlayer ? x.tPlayer - x.tReq : null, coreSawReplyAfterMs: x.tRep ? x.tRep - x.tReq : null, injectedDelayMs: x.injectedDelayMs || 0, ok: x.ok, err: x.err || undefined })) : [];
    const report = {
        when: new Date().toISOString(), phase: o.phase, label: o.label, node: process.version, passed: steps.filter(s => s.ok).length, failed: failed,
        ms: Date.now() - started, steps: steps, plays: plays,
        sessionOpen: { all: opens, playerReplyMs: summary(opens.filter(x => !x.injectedDelayMs).map(x => x.playerReplyMs)) },
        ctlEvents: proxy ? proxy.state.events.map(e => ({ t: e.t - started, ev: e.ev, n: e.n })) : []
    };
    fs.writeFileSync(path.join(o.out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('\nreal-chain ' + o.phase + ': pass ' + report.passed + ', fail ' + failed + ' (' + report.ms + ' ms); session.open player reply ms ' + JSON.stringify(report.sessionOpen.playerReplyMs));
    process.exitCode = failed ? 1 : 0;
    setTimeout(() => process.exit(process.exitCode), 500).unref();
}

module.exports = { parserResults: parserResults };      // car_film.js

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
