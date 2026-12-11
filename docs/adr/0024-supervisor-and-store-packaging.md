<!-- SPDX-License-Identifier: MIT -->
# ADR-0024: Root supervisor, launcher and Store packaging (cinedrive-d)

- Status: accepted (supervisor/packaging area, release 0.1.0 round). **Everything here is unverified
  on a car.** Facts it builds on carry their labels in MGU_COMPATIBILITY §6 and §10.
- Related: ARCHITECTURE §3, §9.1; ADR-0001, ADR-0005, ADR-0012 §7, ADR-0017 §3, ADR-0021;
  [INSTALL.md](../INSTALL.md); [release/README.md](../../release/README.md).

## Context

ARCHITECTURE §3 sketches the root service `cinedrive-d`: dirs, sockets, the MGVF file, app uid
discovery, privilege drop, restarts. It leaves open how a non-root socket server gets the app's
group on its socket, who mounts the media tmpfs, how children are started without a setuid helper,
which uids we use, and how the tool and the app reach the MGU Store. mgu-lampa (ML, ours, MIT)
solved the same problems for one service; we copy its structure where it fits.

## Decision

1. **Identity in one file.** `services/supervisor/identity.json` holds the tool id `cinedrive-d`,
   app id `cinedrive`, fixed service uids **C = 3941** (Core) and **P = 3942** (player), and every
   path. `identity.js` validates it; `tools/gen_paths.js` writes `native/launcher/paths.h` from it
   (sha256 in the header, checked by tests, `docker_build.sh` and `native_build.py`). Fixed uids
   follow ML (3917); 3941/3942 are below MainApp's app range (≥ 12203) and are checked at every
   start against `/etc/passwd` and `/var/opt/mgu-uplink/uids.d/*` (state `uid_conflict`, retried,
   never fatal). Both uids are registered for egress by `component.json` `internet: true, uids`.
2. **One unit, a Node supervisor that stays root.** `units/cinedrive-d.service` runs
   `/usr/bin/node …/current/services/supervisor/supervisor.js`. It must recreate dirs, the frame
   file and the media mount between child restarts, so it keeps root, but it runs no network code
   and parses no remote data. `Restart=always` is only the last resort.
3. **Children through a static C launcher.** `bin/cinedrive-launch` (static glibc 2.27, Ubuntu
   18.04 builder, no NSS calls) takes only `core|player --app-uid A [--version X.Y.Z]`; uids, paths
   and arguments are compiled in. It refuses unless the entry point and every directory from the
   tool root down are root-owned and not group/other-writable, then `setgroups` + `setresgid` +
   `setresuid`, proves root cannot be regained, sets `PR_SET_NO_NEW_PRIVS` (player also
   `PR_SET_DUMPABLE 0`), `RLIMIT_CORE 0`, closes fds ≥ 3 and execs with an environment built from
   scratch. The player gets the `video` group read from a root-owned `/etc/group` (for
   `/dev/dri/renderD128`). `--check` prints a JSON self-check of the compiled-in `current` paths
   (a diagnostic for people with a shell; the Store check hook does not run it, see point 9).
4. **Run dir: one setgid directory per socket server (deviation from ARCHITECTURE §3).** §3 has
   `/run/cinedrive/` root:A 0750 with the sockets in it. A server running as C or P is not in
   group A and cannot `chgrp` its socket to A. So `/run/cinedrive` is root 0755 and holds:

   | Dir | Owner:group mode | Holds |
   |---|---|---|
   | `core/` | C:A 2750 | `core.sock` (C:A 0660, Core `CINEDRIVE_CORE_SOCK_MODE=0660`) |
   | `img/` | C:A 2750 | decoded images (files inherit group A) |
   | `player/` | P:A 2750 | `player.sock` (P:A 0660) |
   | `player-ctl/` | P:C 2750 | `player-ctl.sock` (P:C 0660) |

   The new socket inherits the directory's group (setgid), the directory's 0750 keeps everyone else
   out, and `SO_PEERCRED` checks stay the real gate. Symlinks `core.sock`, `player.sock`,
   `player-ctl.sock` in `/run/cinedrive` keep the §3/ADR-0012 paths working. Stale sockets (only
   sockets) are removed before each child start.
