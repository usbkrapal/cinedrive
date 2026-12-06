# CINEDRIVE status

Updated 2026-12-06 (0.1.3 round after the car test of 0.1.2; 0.1.2 lease DNS round; 0.1.1 built-in TMDB key round; the 0.1.0 sections below are older). Everything below was run on a laptop (macOS arm64) or in
Docker (linux/amd64 under emulation in colima). **No car results exist for 0.1.3.** Emulator and Docker results
say nothing about the head unit. Car observations of 0.1.1 and 0.1.2 were reported by a human and are marked as such.

## 0.1.3: https relay, reports, passenger Search and Settings (ADR-0028, ADR-0029, ADR-0020 rev 4)

**Desk: in progress (integration not finished; the version bump to 0.1.3 has not been done). Car: not run.**

What the owner reported from the car with 0.1.2 (human report, not measured by us):

- catalogue, parser and TorrServer preload work;
- Node 8.16.2 with OpenSSL 1.1.1t;
- Core found no mgu-uplink lease file; names resolved through the system DNS (one earlier ETIMEOUT);
- player-ctl connected; the park state read as parked;
- the TorrServer address is `https`, and the http-only player cannot open it (reproduced on the desk
  with a real TorrServer).

So the 0.1.2 DNS explanation was **not confirmed** for this car, and **why 0.1.1 failed is unknown**.

Done on the desk (details in CHANGELOG 0.1.3): https TorrServer relayed through Core on loopback
(ADR-0029); Telegram error reports with preview and consent (ADR-0028, API 1.2.0); Search and Settings
while moving for passengers only, with a new agreement version that must be accepted again (ADR-0020
rev 4); one «Смотреть» button with «Выбрать вручную»; launch errors stay visible; player waits,
watchdogs and `progress` event; Core `session.open` timeout 5 s with one reconnect; smoother lists;
«‹ Назад»; title length, login with a colon and small-file preload fixes.

| Run | Result |
|---|---|
| after the ADR-0020 safety fixes (off survives a UI restart, covered keyboard closes): `npm test`, Node 23.7.0 | 2221 pass, 0 fail, 0 skip |
| same code, Node 8.16.2 in Docker: apps, platform, core, ui, syntax and static guard tests only | 1389 pass, 0 fail, 1 skip (needs a non-root user) |
| `npm test`, `sh test/node8.sh`, player Docker runs, `sh tests/e2e/run_docker.sh`, real-chain e2e with a real TorrServer | see the release run (counts are not recorded here until it finishes) |

Fix round after the integration reviews (all desk): relay token grace period and monotonic clock, connection
limits, no chunked relay replies; player backoff on empty 206, hardware probe watchdog, current capabilities,
abandoned sessions (exit code 3); dialogs block touch; touch survives rebuilds; late old-session errors, «Повторить»
after `expired`, 16 s watchdog; drive safety (every gate flip delivered, off without Core, persisted permission,
covered keyboard closes). Known limits: an off lost when both Core and the app's write fail and the UI restarts;
a Core restart ends an https film (retry searches again); a hung Core keeps the prepare dialog until the
request timeout. Safety fix round runs: Node 23.7.0 whole suite 2221 pass; Node 8.16.2 subset 1389 pass, 1 skip.
Player Docker runs of the native round (FAKE MSDK): ctest 7/7, integration 47 pass, also under ASan/UBSan. The
release player (`dist/`) is being rebuilt and tested by a separate job; its counts are not recorded here.

Not run: anything on a car; release.yml on GitHub; the report relay Worker deployment with a real
Telegram chat; the `CINEDRIVE_REPORT_URL` repository variable in a real release build. Unverified on
the car: that the https relay plays video end to end (TLS from Core to the TorrServer, the player over
loopback); that reports leave the head unit through the uplink; passenger Search and Settings in
motion; the 5 s `session.open` timeout and the player watchdogs on real hardware.

Open: why 0.1.1 failed on the car; whether the lease file exists and is readable by uids 3941/3942
(Core found none on this car); the items listed under 0.1.2 below that were not closed; the version bump
and `BUILD_FLOOR` (`packages/core/clock_floor.js`) move at release.

