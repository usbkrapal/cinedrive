// SPDX-License-Identifier: MIT
'use strict';
// Provider/transport errors -> contract error codes (docs/CORE_API.md §2.3). The detail names the
// service (tmdb, parser:<entryId>, torrserver:<entryId>, images), never a URL, key, header or body.

const { ipcError } = require('../ipc/ipc_server');

/**
 * @param {*} e ProviderError (packages/providers/common/provider_errors.js), transport error or ipcError
 * @param {string} service detail text
 * @returns {Error} an ipcError
 */
function toIpcError(e, service) {
    if (e && e.ipcCode) return e;
    const code = e && e.code;
    const status = e && typeof e.status === 'number' ? e.status : null;
    switch (code) {
        case 'AUTH': return ipcError('auth', service);
        case 'TIMEOUT': case 'ETIMEDOUT': return ipcError('timeout', service);
        case 'CANCELED': case 'ECANCELED': return ipcError('canceled');
        case 'NETWORK': case 'ENET': return ipcError(e.tls ? 'tls' : 'unreachable', service);
        case 'RATE_LIMITED': return ipcError('rate_limited', service);
        case 'NOT_FOUND': return ipcError('not_found', service);
        case 'CONSENT_REQUIRED': return ipcError('consent_required', 'keyed_link');
        case 'NOT_OWNED': return ipcError('bad_state', 'torrent not added by CINEDRIVE');
        case 'CONFIG': return ipcError('not_configured', service.split(':')[0]);
        case 'HTTP':
            if (status === 403) return ipcError('auth', service);
            if (status === 404) return ipcError('not_found', service);
            if (status === 429) return ipcError('rate_limited', service);
            return ipcError('upstream', service + (status ? ' HTTP ' + status : ''));
        default: return ipcError('upstream', service);
    }
}

/** Network-type failures: a stale cache answer may be served instead. */
function isNetworkFailure(e) {
    const code = e && e.code;
    if (code === 'NETWORK' || code === 'TIMEOUT' || code === 'ENET' || code === 'ETIMEDOUT' || code === 'RATE_LIMITED') return true;
    return code === 'HTTP' && e.status >= 500;
}

module.exports = { toIpcError: toIpcError, isNetworkFailure: isNetworkFailure };
