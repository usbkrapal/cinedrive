// SPDX-License-Identifier: MIT
'use strict';
// Where error reports go (ADR-0028): the owner's report relay (a Cloudflare Worker, relay/report-worker/),
// which holds the Telegram bot token and chat id as Worker secrets. The app and Core know only the
// relay's URL, which is not a secret. The release workflow writes it from the GitHub repository
// VARIABLE CINEDRIVE_REPORT_URL into the cinedrive-d package only (release/build.py), as
//   services/cinedrive-core/report_relay.json   {"schema":1,"url":"<https URL>"}
// Same pattern as the built-in TMDB key (packages/core/builtin_tmdb_key.js, ADR-0026).
//
//   loadReportRelay({file, env, fs}) -> {url, origin, error}
//     url     '' when there is none; else an https ORIGIN (no userinfo, path, query, fragment).
//             Reports are POSTed to url + '/report'; a configured '/report' path is removed, any
//             other path is refused (it would POST to <path>/report, which the relay answers 404).
//     origin  'package' (the file), 'env' (CINEDRIVE_REPORT_URL: desk, emulator and e2e runs only;
//             the launcher on the car rebuilds the child environment), 'none'
//     error   null | 'invalid' (file or variable present but not a usable https URL) | 'unreadable'
// The file wins over the environment. A missing file is normal (dev tree, CI): origin 'none'.

const fs = require('fs');
const URL = require('url').URL;

const FILE_NAME = 'report_relay.json';
const ENV_NAME = 'CINEDRIVE_REPORT_URL';
const MAX_BYTES = 4096;
const MAX_URL = 512;

/** @param {*} v @returns {string} the normalised relay URL or '' when not usable */
function normalizeRelayUrl(v) {
    if (typeof v !== 'string') return '';
    const s = v.trim();
    if (!s || s.length > MAX_URL || /[\s\u0000-\u001f\u007f]/.test(s)) return '';
    let u;
    try { u = new URL(s); } catch (e) { return ''; }
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return '';
    if (u.search || u.hash || s.indexOf('?') >= 0 || s.indexOf('#') >= 0) return '';
    const p = u.pathname.replace(/\/+$/, '');
    if (p !== '' && p !== '/report') return '';
    return u.origin;
}

/**
 * @param {{file?: string, env?: Object, fs?: Object}} [opts]
 * @returns {{url: string, origin: 'package'|'env'|'none', error: ?string}}
 */
function loadReportRelay(opts) {
    const o = opts || {};
    const io = o.fs || fs;
    const env = o.env || {};
    if (o.file) {
        let text = null;
        try {
            const st = io.statSync(o.file);
            if (!st.isFile() || st.size > MAX_BYTES) return { url: '', origin: 'none', error: 'invalid' };
            text = io.readFileSync(o.file, 'utf8');
        } catch (e) {
            if (e && e.code !== 'ENOENT') return { url: '', origin: 'none', error: 'unreadable' };
        }
        if (text !== null) {
            let doc = null;
            try { doc = JSON.parse(text); } catch (e) { doc = null; }
            const url = doc && doc.schema === 1 ? normalizeRelayUrl(doc.url) : '';
            if (!url) return { url: '', origin: 'none', error: 'invalid' };
            return { url: url, origin: 'package', error: null };
        }
    }
    const fromEnv = env[ENV_NAME];
    if (typeof fromEnv === 'string' && fromEnv !== '') {
        const url = normalizeRelayUrl(fromEnv);
        if (!url) return { url: '', origin: 'none', error: 'invalid' };
        return { url: url, origin: 'env', error: null };
    }
    return { url: '', origin: 'none', error: null };
}

module.exports = { loadReportRelay: loadReportRelay, normalizeRelayUrl: normalizeRelayUrl, FILE_NAME: FILE_NAME, ENV_NAME: ENV_NAME };
