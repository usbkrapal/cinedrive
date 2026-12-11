# CINEDRIVE: working rules

Read this first, then [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the ADRs in
[docs/adr/](docs/adr/). Where this file and an ADR disagree, the ADR wins; fix this file.

## Purpose

CINEDRIVE Native is a native video app for the BMW iDrive 7 centre display (MGU: Intel Apollo Lake
x86-64, glibc 2.27, MainApp's Node 8.16.2 for apps). It draws through the mgu-render socket protocol;
there is **no browser, Chromium, WebView or HTML** anywhere. It shows a TMDB catalogue with the build's
built-in key (ADR-0026), finds sources through the user's own parser (Jackett/JacRed/Prowlarr) and plays them through
the user's own TorrServer. Video only while parked. No content is included.

## Architecture in one screen

| Process | Runtime | Code | Job |
|---|---|---|---|
| `cinedrive` OAP app (UI) | MainApp Node 8, app uid | `apps/cinedrive/` + `packages/*` (flattened, ADR-0010) | screens, focus/input, retained scene → mgu-render, park gate, car audio (MediaPlayer) |
| `cinedrive-core` | system `/usr/bin/node` (Node 8), own internet uid | `services/cinedrive-core` + `packages/*` | settings + secrets, storage (JSON-lines, ADR-0005), TMDB, providers, TorrServer control, images; forks its https relay process `relay_main.js` (same uid, ADR-0034) |
| `cinedrive-playerd` | native C11, own internet uid + `video` | `native/player` (release 0.1.0, ADR-0023) | HTTP Range, demux, HW/SW decode, MGVF frames (op 19), ADTS audio files |
| `cinedrive-d.service` | root supervisor | `services/supervisor` + `native/launcher` + `native/peer_uid` (ADR-0024) | dirs, sockets, MGVF file, uid discovery, privilege drop, restarts |

IPC: Unix sockets, JSON lines, `hello` + versioned proto, `SO_PEERCRED` checks (ARCHITECTURE §4).
UI ↔ Core contract v1: `packages/core_api` (ADR-0021, docs/CORE_API.md); Core → player sessions on
`player-ctl.sock`, UI → player on `player.sock` (docs/PLAYER_CLIENT.md).
Platform Adapter `mgu` / `emu` selected by `CINEDRIVE_PLATFORM` (ARCHITECTURE §10.1).

## Platform limits (facts with sources in docs/MGU_COMPATIBILITY.md)

- App JS runs on Node 8.16.2 (8.9.4 on 2019 units). Native code: glibc ≤ 2.27 or fully static.
- An unexpected app exit wipes the app's data folder; the second one uninstalls the app. Never let the
  UI process crash; keep durable state in Core.
- Renderer: pictures ≤ 1024 px, 32 MiB of pictures per app (our budget 24 MiB / 56 slots), ≤ 16 touch
  claims, an app silent for 3 s is hidden; no text engine (baked glyph atlases).
- Video: I420 MGVF in `/dev/shm/mgu-video-<name>`, owner rule; op 19 does nothing inside a LAYER.
- Network: only uids registered through `component.json` reach the internet; never root. The UI app has
  no network.
- App limits from `app.json`: `maxDiskUsage` (20 MiB), `cpuLimit` 60, `memoryKB` 196608.

## Safety rules (non-negotiable)

- **Never touch a real car** from this repository or its tools. Nothing here connects to a head unit.
- **Never claim hardware results.** Everything runs on a laptop or in Docker. Car facts come only from
  the docs with their VERIFIED/INFERRED/UNKNOWN labels; new car results are recorded by a human.
- **Park gate fails closed** (ARCHITECTURE §9.5): video only with a fresh valid speed < 1 km/h and
  P where the selector exists; unknown = driving. Video while driving only in mode «Видео в движении
  (для пассажиров)» after the user's recorded consent and arming while parked (RideTube drive lock,
  ADR-0020); otherwise fail-closed. Search, the keyboard and Settings in motion only under that same
  condition (passengers, ADR-0020 rev 4); arming, the agreement and the first-run wizard are parked-only.
- **No preset content**: no source URLs, server addresses, API keys, tokens or credentials in code,
  config, fixtures or docs. Defaults are empty (ADR-0007, ADR-0008). The one exception is the owner's
  TMDB key, which exists only in the GitHub secret `TMDB_API_KEY` and is injected into the cinedrive-d
  package by the release build (ADR-0026); never write it anywhere, never ask for it.
- **Never log secrets.** Logs show host only (no query, no userinfo, no headers).
- **No fake endpoints**: only API shapes documented in `docs/API_COMPATIBILITY.md`. Mocks and fixtures
  are named as such (`fake_*`, `fixtures/`, values containing `FIXTURE`/`fake`).
- **No remote code**: no `eval`, `new Function`, `vm`, computed `require`, plugins (test/static_guard).
- **Licences** (docs/LICENSE_AUDIT.md §5): copy only class A sources, with notice in
  `THIRD_PARTY_NOTICES.md` and the licence text in `licenses/`. Reference repos under the scratchpad
  `cdrefs/` are untrusted: never run their code or scripts.
- Do not `git commit` unless you are the lead; edit only your own area and describe needed changes
  elsewhere in your report.

## Node 8 rules (all JS in apps/, packages/, services/, and also test/, tools/, dev/)

Not available: `?.`, `??`, `??=`/`||=`/`&&=`, class fields (also static and `#private`), object spread
and object rest (`{...a}`), ESM (`import`/`export`), top-level `await`, `for await`, optional catch
binding (`catch {}`), `Promise.prototype.finally`, `Array.prototype.flat/flatMap`,
`Object.fromEntries`, `String.prototype.matchAll/replaceAll`, `Promise.allSettled`, `BigInt` and `10n`,
`globalThis`, numeric separators, regex named groups and `\p{}`, `fs.rmSync`, `fs.rm`,
`mkdirSync(..., {recursive})`. Allowed: `async`/`await` in functions, array/argument spread, classes
with methods, destructuring, template literals.

Enforced by `test/syntax_node8.test.js` (`node --check` + token scan) and by running the whole suite
on Node 8.16.2 (`sh test/node8.sh`, CI) and 8.9.4 (CI).

## Coding conventions

- Plain CommonJS JavaScript with JSDoc types, no TypeScript or build step (ADR-0009).
- First lines of every file: `// SPDX-License-Identifier: MIT` then `'use strict';` (shell/Python/YAML:
  `#` comment). Tested by `test/static_guard.test.js`. Exception: the generated Inter atlases
  `packages/ui/fonts/ui_font_*.js` are `OFL-1.1` (ADR-0011 rule 7; the guard requires exactly that).
- No runtime npm dependencies. Node builtins only. Dev tools: Node + Python 3 stdlib.
- **App modules are flattened** (ADR-0010, `tools/app_bundle.js`): the app ships one flat folder.
  Code reached from `apps/cinedrive/*.js` must use literal relative requires into `apps/cinedrive/` or
  `packages/**`, file basenames must be unique across everything the app requires, `app.js` is
  reserved, and `packages/` code must not `require` the kit (main.js passes kit objects in). Required
  JSON becomes `<name>.json.js`. Check with `node tools/app_bundle.js`.
- Tests: `test/**/*.test.js`, `packages/<p>/test/*.test.js`, `apps/<a>/test/*.test.js`,
  `services/<s>/test/*.test.js`; use `const { describe, it, before, after } = require('<rel>/test/run')`
  (globals also work). No network in tests except loopback fakes started by the test.
- Never write outside the repo except OS temp dirs (`test/lib/tmp.js`). Never `process.exit` in the UI.
- Errors in the UI are caught and shown; the UI process stays up.

## Commands

```sh
python3 tools/fetch_kit.py           # pinned kit 9b5e9cf, SHA-256 verified → .kit/ (once)
npm test                             # = node test/run.js, current Node
node test/run.js --grep scene        # filter by full test name; or pass test files
sh test/node8.sh                     # whole suite on real Node 8.16.2 in Docker (node:8.16.2-slim)
CINEDRIVE_NODE8_IMAGE=node:8.9.4-slim sh test/node8.sh   # 2019 units' Node
npm run emu                          # = node dev/emu.js → http://localhost:8077/ (--no-open, --port N)
node dev/emu.js --stage-only         # stage .dev/ without starting the server
node tools/app_bundle.js             # print the flat app folder (what the kit build gets)
node tools/make_icon.js              # regenerate apps/cinedrive/icon.png
node tools/bake_fonts.js             # regenerate packages/ui/fonts/*.js (OFL-1.1); --check = up to date?
node dev/emu_video_demo/run.js       # emulator video demo (op 19 + FAKE pattern) → http://localhost:8079/
node dev/mgvf/fake_writer.js --name cinedrive   # FAKE MGVF source at 30 fps into .dev/shm (CINEDRIVE_SHM_DIR)
node dev/mgvf/cli.js info .dev/shm/mgu-video-cinedrive         # inspect an MGVF file (also dump, counter, path)
```

Docker on this laptop (colima): export `DOCKER_HOST` and `DOCKER_CONFIG` as given in your task;
use `--platform linux/amd64`; the VM does not mount `/private/tmp`, so copy files with `docker cp`
(node8.sh does). Native code is built in Docker only (no FFmpeg dev libraries on the Mac).

Player dev build and tests in Docker (image `cinedrive-player-dev`, Debian 12 + shared FFmpeg 5.1,
dev only; docs/PLAYER.md; CI job `player`), and the release build (Ubuntu 18.04, glibc 2.27, static
LGPL FFmpeg subset, ADR-0023):

```sh
sh native/player/test/run_docker.sh                       # dev build, ctest, synthetic clips, integration
CD_PLAYER_SANITIZE=1 sh native/player/test/run_docker.sh  # ASan + UBSan, -fno-sanitize-recover=all
sh native/player/test/run_docker.sh -k http               # only integration tests matching "http"
CD_PLAYER_REBUILD=1 sh native/player/test/run_docker.sh   # rebuild the image
sh native/player/release/build.sh                         # release player → dist/cinedrive-playerd-x86_64 (+ audit, LGPL files)
sh native/player/release/test_release.sh dist/cinedrive-playerd-x86_64   # integration on Debian 12 and Ubuntu 18.04
```

Supervisor, launcher and Store packaging (ADR-0024, release/README.md, docs/INSTALL.md):

```sh
node tools/gen_paths.js --check                 # native/launcher/paths.h matches services/supervisor/identity.json
sh release/docker_build.sh build/native         # static launcher + peer_uid.node (Ubuntu 18.04 builder)
sh native/launcher/test/run_docker.sh           # root-in-a-container test: launcher, supervisor, real Core, peer checks, player group rule
CINEDRIVE_PLAYER_BIN=build/player/cinedrive-playerd CINEDRIVE_REQUIRE_REAL_PLAYER=1 sh native/launcher/test/run_docker.sh   # + the real player accepts the launcher's argv (release gate)
sh release/dry_run.sh                           # → build/release: both .tgz, catalog.json (dryRun, never publishable)
```

Publishing happens only in `.github/workflows/release.yml` on a `v<version>` tag pushed by a
maintainer; `package.json`, `apps/cinedrive/app.json` and `mgu-repo.json` `requires["cinedrive-d"]`
must carry the same version. Agents never tag, push or publish.

Desk end-to-end run (tests/e2e/README.md; MOCK servers, FIXTURE data, never a car):

```sh
node tests/e2e/run.js --media FILE              # 25 steps, FAKE player, current Node (also inside npm test)
sh tests/e2e/run_docker.sh [MEDIA]              # 25 steps, REAL release player + FAKE libasound (PCM), Node 8.16.2, ubuntu:18.04
node tests/e2e/serve.js --media FILE --configure --write-env ENV && env $(cat ENV) node dev/emu.js --no-open --port 8092
node dev/emu.js --fake-core [--fake-profile demo|empty]   # emulator with dev/fake_core.js + dev/fake_player.js
```

Core by hand: `CINEDRIVE_STATE_DIR`, `CINEDRIVE_CORE_SOCK` required; `CINEDRIVE_PLATFORM=emu` on the
desktop; `CINEDRIVE_CORE_SOCK_MODE` `0600` (default) or `0660` (supervisor on mgu); see the header of
`services/cinedrive-core/main.js` and ADR-0012.

Emulator patches: put a module in `dev/emu_patches/*.js` exporting `apply(stagedKitDir, info)`; see
`dev/emu_patches/README.md`. Do not edit `dev/emu.js` for that.

## Definition of Done (every change)

1. `npm test` passes on the current Node **and** `sh test/node8.sh` passes (real Node 8.16.2).
2. New behaviour has tests; fixtures are synthetic and named as fixtures.
3. No preset hosts/keys (static guard green); no secrets in logs (tests for redaction where relevant).
4. SPDX header; anything copied is class A and recorded in `THIRD_PARTY_NOTICES.md` + `licenses/`.
5. Docs/ADRs updated when behaviour or a decision changes; deviations get a new ADR
   (`docs/adr/00NN-<slug>.md`, check the folder for the next free number right before writing).
6. `STATUS.md` updated (done, test results with real output summary, unverified assumptions).
7. Nothing claimed about the car that was not measured on the car.

## Documents

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): modules, processes, IPC, rendering, player, storage, security.
- [docs/MGU_COMPATIBILITY.md](docs/MGU_COMPATIBILITY.md): platform facts (Node, renderer, input, lifecycle, signals, packaging).
- [docs/PLAYER_RESEARCH.md](docs/PLAYER_RESEARCH.md): player design inputs, IPC spec, checklists.
- [docs/API_COMPATIBILITY.md](docs/API_COMPATIBILITY.md): TorrServer, Jackett/JacRed, Prowlarr contracts.
- [docs/FEATURE_PARITY.md](docs/FEATURE_PARITY.md): feature list, TMDB rules, 0.1.0 status per feature.
- Area docs: [docs/UI.md](docs/UI.md), [docs/CORE.md](docs/CORE.md), [docs/CORE_API.md](docs/CORE_API.md),
  [docs/PLATFORM.md](docs/PLATFORM.md), [docs/PLAYER.md](docs/PLAYER.md),
  [docs/PLAYER_CLIENT.md](docs/PLAYER_CLIENT.md), [docs/SELECTION.md](docs/SELECTION.md),
  [docs/INSTALL.md](docs/INSTALL.md), [release/README.md](release/README.md), [tests/e2e/README.md](tests/e2e/README.md).