## 0.1.2: lease DNS and real error causes (ADR-0027), 2026-12-06

> **Car follow-up (human report):** the DNS explanation below was not confirmed for this car. See 0.1.3.

**Desk: done. Car: not run.** First car test of 0.1.1 (BMW iDrive 7): TorrServer by IP address
«Проверить» worked; TMDB and a Jackett parser by host name showed «Сервер недоступен». Diagnosis
(INFERRED from the mgu-uplink README and peer projects, not measured on the car): mgu-uplink has no
resolver and the unit's resolver does not answer internet names; names must go through the lease
`dns` servers. Node 8 TLS to both hosts was tested in Docker (8.16.2, 8.9.4) and works.

Done on the desk: Core lease DNS (`packages/networking/uplink_dns.js`, ADR-0027); player lease DNS
(`native/player/src/dns.c`, `--dns-lease`); error causes kept end to end (contract API 1.1.0: status
`dns`, `tls`, `cause`, `clockSuspect`, `net.state` `cached`/`reason`, `diag.status.net`/`runtime`,
`diag.net`); JacRed classic `conf` accepted; UI for all of it (Settings result lines, banner,
Diagnostics, `diag.net` button); UI fixes (editor focus and clipped buttons, radio mark, Settings
title, selection fill, disabled buttons); versions 0.1.2.

| Run | Result |
|---|---|
| `npm test` (node v23.7.0) | pass 1977, fail 0, skip 0 |
| `sh test/node8.sh` (Node 8.16.2, Docker) | pass 1949, fail 0, skip 28 (27 Python packaging tests, 1 non-root test) |
| `CINEDRIVE_NODE8_IMAGE=node:8.9.4-slim sh test/node8.sh` | pass 1912, fail 0, skip 28, run before the last fix-up round; not re-run after it |
| player `run_docker.sh` (plain and ASan+UBSan), `release/build.sh`, `test_release.sh` (Debian 12, Ubuntu 18.04) | ctest 6/6; integration pass 34, fail 0; release audit PASS (GLIBC ≤ 2.17) |
| `sh tests/e2e/run_docker.sh` (real player, Node 8.16.2) | pass 19, fail 0 |
| Docker proof, real Core, resolver deliberately dead (`--dns 127.0.0.1`), FIXTURE lease | with lease: TMDB answered 401, parser `ok`; without lease: status `dns`, cause `EAI_AGAIN` (8.16.2) / `ENOTFOUND` (8.9.4) |

Not run: anything on a car; release.yml on GitHub; emulator screenshots after the last Diagnostics
layout change (`docs/screenshots/10_diagnostics.png` is out of date; 03b, 04, 05, 06, 06b still show
the old rail colour). Unverified on the car: that uids 3941/3942 can read `/run/mgu-uplink/lease.json`
and reach the lease DNS servers over UDP; the new selection colour and radio mark in sunlight.
Without mgu-uplink online TMDB and parsers still fail, now reported as `dns`.

Open: Home hero stays an empty box when TMDB fails with no cache; `errors.parser` in `diag.status`
has no parser id; a TorrServer name with only an AAAA record cannot be reached through the lease;
`BUILD_FLOOR` (`packages/core/clock_floor.js`) must move with each release.

## 0.1.1: built-in TMDB key (ADR-0026), 2026-12-06

Done on the desk: injection of `TMDB_API_KEY` into the cinedrive-d package by `release/build.py`
(keyless non-dry-run build fails; `publish.py prepare` refuses keyless tool packages and app packages
carrying a key); release.yml passes the secret only to the tool packaging step and keeps the keyed
hand-over artifact 1 day; Core loads the key, prefers it over a stored key, masks it in logs
(case-insensitive), reports `tmdbKeySource` and `tmdbKeyError`; TMDB key item removed from Settings
and the wizard (Settings can clear a key stored by 0.1.0); versions 0.1.1; the player build takes the
release version.

Latest test results (real output, uncommitted tree on top of HEAD 0a47523, logs `tk_*.txt` in the
scratchpad, not kept):

