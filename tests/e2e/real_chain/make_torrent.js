#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// DESK TEST ONLY (tests/e2e/real_chain/README.md): makes a BitTorrent v1 .torrent for a local FIXTURE file or
// folder (bencode + SHA-1 pieces, Node builtins only) and prints {name, infohash, size, files} as JSON.
//
//   node tests/e2e/real_chain/make_torrent.js --src PATH --announce URL --out FILE.torrent [--piece-kib 256]
// The announce URL is given by the run script (a tracker on the test's private docker network); nothing
// here names a host.
const fs = require('fs'), path = require('path'), crypto = require('crypto');

function benc(v) {
    if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(v.length + ':'), v]);
    if (typeof v === 'string') return benc(Buffer.from(v, 'utf8'));
    if (typeof v === 'number') { if (!Number.isInteger(v)) throw new Error('bencode: integers only'); return Buffer.from('i' + v + 'e'); }
    if (Array.isArray(v)) return Buffer.concat([Buffer.from('l')].concat(v.map(benc), [Buffer.from('e')]));
    if (v && typeof v === 'object') {
        // keys sorted as raw byte strings (BEP 3)
        const keys = Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        const parts = [Buffer.from('d')];
        keys.forEach(k => { parts.push(benc(k)); parts.push(benc(v[k])); });
        parts.push(Buffer.from('e'));
        return Buffer.concat(parts);
    }
    throw new Error('bencode: unsupported value');
}

function walk(dir, rel, out) {
    fs.readdirSync(dir).sort().forEach(n => {
        const full = path.join(dir, n), r = rel.concat([n]);
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full, r, out);
        else if (st.isFile()) out.push({ full: full, path: r, length: st.size });
    });
    return out;
}

function pieces(files, pieceLen) {
    const hashes = [];
    let buf = Buffer.alloc(0);
    files.forEach(f => {
        const fd = fs.openSync(f.full, 'r');
        const chunk = Buffer.alloc(1 << 20);
        let n;
        try {
            while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
                buf = Buffer.concat([buf, chunk.slice(0, n)]);
                while (buf.length >= pieceLen) {
                    hashes.push(crypto.createHash('sha1').update(buf.slice(0, pieceLen)).digest());
                    buf = buf.slice(pieceLen);
                }
            }
        } finally { fs.closeSync(fd); }
    });
    if (buf.length) hashes.push(crypto.createHash('sha1').update(buf).digest());
    return Buffer.concat(hashes);
}

function makeTorrent(src, announce, pieceLen) {
    const st = fs.statSync(src), name = path.basename(src);
    const info = { name: name, 'piece length': pieceLen };
    let files;
    if (st.isDirectory()) {
        files = walk(src, [], []);
        info.files = files.map(f => ({ length: f.length, path: f.path }));
    } else {
        files = [{ full: src, path: [name], length: st.size }];
        info.length = st.size;
    }
    info.pieces = pieces(files, pieceLen);
    const infoB = benc(info);
    const torrent = Buffer.concat([Buffer.from('d'), benc('announce'), benc(announce), benc('created by'), benc('cinedrive real_chain FIXTURE'),
        benc('info'), infoB, Buffer.from('e')]);
    return {
        torrent: torrent,
        infohash: crypto.createHash('sha1').update(infoB).digest('hex'),
        name: name,
        size: files.reduce((a, f) => a + f.length, 0),
        files: files.map(f => ({ path: f.path.join('/'), length: f.length }))
    };
}

function main() {
    const a = process.argv.slice(2), o = { pieceKib: 256 };
    for (let i = 0; i < a.length; i++) {
        if (a[i] === '--src') o.src = a[++i];
        else if (a[i] === '--announce') o.announce = a[++i];
        else if (a[i] === '--out') o.out = a[++i];
        else if (a[i] === '--piece-kib') o.pieceKib = Number(a[++i]);
        else throw new Error('usage: make_torrent.js --src PATH --announce URL --out FILE [--piece-kib N]');
    }
    if (!o.src || !o.announce || !o.out) throw new Error('usage: make_torrent.js --src PATH --announce URL --out FILE [--piece-kib N]');
    const t = makeTorrent(o.src, o.announce, o.pieceKib * 1024);
    fs.writeFileSync(o.out, t.torrent);
    process.stdout.write(JSON.stringify({ name: t.name, infohash: t.infohash, size: t.size, files: t.files }) + '\n');
}

if (require.main === module) main();
module.exports = { makeTorrent: makeTorrent, benc: benc };