5. **Media tmpfs and frame file by the supervisor, before each player start.** `/run/cinedrive-media`
   is P:P 0711, a `tmpfs size=64m,nodev,nosuid,noexec` mounted by the supervisor (not
   `ExecStartPre`); if the mount fails it stays a plain directory and `status.json` says
   `mediaTmpfs: false`. `/dev/shm/mgu-video-cinedrive` must be a regular file, one link, A:P 0660;
   anything else found there (other owner, symlink, hard link, extra bits) is unlinked and the file
   is created anew with `O_EXCL|O_NOFOLLOW`. `/dev/shm` is world-writable, so another uid can take
   the name between unlink and create; this is retried 5 times, then the player start fails with a
   clear reason in the log and goes to backoff (a denial of service, never a symlink follow). The
   player is started with `--no-create-mgvf`.
6. **App uid discovery and change.** The app uid comes from MainApp's `uids.txt` (`<uid>=cinedrive`,
   file owned by root or MainApp 12201, not other-writable). Without it the supervisor waits
   (`waiting_for_app`, polled every 5 s); children start only once it exists. It is re-read every
   15 s; a changed value (another uid, or no line for the app) must be read twice in a row, 2 s
   apart, so a torn rewrite of `uids.txt` cannot restart anything. Then both children are stopped,
   owners fixed and the children started again (or the supervisor waits for the app again).
7. **Restarts never stop the service.** A child that exits (or fails to spawn) is restarted after
   1 s, 2 s, 4 s … capped at 60 s; the backoff resets after 60 s of uptime. Setup errors are retried
   every 30 s. The supervisor exits only on SIGTERM/SIGINT (stop: SIGTERM to children, SIGKILL
   after 5 s); `uncaughtException` is logged, not fatal, because a stopped service can reboot the
   head unit (MGU_COMPATIBILITY §6).
8. **Status without secrets.** `/run/cinedrive/status.json` (root 0644): state, version, pid, app
   uid, media tmpfs flag, per child state/pid/restarts/last exit. No URLs, hosts or settings. It is
   rewritten on every change and every 30 s (heartbeat, as ML `startup_status.js`), because the
   check hook treats a status older than 90 s as stale.
9. **Store hooks (from ML).** `activate` (`services/supervisor/activate.js`): recmgr whitelists the
   unit only from the next boot, so the first install asks for one head-unit restart; after an
   update it starts a stopped unit only when recmgr already knew it at this boot. `check`
   (`check.sh` → `check.js`): syntax-checks the shipped JS with the system Node, loads
   `peer_uid.node`, checks that the shipped launcher in the hook's own folder is an executable
   regular file, then waits ≤ 20 s for a fresh status of this version with Core serving `core.sock`
   C:A 0660. It reads nothing below `current` (when mgu-deploy switches it is INFERRED). The player
   is reported, not required, so browsing works while the player is in backoff. It passes with a
   note, without waiting, when `uids.txt` has no CINEDRIVE app (as ML), or when there is no status
   file at all and recmgr has not loaded the unit at this boot (first install: the unit runs only
   after the head-unit restart). A supervisor that has written a status is always waited for.
10. **Packaging.**
    - App: `mgu-repo.json` (schema 1, as ML) lets the Store build `apps/cinedrive` from source with
      `tools/build_store.py` and the owner's `oap-sdk`; `requires` names `cinedrive-d` at the same
      version and the platform floors `mgu-uplink 0.7.3`, `mgu-render 0.6.11`, `mgu-deploy 0.7.17`.
    - Tool: `release/build.py` writes `cinedrive-d@<v>.tgz` (component.json with `files[]` sha256 and
      mode, `units/`, `files/`), deterministic packaging (sorted, uid/gid/mtime 0, gzip mtime 0) of
      given inputs. Payload: the
      supervisor, Core and the closure of its literal requires (never `test/` or `fixtures/`), the
      launcher, `peer_uid.node`, the player, notices. component.json: `internet`, `uids [3941, 3942]`,
      `recmgr`, `crashNames`, `restart`, `activate`, `check`, `uninstallable`.
    - Native files are built only in Docker (`release/docker_build.sh`, Ubuntu 18.04 + Node 8.16.2
      headers; base images pinned by digest, toolchain packages pinned to exact bionic versions, the
      full package list recorded in the image; a rebuilt image gave byte-identical launcher and
      `peer_uid.node` on 2026-12-06) and audited (`release/elf_audit.py`: x86-64, GLIBC ≤ 2.27, no RPATH, allowed NEEDED).
    - Release channel: `release/publish.py` writes `catalog.json` schema 2 + `SHA256SUMS`; it refuses
      dry-run, FIXTURE-native or player-less builds. Only `.github/workflows/release.yml` publishes,
      on a pushed `v*` tag: a read-only build job, then a publish job that uploads to a draft
      release, re-downloads every asset, publishes it, and switches `catalog.json` in the `catalog`
      release last. No owner or host is written into the code.

