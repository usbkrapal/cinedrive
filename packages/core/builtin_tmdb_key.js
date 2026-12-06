// SPDX-License-Identifier: MIT
'use strict';
// The build's own TMDB v3 key (ADR-0026). The release workflow writes it from the GitHub Actions
// secret TMDB_API_KEY into the cinedrive-d package only (release/build.py), as
//   services/cinedrive-core/tmdb_builtin_key.json   {"schema":1,"tmdbApiKey":"<key>"}
// Core reads it once at start. The key is never in git, docs, tests, fixtures or logs: Core
// registers it with the log redactor (packages/log/redact.js addSecret) as soon as it is loaded.
//
//   loadBuiltinTmdbKey({file, env, fs}) -> {key, origin, error}
//     key     '' when there is none
//     origin  'package' (the file), 'env' (CINEDRIVE_TMDB_KEY: desk, emulator and e2e runs only; the
//             launcher on the car rebuilds the child environment, so it cannot come from there), 'none'
//     error   null | 'invalid' (file present but not a valid key) | 'unreadable'
// The file wins over the environment. A missing file is normal (dev tree, CI): origin 'none'.
// Error texts never contain the value.

const fs = require('fs');

const FILE_NAME = 'tmdb_builtin_key.json';
const ENV_NAME = 'CINEDRIVE_TMDB_KEY';
const MAX_BYTES = 4096;
// same characters and length as the `tmdb.key` setting (packages/core_api/core_api_settings.js)
const KEY_RE = /^[A-Za-z0-9._~+\/=-]{8,512}$/;

function validKey(v) { return typeof v === 'string' && KEY_RE.test(v.trim()); }

/**
 * @param {{file?: string, env?: Object, fs?: Object}} [opts]
 * @returns {{key: string, origin: 'package'|'env'|'none', error: ?string}}
 */
function loadBuiltinTmdbKey(opts) {
    const o = opts || {};
    const io = o.fs || fs;
    const env = o.env || {};
    if (o.file) {
        let text = null;
        try {
            const st = io.statSync(o.file);
            if (!st.isFile() || st.size > MAX_BYTES) return { key: '', origin: 'none', error: 'invalid' };
            text = io.readFileSync(o.file, 'utf8');
        } catch (e) {
            if (e && e.code !== 'ENOENT') return { key: '', origin: 'none', error: 'unreadable' };
        }
        if (text !== null) {
            let doc = null;
            try { doc = JSON.parse(text); } catch (e) { doc = null; }
            if (!doc || doc.schema !== 1 || !validKey(doc.tmdbApiKey)) return { key: '', origin: 'none', error: 'invalid' };
            return { key: doc.tmdbApiKey.trim(), origin: 'package', error: null };
        }
    }
    const fromEnv = env[ENV_NAME];
    if (typeof fromEnv === 'string' && fromEnv !== '') {
        if (!validKey(fromEnv)) return { key: '', origin: 'none', error: 'invalid' };
        return { key: fromEnv.trim(), origin: 'env', error: null };
    }
    return { key: '', origin: 'none', error: null };
}

module.exports = { loadBuiltinTmdbKey: loadBuiltinTmdbKey, FILE_NAME: FILE_NAME, ENV_NAME: ENV_NAME };
