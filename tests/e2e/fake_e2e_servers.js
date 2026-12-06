// SPDX-License-Identifier: MIT
'use strict';
// E2E only: the FAKE outside world for a desk end-to-end run (tests/e2e/README.md). Starts, on one host:
//   - MOCK TMDB v3 over HTTPS (Core accepts only https for TMDB, ADR-0008) with a throw-away self-signed
//     certificate made for this run (openssl), plus the poster/still/profile pictures under /t/p/<size>/;
//   - MOCK Jackett, JacRed and Prowlarr (http), each with its FIXTURE key;
//   - MOCK TorrServer (Basic auth) whose `/stream?play` serves a synthetic media file with HTTP Range.
// All of them are tests/contract/mock_servers.js (FIXTURE data from fixtures/providers/, documented
// routes only). Keys/passwords below are FIXTURE values made for these mocks; nothing real.
const fs = require('fs'), path = require('path'), cp = require('child_process');
const { startMock } = require('../contract/mock_servers');

const KEYS = {
    tmdb: 'FIXTURE0fake0tmdb0key0e2e',
    jackett: 'FIXTUREfakejackettkeye2e',
    prowlarr: 'FIXTUREfakeprowlarrkeye2e',
    tsUser: 'fixture',
    tsPass: 'FIXTUREfakepass'
};
const PICS = path.resolve(__dirname, '..', '..', 'fixtures', 'images');

/** Makes a self-signed certificate for `host` (IP or name) in `dir` with openssl; returns {key, cert, certFile}. */
function makeCert(dir, host) {
    const keyFile = path.join(dir, 'fake_e2e_key.pem'), certFile = path.join(dir, 'fake_e2e_cert.pem');
    if (!fs.existsSync(certFile)) {
        const san = /^[\d.]+$/.test(host) ? 'IP:' + host : 'DNS:' + host;
        // a config file instead of -addext: OpenSSL 1.1.0 (node:8 images) and LibreSSL have no -addext
        const conf = path.join(dir, 'fake_e2e_openssl.cnf');
        fs.writeFileSync(conf, '[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = v3\n[dn]\nCN = ' + host + '\n[v3]\nsubjectAltName = ' + san + '\n');
        cp.execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile,
            '-days', '2', '-config', conf], { stdio: 'ignore' });
    }
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile), certFile: certFile };
}

/** TMDB picture route on the TMDB mock: /t/p/<size>/fixture*.jpg -> the FIXTURE JPEGs. */
function pictures(req, res, ctx) {
    const m = /^\/t\/p\/[a-z0-9]+\/(fixture[A-Za-z0-9]*)\.jpg$/.exec(ctx.path);
    if (!m) return false;
    const file = /Poster/.test(m[1]) ? 'fixture_poster_300x450.jpg' : 'fixture_small_97x61.jpg';
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(fs.readFileSync(path.join(PICS, file)));
    return true;
}

/**
 * @param {{dir: string, host?: string, mediaFile: string, certDir?: string}} o
 *   dir: run folder (certificate), mediaFile: what TorrServer streams
 */
async function startServers(o) {
    const host = o.host || '127.0.0.1';
    const tls = makeCert(o.certDir || o.dir, host);
    const s = {};
    s.tmdb = await startMock('tmdb', { apiKey: KEYS.tmdb, host: host, tls: tls, extra: pictures });
    s.jackett = await startMock('jackett', { apiKey: KEYS.jackett, host: host });
    s.jacred = await startMock('jacred', { host: host });
    s.prowlarr = await startMock('prowlarr', { apiKey: KEYS.prowlarr, host: host });
    s.torrserver = await startMock('torrserver', { user: KEYS.tsUser, pass: KEYS.tsPass, host: host, readyAfter: 1, streamFile: o.mediaFile });
    return {
        mocks: s,
        certFile: tls.certFile,
        tmdbApiBase: s.tmdb.origin + '/3',
        tmdbImageBase: s.tmdb.origin + '/t/p',
        close: async () => { for (const k of Object.keys(s)) await s[k].close(); }
    };
}

module.exports = { startServers: startServers, makeCert: makeCert, KEYS: KEYS };