| Run | Result |
|---|---|
| `npm test` (node v23.7.0) | pass 1889, fail 0, skip 0 (57 s) |
| `sh test/node8.sh` (Node 8.16.2, Docker) | pass 1861, fail 0, skip 28 (108 s); 27 skips are Python packaging / build_store tests (no python3 in the image), 1 is the non-root-user test |
| `native/launcher/test/run_docker.sh` | container test pass 52, fail 0 (node 8.16.2) |
| `node tests/e2e/run.js --media tkmedia` (host, FAKE player) | pass 19, fail 0 (13 s) |
| `sh tests/e2e/run_docker.sh` (REAL player, node 8.16.2) | pass 19, fail 0 (14.6 s); log check "no secret in Core or player logs": 0 leaks |
| `build.py` release mode, no key / empty key | exit 1: "TMDB_API_KEY is empty ... keyless releases are refused" |
| `release/dry_run.sh` with a FIXTURE key (`--dry-run`) | exit 0; the value appears only in `files/services/cinedrive-core/tmdb_builtin_key.json` inside `cinedrive-d@0.1.1.tgz` (64 bytes, tar mode 0644, owner 0/0); 0 hits in `cinedrive@0.1.1.tgz`, console log and `build/release` metadata files |
| `build.py` release mode with the FIXTURE key | exit 0, 0 hits in the log |
| `git grep` of the FIXTURE value, whole tree | 0 hits; no added 32-hex string in `git diff HEAD` |

Notes: the e2e fixture clip was copied from an earlier scratch copy, not regenerated. `dry_run.sh`
always passes `--dry-run`, so a keyless `dry_run.sh` exits 0 by design; the keyless-release failure
was tested through `build.py` without `--dry-run`. The workflow's shell guard and `publish.py`
non-dry-run were read, not executed.

Not run: `release.yml` on GitHub (so `::add-mask::` and GitHub's secret masking are unverified; the
secret does not exist yet), `publish.py prepare` in non-dry-run mode, a rebuild of the release player
(the existing `dist/` player was reused, so `CD_RELEASE_VERSION` reaching the binary and BUILDINFO is
not verified end to end), and the car. Unverified: that mgu-deploy installs the key file readable for
Core (mode 0644 recorded; INFERRED install as root). Open for the owner: whether the built-in key may
go to a user-set `tmdb.apiBase` (now: yes, like a user key; ADR-0026).

## Release 0.1.0 (experimental)

**Desk: ready. Publication: mechanically prepared, not yet run on GitHub** (versions are 0.1.0, the
LGPL / MIT / OFL licence texts ship in both packages and the player's LGPL files are release assets;
open: first release.yml run on a test tag in `usbkrapal/cinedrive`). **Car: nothing verified.**

The whole flow works end to end on the desk against MOCK servers with FIXTURE data: first-run wizard
→ TMDB home rows with posters → search on the on-screen keyboard → details → seasons/episodes →
sources through the configured Jackett (in the emulator: Jackett + JacRed + Prowlarr) with verdicts →
TorrServer add/preload → player session → op 19 picture → pause → park gate pause → progress saved →
Core restart → «Продолжить» resumes at the saved position → episode → driving-mode settings with the
consent page. This passes 19/19 both with the FAKE player (macOS) and with the REAL release player
in ubuntu:18.04 (glibc 2.27, Node 8.16.2): `tests/e2e/README.md`.

| Phase | State (desk only) |
|---|---|
| 0 Ground truth and skeleton | done except kit bump (S-2, still `9b5e9cf`) and the car survey script (S-5) |
| 1 Native UI in the emulator | done for 0.1.0: every screen against the real Core + MOCK servers (docs/screenshots/), FAKE Core for UI work |
| 2 Video | desk done: UI VIDEO/op 19, release player (glibc 2.27, ELF audit, LGPL FFmpeg 5.1.11 subset, MSDK path tested against a FAKE MSDK); car steps not started |
| 3 Core, storage, IPC, supervisor | desk done: contract v1, supervisor, static launcher, `peer_uid.node`, root container test |
| 4 Providers and TMDB | desk done: wired into Core, TMDB cache + en fallback, Source Selection Engine; smoke-test script (R-7) open |
| 5 Catalog UI | mostly done (FEATURE_PARITY §5); open: collections, filters, My torrents, "only released" |
| 6-7 Player MVP, park gate | desk logic done (sessions, SW decode, ADTS files, MediaPlayer adapter, fail-closed gate, drive lock); every car check open |
| 8 Library | bookmarks, history, continue, resume done; timetable, recommended row open |
| 9 Packaging and Store | desk done (deterministic packages, dry run with the release player, release workflow); never run on GitHub; car install not tried |
| 10 Hardening | not started |

