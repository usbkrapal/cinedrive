// SPDX-License-Identifier: MIT
'use strict';
// Peer uid check hook for Unix socket servers (ARCHITECTURE §4.1: SO_PEERCRED on accept; wrong
// uid -> close without reading). Node cannot read SO_PEERCRED itself; the real `getPeerUid` comes
// from the N-API addon `peer_uid.node` (ML native/peer_uid.c, MIT; built by the native area).
//
//   const check = createPeerCheck({ expectedUid: 12203, getPeerUid: socket => uid });
//   check(socket) -> true | false   (never throws)
//
// Fails closed: no getPeerUid, a throwing getPeerUid, a non-integer uid or a different uid all
// give false. Only `allowUnchecked: true` (desktop emulator, where the socket file is 0600 in a
// private dev dir) accepts peers without a uid; that choice is logged once at WARN.

function createPeerCheck(opts) {
    opts = opts || {};
    const expected = Array.isArray(opts.expectedUid) ? opts.expectedUid : [opts.expectedUid];
    const uids = expected.filter(u => Number.isInteger(u) && u >= 0);
    const getPeerUid = typeof opts.getPeerUid === 'function' ? opts.getPeerUid : null;
    const log = opts.log || null;
    let warned = false;
    return function checkPeer(socket) {
        if (!getPeerUid) {
            if (opts.allowUnchecked === true) {
                if (!warned && log && log.warn) { warned = true; log.warn('peer uid not checked (no SO_PEERCRED helper); dev/emulator mode only'); }
                return true;
            }
            return false;
        }
        let uid;
        try { uid = getPeerUid(socket); } catch (e) { return false; }
        return Number.isInteger(uid) && uids.indexOf(uid) >= 0;
    };
}

module.exports = { createPeerCheck: createPeerCheck };
