#!/usr/bin/env node
// SPDX-License-Identifier: MIT
'use strict';
// E2E only: keeps the desk stack running for the emulator (tests/e2e/README.md §Emulator): MOCK servers
// (tests/e2e/fake_e2e_servers.js) + the REAL Core + the FAKE player (frames into <repo>/.dev/shm, which the
// emulator's video patch shows). Prints the environment for `node dev/emu.js` and waits for Ctrl-C.
//
//   node tests/e2e/serve.js --media FILE [--configure] [--write-env FILE]
//     --configure  sets, through Core's settings.set, what a user would type in the wizard (TMDB key,
//                  Jackett + JacRed + Prowlarr, TorrServer), so the emulator starts on Home; without it
//                  the emulator starts in the first-run wizard
//     --write-env   writes CINEDRIVE_CORE_SOCK=... / CINEDRIVE_PLAYER_SOCK=... lines there
//   then:  env $(cat FILE) node dev/emu.js --no-open
// TMDB is official-host-only and has no UI field for its base, so tmdb.apiBase/imageBase always point at
// the HTTPS MOCK (test-only, as in tests/e2e/run.js).
const fs = require('fs'), os = require('os'), path = require('path');
const { connectCore } = require('../../packages/core_api/core_client');
const { startServers, KEYS } = require('./fake_e2e_servers');
const { startStack } = require('./e2e_stack');
const tmp = require('../../test/lib/tmp');

function parseArgs(argv) {
    const o = { media: '', configure: false, envFile: '' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--media') o.media = path.resolve(argv[++i]);
        else if (a === '--configure') o.configure = true;
        else if (a === '--write-env') o.envFile = path.resolve(argv[++i]);
        else throw new Error('unknown option ' + a + '\nusage: node tests/e2e/serve.js --media FILE [--configure] [--write-env FILE]');
    }
    if (!o.media || !fs.existsSync(o.media)) throw new Error('--media FILE is required');
    return o;
}

async function main() {
    const o = parseArgs(process.argv.slice(2));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-e2e-serve-'));
    const servers = await startServers({ dir: dir, mediaFile: o.media });
    const stack = await startStack({ dir: dir, certFile: servers.certFile, shmDir: path.resolve(__dirname, '..', '..', '.dev', 'shm') });
    const admin = await connectCore({ path: stack.paths.core, version: 'e2e-serve' });
    const M = servers.mocks;
    const values = { 'tmdb.apiBase': servers.tmdbApiBase, 'tmdb.imageBase': servers.tmdbImageBase };
    if (o.configure) {
        Object.assign(values, {
            'tmdb.key': KEYS.tmdb, 'ui.language': 'ru',
            parsers: [
                { entryId: 'p-fixture-jackett', type: 'jackett', name: 'FIXTURE Jackett', url: M.jackett.origin, apiKey: KEYS.jackett, enabled: true, priority: 0 },
                { entryId: 'p-fixture-jacred', type: 'jacred', name: 'FIXTURE JacRed', url: M.jacred.origin, enabled: true, priority: 1 },
                { entryId: 'p-fixture-prowlarr', type: 'prowlarr', name: 'FIXTURE Prowlarr', url: M.prowlarr.origin, apiKey: KEYS.prowlarr, enabled: true, priority: 2 }
            ],
            torrservers: [{ entryId: 'ts-fixture', name: 'FIXTURE TorrServer', url: M.torrserver.origin, user: KEYS.tsUser, password: KEYS.tsPass, primary: true }]
        });
    }
    await admin.call('settings.set', { values: values });
    admin.close();
    const env = 'CINEDRIVE_CORE_SOCK=' + stack.paths.core + '\nCINEDRIVE_PLAYER_SOCK=' + stack.paths.player + '\n';
    if (o.envFile) fs.writeFileSync(o.envFile, env);
    console.log('# MOCK servers: TMDB ' + M.tmdb.origin + ', Jackett ' + M.jackett.origin + ', JacRed ' + M.jacred.origin + ', Prowlarr ' + M.prowlarr.origin + ', TorrServer ' + M.torrserver.origin);
    console.log('# REAL Core (state ' + stack.paths.state + '), FAKE player; ' + (o.configure ? 'configured' : 'first run (wizard)'));
    console.log(env.trim());
    let stopping = false;
    const stop = async () => {
        if (stopping) return;
        stopping = true;
        await stack.stop(); await servers.close(); tmp.rmrf(dir);
        process.exit(0);
    };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

main().catch(e => { console.error('serve: ' + (e && e.stack || e)); process.exit(1); });