## Latest test results (real output, final tree of this round)

| Run | Result | Log (scratch, not kept) |
|---|---|---|
| `npm test` (node v23.7.0, macOS) | pass 1744, fail 0, skip 0, exit 0 | `<scratch>/rel_npm2.txt` |
| `sh test/node8.sh` (node:8.16.2-slim) | pass 1728, fail 0, skip 16 (103 s), exit 0 | `<scratch>/rel_node8.txt` |
| `CINEDRIVE_NODE8_IMAGE=node:8.9.4-slim sh test/node8.sh` (UI agent, earlier tree of this round) | pass 1721, fail 0, skip 16 | `ui2_node894.txt` |
| E2E FAKE player `node tests/e2e/run.js` (also inside npm test) | pass 19, fail 0 | `e2e_report_fake.json` |
| E2E REAL release player `sh tests/e2e/run_docker.sh` (ubuntu:18.04, Node 8.16.2) | pass 19, fail 0 (two consecutive runs) | `e2e_docker_run3.txt`, `e2e_docker_out2/` |
| Player dev `sh native/player/test/run_docker.sh` | ctest 5/5, integration pass 32, fail 0 | `e2e_player_dev.txt` |
| Player dev with `CD_PLAYER_SANITIZE=1` (player agent) | ctest 5/5, integration pass 32, fail 0 | `player_san_run2.txt` |
| Release player `native/player/release/test_release.sh` | Debian 12 pass 33; Ubuntu 18.04 (glibc 2.27) pass 33 (rebuilt 2026-12-06 04:43) | `r_test.txt` |
| Release player ELF audit (`build.sh`) | max symbol GLIBC_2.17 ≤ 2.27; NEEDED libc, libm, libpthread, libdl | `player_release_build2.txt` |
| Launcher + supervisor root container test `native/launcher/test/run_docker.sh` | pass 52, fail 0 (v8.16.2); `peer_uid.node` loads on v8.9.4 | `e2e_launcher.txt` |
| `CD_PLAYER_BIN=dist/cinedrive-playerd-x86_64 sh release/dry_run.sh` (docs agent) | exit 0; both `.tgz` + catalog (dry run, not publishable); player recorded with GLIBC ≤ 2.17, `incomplete: []` | `rel_dry_p.txt` |
| Release round (2026-12-06, release agent): `CD_PLAYER_BIN=dist/cinedrive-playerd-x86_64 sh release/dry_run.sh build/release-rel` | exit 0; `tar tzf cinedrive-d@0.1.0.tgz` lists `bin/cinedrive-playerd`, `licenses/FFmpeg-LGPL-2.1.txt`, `Intel-MSDK-MIT.txt`, `Inter-OFL.txt` (+ the 3 MIT files) and `THIRD_PARTY_NOTICES.md`; `cinedrive@0.1.0.tgz` carries the same `licenses/`; `publish.py prepare --dry-run --player-compliance dist` lists 7 LGPL assets (FFmpeg tarball, configure line, licence, objects, BUILDINFO, audit, SHA256SUMS); only "not publishable" reason: `built with --dry-run` | scratch `build/release-rel` (removed) |
| Same inputs without `--dry-run` (`build.py --player` + `publish.py prepare --repository fixture-owner/fixture-repo --player-compliance dist`) | exit 0, no "not publishable"; the same call without `--player-compliance` is refused | scratch `rel_real_*` |
| `node test/run.js test/packaging.test.js` (release round) | pass 20, fail 0 (new: licence texts in the package, `stage_compliance` checks, release.yml wiring) | |

