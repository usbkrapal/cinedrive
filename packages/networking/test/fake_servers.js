// SPDX-License-Identifier: MIT
'use strict';
// Test helper: loopback fake HTTP/HTTPS servers (127.0.0.1, random port) that record requests.
// Nothing here talks to the network beyond the loopback interface.
const http = require('http'), https = require('https');

/**
 * @param {function(Object, Object, Object):void} handler (req, res, server)
 * @param {{key:Buffer, cert:Buffer}} [tls]
 */
function startFakeServer(handler, tls) {
    return new Promise((resolve, reject) => {
        const sockets = new Set();
        const fake = { requests: [], connections: 0 };
        const onRequest = (req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                const rec = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
                fake.requests.push(rec);
                try { handler(req, res, fake, rec); } catch (e) { res.statusCode = 500; res.end(String(e)); }
            });
        };
        const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, onRequest) : http.createServer(onRequest);
        const connEvent = tls ? 'secureConnection' : 'connection';
        server.on(connEvent, s => { fake.connections++; });
        server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
        server.on('tlsClientError', () => { /* expected in verification tests */ });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            fake.port = server.address().port;
            fake.origin = (tls ? 'https' : 'http') + '://127.0.0.1:' + fake.port;
            fake.close = () => new Promise(done => {
                sockets.forEach(s => s.destroy());
                server.close(() => done());
            });
            fake.server = server;
            resolve(fake);
        });
    });
}

module.exports = { startFakeServer: startFakeServer };
