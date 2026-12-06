#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// DESK TEST ONLY (tests/e2e/real_chain/README.md): a minimal FAKE BitTorrent HTTP tracker (BEP 3 + BEP 23
// compact peers) for a private docker network with no internet. Peers are kept in memory per info_hash; the
// peer address is the one the request came from. Logs one line per announce (hash prefix, event, peer count).
//
//   node tests/e2e/real_chain/fake_tracker.js [--port 6969]
const http = require('http');

function benc(v) {
    if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(v.length + ':'), v]);
    if (typeof v === 'string') return benc(Buffer.from(v));
    if (typeof v === 'number') return Buffer.from('i' + Math.round(v) + 'e');
    const keys = Object.keys(v).sort();
    return Buffer.concat([Buffer.from('d')].concat([].concat.apply([], keys.map(k => [benc(k), benc(v[k])])), [Buffer.from('e')]));
}

/** Raw query parsing: info_hash and peer_id are binary, percent-encoded. */
function parseQuery(q) {
    const out = {};
    String(q || '').split('&').forEach(kv => {
        if (!kv) return;
        const i = kv.indexOf('=');
        const k = i < 0 ? kv : kv.slice(0, i), v = i < 0 ? '' : kv.slice(i + 1);
        const bytes = [];
        for (let j = 0; j < v.length; j++) {
            if (v[j] === '%' && j + 2 < v.length + 0 && /^[0-9a-fA-F]{2}$/.test(v.slice(j + 1, j + 3))) { bytes.push(parseInt(v.slice(j + 1, j + 3), 16)); j += 2; }
            else if (v[j] === '+') bytes.push(32);
            else bytes.push(v.charCodeAt(j) & 0xff);
        }
        out[k] = Buffer.from(bytes);
    });
    return out;
}

function startTracker(port, log) {
    const swarms = new Map();     // hex hash -> Map(peerKey -> {ip, port, seen})
    const server = http.createServer((req, res) => {
        const qi = req.url.indexOf('?');
        const pathname = qi < 0 ? req.url : req.url.slice(0, qi);
        if (pathname !== '/announce') { res.writeHead(404); res.end(); return; }
        const q = parseQuery(qi < 0 ? '' : req.url.slice(qi + 1));
        const fail = why => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(benc({ 'failure reason': why })); };
        if (!q.info_hash || q.info_hash.length !== 20) return fail('bad info_hash');
        const port = Number(String(q.port || ''));
        if (!(port > 0 && port < 65536)) return fail('bad port');
        const hash = q.info_hash.toString('hex');
        const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const ev = q.event ? q.event.toString() : '';
        if (!swarms.has(hash)) swarms.set(hash, new Map());
        const sw = swarms.get(hash), key = ip + ':' + port;
        const now = Date.now();
        sw.forEach((p, k) => { if (now - p.seen > 120000) sw.delete(k); });
        if (ev === 'stopped') sw.delete(key); else sw.set(key, { ip: ip, port: port, seen: now, left: q.left ? Number(q.left.toString()) : -1 });
        const peers = [];
        sw.forEach((p, k) => {
            if (k === key || !/^\d+\.\d+\.\d+\.\d+$/.test(p.ip)) return;
            const b = Buffer.alloc(6);
            p.ip.split('.').forEach((x, i) => { b[i] = Number(x); });
            b.writeUInt16BE(p.port, 4);
            peers.push(b);
        });
        let seeders = 0;
        sw.forEach(p => { if (p.left === 0) seeders++; });
        log('announce ' + hash.slice(0, 8) + ' from ' + ip + ':' + port + ' event=' + (ev || '-') + ' left=' + (q.left ? q.left.toString() : '?') + ' -> ' + peers.length + ' peer(s)');
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(benc({ interval: 15, 'min interval': 5, complete: seeders, incomplete: sw.size - seeders, peers: Buffer.concat(peers) }));
    });
    return new Promise(resolve => server.listen(port, '0.0.0.0', () => resolve(server)));
}

if (require.main === module) {
    const a = process.argv.slice(2);
    const port = a[0] === '--port' ? Number(a[1]) : 6969;
    startTracker(port, m => console.log(new Date().toISOString() + ' ' + m)).then(() => console.log('fake tracker on :' + port));
}
module.exports = { startTracker: startTracker, parseQuery: parseQuery };
