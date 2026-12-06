// SPDX-License-Identifier: MIT
'use strict';
// Test helper: a loopback FAKE DNS server (UDP, 127.0.0.1, random port) answering A queries from a
// table, for packages/networking/uplink_dns.js. Names map to an array of IPv4 addresses, to
// 'NXDOMAIN', to 'SERVFAIL' or to 'DROP' (no answer: the client times out). Unknown names -> NXDOMAIN.
// Nothing here talks to the network beyond the loopback interface.
const dgram = require('dgram');

function readName(buf, off) {
    const labels = [];
    for (let guard = 0; guard < 128 && off < buf.length; guard++) {
        const len = buf[off];
        if (len === 0) return { name: labels.join('.'), end: off + 1 };
        if (len >= 0xc0) return null;              // queries carry no compression
        labels.push(buf.toString('latin1', off + 1, off + 1 + len));
        off += 1 + len;
    }
    return null;
}

function reply(q, rcode, addrs, ttl) {
    const id = q.readUInt16BE(0);
    const qn = readName(q, 12);
    const question = q.slice(12, qn.end + 4);
    const head = Buffer.alloc(12);
    head.writeUInt16BE(id, 0);
    head.writeUInt16BE(0x8180 | rcode, 2);        // QR, RD, RA
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(addrs.length, 6);
    const answers = addrs.map(a => {
        const rr = Buffer.alloc(16);
        rr.writeUInt16BE(0xc00c, 0);              // pointer to the question name
        rr.writeUInt16BE(1, 2);                   // A
        rr.writeUInt16BE(1, 4);                   // IN
        rr.writeUInt32BE(ttl, 6);
        rr.writeUInt16BE(4, 10);
        a.split('.').forEach((x, i) => { rr[12 + i] = Number(x); });
        return rr;
    });
    return Buffer.concat([head, question].concat(answers));
}

/**
 * @param {Object<string, (string[]|'NXDOMAIN'|'SERVFAIL'|'DROP')>} table
 * @param {{ttl?: number}} [o]
 * @returns {Promise<{port: number, server: string, queries: string[], table: Object, close: function(): Promise}>}
 */
function startFakeDns(table, o) {
    const ttl = o && o.ttl >= 0 ? o.ttl : 60;
    return new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        const fake = { queries: [], table: table };
        sock.on('message', (msg, rinfo) => {
            const qn = msg.length > 12 ? readName(msg, 12) : null;
            if (!qn) return;
            const name = qn.name.toLowerCase();
            fake.queries.push(name);
            const v = Object.prototype.hasOwnProperty.call(fake.table, name) ? fake.table[name] : 'NXDOMAIN';
            if (v === 'DROP') return;
            const out = v === 'NXDOMAIN' ? reply(msg, 3, [], ttl) : v === 'SERVFAIL' ? reply(msg, 2, [], ttl) : reply(msg, 0, v, ttl);
            sock.send(out, rinfo.port, rinfo.address);
        });
        sock.on('error', reject);
        sock.bind(0, '127.0.0.1', () => {
            fake.port = sock.address().port;
            fake.server = '127.0.0.1:' + fake.port;
            fake.close = () => new Promise(done => sock.close(() => done()));
            resolve(fake);
        });
    });
}

module.exports = { startFakeDns: startFakeDns };
