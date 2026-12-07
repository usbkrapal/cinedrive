// SPDX-License-Identifier: MIT
'use strict';
// The only two hosts Core asks for TMDB data (ADR-0031). No setting, file, IPC call or environment variable
// can name another one: the TMDB key must never reach somebody else's server.
//
//   onlyHost(http, host) -> {request(opts)}   the transport, locked to https://<host> (port 443)
// - A URL with another host, scheme, port or with userinfo is refused before anything is sent (EHTTP).
// - Redirects are never followed by the transport (the caller sees the 3xx); an answer that says it came
//   from another host (a transport that followed one anyway) is refused.
// - Only the listed options pass: no caller can add a CA, an agent or another resolver here.
const URL = require('url').URL;

const API_HOST = 'api.themoviedb.org', IMAGE_HOST = 'image.tmdb.org';
const OFFICIAL_API_BASE = 'https://api.themoviedb.org/3';
const OFFICIAL_IMAGE_BASE = 'https://image.tmdb.org/t/p';
const PASS = ['method', 'url', 'headers', 'body', 'timeoutMs', 'maxBytes', 'signal', 'retry'];

function isOfficial(url, host) {
    let u;
    try { u = new URL(String(url)); } catch (e) { return false; }
    return u.protocol === 'https:' && u.hostname === host && u.port === '' && !u.username && !u.password;
}

function refused(what) {
    const e = new Error('TMDB request refused: ' + what);
    e.code = 'EHTTP';
    return e;
}

function onlyHost(http, host) {
    if (host !== API_HOST && host !== IMAGE_HOST) throw new TypeError('not a TMDB host');
    return {
        request: o => {
            if (!o || !isOfficial(o.url, host)) return Promise.reject(refused('not the official host'));
            const x = { followRedirects: false };
            PASS.forEach(k => { if (o[k] !== undefined) x[k] = o[k]; });
            return http.request(x).then(r => {
                if (r && typeof r.url === 'string' && r.url && !isOfficial(r.url, host)) throw refused('the answer came from another host');
                return r;
            });
        }
    };
}

module.exports = { onlyHost: onlyHost, isOfficial: isOfficial, API_HOST: API_HOST, IMAGE_HOST: IMAGE_HOST, OFFICIAL_API_BASE: OFFICIAL_API_BASE, OFFICIAL_IMAGE_BASE: OFFICIAL_IMAGE_BASE };