## Consequences

- The player must accept `--socket-mode 0660 --peer-uid A --ctl-socket … --ctl-socket-mode 0660
  --ctl-peer-uid C --mgvf … --no-create-mgvf --media-dir …` (it does in the current tree) and
  `player-ctl.sock` sessions (ADR-0021) before it can play through the UI.
- A release cannot be published until the player area ships a glibc ≤ 2.27 release binary
  (`native/player/release/`); the workflow fails clearly until then.
- ARCHITECTURE §3 (run dir mode, `ExecStartPre`, `service/launch.js`) is superseded by points 2, 4
  and 5 here.

## Unverified on a car

Fixed uids free on the unit; mgu-deploy's install layout (`versions/<v>`, `current`), `uids` field
handling and `LimitCORE`; `MemoryLimit=640M` honoured; the tmpfs mount allowed for the unit; the
renderer accepting the A:P 0660 frame file (U-V4); the `video` group and its gid; recmgr boot proof
files; Store rollback; whether uninstall deletes `/var/opt/cinedrive-d/state`; that an update
keeps the old version next to the new one and switches to it, and that the state dir survives it;
the order of the Store hooks: whether `check` runs after `current` is switched to the new version
and after the unit is started (the check is written not to depend on either, see point 9).

## Revision (0.1.7): the player's audio group for direct PCM (ADR-0004 revision 5)

- **One group rule**, in `services/supervisor/identity.json` `"audio": {"group": "mgu_alsa", "forbiddenGroups":
  ["ent_alsa"]}`, emitted into `native/launcher/paths.h` (`CD_AUDIO_GROUP`, `CD_AUDIO_FORBIDDEN_GROUP`) by
  `tools/gen_paths.js` (`--check` in CI) and applied the same way by the launcher (`audio_gid()`) and the supervisor
  (`setup.js audioGroupRule`). The gid comes from the same root-safe `/etc/group` reader as `video` (no NSS). It is
  refused when there is no usable line, the line is duplicated, an `ent_alsa` line is duplicated, the gid equals
  `ent_alsa`'s, or it equals the player, Core or app uid.
- **Player groups:** supplementary `{P, video?, mgu_alsa?}`; the **primary gid is `mgu_alsa`** when usable (SmartX
  creates its lock file under the writer's primary group), else P. `drop_g` checks real = effective = that gid and
  that root cannot be regained. With the group the player gets `--smartx-gid <gid>` (its lock check,
  PLAYER_CLIENT §2.0). Without it the player still starts; `media_sink` works only with an existing lock and
  `carlife` not at all (`smartx_lock`), and the screen says «Нет звука: нет доступа к звуковому выходу».
- **File group effects:** files the player creates (the card in `/run/cinedrive-media`) are `P:mgu_alsa 0644`; the
  MGVF file is unchanged (A:P 0660, made by the supervisor; the player writes it through its supplementary group P).
- **No plugin gate.** Whether the SmartX ALSA plugin exists is reported only (`--check` JSON `smartxGid`/`smartxWhy`,
  status.json `audio: {group, gid, smartxPlugin[, reason]}`, `check.js`), because withholding the group would not
  stop the plugin from being loaded. A missing group is a warning, never a failed check.
- No `RLIMIT_NICE` / real-time priority in 0.1.7 (the report's xruns and starves decide this for 0.1.8).
- **Unverified on a car:** that `mgu_alsa` exists, its gid, that SmartX accepts a writer with it as primary group,
  `ls -ln /run/smartx` (CAR_TEST_PLAN "0.1.7 звук PCM").
