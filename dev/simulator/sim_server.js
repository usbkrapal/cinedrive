// SPDX-License-Identifier: MIT
'use strict';
// Simulator only: the part inside the patched kit emulator process (sim_patch.js). Routes (the emulator has
// already checked Host and Origin):
//   GET /sim/frames      endless stream of film frames: u32 length, u32 video id, f64 time, 64-byte MGVF header, I420
//   GET /sim/sound/<n>   the bytes of sound file n that were there when the car's player opened it
//   GET /sim/status      {app}; GET /sim/stats: frame counters and the last sound events (measurements)
//   GET /sim/sim_*.js, /sim/sim.css
// Times are CLOCK_MONOTONIC ms, the same clock as in the app process (hu_preload.js).
// The network switch limits what comes in on eth0, except the page's own port; the test film's server obeys the
// file CDSIM_NET_FILE (sim_main.js).
const fs = require('fs'), path = require('path'), cp = require('child_process');

const WEB = path.join(__dirname, 'web');
const FILES = { '/sim/sim_video.js': 'text/javascript', '/sim/sim_panel.js': 'text/javascript', '/sim/sim.css': 'text/css' };
const LOOK_MS = 5;                       // the car's renderer looks for a new frame this often
const BEHIND = 6 * 1024 * 1024;          // a page with more than this unsent misses frames
const KEEP_SOUNDS = 12;
const NETS = ['on', 'slow', 'off'];

function mono() { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; }

/** tc commands for a network mode (the ingress qdisc is removed first). */
function netCommands(mode, port) {
    if (mode === 'on') return [];
    const f = ['filter', 'add', 'dev', 'eth0', 'parent', 'ffff:', 'protocol', 'ip', 'prio'];
    return [
        ['qdisc', 'add', 'dev', 'eth0', 'handle', 'ffff:', 'ingress'],
        f.concat(['1', 'u32', 'match', 'ip', 'protocol', '6', '0xff', 'match', 'ip', 'dport', String(port), '0xffff', 'flowid', ':1', 'action', 'pass']),
        mode === 'off' ? f.concat(['2', 'u32', 'match', 'u32', '0', '0', 'flowid', ':1', 'action', 'drop'])
            : f.concat(['2', 'u32', 'match', 'u32', '0', '0', 'police', 'rate', '2mbit', 'burst', '256k', 'mtu', '64kb', 'drop', 'flowid', ':1'])
    ];
}