- **Full verification run (2026-12-06, verifier, final tree, no code edited)**: `npm test` pass 1850, fail 0, skip 0 (node v23.7.0); `sh test/node8.sh` pass 1829, fail 0, skip 21 (Node 8.16.2, 106 s); `sh native/player/test/run_docker.sh` integration pass 33, fail 0; `sh native/launcher/test/run_docker.sh` pass 52, fail 0; `node tests/e2e/run.js --media <60 s FIXTURE mkv>` (FAKE player) pass 19, fail 0; `sh tests/e2e/run_docker.sh` (REAL release player, Node 8.16.2) pass 19, fail 0; `CD_PLAYER_BIN=dist/cinedrive-playerd-x86_64 sh release/dry_run.sh` exit 0. Release player rebuilt from the final tree (`sh native/player/release/build.sh`, 04:43) and re-checked: `test_release.sh` integration pass 33, fail 0 on Debian 12 and on Ubuntu 18.04 (glibc 2.27), including `no_container_duration` and `http_errors_and_auth`; `sh tests/e2e/run_docker.sh` with the rebuilt binary pass 19, fail 0; `release/dry_run.sh` exit 0 with `cinedrive@0.1.0.tgz` and `cinedrive-d@0.1.0.tgz`. Logs in the scratchpad: `v_npm.txt`, `v_node8.txt`, `v_player.txt`, `v_launcher.txt`, `v_e2efake.txt`, `v_e2edocker.txt`, `v_playerrel.txt`, `v_dry.txt`.
- **Final review-fix round (2026-12-06, final fixer)**: `npm test` pass 1850, fail 0, skip 0 (node
  v23.7.0); `sh test/node8.sh` pass 1829, fail 0, skip 21 (Node 8.16.2; the new release-body test
  needs python3); `sh native/player/test/run_docker.sh` ctest 5/5, integration pass 33, fail 0 (new:
  `no_container_duration`); `node tests/e2e/run.js --media <4 KiB FIXTURE file>` pass 19, fail 0
  (FAKE player). Not re-run this round: the REAL-player E2E (`tests/e2e/run_docker.sh`), ASan, the
  release build. `native/player/src/player.c` changed again (durationMs omitted when unknown): the
  release binary in `dist/` must be rebuilt before tagging.
- **Full suites (release fix round, shared tree)**: `npm test` pass 1820, fail 0; `sh test/node8.sh`
  (Node 8.16.2) pass 1800, fail 0, skip 20. The lead must re-run both on the final merged tree.
- **Skips under Node 8 (20)**: 12 packaging tests need `python3`, which the `node:8.16.2-slim` image
  lacks (they run in `npm test` on the Mac); 6 `build_store` tests (same reason); 1 Core test needs a
  non-root user (node8.sh runs as root).
- **Player sources changed after the release binary was built**: `native/player/src/http.c`, `http.h`
  and `source.c` were edited after `dist/cinedrive-playerd-*` and `dist/cinedrive-playerd-objects.tar`
  were produced, so those files do not describe the current source. Before tagging, repeat
  `sh native/player/release/build.sh`, the player Docker tests and the dry run (`CD_PLAYER_BIN=...
  sh release/dry_run.sh`).
- CI (`ci.yml`) and `release.yml` have never run on GitHub.

## Blockers

### Before tagging v0.1.0 (lead)

1. ~~Version numbers~~ done: `package.json`, `apps/cinedrive/app.json` and `mgu-repo.json`
   `requires["cinedrive-d"]` are 0.1.0 (`test/packaging.test.js` checks they agree).
2. ~~LGPL obligations~~ done on the desk: FFmpeg 5.1.11 (LGPL-2.1 text, source link and SHA-256,
   configure line, relink steps) and the Intel MSDK headers (MIT) are in `THIRD_PARTY_NOTICES.md` and
   `licenses/`; both packages ship the texts; `release.yml` passes `--player-compliance build/player`
   so the FFmpeg tarball, configure line, licence text, relink objects, BUILDINFO, audit and checksums
   are published assets. Not yet seen on GitHub.
3. ~~Inter OFL~~ done (L-1): `licenses/Inter-OFL.txt` and the notices entry. Still open: Inter font file
   provenance (U-5a).
