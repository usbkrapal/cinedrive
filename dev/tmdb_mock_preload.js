// SPDX-License-Identifier: MIT
'use strict';
// DESK ONLY: sends a Core process's TMDB requests to a MOCK TMDB on this machine (ADR-0031). Core itself has no
// way to use another TMDB host; the process that starts Core loads this file into it:
//
//   CINEDRIVE_DEV_TMDB_MOCK=https://127.0.0.1:PORT NODE_EXTRA_CA_CERTS=mock.pem \
//     node -r /abs/dev/tmdb_mock_preload.js services/cinedrive-core/main.js
//
// - Not in a release package: nothing under services/ or packages/ requires or names it (release/build.py's
//   closure; test/tmdb_mock_preload.test.js), and on the car the launcher builds argv and the environment itself.
// - Only an https loopback address is accepted; TLS verification stays on.
// - It refuses to start (exit 78) next to a built-in key file (tmdb_builtin_key.json beside main.js), so the
//   real key cannot go to a mock by accident, unless the starting process says
//   CINEDRIVE_DEV_TMDB_MOCK_WITH_PACKAGE_KEY=1.
const fs = require('fs'), path = require('path'), https = require('https');
const URL = require('url').URL;

const HOSTS = ['api.themoviedb.org', 'image.tmdb.org'];

function die(msg) {
    process.stderr.write('tmdb_mock_preload: ' + msg + '\n');
    process.exit(78);
}

/** @returns {URL|null} the mock's origin, or null when the value is not an https loopback origin */
function mockOrigin(v) {
    let u;
    try { u = new URL(String(v || '')); } catch (e) { return null; }
    const ok = u.protocol === 'https:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port && u.pathname === '/' && !u.search && !u.username;
    return ok ? u : null;
}

function install(env, script) {
    const u = mockOrigin(env.CINEDRIVE_DEV_TMDB_MOCK);
    if (!u) return die('CINEDRIVE_DEV_TMDB_MOCK must be https://127.0.0.1:PORT');
    let dir = path.dirname(path.resolve(script || '.'));
    try { dir = path.dirname(fs.realpathSync(script)); } catch (e) { /* node reports a missing script itself */ }
    if (fs.existsSync(path.join(dir, 'tmdb_builtin_key.json')) && env.CINEDRIVE_DEV_TMDB_MOCK_WITH_PACKAGE_KEY !== '1') return die('a built-in TMDB key file is present: refusing to send it to a mock');
    const request = https.request;
    https.request = function (o) {
        if (!o || typeof o !== 'object' || HOSTS.indexOf(o.hostname) < 0) return request.apply(https, arguments);
        const x = Object.assign({}, o, { hostname: u.hostname, port: Number(u.port) });
        delete x.servername;
        return request.apply(https, [x].concat(Array.prototype.slice.call(arguments, 1)));
    };
    return undefined;
}

install(process.env, process.argv[1]);