function create(host) {
    const car = { camera: false, call: false, popup: false, net: 'on', netError: null };
    const info = { mode: process.env.CDSIM_MODE || 'normal', key: process.env.CDSIM_KEY || 'none', version: process.env.CDSIM_VERSION || '', film: process.env.CDSIM_FILM || '' };
    const streams = new Set(), sounds = new Map(), log = [];
    const stats = { seen: 0, sent: 0, dropped: 0 };
    const seqs = {};
    let playing = null, timer = null;

    function tell(w) { const m = { t: 'sim', k: 'car', car: car, info: info }; if (w) w.send(m); else host.toPages(m); }
    function toApp() { host.toChild({ t: 'sim', k: 'call', on: car.call }); host.toChild({ t: 'sim', k: 'popup', on: car.popup || car.call }); }

    function look() {
        const v = host.video();
        v.state().videos.forEach(x => {
            if (x.error) return;
            const last = seqs[x.id];
            const r = v.read(x.id, last && last.file === x.file ? last.seq : -1);
            if (r.status !== 'frame') return;
            stats.seen++;
            seqs[x.id] = { file: x.file, seq: r.header.seq };
            const head = Buffer.alloc(80);
            head.writeUInt32LE(72 + 4 + r.frame.length, 0); head.writeUInt32LE(x.id, 4); head.writeDoubleLE(mono(), 8);
            [0x4656474d, 1, r.header.w, r.header.h, r.header.seq, r.header.slot, r.header.nslot, r.header.matrix, r.header.range].forEach((n, i) => head.writeUInt32LE(n >>> 0, 16 + i * 4));
            streams.forEach(res => {
                if (res.writableLength > BEHIND) { stats.dropped++; return; }
                res.write(head); res.write(r.frame);
                stats.sent++;
            });
        });
    }
    function pump() {
        if (streams.size && !timer) timer = setInterval(() => { try { look(); } catch (e) { console.error('simulator frames: ' + e.message); } }, LOOK_MS);
        if (!streams.size && timer) { clearInterval(timer); timer = null; }
    }

    function setNet(mode) {
        if (NETS.indexOf(mode) < 0) return;
        car.net = mode; car.netError = null;
        const tc = args => cp.spawnSync('tc', args, { encoding: 'utf8', timeout: 3000 });
        tc(['qdisc', 'del', 'dev', 'eth0', 'ingress']);
        netCommands(mode, process.env.CDSIM_PORT).forEach(c => { const r = tc(c); if (r.status !== 0) { car.netError = 'tc: ' + String(r.stderr || r.error).trim().slice(0, 200); } });
        if (car.netError) console.error('simulator network: ' + car.netError);
        if (process.env.CDSIM_NET_FILE) fs.writeFileSync(process.env.CDSIM_NET_FILE, mode);
    }

    return {
        camera: () => car.camera,
        page(w) { tell(w); if (playing) w.send(playing); },
        /** from the panel: {k: 'camera'|'call'|'popup', on} or {k: 'net', v} */
        message(m) {
            if (m.k === 'net') setNet(String(m.v));
            else if (m.k === 'camera') { car.camera = !!m.on; host.state(); }
            else if (m.k === 'call' || m.k === 'popup') { car[m.k] = !!m.on; toApp(); }
            else return;
            tell();
        },
        /** from hu_preload.js */
        fromApp(m) {
            if (m.k === 'hello') { playing = null; host.toPages({ t: 'sim', k: 'stop', n: 0, at: mono() }); toApp(); return; }
            m.seen = mono();
            if (m.k === 'open') {
                try {
                    const all = fs.readFileSync(m.path);
                    sounds.set(m.n, typeof m.size === 'number' ? all.slice(0, m.size) : all);
                    if (sounds.size > KEEP_SOUNDS) sounds.delete(sounds.keys().next().value);
                } catch (e) { console.error('simulator sound: file ' + m.n + ': ' + e.code); }
                m.file = path.basename(m.path);
                delete m.path;
            }
            if (m.k === 'play') playing = m;
            if (m.k === 'stop') playing = null;
            log.push(m);
            if (log.length > 400) log.shift();
            host.toPages(m);
        },
        http(req, res, u) {
            if (u.indexOf('/sim/') !== 0) return false;
            const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
            const snd = /^\/sim\/sound\/(\d{1,9})$/.exec(u);
            if (FILES[u]) fs.readFile(path.join(WEB, path.basename(u)), (e, d) => { if (e) send(404, 'text/plain', '404'); else send(200, FILES[u] + '; charset=utf-8', d); });
            else if (snd) { const b = sounds.get(Number(snd[1])); if (b) send(200, 'audio/aac', b); else send(404, 'text/plain', '404'); }
            else if (u === '/sim/status') send(200, 'application/json', JSON.stringify({ app: host.status() }));
            else if (u === '/sim/stats') send(200, 'application/json', JSON.stringify({ now: mono(), frames: stats, sound: log }));
            else if (u === '/sim/frames') {
                res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
                if (res.flushHeaders) res.flushHeaders();
                Object.keys(seqs).forEach(k => delete seqs[k]);          // a new page gets the standing picture at once
                streams.add(res);
                res.on('close', () => { streams.delete(res); pump(); });
                pump();
            } else send(404, 'text/plain', '404');
            return true;
        }
    };
}

module.exports = { create: create, netCommands: netCommands };