4. **Store source repository** `usbkrapal/cinedrive` (Releases) has to exist; INSTALL.md and README
   name it.
5. **Release workflow never ran.** First run should be on a test tag in that repository; expect fixes.

### Before a car test (human only)

- A published 0.1.0 (above) and a person with the car; agents never touch it.
- The car checklist below; record results by hand (STATUS, tests/hardware/PLAYER_CHECKLIST.md).

## Must be verified on the car (all UNVERIFIED)

- **Install**: Store accepts the `usbkrapal/cinedrive` Releases source, installs `cinedrive-d` as a
  dependency, one reboot whitelists the tool (recmgr), update keeps `/var/opt/cinedrive-d/state`,
  uninstall cleans units/sockets/tmpfs/MGVF file (U-P5).
- **Supervisor**: uid discovery of the app, fixed uids 3941/3942 free and allowed by mgu-uplink
  (`component.json` `internet`, U-N1), socket directory/group modes, `peer_uid.node` on the unit's Node
  (8.16.2, and 8.9.4 on 2019 units), media tmpfs mount, restarts with backoff.
- **Renderer/UI**: mgu-render/1 layer mode, full-screen placement 1920x720, safe area, Inter atlases,
  32 MiB picture limit across apps, 3 s silence rule, HMI popup/CLOSED events, HMI BACK/HOME (U-19,
  U-P10), knob/tilt/press/long press/touch timings, idle frame rate.
- **Video**: op 19 with the MGVF file owned by the app uid, mode 0660 (U-V4); SW H.264 CPU load on
  Apollo Lake (U-V3); MSDK/libva present and usable through dlopen (U-V1); HEVC gate; picture edges.
- **Audio**: MediaPlayer `playFile`/`setTime` with our ADTS files, AudioManager connection,
  `currentItemTime` clock, A/V offset (U-A1..U-A3). No automatic run checks audio at all.
- **Park gate**: `statusCarSpeed2` freshness and values, `statusGearboxDrive` / `DataPowerTrain2`
  selector values (incl. `NP`), behaviour when signals are missing; picture off within one cycle when
  moving; reversing camera hides video; mode 3 arms only while parked.
- **Network**: TMDB reachable from the car's connection (possible regional blocking, FEATURE_PARITY §2),
  TLS of Node 8 against TMDB, the user's parser and TorrServer over LAN/hotspot.
- **Lifecycle**: app to background/foreground, head-unit sleep/wake, player or Core crash recovery
  without data loss (U-P7, U-P11); an app crash wipes its folder (the UI keeps nothing durable).

## Unverified assumptions (desk facts that still need the car)

- Kit pin `9b5e9cf` differs from ROADMAP's `15736131` (S-2); `app.json` signals and limits
  (`maxDiskUsage` 20 MiB, `cpuLimit` 60, `memoryKB` 196608) not checked on this firmware (U-P7).
- Docker numbers (frame rate, RSS) were measured under linux/amd64 emulation on an arm64 Mac.
- Real TMDB, Jackett, JacRed, Prowlarr and TorrServer were never contacted (MOCK servers only); JacRed
  `X-Api-Key` behaviour and title heuristics on real titles are untested.
- The TMDB v4 token for every endpoint, progressive JPEGs (refused), tmpfs free space (not checked on
  Node 8).

## Known defects (desk, from the E2E screenshots; TASKS U-20…U-25)

U-20…U-25 are fixed (design review tests, `glyph_coverage.test.js`). Still open: HMI Back on Sources
hides the app in the emulator (see U-19). The movie fixture torrent contains show files (fixture artefact, not a bug).

## Next tasks

1. Lead: blockers 4-5 above, then tag on the new repository.
2. ~~UI: U-20…U-25~~ done (design review); docs/UI.md §7 updated.
3. ~~Packaging docs~~ done (INSTALL.md source and limitations, CAR_TEST_PLAN.md).
4. CI job for `sh tests/e2e/run_docker.sh`.
5. Human with the car: the checklist above.

See [TASKS.md](TASKS.md) and [CHANGELOG.md](CHANGELOG.md).
