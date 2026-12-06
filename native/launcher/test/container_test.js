// SPDX-License-Identifier: MIT
'use strict';
// Root-in-a-container test of the cinedrive-d tool package (run by native/launcher/test/run_docker.sh
// inside node:8.16.2-slim, linux/amd64). NEVER run on a host: it writes /var/opt, /run, /dev/shm and
// /etc-adjacent paths of the container it runs in, and refuses to run outside one.
//
// It installs the built package like mgu-deploy is understood to (files/ -> versions/<v>, current ->
// it; INFERRED), adds a FIXTURE uids.txt and a FIXTURE fake player script, and checks:
//   launcher: refuses non-root, bad arguments, untrusted entry points; --check; real privilege drop
//   supervisor: dirs/modes/owners, symlinks, MGVF owner rule, Core as uid C with NoNewPrivs,
//   core.sock C:A 0660 serving the app uid and refusing another uid (peer_uid.node), restarts of a
//   killed Core and a crashing player with backoff while the supervisor stays up, a changed app uid,
//   clean stop on SIGTERM.
const fs = require('fs'), path = require('path'), cp = require('child_process'), net = require('net');

const WORK = '/work', ROOT = '/var/opt/cinedrive-d', APP = 12345, APP2 = 12346, CORE = 3941, PLAYER = 3942;
const results = { pass: 0, fail: 0 };
function ok(name, cond, detail) {
    if (cond) { results.pass++; console.log('ok   ' + name); } else { results.fail++; console.log('FAIL ' + name + (detail ? ' -- ' + detail : '')); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function until(fn, ms) {
    const end = Date.now() + ms;
    for (;;) {
        let v;
        try { v = fn(); } catch (e) { v = null; }
        if (v) return v;
        if (Date.now() > end) return null;
        await sleep(200);
    }
}
function sh(cmd) { return cp.execSync(cmd, { encoding: 'utf8' }); }
function stat(p) { try { return fs.lstatSync(p); } catch (e) { return null; } }
function owner(p) { const s = stat(p); return s ? s.uid + ':' + s.gid + ' ' + (s.mode & 0o7777).toString(8) : 'missing'; }
function status() { return JSON.parse(fs.readFileSync('/run/cinedrive/status.json', 'utf8')); }
function procStatus(pid, key) { const m = new RegExp('^' + key + ':\\s*(.*)$', 'm').exec(fs.readFileSync('/proc/' + pid + '/status', 'utf8')); return m ? m[1].trim().split(/\s+/).join(' ') : null; }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
function launch(args, opts) { return cp.spawnSync(ROOT + '/current/bin/cinedrive-launch', args, Object.assign({ encoding: 'utf8', timeout: 10000 }, opts || {})); }

// A client process as uid/gid: hello on core.sock. Prints JSON {hello} or {error}.
function client(uid, gid) {
    const code = "const {connectIpc}=require('/work/ipc/ipc_client');connectIpc({path:'/run/cinedrive/core.sock',proto:1,app:'cinedrive',version:'0.0.0',timeoutMs:4000})" +
        ".then(c=>{console.log(JSON.stringify({hello:c.hello}));c.close();},e=>console.log(JSON.stringify({error:e.code||e.message})));";
    const r = cp.spawnSync(process.execPath, ['-e', code], { uid: uid, gid: gid, encoding: 'utf8', timeout: 10000 });
    try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch (e) { return { error: 'no output: ' + r.stderr }; }
}

function install() {
    const tgz = fs.readdirSync(WORK).filter(n => /^cinedrive-d@.*\.tgz$/.test(n))[0];
    const version = /@(.*)\.tgz$/.exec(tgz)[1];
    sh('mkdir -p /tmp/pkg && tar -xzf ' + WORK + '/' + tgz + ' -C /tmp/pkg');
    sh('mkdir -p ' + ROOT + '/versions && rm -rf ' + ROOT + '/versions/' + version + ' && cp -a /tmp/pkg/files ' + ROOT + '/versions/' + version);
    sh('ln -sfn versions/' + version + ' ' + ROOT + '/current && chown -R 0:0 ' + ROOT + ' && chmod 0755 /var/opt ' + ROOT);
    // FIXTURE fake player (the real release player comes from the player area).
    fs.writeFileSync(ROOT + '/versions/' + version + '/bin/cinedrive-playerd', [
        '#!/bin/sh', '# FIXTURE fake player for the container test, not the real player',
        '{ echo "uid=$(id -u) gid=$(id -g) groups=$(id -G)"; echo "args=$*"; grep -E "^NoNewPrivs" /proc/self/status; echo "env=$(env | sort | tr "\\n" " ")"; } > /tmp/fake_player.out',
        '[ -f /tmp/fake_player.crash ] && exit 3', 'exec sleep 1000', ''].join('\n'), { mode: 0o755 });
    // The head unit has the system Node at /usr/bin/node; the image has it in /usr/local/bin.
    if (!fs.existsSync('/usr/bin/node')) sh('cp ' + process.execPath + ' /usr/bin/node && chmod 0755 /usr/bin/node');
    // FIXTURE MainApp uid table.
    sh('mkdir -p /var/opt/public/oap/oap_12201/security');
    fs.writeFileSync('/var/opt/public/oap/oap_12201/security/uids.txt', '12290=fixture_other_app\n' + APP + '=cinedrive\n', { mode: 0o644 });
    return version;
}

async function main() {
    if (process.getuid() !== 0 || !fs.existsSync('/.dockerenv')) throw new Error('container_test.js runs only as root inside its Docker container');
    const version = install();
    ok('package installed (' + version + ')', fs.existsSync(ROOT + '/current/services/supervisor/supervisor.js'));

    // ---- launcher, directly ----
    let r = launch(['--check']);
    let check = {};
    try { check = JSON.parse(r.stdout); } catch (e) { /* below */ }
    ok('launcher --check: root, node, Core entry trusted', r.status === 0 && check.root && check.node && check.coreMain && check.player, r.stdout + r.stderr);
    ok('launcher reports the uids of identity.json', check.coreUid === CORE && check.playerUid === PLAYER);
    r = launch(['core', '--app-uid', String(APP), '--version', version], { uid: 1000, gid: 1000 });
    ok('launcher refuses a non-root caller (125)', r.status === 125, r.status + ' ' + r.stderr);
    [['core', '--app-uid', '100', '--version', version], ['core', '--app-uid', String(CORE), '--version', version],
        ['core', '--app-uid', String(APP), '--version', '1.2'], ['core', '--app-uid', '012345', '--version', version],
        ['player', '--app-uid', String(APP), '--extra'], ['shell', '--app-uid', String(APP)], []].forEach(a => {
        const x = launch(a);
        ok('launcher refuses args [' + a.join(' ') + ']', x.status === 125, x.status + ' ' + x.stderr);
    });
    sh('mkdir -p ' + ROOT + '/state && chown ' + CORE + ':' + CORE + ' ' + ROOT + '/state && chmod 0700 ' + ROOT + '/state');
    const main = fs.realpathSync(ROOT + '/current/services/cinedrive-core/main.js');
    fs.chmodSync(main, 0o664);
    r = launch(['core', '--app-uid', String(APP), '--version', version]);
    ok('launcher refuses a group-writable Core entry point', r.status === 125 && /untrusted Core/.test(r.stderr), r.stderr);
    fs.chmodSync(main, 0o644);
    fs.chownSync(ROOT + '/current/bin/cinedrive-playerd', 1000, 0);
    r = launch(['player', '--app-uid', String(APP)]);
    ok('launcher refuses a player binary not owned by root', r.status === 125 && /untrusted player/.test(r.stderr), r.stderr);
    fs.chownSync(fs.realpathSync(ROOT + '/current/bin/cinedrive-playerd'), 0, 0);

    // ---- peer_uid.node on this Node ----
    const addon = require(ROOT + '/current/services/cinedrive-core/peer_uid.node');
    const peer = await new Promise(resolve => {
        const srv = net.createServer(s => { let v; try { v = addon.peerUid(s._handle.fd); } catch (e) { v = e.message; } resolve(v); s.destroy(); srv.close(); });
        srv.listen('/tmp/peer.sock', () => net.connect('/tmp/peer.sock').on('error', () => {}));
    });
    ok('peer_uid.node returns the peer uid (' + process.version + ')', peer === 0, String(peer));
    let thrown = false;
    try { addon.peerUid(-1); } catch (e) { thrown = true; }
    ok('peer_uid.node throws on a bad fd', thrown);

    // ---- supervisor ----
    fs.writeFileSync('/dev/shm/mgu-video-cinedrive', 'planted by another user', { mode: 0o666 });
    fs.chownSync('/dev/shm/mgu-video-cinedrive', 1000, 1000);
    const sup = cp.spawn('/usr/bin/node', [ROOT + '/current/services/supervisor/supervisor.js'], {
        stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', NODE_OPTIONS: '--max-old-space-size=200', CINEDRIVE_FIXTURE_LEAK: 'fixture' }
    });
    let supLog = '';
    sup.stdout.on('data', d => { supLog += d; });
    sup.stderr.on('data', d => { supLog += d; });
    let supExit = null;
    sup.on('exit', (code, signal) => { supExit = { code: code, signal: signal }; });

    let s = await until(() => { const x = status(); return x.state === 'running' && x.children.core.state === 'running' && stat('/run/cinedrive/core/core.sock') ? x : null; }, 30000);
    ok('supervisor running with Core', !!s, supLog.slice(-2000));
    if (!s) return;
    ok('status: version, app uid, schema', s.version === version && s.appUid === APP && s.schema === 1);
    ok('status has no URLs or secrets', !/https?:|password|apiKey|token/i.test(JSON.stringify(s)));
    ok('/run/cinedrive root 0755', owner('/run/cinedrive') === '0:0 755', owner('/run/cinedrive'));
    ok('core dir C:A 2750 (setgid)', owner('/run/cinedrive/core') === CORE + ':' + APP + ' 2750', owner('/run/cinedrive/core'));
    ok('img dir C:A 2750', owner('/run/cinedrive/img') === CORE + ':' + APP + ' 2750', owner('/run/cinedrive/img'));
    ok('player dir P:A 2750', owner('/run/cinedrive/player') === PLAYER + ':' + APP + ' 2750', owner('/run/cinedrive/player'));
    ok('player-ctl dir P:C 2750', owner('/run/cinedrive/player-ctl') === PLAYER + ':' + CORE + ' 2750', owner('/run/cinedrive/player-ctl'));
    ok('state dir C:C 0700', owner(ROOT + '/state') === CORE + ':' + CORE + ' 700', owner(ROOT + '/state'));
    ok('cache dir C:C 0700', owner(ROOT + '/cache') === CORE + ':' + CORE + ' 700', owner(ROOT + '/cache'));
    ok('symlink core.sock -> core/core.sock', fs.readlinkSync('/run/cinedrive/core.sock') === 'core/core.sock');
    ok('symlink player.sock, player-ctl.sock', fs.readlinkSync('/run/cinedrive/player.sock') === 'player/player.sock' && fs.readlinkSync('/run/cinedrive/player-ctl.sock') === 'player-ctl/player-ctl.sock');
    const mg = stat('/dev/shm/mgu-video-cinedrive');
    ok('planted MGVF replaced: regular A:P 0660, empty', mg && mg.isFile() && owner('/dev/shm/mgu-video-cinedrive') === APP + ':' + PLAYER + ' 660' && mg.size === 0, owner('/dev/shm/mgu-video-cinedrive'));
    ok('media dir P:P 0711 (tmpfs: ' + s.mediaTmpfs + ')', owner('/run/cinedrive-media') === PLAYER + ':' + PLAYER + ' 711', owner('/run/cinedrive-media'));
    ok('core.sock C:A 0660 (group from the setgid dir)', owner('/run/cinedrive/core/core.sock') === CORE + ':' + APP + ' 660', owner('/run/cinedrive/core/core.sock'));

    const corePid = s.children.core.pid;
    ok('Core runs as uid/gid C, groups C only', procStatus(corePid, 'Uid') === [CORE, CORE, CORE, CORE].join(' ') && procStatus(corePid, 'Gid') === [CORE, CORE, CORE, CORE].join(' ') && procStatus(corePid, 'Groups') === String(CORE),
        procStatus(corePid, 'Uid') + ' / ' + procStatus(corePid, 'Groups'));
    ok('Core has NoNewPrivs and no capabilities', procStatus(corePid, 'NoNewPrivs') === '1' && /^0+$/.test(procStatus(corePid, 'CapEff')));
    let env = null;
    try { env = fs.readFileSync('/proc/' + corePid + '/environ', 'utf8').split('\0').filter(Boolean).sort(); } catch (e) { /* no CAP_SYS_PTRACE in the container */ }
    if (env) {
        ok('Core environment built by the launcher (no NODE_OPTIONS, no inherited variables)', env.indexOf('CINEDRIVE_APP_UID=' + APP) >= 0 && env.indexOf('CINEDRIVE_CORE_SOCK_MODE=0660') >= 0 &&
            env.indexOf('CINEDRIVE_PLATFORM=mgu') >= 0 && !env.some(e => /^(NODE_OPTIONS|LD_|CINEDRIVE_FIXTURE)/.test(e)), env.join(' '));
    } else console.log('skip Core environment (/proc/<pid>/environ needs ptrace access here; the player check below covers the launcher env)');
    let c = client(APP, APP);
    ok('app uid gets hello on /run/cinedrive/core.sock', c.hello && c.hello.proto === 1, JSON.stringify(c));
    c = client(4000, APP);
    ok('another uid in group A is refused by SO_PEERCRED (peer_uid.node)', !c.hello, JSON.stringify(c));
    c = client(4001, 4001);
    ok('a uid outside group A cannot reach the socket', !c.hello && /EACCES|ECLOSED/.test(c.error || ''), JSON.stringify(c));

    const playerOut = await until(() => fs.readFileSync('/tmp/fake_player.out', 'utf8'), 10000);
    ok('player started through the launcher as uid P', !!playerOut && /^uid=3942 gid=3942 groups=3942( 44)?$/m.test(playerOut), playerOut);
    ok('player gets the video group when /etc/group has one', !!playerOut && / 44$/m.test(playerOut.split('\n')[0]), playerOut && playerOut.split('\n')[0]);
    ok('player args: sockets, peer uids, MGVF without create, media dir', !!playerOut && playerOut.indexOf('args=--socket /run/cinedrive/player/player.sock --socket-mode 0660 --peer-uid ' + APP +
        ' --ctl-socket /run/cinedrive/player-ctl/player-ctl.sock --ctl-socket-mode 0660 --ctl-peer-uid ' + CORE + ' --mgvf /dev/shm/mgu-video-cinedrive --no-create-mgvf --media-dir /run/cinedrive-media') >= 0, playerOut);
    ok('player has NoNewPrivs, clean env', !!playerOut && /NoNewPrivs:\s*1/.test(playerOut) && !/NODE_OPTIONS|CINEDRIVE_FIXTURE/.test(playerOut));

    // ---- restarts ----
    process.kill(corePid, 'SIGKILL');
    s = await until(() => { const x = status(); return x.children.core.state === 'running' && x.children.core.pid !== corePid && x.children.core.restarts >= 1 && stat('/run/cinedrive/core/core.sock') ? x : null; }, 20000);
    ok('killed Core is restarted; supervisor alive', !!s && alive(sup.pid) && supExit === null, JSON.stringify(s && s.children.core));
    c = await until(() => { const x = client(APP, APP); return x.hello ? x : null; }, 10000);
    ok('restarted Core serves the app again', !!c);

    fs.writeFileSync('/tmp/fake_player.crash', '');
    const p0 = status().children.player;
    process.kill(p0.pid, 'SIGKILL');
    s = await until(() => { const x = status(); return x.children.player.restarts >= p0.restarts + 3 ? x : null; }, 20000);
    ok('crashing player restarted with backoff (3 restarts)', !!s && s.children.player.lastExit.code === 3, JSON.stringify(s && s.children.player));
    const grown = await until(() => { const x = status().children.player; return x.state === 'backoff' && x.nextStartInMs > 2000 ? x : null; }, 15000);
    ok('backoff grows (next start in > 2 s after repeated crashes)', !!grown, JSON.stringify(status().children.player));
    ok('supervisor stays up while the player crashes', alive(sup.pid) && supExit === null);
    fs.unlinkSync('/tmp/fake_player.crash');

    // ---- app reinstalled with another uid ----
    fs.writeFileSync('/var/opt/public/oap/oap_12201/security/uids.txt', APP2 + '=cinedrive\n', { mode: 0o644 });
    s = await until(() => { const x = status(); return x.appUid === APP2 && x.state === 'running' && x.children.core.state === 'running' ? x : null; }, 40000);
    ok('new app uid picked up, children restarted', !!s, JSON.stringify(status()));
    await until(() => owner('/run/cinedrive/core/core.sock') === CORE + ':' + APP2 + ' 660', 15000);
    ok('dirs, socket and MGVF follow the new app uid', owner('/run/cinedrive/core') === CORE + ':' + APP2 + ' 2750' &&
        owner('/dev/shm/mgu-video-cinedrive') === APP2 + ':' + PLAYER + ' 660' && owner('/run/cinedrive/core/core.sock') === CORE + ':' + APP2 + ' 660',
        owner('/run/cinedrive/core') + ' ' + owner('/dev/shm/mgu-video-cinedrive') + ' ' + owner('/run/cinedrive/core/core.sock'));
    c = await until(() => { const x = client(APP2, APP2); return x.hello ? x : null; }, 10000);
    ok('Core serves the new app uid', !!c);
    c = client(APP, APP);
    ok('the old app uid is refused', !c.hello, JSON.stringify(c));

    // ---- Store check hook ----
    r = cp.spawnSync('/bin/sh', [ROOT + '/current/check.sh'], { encoding: 'utf8', timeout: 60000 });
    ok('check.sh passes', r.status === 0 && /Core is serving/.test(r.stdout), r.stdout + r.stderr);

    // ---- stop ----
    const pids = [status().children.core.pid, status().children.player.pid].filter(Boolean);
    sup.kill('SIGTERM');
    await until(() => supExit, 20000);
    ok('SIGTERM: supervisor exits 0', supExit && supExit.code === 0, JSON.stringify(supExit));
    ok('children are gone', pids.every(p => !alive(p)), pids.join(','));
    ok('status says stopped', status().state === 'stopped');
}

main().then(() => {
    console.log('container test: pass ' + results.pass + ', fail ' + results.fail + ' (node ' + process.version + ')');
    process.exit(results.fail ? 1 : 0);
}, e => { console.log('container test crashed: ' + (e && e.stack)); process.exit(2); });