- [docs/LICENSE_AUDIT.md](docs/LICENSE_AUDIT.md): what may be copied.
- [docs/ROADMAP.md](docs/ROADMAP.md), [docs/RESEARCH.md](docs/RESEARCH.md) (unknowns U-…).
- [STATUS.md](STATUS.md), [TASKS.md](TASKS.md), [CHANGELOG.md](CHANGELOG.md), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Current decisions (ADRs)

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-runtime-split.md) | Node 8 UI app + Node 8 Core tool + native C player |
| [0002](docs/adr/0002-renderer.md) | mgu-render/1, layer mode, retained scene in the app |
| [0003](docs/adr/0003-player-decode-path.md) | MSDK HW first, libavcodec SW fallback, HEVC gated |
| [0004](docs/adr/0004-audio-path.md) | Revision 5 (0.1.7, current): film sound only as one PCM stream from the player into SmartX (`media_sink`, then `carlife`), silent card on MediaPlayer for the cluster, silent with a named reason when PCM fails; the MediaPlayer cuts of revisions 2-4 (and ADR-0033's AAC making) stay in the tree, unused |
| [0005](docs/adr/0005-storage.md) | JSON-lines log + snapshots in Core's state dir |
| [0006](docs/adr/0006-license.md) | MIT; LGPL FFmpeg subset; clean-room for copyleft references |
| [0007](docs/adr/0007-provider-model-no-preset-sources.md) | User-configured parsers and TorrServer, no preset sources |
| [0008](docs/adr/0008-tmdb-key-handling.md) | User's own TMDB key, official hosts, no proxies |
| [0009](docs/adr/0009-plain-js-jsdoc.md) | Plain JS + JSDoc, no TypeScript build step |
| [0010](docs/adr/0010-kit-pin-and-layout.md) | Kit pin 9b5e9cf for now; apps/ packages/ services/ layout; flat app bundle |
| [0011](docs/adr/0011-ui-runtime-and-renderer-link.md) | UI on the kit: our own renderer link, kit Display off, full-screen placement, HMI popup/CLOSED rules |
| [0012](docs/adr/0012-core-ipc-http-details.md) | Core IPC envelope and commands, HTTP error contract, storage files, socket mode |
| [0015](docs/adr/0015-provider-client-details.md) | Provider client details: SourceResult extensions, redirects, torrent ownership, failover |
| [0016](docs/adr/0016-provider-review-fixes.md) | Keyed torrent links need consent, foreign torrents never removed, Atmos is a flag, JacRed probe by header |
| [0017](docs/adr/0017-player-poc-scope.md) | Player PoC scope and protocol deltas (incl. PoC-only Basic auth from URL userinfo) |
| [0020](docs/adr/0020-driving-playback-setting.md) | Setting «Воспроизведение в движении»: Пауза (default) / Только звук / Видео в движении (для пассажиров) after consent, armed only while parked (RideTube model); revision 4: Search, the keyboard and Settings in motion for passengers in that armed mode only; revision 5: the film is full screen in motion too in that mode, agreement version 3; revision 6 (0.1.7): no off button in the player, mode 3 is switched off in Settings («Пауза» / «Отозвать согласие») |
| [0021](docs/adr/0021-core-api-contract-v1.md) | Core API contract v1 (one table in `packages/core_api`), player session hand-off; `tmdb.key` is a legacy setting since 0.1.1 (ADR-0026), `diag.status` gained `tmdbKeySource`/`tmdbKeyError` without a contract bump |
| [0022](docs/adr/0022-platform-adapter-details.md) | Platform Adapter: park gate freshness 2 s, selector rules, drive lock details, emu |
| [0023](docs/adr/0023-player-release-0-1-0.md) | Player release 0.1.0: glibc 2.27 build, sessions, MSDK path, decode caps |
| [0024](docs/adr/0024-supervisor-and-store-packaging.md) | Root supervisor, launcher, fixed uids 3941/3942, Store packaging and publishing |
| [0025](docs/adr/0025-core-implementation-0-1-0.md) | Core 0.1.0: images decoded in Core, catalogue cache, selection, playback |
| [0026](docs/adr/0026-built-in-tmdb-key.md) | Built-in TMDB key from the `TMDB_API_KEY` secret, only in cinedrive-d; wins over a stored key; no key item in Settings/wizard |
| [0027](docs/adr/0027-uplink-lease-dns.md) | Core resolves names through the mgu-uplink lease DNS (`/run/mgu-uplink/lease.json`), system resolver without a lease; network failures keep their cause (contract API 1.1: `dns`, `cause`, `clockSuspect`, `diag.net`) |
| [0028](docs/adr/0028-error-reports.md) | Error reports «Сообщить разработчику»: redacted in Core, shown in full in a preview, sent only on «Отправить» through the owner's relay (`relay/report-worker`) to Telegram; offline queue; no bot token in the packages |
| [0029](docs/adr/0029-https-torrserver-proxy.md) | https TorrServer through a loopback relay in Core (`packages/core/stream_proxy.js`): the http-only player gets a tokenized 127.0.0.1 URL and no credentials; plain http is unchanged |
| [0030](docs/adr/0030-full-screen-film.md) | Film over the whole 1920x720 display, parked and in armed mode 3 in motion; BMW's strip shows with the controls; the left column is never claimed; setting `player.fullScreen`, automatic fallbacks |
| [0031](docs/adr/0031-tmdb-official-host-and-dns.md) | TMDB only at its official hosts, no address setting; mocks through `dev/tmdb_mock_preload.js`; switch «Другой DNS для TMDB» (Quad9) for the TMDB hosts only |
| [0032](docs/adr/0032-back-key.md) | Proposed, no code in the release: BMW's BACK or arrow as one step back, pause on leaving the app |
| [0033](docs/adr/0033-non-aac-sound.md) | 0.1.6, owner's decision: AC-3, E-AC-3, DTS and other common non-AAC sound plays (LGPL FFmpeg decoders + native AAC encoder, stereo AAC to MediaPlayer as before); cap `audio_transcode`, `info.audio[].playable`; Selection ranks such releases as playable |
| [0034](docs/adr/0034-https-relay-process-and-lazy-progress-fsync.md) | https film without stops: periodic progress saves without fsync (`durable: false`, API 1.4), compactions wait while playing; the https relay in its own Node process (fallback: in Core); loop-stall and TLS diagnostics; setting «TLS 1.2 для TorrServer» |
