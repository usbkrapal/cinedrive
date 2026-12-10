// SPDX-License-Identifier: MIT
'use strict';
// ADR-0034 diagnostics: the event-loop stall monitor, TLS facts and body pacing per relay, slow
// progress saves, diag.status.relay (strict contract) and the report's status.relay. FAKE https
// upstream with a throwaway certificate and FIXTURE credentials; no real server, no car.
const assert = require('assert'), http = require('http'), https = require('https'), path = require('path');
const { describe, it, before, after, beforeEach, afterEach } = require('../../../test/run');
const tmp = require('../../../test/lib/tmp');
const { makeFakeCert } = require('../../networking/test/fake_tls');
const { createLogger, createMemorySink, createLogRing } = require('../../log/log');
const { createLoopMonitor } = require('../../log/loop_monitor');
const { createStreamProxy } = require('../stream_proxy');
const { createCore } = require('../core_service');
const { connectCore } = require('../../core_api/core_client');
const { relayPart } = require('../report_compose');
const H = require('../../networking/http');

const AUTH = 'Basic ' + Buffer.from('fixture-user:FIXTURE-fake-password').toString('base64');
const CHUNK = Buffer.alloc(64 * 1024, 5);

/** FAKE upstream: /gap sends a chunk, waits gapMs, sends another; /plain sends 256 KiB at once. */
function startUpstream(cert, gapMs) {
    const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
        if (req.headers.authorization !== AUTH) { res.writeHead(401, { 'content-length': '0' }); res.end(); return; }
        if (req.url.indexOf('/gap') === 0) {
            res.writeHead(200, { 'content-length': String(CHUNK.length * 2) });
            res.write(CHUNK);
            setTimeout(() => res.end(CHUNK), gapMs);
            return;
        }
        res.writeHead(200, { 'content-length': String(CHUNK.length * 4) });
        res.end(Buffer.concat([CHUNK, CHUNK, CHUNK, CHUNK]));
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server: server, origin: 'https://127.0.0.1:' + server.address().port })));
}
function get(url) {
    return new Promise((resolve, reject) => {
        http.get(Object.assign(require('url').parse(url), { agent: false }), res => { let n = 0; res.on('data', c => { n += c.length; }); res.on('end', () => resolve({ status: res.statusCode, bytes: n })); }).on('error', reject);
    });
}
const busy = ms => { const end = Date.now() + ms; while (Date.now() < end) { /* block the loop */ } };

describe('ADR-0034: loop stall monitor', () => {
    it('reports stalls over the threshold, logs at most one line per rateMs with the count in between', () => {
        let now = 0;
        const sink = createMemorySink();
        const seen = [];
        const m = createLoopMonitor({ log: createLogger({ sink: sink }), clock: () => now, intervalMs: 250, thresholdMs: 500, rateMs: 10000,
            fields: () => ({ relays: 2 }), onStall: s => seen.push(s.ms) });
        m.start();
        now += 260; m.tick();                     // on time
        now += 1250; m.tick();                    // 1000 ms late
        now += 900; m.tick();                     // 650 ms late, within 10 s of the last line
        now += 20000; m.tick();                   // 19750 ms late: a new line with more: 1
        m.stop();
        assert.deepStrictEqual(seen, [1000, 650, 19750]);
        const st = m.stats();
        assert.strictEqual(st.count, 3);
        assert.strictEqual(st.maxMs, 19750);
        const recs = sink.records().filter(r => r.msg === 'loop stall');
        assert.strictEqual(recs.length, 2);
        assert.strictEqual(recs[0].ms, 1000);
        assert.strictEqual(recs[0].relays, 2);
        assert.strictEqual(recs[1].more, 1);
        assert.strictEqual(recs[0].lvl, 'WARN');
    });
    it('a real blocked loop is seen', async () => {
        const seen = [];
        const m = createLoopMonitor({ intervalMs: 50, thresholdMs: 200, onStall: s => seen.push(s.ms) });
        m.start();
        await new Promise(r => setTimeout(r, 60));
        busy(500);
        await new Promise(r => setTimeout(r, 120));
        m.stop();
        assert.ok(seen.some(ms => ms >= 250), JSON.stringify(seen));
    });
});

