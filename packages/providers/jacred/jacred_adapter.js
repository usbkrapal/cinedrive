// SPDX-License-Identifier: MIT
'use strict';
// JacRed adapter (API_COMPATIBILITY §4, ADR-0007): JacRed's Jackett-compatible search endpoint through
// the shared JackettJsonAdapter in JacRed mode (key in `X-Api-Key`, `is_serial` always sent, probe-derived
// fields from `ffprobe`/`info`), plus the public `/api/v1.0/conf` probe for settings validation.
// The native `/api/v1.0/torrents` endpoint is not used in v1 (§4.4 decision).
const { createJackettAdapter } = require('../jackett/jackett_adapter');

/**
 * @param {{id: string, baseUrl: string, apiKey?: string, indexer?: string, timeoutMs?: number,
 *          maxBytes?: number, rank?: number, userAgent?: string}} cfg
 * @param {{http: *, log?: Function, now?: function(): number}} deps
 */
function createJacredAdapter(cfg, deps) {
    const c = {};
    Object.keys(cfg || {}).forEach(k => { c[k] = cfg[k]; });
    c.type = 'jacred';
    return createJackettAdapter(c, deps);
}

module.exports = { createJacredAdapter: createJacredAdapter };
