// SPDX-License-Identifier: MIT
'use strict';
// Single source of the tool identity (services/supervisor/identity.json): ids, fixed service uids,
// paths. Read by the supervisor, the Store hooks, release/build.py and tools/gen_paths.js (which
// writes native/launcher/paths.h from it). Validated once, so the root-side modules can build paths
// and patterns from it without re-checking.
// Adapted from mgu-lampa runtime/identity.js (MIT, ours; derived from pllanaio/mgu-browser, MIT),
// see THIRD_PARTY_NOTICES.md.
const fs = require('fs'), path = require('path');

const FILE = path.join(__dirname, 'identity.json');
const PATH_KEYS = ['root', 'stateDir', 'cacheDir', 'runDir', 'statusFile', 'coreDir', 'coreSock', 'coreSockLink',
    'imgDir', 'playerDir', 'playerSock', 'playerSockLink', 'playerCtlDir', 'playerCtlSock', 'playerCtlSockLink',
    'mediaDir', 'mgvfFile', 'uidsTxt', 'uplinkUidsDir', 'node'];
const REL_KEYS = ['launcher', 'coreMain', 'playerBin'];

function cleanPath(v) {
    return typeof v === 'string' && v.length <= 108 && /^\/[A-Za-z0-9_./-]+$/.test(v) && v.indexOf('..') < 0 && !/\/$/.test(v) && v.indexOf('//') < 0;
}
function under(child, parent) { return child.indexOf(parent + '/') === 0; }

const GROUP_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * The one group rule (ADR-0024, plan 0.1.7 §4.1): the player gets `audio.group` (the SmartX writer
 * group) as primary and supplementary gid unless that gid is also the gid of a forbidden group.
 * The C launcher supports exactly one forbidden group (CD_AUDIO_FORBIDDEN_GROUP in paths.h).
 */
function validateAudio(audio) {
    if (!audio || typeof audio !== 'object' || Array.isArray(audio)) throw new Error('Invalid identity audio');
    if (typeof audio.group !== 'string' || !GROUP_NAME.test(audio.group)) throw new Error('Invalid identity audio.group');
    const forbidden = audio.forbiddenGroups;
    if (!Array.isArray(forbidden) || forbidden.length !== 1) throw new Error('Identity audio.forbiddenGroups must name exactly one group');
    forbidden.forEach(g => {
        if (typeof g !== 'string' || !GROUP_NAME.test(g)) throw new Error('Invalid identity audio.forbiddenGroups');
        if (g === audio.group) throw new Error('Identity audio.group cannot be forbidden');
    });
    if (Object.keys(audio).some(k => k !== 'group' && k !== 'forbiddenGroups')) throw new Error('Unknown key in identity audio');
}

function validate(id) {
    if (!id || typeof id !== 'object') throw new Error('Invalid tool identity');
    if (typeof id.appId !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(id.appId)) throw new Error('Invalid identity appId');
    if (typeof id.toolId !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id.toolId)) throw new Error('Invalid identity toolId');
    if (id.unit !== id.toolId + '.service') throw new Error('Identity unit must be <toolId>.service');
    ['coreUid', 'playerUid'].forEach(k => {
        if (!Number.isInteger(id[k]) || id[k] < 1000 || id[k] > 12200) throw new Error('Invalid identity ' + k);
    });
    if (id.coreUid === id.playerUid) throw new Error('Core and player need different uids');
    if (!Number.isInteger(id.mainAppUid) || id.mainAppUid < 1000 || id.mainAppUid > 65535) throw new Error('Invalid identity mainAppUid');
    if (!Number.isInteger(id.mediaTmpfsMB) || id.mediaTmpfsMB < 8 || id.mediaTmpfsMB > 512) throw new Error('Invalid identity mediaTmpfsMB');
    PATH_KEYS.forEach(k => { if (!cleanPath(id[k])) throw new Error('Invalid identity path ' + k); });
    REL_KEYS.forEach(k => {
        if (typeof id[k] !== 'string' || !/^[a-z][A-Za-z0-9_./-]*$/.test(id[k]) || id[k].indexOf('..') >= 0) throw new Error('Invalid identity file ' + k);
    });
    if (id.root !== '/var/opt/' + id.toolId) throw new Error('Identity root must be /var/opt/<toolId>');
    if (!under(id.stateDir, id.root) || !under(id.cacheDir, id.root)) throw new Error('State and cache live under the tool root');
    ['statusFile', 'coreDir', 'imgDir', 'playerDir', 'playerCtlDir', 'coreSockLink', 'playerSockLink', 'playerCtlSockLink'].forEach(k => {
        if (path.posix.dirname(id[k]) !== id.runDir) throw new Error('Identity ' + k + ' must be directly in runDir');
    });
    if (path.posix.dirname(id.coreSock) !== id.coreDir) throw new Error('coreSock must be in coreDir');
    if (path.posix.dirname(id.playerSock) !== id.playerDir) throw new Error('playerSock must be in playerDir');
    if (path.posix.dirname(id.playerCtlSock) !== id.playerCtlDir) throw new Error('playerCtlSock must be in playerCtlDir');
    if (!/^\/dev\/shm\/mgu-video-[A-Za-z0-9_-]{1,40}$/.test(id.mgvfFile)) throw new Error('MGVF file must be /dev/shm/mgu-video-<name>');
    validateAudio(id.audio);
    return id;
}

function load(file) {
    const text = fs.readFileSync(file || FILE, 'utf8');
    if (Buffer.byteLength(text) > 16384) throw new Error('Oversized tool identity');
    return validate(JSON.parse(text));
}

function escapeRegExp(text) { return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

let cached = null;
module.exports = function identity() { if (!cached) cached = load(); return cached; };
module.exports.load = load;
module.exports.validate = validate;
module.exports.escapeRegExp = escapeRegExp;
module.exports.FILE = FILE;