describe('ADR-0034: TLS facts and pacing per relay', () => {
    const cert = makeFakeCert();
    let up;
    before(async () => { if (cert) up = await startUpstream(cert, 700); });
    after(() => { if (up) up.server.close(); });

    it('http.stream() reports the TLS protocol, cipher and resumption of an https response', async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const r = await H.stream({ url: up.origin + '/plain', headers: { authorization: AUTH }, ca: cert.cert, agent: new https.Agent({ keepAlive: false }) });
        r.body.resume();
        assert.ok(/^TLSv1\.[23]$/.test(r.tls.protocol), r.tls.protocol);
        assert.ok(/^[A-Za-z0-9_-]+$/.test(r.tls.cipher), r.tls.cipher);
        assert.strictEqual(typeof r.tls.resumed, 'boolean');
        await new Promise(res => r.body.on('end', res));
    });
    it("the 'stream proxy relay' line has tls, cipher, resumed, maxGapMs and kbps; never the URL or token", async function () {
        if (!cert) { this.skip && this.skip(); return; }
        const sink = createMemorySink();
        const p = createStreamProxy({ log: createLogger({ sink: sink }), ca: cert.cert });
        try {
            const r = await p.register({ url: up.origin + '/gap?link=FIXTUREHASH', headers: { Authorization: AUTH } });
            const g = await get(r.url);
            assert.strictEqual(g.bytes, CHUNK.length * 2);
            await new Promise(res => setTimeout(res, 50));
            const rec = sink.records().filter(x => x.msg === 'stream proxy relay').pop();
            assert.ok(rec, 'relay line');
            assert.ok(/^TLSv1\.[23]$/.test(rec.tls));
            assert.ok(rec.cipher && rec.resumed !== undefined);
            assert.ok(rec.maxGapMs >= 500 && rec.maxGapMs < 3000, 'the 700 ms pause shows: ' + rec.maxGapMs);
            assert.ok(rec.kbps > 0);
            const last = p.stats().last;
            assert.strictEqual(last.maxGapMs, rec.maxGapMs);
            assert.strictEqual(last.tls, rec.tls);
            assert.ok(sink.text().indexOf(r.token) < 0 && sink.text().indexOf('FIXTUREHASH') < 0 && sink.text().indexOf('/gap') < 0);
        } finally { await p.close(); }
    });
});

describe('ADR-0034: diag.status.relay, slow saves and the report', () => {
    let dir, core, c, ring, sink;
    beforeEach(() => { dir = tmp.mkdtemp('cd-relaydiag-'); });
    afterEach(async () => { if (c) c.close(); c = null; if (core) await core.stop(); core = null; tmp.rmrf(dir); });
    async function boot(extra) {
        ring = createLogRing(300);
        sink = createMemorySink();
        core = createCore(Object.assign({ stateDir: path.join(dir, 'state'), socketPath: path.join(dir, 'core.sock'), allowAnyPeer: true, version: '0.1.6-test',
            http: { request: () => Promise.reject(Object.assign(new Error('no network in this test'), { code: 'ENET' })) },
            reportRelayUrl: 'https://report-relay.fake.test/report', logRing: ring, dnsStatus: () => ({ lease: false, dnsServers: 0, source: 'system' }),
            log: createLogger({ name: 'core', level: 'DEBUG', sink: ring.tee(sink) }) }, extra || {}));
        await core.start();
        c = await connectCore({ path: path.join(dir, 'core.sock'), strict: true, version: 'relay-diag-test' });
    }

    it('diag.status carries relay (strict contract): mode, stalls of Core loop, slow saves', async () => {
        await boot();
        const item = { tmdbType: 'movie', tmdbId: 603 };
        // a progress save that blocks Core's loop for 300 ms (as a slow fsync would)
        const real = core.library.progressSave;
        core.library.progressSave = a => { busy(300); return real(a); };
        await c.call('library.progress.save', { item: item, posMs: 60000, durationMs: 600000, title: 'FIXTURE', durable: false });
        core.library.progressSave = real;
        await new Promise(r => setTimeout(r, 300));
        const d = await c.call('diag.status', {});
        assert.ok(d.relay, 'relay part');
        assert.strictEqual(d.relay.mode, 'child');
        assert.strictEqual(d.relay.restarts, 0);
        assert.strictEqual(d.relay.slowSaves.count, 1);
        assert.ok(d.relay.slowSaves.maxMs >= 290);
        const slow = sink.records().filter(r => r.msg === 'progress.save slow');
        assert.strictEqual(slow.length, 1);
        assert.strictEqual(slow[0].durable, false);
        assert.strictEqual(typeof d.relay.loop.count, 'number');
    });
    it('the timing of a progress save includes the selection-history record it writes', async () => {
        await boot();
        const item = { tmdbType: 'movie', tmdbId: 604 };
        const real = core.playback.onProgressSaved;
        let seen = null;
        core.playback.onProgressSaved = (it, pos, durable) => { seen = durable; busy(300); };
        try {
            await c.call('library.progress.save', { item: item, posMs: 130000, durationMs: 600000, title: 'FIXTURE', durable: false });
        } finally { core.playback.onProgressSaved = real; }
        assert.strictEqual(seen, false, 'the periodic save is passed on as not durable');
        const d = await c.call('diag.status', {});
        assert.strictEqual(d.relay.slowSaves.count, 1);
        assert.ok(d.relay.slowSaves.maxMs >= 290);
    });
    it("Core's idle maintenance runs deferred compactions only once no film plays", async () => {
        await boot();
        const item = { tmdbType: 'movie', tmdbId: 605 };
        core.activity.periodicSave();
        for (let i = 0; i < 600; i++) core.library.progressSave({ item: item, posMs: i * 1000, durationMs: 600000, title: 'FIXTURE', durable: false });
        const tc = core.library.collections.timecodes;
        assert.ok(tc.logLines >= 600, 'deferred while playing');
        assert.strictEqual(core.maintain(), 0, 'a film plays: nothing');
        core.activity.durableSave();
        assert.ok(core.maintain() >= 2, 'timecodes and history compacted');
        assert.ok(tc.logLines < 10);
        assert.ok(sink.records().some(r => r.msg === 'storage compacted while idle'));
    });
    it('Core loop stalls are counted with the number of open relays', async () => {
        await boot({ stallMs: 150 });
        await new Promise(r => setTimeout(r, 300));
        busy(700);
        await new Promise(r => setTimeout(r, 400));
        const d = await c.call('diag.status', {});
        assert.ok(d.relay.loop.count >= 1, JSON.stringify(d.relay.loop));
        assert.ok(d.relay.loop.maxMs >= 300);
        assert.ok(d.relay.loop.lastAgoS >= 0);
        const st = sink.records().filter(r => r.msg === 'loop stall');
        assert.ok(st.length >= 1 && st[0].relays === 0);
    });
    it('the report has status.relay, a whitelist without URLs or tokens', async () => {
        await boot();
        const p = await c.call('report.preview', { kind: 'manual', origin: 'diagnostics' });
        const body = JSON.parse(p.text);
        assert.ok(body.status.relay, 'status.relay');
        assert.strictEqual(body.status.relay.mode, 'child');
        assert.deepStrictEqual(Object.keys(body.status.relay.loop).sort().slice(0, 2), ['count', 'maxMs']);
        const part = relayPart({ mode: 'child', restarts: 1, relays: 1, rssMB: 31, tls12: true, why: 'https://x.fake.test/a',
            last: { result: 'ok', status: 206, bytes: 10, ms: 5, maxGapMs: 3000, kbps: 2100, tls: 'TLSv1.3', cipher: 'TLS_AES_128_GCM_SHA256', resumed: true, agoS: 4, url: 'http://127.0.0.1:1/s/' + 'a'.repeat(64) },
            loop: { count: 2, maxMs: 1800, lastMs: 900, lastAgoS: 3 }, relayLoop: { count: 0, maxMs: 0 }, slowSaves: { count: 1, maxMs: 1700 } });
        const text = JSON.stringify(part);
        assert.ok(text.indexOf('127.0.0.1') < 0 && text.indexOf('aaaa') < 0 && text.indexOf('fake.test') < 0, text);
        assert.strictEqual(part.last.tls, 'TLSv1.3');
        assert.strictEqual(part.last.maxGapMs, 3000);
        assert.strictEqual(part.loop.lastMs, 900);
        assert.strictEqual(part.why, undefined);
    });
});
