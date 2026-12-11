# CINEDRIVE tasks (phases 1-5 and releases 0.1.0, 0.1.1, 0.1.2, 0.1.3, 0.1.5, 0.1.6; 0.1.7 release candidate)

Source of scope: [docs/ROADMAP.md](docs/ROADMAP.md). Areas (owners): **ui**, **emulator**, **player**,
**providers**, **core**; **scaffold** for repo-wide infrastructure. Every task also meets the
Definition of Done in [CLAUDE.md](CLAUDE.md) (npm test + `sh test/node8.sh` green, no preset content,
SPDX, notices). `[desk]` = laptop/Docker only; `[car]` = needs the car and a human.

Status markers: `[ ]` open, `[~]` in progress, `[x]` done (desk acceptance met; evidence noted). `[x]`
never means anything was checked on the car.

## 0.1.6 (released 2026-12-10) [desk], then [car]

Branches https016, jpeg016, cluster016 and codec016 are merged into one tree; their task ids repeated and are renumbered here.

### https film without stops (ADR-0034)

- [x] **REL-41 Periodic progress saves without fsync, compactions wait while playing** (ui + core + storage): API 1.4
  `durable`. *Evidence:* `durable.test.js`, `progress_durable.test.js`. Desk only.
- [x] **REL-42 The https relay in its own Node process** (core): `relay_host.js`, `relay_main.js`, restart on the same
  port, fallback in Core. *Evidence:* `relay_host.test.js`, STATUS "0.1.6". Desk only.
- [x] **REL-43 Loop-stall, slow-save and TLS diagnostics** (core + ui): `diag.status.relay`, report `status.relay`,
  Diagnostics line. *Evidence:* `relay_diag.test.js`, `relay_diag_ui.test.js`. Desk only.
- [x] **REL-44 Setting «TLS 1.2 для TorrServer»** (core + ui). *Evidence:* `tls12.test.js`, `tls12_setting.test.js`.
- [x] **REL-45 Desk proof with slowed fsync** (tests/e2e/real_chain cases `stutter-*`, `relay-restart`). *Evidence:* STATUS "0.1.6".

### Progressive JPEG pictures

- [x] **REL-46 Progressive JPEG pictures** (core + ui): progressive decode in `jpeg_decoder.js`, the next smaller TMDB
  size once for an unusable size, placeholder without retries for unusable pictures, growing UI retry pause.
  *Evidence:* STATUS "0.1.6". Desk only.
- [ ] **REL-47 Car check of pictures** (human) [car]: posters, backdrops and cast photos on Home, details and a
  person; no `picture not usable` lines for progressive JPEG in Core's log; the film does not stutter while a screen
  full of pictures loads.

### Title and poster on the car's media display (experimental, off by default)

- [x] **REL-48 ID3 tag with title and poster in front of the sound files** (core + ui + player): setting `player.carInfo`,
  `packages/core/car_media_tag.js`, `session.open audioTag` (cap `audio_tag`), `native/player/src/id3tag.[ch]`, PLAYER.md
  §4.3 "Car media display". *Evidence:* STATUS "0.1.6". Desk only.
- [ ] **REL-49 Car check of the media display** (human) [car]: CAR_TEST_PLAN section K; what the car's bar shows with the
  tag on, and whether the file bar still freezes the film or not.

### «Звук AC3, E-AC3, DTS» (ADR-0033)

- [x] **REL-50 Non-AAC sound turned into AAC in the player** (player): decoders, downmix, FFmpeg's AAC encoder,
  libswresample in the LGPL release FFmpeg, exact component audit; ADR-0004 revision 3, PLAYER.md §4.3a.
  *Evidence:* STATUS "0.1.6". Desk only.
- [x] **REL-51 App, Core and docs for it** (ui + core + selection): `info.audio[].playable` in the audio list and
  «Язык озвучки», cap `audio_transcode` in Core, Source Selection ranks AC-3/E-AC-3/DTS/TrueHD releases as playable,
  sound badges, a refused codec named in the error, FAKE player/Core and simulator film; ADR-0033, CHANGELOG 0.1.6.
  *Evidence:* STATUS "0.1.6". Desk only.

### Integration and car test of 0.1.6

- [x] **REL-52 Integration, version 0.1.6** (release): `package.json`, `app.json`, `mgu-repo.json`, Core's default and the
  app version at 0.1.6; CORE_API 1.4 stays additive. *Evidence:* STATUS "0.1.6". Desk only.
- [x] **REL-53 Tag and publish 0.1.6** (owner/lead): move `BUILD_FLOOR` to the release date (REL-13), the release player
  build, `cinedrive` and `cinedrive-d` together. *Done:* 0.1.6 released 2026-12-10 (release commit 763c115; the git tag `v0.1.6` is not in this clone's tag list, which stops at v0.1.3: push or fetch it).
- [ ] **REL-54 Car test of 0.1.6** (human) [car]: the https film for 10 minutes (first check of CAR_TEST_PLAN), the four
  sound checks (AC3 5.1 Russian, DTS, sync, CPU and heat; sections Z0-Z4), pictures (REL-47), section K (REL-49), then a
  manual report.
- [ ] **REL-55 Open after 0.1.6** (player + ui): the CPU of the sound thread on the Apollo Lake (no figure from the
  car; `status.transcode` is not in the error report); a real DTS-HD stream; a 6-channel track without a layout is
  taken as 5.1; the `fast` AAC coder if the car's CPU is short.

## 0.1.7 (release candidate, 2026-12-11) [desk], then [car]

### Film sound: direct PCM into SmartX (ADR-0004 revision 5, owner's decision)

- [x] **REL-58 Player PCM output** (player): `pcm.c` (libasound by dlopen, routes `media_sink`/`carlife`, lock rule),
  `aring.c`, PCM mode of `atrans.c`, `card.c`, writer thread, audio-master clock, `audioOut`/`carCard`, watchdog.
  *Evidence:* ctest (`test_pcm`, `test_aring`, `test_card`, `test_atrans`), `integration.py` pcm cases, STATUS "0.1.7 PCM". Desk only.
- [x] **REL-59 UI PCM route, bridge and silent card** (ui + platform): `pcm_route_mgu.js`, `pcm_route_emu.js`,
  `pcm_bridge.js`, `createPcmRoute`, notices. *Evidence:* `pcm_route.test.js`, `pcm_bridge.test.js`, `tests/e2e/run.js`. Desk only.
- [x] **REL-60 One player group rule** (supervisor + launcher): `mgu_alsa` primary gid, `--smartx-gid`, status.json
  `audio`. *Evidence:* `native/launcher/test/container_test.js`, supervisor tests, `gen_paths --check`. Desk only.
- [x] **REL-61 Real-player e2e with PCM** (tests): `tests/e2e/run_docker.sh` with the FAKE libasound (rate, xruns, clock,
  tone level, +10 s, carlife, notices). *Evidence:* tests/e2e/README "Results". Desk only.
- [ ] **REL-62 Car report on PCM** [car]: CAR_TEST_PLAN "0.1.7 звук PCM"; then set `PCM_OFFSET_MS` and decide the
  8-channel fill, `RLIMIT_NICE` and the device order for 0.1.8.
- [x] **REL-63 Versions 0.1.7** (release): `package.json`, `app.json`, `mgu-repo.json` `requires["cinedrive-d"]`
  0.1.7 (the app and the tool must be updated together), the app's fallback constant, Core's default version, the FAKE
  Core, the player's `--version` / `hello` (from `package.json` at release build). *Evidence:* `release/dry_run.sh`
  makes `cinedrive@0.1.7.tgz` and `cinedrive-d@0.1.7.tgz`, catalog `requires["cinedrive-d"]` `0.1.7`; the release player
  BUILDINFO `-DCD_VERSION="0.1.7"`. Desk only.

### Other 0.1.7 work (int017, rep017, aud017)

- [x] **REL-64 No in-player video off button; cluster title and poster always on** (ui + core): ADR-0020 revision 6,
  `player.carInfo` legacy key. *Evidence:* STATUS "0.1.7 (branch int017)". Desk only.
- [x] **REL-65 Picture loading without touches** (ui): at most 6 `image.get` at once, `busy` asked again after 2 s, a redraw
  when a pause ends. *Evidence:* `picture_load.test.js`, `picture_source.test.js`. Desk only. [car] check: REL-47.
- [x] **REL-66 «Отправить отчёт» always in Diagnostics; the known / unknown error rule** (ui): ADR-0028 revision 2.
  *Evidence:* `error_rule.test.js`, STATUS "After 0.1.6: report button". Desk only.
- [x] **REL-67 Fewer audio file switches and the quiet switch** (player + ui): ADR-0004 revision 4; in the code, no longer used
  by the film since PCM. *Evidence:* STATUS "After 0.1.6: the half-second dropout". Desk only.
- [x] **REL-68 0.1.7 release docs** (docs): CHANGELOG "0.1.7", STATUS "0.1.7 release candidate", INSTALL notes, this list.
- [ ] **REL-69 Car test of 0.1.7** (human) [car]: CAR_TEST_PLAN "0.1.7 звук PCM" first, then the report button (the owner's photo of
  the «Стоянка» line), the cluster title and poster (K), pictures (REL-47). Unverified list: STATUS "0.1.7 release candidate".

### Follow-ups for 0.1.8 (after the car report)

- [ ] **REL-70 Read the car report on PCM** [car] (human + lead): the `pcm:` / `pcm try:` / `carlife spoof=` report lines
  (Diagnostics → «Отправить отчёт», parked): which device was audible, lock owner, xruns, `status.pcm.driftMs`, errors named on screen.
  Decide the device order, the 8-channel fill, `RLIMIT_NICE`, and whether the card conflicts with our PCM on the MediaSink.
- [ ] **REL-71 Latency offset table** (player + ui): replace `PCM_OFFSET_MS` 0 by measured values per device (`media_sink`,
  `carlife`) and per codec / output layout from the car's cabin delay; a table in the player, an e2e check that the offset moves the clock.
- [ ] **REL-72 Decide the kept MediaPlayer cut route** (player + ui): remove `audioCut`, the quiet switch and `createMediaAudio` if the
  car shows PCM is audible, or keep them as a fallback only on the owner's decision (today: unused code and tests).
- [ ] **REL-73 RAM of the 192 MiB video queue on the MGU** [car]: measure the player's RSS with a full queue; lower the 1500 MB step if needed.

- [ ] **REL-56 Sound clock: late getter answers and event age** (ui): `play/late-ticks` (the 2 s stall watchdog fires while a
  getter answer is on its way, 4 false stalls in 20 s end the recovery) and `play/events` (an event value is up to 250 ms old in
  the FAKE car, treated as fresh). A fix that waits for an answer on its way and uses events as a lower limit passed the rig 4 of 4
  but raised getter calls to about 7 per second in some cases; it needs a car report first (does the real car send events at
  what age, how late are its answers). Present since 0.1.5. *Evidence:* STATUS "Audio rig, 0.1.6". Desk, then [car].
- [ ] **REL-57 e2e assertion «the player takes the clock»** (ui): the bridge sends no clock tick when the sound is already inside
  the player's dead band (|sync| about 150 ms), so the AC-3 5.1 fixture failed in 1 of 3 runs. Make the assertion accept that
  case. Test only. *Evidence:* STATUS "Release test results". Desk.

## Release 0.1.5: 0.1.4's content, dubbing, «Фильтр», rows of 50, TMDB hosts and DNS [desk], then [car]

- [x] **REL-30 Audio list and dubbing of sources** (ui + core + providers). *Evidence:* STATUS "0.1.5". Desk only.
- [x] **REL-31 Section «Фильтр»**, API 1.3.0 (ui + core). *Evidence:* STATUS "0.1.5". Desk only.
- [x] **REL-32 Official TMDB hosts, «Другой DNS для TMDB», rows of 50** (core + ui): ADR-0031. Desk only.
- REL-33 (BMW BACK prototype): taken out of 0.1.5; ADR-0032 stays as a proposal without code.
- [x] **REL-34 Integration, version 0.1.5, `BUILD_FLOOR`** (release). *Evidence:* STATUS "0.1.5".
- [x] **REL-35 Sound-safety fixes** (platform + ui): one must-be-silent state machine (ADR-0004 point 7), one rule for every
  open of a film (ADR-0020). *Evidence:* STATUS "0.1.5". Desk only.
- [x] **REL-39 Lost link and Core restart during a film** (ui + core): ADR-0029. *Evidence:* STATUS "0.1.5". Desk only.
- [x] **REL-40 Release review fixes** (ui + platform + core + providers). *Evidence:* STATUS "Release review". Desk only.
- [ ] **REL-36 Tag and publish 0.1.5** (owner/lead); `cinedrive` and `cinedrive-d` together.
- [ ] **REL-37 Car test of 0.1.5** (human) [car]: the ten checks at the top of CAR_TEST_PLAN, then a manual report.
- [x] **REL-38 Track titles and the language choice in the player** (player + ui): docs/PLAYER.md §4.3. *Evidence:* STATUS "0.1.5". Desk only.

## 0.1.4, never published (part of 0.1.5): film sound and clock (ADR-0004 revision 2) [desk], then [car]

- [x] **REL-26 Picture on the player's own clock, sound from finished files** (player + platform + ui): `audioCut`,
  clock limits, new adapter and bridge, emulated MediaPlayer that keeps the opened length, audio rig.
  *Evidence:* STATUS "0.1.4". Desk only.
- [x] **REL-27 Review fixes** (player + platform + core): AAC frame length and MPEG-TS times, slow calls, quick seeks,
  forward clock budget, short holes, certain silence, one-word secrets in reports; version 0.1.4. *Evidence:* STATUS "0.1.4".
- REL-28 (car test) and REL-29 (publish) of 0.1.4: replaced by REL-37 and REL-36.

## Release 0.1.3: https relay, error reports, passenger Search and Settings [desk], then [car]

Context: the car test of 0.1.2 (human report) showed catalogue, parser and TorrServer preload working,
an `https` TorrServer address that the http-only player cannot open, and no lease file found by Core.
The 0.1.2 DNS explanation was not confirmed; why 0.1.1 failed is unknown.

- [~] **REL-16 https TorrServer through a loopback relay in Core** (core + player client): ADR-0029,
  `packages/core/stream_proxy.js`, wiring in `core_playback.js` / `core_service.js`. Integration is in
  progress. *Evidence so far:* desk run with a real TorrServer and the real player
  (`tests/e2e/real_chain/`); counts in the release run. Desk only.
- [~] **REL-17 Error reports with preview and consent** (core + ui + relay): ADR-0028, API 1.2.0.
  Needs the repository variable `CINEDRIVE_REPORT_URL` and a deployed Worker (owner).
- [~] **REL-18 Search and Settings in motion for passengers only** (ui + core): ADR-0020 rev 4,
  agreement version 2 (a consent of version 1 must be accepted again).
- [~] **REL-19 UI and player fixes** (ui + player client): one «Смотреть» button with «Выбрать вручную»,
  visible launch errors, player waits / watchdogs / `progress` event, `session.open` timeout 5 s with one
  reconnect, smoother lists, «‹ Назад», title length, login with a colon, small-file preload.
- [ ] **REL-25 Open items from the review rounds** (ui + core, desk): (a) the prepare dialog should clear its
  state right after `cancel()` in `screen_sources.js` (hung Core); (b) Settings parser / TorrServer row
  handlers capture their list; (c) fuzz for the drive lock does not cover UI restarts; (d) the persisted off has
  a residual gap (both writes fail, then restart; ADR-0020 rev 4); (e) done in 0.1.5: a Core restart during an https film
  (ADR-0029); (f) align `dev/fake_player.js` with the real order (reply, then events); (g) re-shoot the
  mode-3 player screenshot (off button in the top bar); (h) a thread in uninterruptible kernel sleep can delay
  the `playerd` exit code 3 (docs/PLAYER.md).
- [x] **REL-20 Version bump to 0.1.3** (release): `package.json`, `apps/cinedrive/app.json`,
  `mgu-repo.json`, app fallback version, Core default; move `BUILD_FLOOR` (REL-13); after the
  integrator finishes.
- [~] **REL-21 Car test of 0.1.3** (human) [car]: the https film opened and froze without sound (STATUS "0.1.4"); the other steps were not reported. Planned: CAR_TEST_PLAN C3 «https TorrServer», «Сообщить
  разработчику» the passenger-mode steps D22–D23, the new D24 (off, restart, keyboard) and the read-only loopback check N6. Also record whether the lease file exists and
  what «Имена» shows.
- [ ] **REL-22 Owner: deploy the report relay and set `CINEDRIVE_REPORT_URL`** (owner).
- [ ] **REL-23 Find out why 0.1.1 failed on the car** (human + developer) [car]: unknown; compare the
  Diagnostics and a report from 0.1.3 with the 0.1.1 symptom (TMDB and parser by host name,
  TorrServer by IP).
- [x] **REL-24 Tag and publish 0.1.3** (owner/lead): needs the `TMDB_API_KEY` secret (REL-7, REL-8).

## Release 0.1.2: lease DNS and error causes (ADR-0027) [desk], then [car]

- [x] **REL-11 Lease DNS in Core and player, contract API 1.1.0, UI and fixes** (core + player + ui):
  names resolved through `/run/mgu-uplink/lease.json`; causes kept; Diagnostics and `diag.net`;
  editor, radio, title, contrast and disabled-button fixes; versions 0.1.2. *Evidence:* STATUS
  "0.1.2" (npm test 1977, node8 1949, player integration 34/34, e2e 19/19). Desk only.
- [x] **REL-12 Car re-test of DNS and TLS** (human) [car]: CAR_TEST_PLAN C3 «Проверка DNS и TLS».
  Done by the owner on 0.1.2 (human report): the lease-DNS diagnosis was **not confirmed** (no lease
  file found, system DNS resolved names); follow-ups are REL-21 and REL-23. Originally: photos of Diagnostics «Имена», the TMDB connection
  button, and all «Проверить» lines.
- [ ] **REL-13 Add `BUILD_FLOOR` to the release checklist** (release): `packages/core/clock_floor.js`
  moves to the release date at each release (now 2026-12-06T20:00Z, the start of 7 December at UTC+4).
- [ ] **REL-14 Re-shoot screenshots 03b, 04, 05, 06, 06b, 10** (ui): still show the old rail colour
  or the old Diagnostics layout.
- [ ] **REL-15 Tag and publish 0.1.2** (owner/lead): needs the `TMDB_API_KEY` secret (REL-7, REL-8).

## Release 0.1.1: built-in TMDB key (ADR-0026) [desk], then [car]

- [x] **REL-6 Built-in TMDB key** (core + packaging + ui): `release/build.py` writes the key from
  `TMDB_API_KEY` into `cinedrive-d` only; keyless release fails; Core prefers it, redacts it, reports
  `tmdbKeySource`; Settings and the wizard have no TMDB key item; About shows the TMDB notice (RU/EN);
  versions 0.1.1. *Evidence:* STATUS "0.1.1" (npm test 1889, node8 1861, e2e 19/19 host and Docker).
- [ ] **REL-7 Owner creates the GitHub secret `TMDB_API_KEY`** (owner): own TMDB v3 key registered for
  CINEDRIVE; see release/README.md. Nothing in the repo or in chat may contain the value.
- [ ] **REL-8 First release.yml run with the secret** (owner/lead): checks that the secret is masked in
  the log, the keyed artifact expires after 1 day, the app package has no key; rebuild the player so
  `CD_RELEASE_VERSION` reaches BUILDINFO.
- [ ] **REL-9 Car check "catalogue loads without entering a key"** (human) [car]: CAR_TEST_PLAN C3, plus
  that mgu-deploy installs the key file readable for Core.
- [x] **REL-10 Owner decision: restrict the built-in key to TMDB hosts.** Done: ADR-0031.

## Release 0.1.0 (experimental) [desk], then [car]

- [x] **REL-1 Version bump to 0.1.0** (release; done in the release round, packaging tests green): `package.json`, `apps/cinedrive/app.json`,
  `mgu-repo.json` `requires["cinedrive-d"]` (release.yml checks all three against the tag).
- [x] **REL-2 LGPL files with the player** (lead + player + packaging): LGPL-2.1 text in `licenses/`,
  FFmpeg and Intel MSDK headers in `THIRD_PARTY_NOTICES.md`, and release.yml publishes the player's
  LGPL assets (configure line, FFmpeg source, relink objects) next to the packages. *Accept:* the tool
  `.tgz` lists the LGPL text; `publish.py prepare` checks the assets are present. *Evidence:* dry run with the real
  player: `tar tzf` lists `bin/cinedrive-playerd` and `licenses/{FFmpeg-LGPL-2.1,Intel-MSDK-MIT,Inter-OFL}.txt`;
  a non-dry `prepare --player-compliance dist` lists the 7 compliance assets; tests in `test/packaging.test.js`.
- [ ] **REL-3 Store source repository** (lead): `usbkrapal/cinedrive` with Releases; first run of
  release.yml on a test tag. (INSTALL.md names the source: done.)
- [ ] **REL-4 CI job for the Docker E2E** (scaffold): `sh tests/e2e/run_docker.sh` after the player
  release build.
- [ ] **REL-5 Car test of 0.1.0** (human) [car]: STATUS "Must be verified on the car" list.

### UI defects found by the E2E screenshots (ui)

- [x] **U-20** Radio marks «●» (U+25CF) / «○» (U+25CB) baked (`tools/bake_fonts.js` CHARSET; test
  `glyph_coverage.test.js`).
- [x] **U-21** Rail highlights the true section on screens opened from Search or a section
  (`design_review.test.js` "highlights the true section…").
- [x] **U-22** Sources and the file picker focus the list, never the rail (`design_review.test.js`).
- [x] **U-23** Provider chips wrap inside the main column (`design_review.test.js` "wrap inside…").
- [x] **U-24** TV details fall back to the card's poster (`design_review.test.js` "falls back…").
- [x] **U-25** docs/UI.md §7 updated (real player sessions work in the Docker E2E); INSTALL.md has no
  such line.

## Phase 0 leftovers (scaffold)

- [x] **S-1 Repo scaffold** (scaffold): package.json, LICENSE, README, notices, CLAUDE.md, STATUS.md,
  TASKS.md, ADR-0009, ADR-0010, test runner + discovery, Node 8 syntax gate, static guards,
  `test/node8.sh`, CI, kit fetch, emulator launcher with patch hook, placeholder app.
  *Accept:* npm test and node8.sh pass; `npm run emu` serves http://localhost:8077/ (200).
  *Evidence/state:* npm test + node8.sh suites exist and run (this round: green except the OFL SPDX guard, see STATUS).
- [ ] **S-2 Kit bump to 15736131** (emulator): record its archive SHA-256 in `tools/fetch_kit.py`,
  re-check `dev/emu.js` built-in patches and every `dev/emu_patches` module, update ADR-0010.
  *Accept:* fetch verifies, emu_stage test and emulator run green on the new pin.
  *Evidence/state:* still pinned at 9b5e9cf.
- [ ] **S-3 Vendor check** (scaffold): `VENDOR.json` + `tools/vendor_check.js` (ML pattern) once the
  first verbatim file is vendored. *Accept:* CI fails when a vendored file differs from its hash.
- [ ] **S-4 Optional `tsc --checkJs` job** (scaffold, ADR-0009): non-blocking CI job.
- [ ] **S-5 Car survey script** (core) [desk write, car-ro run by a human]: read-only commands from
  ROADMAP Phase 0. *Accept:* script only reads; output format documented; never run by agents.

## Phase 1: Native UI proof of concept in the emulator [desk]

- [~] **U-1 app.json final** (ui): screens/buttons for the real UI, signals reviewed against
  MGU_COMPATIBILITY §7 (speed, selector, FrontCCU now; AudioManager/MediaPlayer in Phase 6).
  *Accept:* `test/app_manifest.test.js` extended and green; all signals `_optional`.
  *0.1.0 round:* app.json carries speed, selector, FrontCCU, AudioManager and MediaPlayer signals, all `_optional`; not reviewed on the firmware.
- [x] **U-2 Platform Adapter** (ui): `packages/platform` interface + `emu` implementation (signals from
  the emulator panel, lifecycle events); factory on `CINEDRIVE_PLATFORM`.
  *Accept:* unit tests with a fake signal source; no other module branches on platform.
  *0.1.0 round:* `packages/platform` (`mgu`/`emu`, ADR-0022, docs/PLATFORM.md) with gate, drive lock and audio tests; mgu side unverified on car.
- [x] **U-3 Renderer client** (ui): vendored kit runtime client at the kit pin (verbatim, notice,
  VENDOR hash), explicit socket order, HELLO `mgu-render/1`, layer mode, PLACE 1920x720.
  *Accept:* protocol encode/decode tests; app connects in the emulator (log shows `mgu-render/1`).
  *Evidence/state:* ADR-0011: our own RenderLink (kit RenderClient passed in by main.js + native IMAGE/DROP_IMAGE/FPS/ATLAS/X_READY), not a vendored copy; encode/decode tests in `packages/ui/test/render_link.test.js`. The new app connecting in the emulator was not re-recorded this round.
  *0.1.0 round:* app connects to the emulator renderer in every E2E/emulator run of this round (docs/screenshots/).
- [~] **U-4 Retained scene** (ui): Box/Text/Image/Group/Cached nodes, per-node op buffers, dirty
  propagation, layout pass, send only when dirty + 1 s keep-alive.
  *Accept:* a focus move re-records ≤ 3 nodes (unit test); idle screen sends ≤ 1 FRAME/s (emulator stats).
  *Evidence/state:* `packages/ui/scene.js`; focus move re-records old node, new node and ring (`scene.test.js`); dirty-only frames + 1 s keep-alive tested in `ui_host.test.js`. Emulator frame-rate stats not measured.
- [~] **U-5 Fonts** (ui): Inter (OFL) Latin + Cyrillic atlases at 3-4 sizes, split > 2048 rows into
  512-row pieces, missing-glyph fallback; OFL text in `licenses/`.
  *Accept:* splitter unit test; Cyrillic renders in the emulator.
  *Evidence/state:* Inter atlases baked by `tools/bake_fonts.js` (`--check` up to date), 2048/512-row split tested, SPDX OFL-1.1. OFL text is in `licenses/Inter-OFL.txt` and Inter is in the notices (L-1). Open: font file provenance unverified (U-5a), Cyrillic in the emulator not re-recorded.
- [~] **U-6 Focus engine + screen stack** (ui): rotate/tilt/press/long press/touch, depth limit.
  *Accept:* every Phase 1 screen usable with keys alone and with touch alone in the emulator.
  *Evidence/state:* `focus.js` + `nav_stack.js` with unit tests (tilt, knob order, scopes, depth limit); keys-only / touch-only walk-through in the emulator not recorded.
- [x] **U-7 Screens on fixtures** (ui): Home (3 rows), Details, Sources, Search + on-screen keyboard
  (en/ru), Settings (all source fields empty), About/Credits (TMDB attribution placeholder).
  *Accept:* reachable in the emulator against the fake Core; fixtures synthetic.
  *Evidence/state:* Home (rail, hero, rows), section and details screens on the SYNTHETIC `demo_catalog.js` with op snapshots; no Sources, Search/keyboard, Settings or About yet; not on a fake Core.
  *0.1.0 round:* all 0.1.0 screens against the real Core + MOCK servers and against `dev/fake_core.js`; op snapshots in `apps/cinedrive/test/snapshots/`.
- [x] **U-8 Picture budget** (ui): 24 MiB, ≤ 56 slots, LRU + DROP_IMAGE.
  *Accept:* scrolling 200 cards never exceeds the budget (counter asserted in a test).
  *Evidence/state:* `packages/ui/image_cache.js`; test "scrolling 200 poster cards never exceeds the 24 MiB budget (TASKS U-8)" and the 56-slot test pass (Node 23 and 8.16.2). Refused pictures are re-tried on each drawn frame.
- [x] **C-1 Fake Core** (core): `dev/fake_core.js` on `core.sock` speaking the real JSON-lines protocol
  (hello, schema validation), synthetic gradient poster RGBA files.
  *Accept:* contract tests shared with the real Core later; killing it shows an error screen, the
  app process stays up.
  *0.1.0 round:* `dev/fake_core.js` + `dev/fake_core/` (FIXTURE catalogue, sources, images), validated by `packages/core_api` schemas.
- [x] **E-1 `npm run emu` with fake Core** (emulator): `--fake` starts `dev/fake_core.js`, env passed.
  *Accept:* one command on macOS and Linux brings up the UI with fixtures.
  *0.1.0 round:* `node dev/emu.js --fake-core [--fake-profile demo|empty]` (macOS checked; Linux not run).

## Phase 2: Video proof of concept [desk], then [car]

- [x] **P-1 MGVF writer** (player): `native/playerd/mgvf.c` from PROTOCOL.md facts; read-back tests;
  `dev/mgvf-testsrc` moving pattern + frame counter 1280x720@30. *Accept:* tests pass, ASan/UBSan clean.
  *Evidence/state:* implemented as `native/player/src/mgvf.[ch]` (path differs from `native/playerd`), `test_mgvf.c` in ctest, ASan/UBSan clean in Docker (player run); test source is the JS `dev/mgvf/fake_writer.js` (1280x720@30 pattern + counter). Follow-up: P-1a.
- [x] **U-9 VIDEO + op 19** (ui): `VIDEO` (13), `DROP_VIDEO` (14), op 19, re-sent after PLACE; player
  screen with OSD after op 19. *Accept:* encode tests; clean-room note (class D facts only).
  *0.1.0 round:* VIDEO/DROP_VIDEO/op 19 in the player screen; E2E step 9/11 asserts op 19 appears and disappears.
- [~] **E-2 Emulator video** (emulator): MGVF reader + op 19 rect tracking shown in the page, as a
  `dev/emu_patches/*.js` module (ARCHITECTURE §10.2 option 1; GPL patch only as option 2, separate).
  *Accept:* test pattern visible at the op 19 rect in the emulator; frame counter advances.
  *Evidence/state:* `dev/emu_patches/20_video.js` + `dev/emu_patches/video/*`, 95 test lines in `test/emulator` green; seam-free cut-outs at any scale (unit-tested). The browser acceptance (`dev/emu_video_demo/page_check.js`) was not re-run after the latest fixes.
- [x] **P-2 playerd skeleton** (player): sockets, hello, session from a fake Core, open/play/pause/seek/
  stop/video, state events, HTTP/1.1 Range client, custom AVIO, libavformat (matroska, mov), SW H.264,
  I420 ≤ 1280x720, wall-clock pacing. *Accept:* plays the synthetic clip in the emulator; pause shows a
  still frame; seek within one GOP; 10 s link drop recovers.
  *Evidence/state:* `native/player` PoC (docs/PLAYER.md, ADR-0017): single control socket, no Core session; file/http Range source, Matroska/MP4, SW H.264, pause, seek, reconnect after link drop, video on mid-play: 23/23 integration tests in Docker. Not yet shown in the emulator through the app (needs U-9).
  *0.1.0 round:* release 0.1.0 (ADR-0023): sessions on `player-ctl.sock`/`player.sock`, 32/32 integration; plays through the app in the Docker E2E.
- [x] **P-3 FFmpeg allow-list build** (player): pinned LGPL build script in Docker, configure line
  recorded, no gpl/nonfree/version3. *Accept:* CI `player` job replaces the placeholder and builds it.
  *Evidence/state:* PoC uses Debian 12 shared FFmpeg 5.1 (PoC only); the CI `player` job now runs the PoC Docker tests instead of the placeholder, the pinned LGPL allow-list build is not written.
  *0.1.0 round:* `native/player/release/` pinned FFmpeg 5.1.11 LGPL subset, configure line recorded, ELF audit. Open: LGPL files are not shipped/published (STATUS blocker 2).
- [x] **P-4 Fake TorrServer `/stream`** (providers + player): synthetic clip we generate (pattern + tone),
  Range/206/Content-Range. *Accept:* seek and reconnect tests.
  *Evidence/state:* the player integration tests use a local HTTP server with Range/206 (and a short-206 server); `tests/contract/mock_servers.js` models TorrServer control. No `/stream` route serving our clip in the providers mock yet.
  *0.1.0 round:* `tests/contract/mock_servers.js` `streamFile` serves a synthetic MKV with Range 200/206/416 (E2E).
- [x] **P-5 glibc 2.27 cross build + readelf audit** (player). *Accept:* max GLIBC symbol ≤ 2.27,
  NEEDED list only unit-provided libs; audit in CI.
  *0.1.0 round:* Ubuntu 18.04 build, audit max GLIBC_2.17, NEEDED libc/libm/libpthread/libdl; CI job runs `test_release.sh`.
- [~] **P-6 MSDK/libva probes** (player) [desk build, car run by a human]: read-only probes.
  *0.1.0 round:* MSDK decode path via dlopen tested against `test/fake_msdk.c` only; probes on the car not run.
- [ ] **P-7 Car checks** (player) [car]: test pattern via op 19, SW H.264 from the user's LAN, U-V1,
  U-V3, U-V4 closed. Recorded by a human only.

## Phase 3: Service, Core server, storage, IPC [desk]

- [x] **C-2 IPC library** (core): `packages/ipc` framing (64 KiB line cap), hello/proto, request ids,
  events with seq, schema tables, backpressure. *Accept:* unit tests incl. oversize line and bad proto.
  *Evidence/state:* `packages/ipc` (framing, hello/proto, schema, events with seq, coalescing to the tail, backpressure, per-request cancel); tests incl. oversize line (`too_long`), hello timeout, refused peer.
- [x] **C-3 Store** (core): ADR-0005 snapshot + log, torn-line recovery, compaction, migrations, budgets.
  *Accept:* crash-at-every-write test never loses an acknowledged record.
  *Evidence/state:* `packages/storage` (ADR-0005/ADR-0012): "truncating the log at EVERY byte never loses an acknowledged record", compaction-crash, failed append/compaction, per-record schema migration tests. Gap: corrupt current snapshot after compaction can lose records written since `.bak` (C-3a).
- [x] **C-4 Core server** (core): `services/core`, `SO_PEERCRED` (`peer_uid.node` from ML, MIT),
  settings with write-only secrets, log redaction. *Accept:* wrong peer refused; fixture secrets never
  appear in captured logs.
  *Evidence/state:* `services/cinedrive-core` + `packages/core`: settings (write-only secrets, query-free base URLs, read-only on unreadable config), `progress.*`, log redaction tests, socket mode 0600/0660, fail-closed peer check. `peer_uid.node` addon not built (C-4a).
  *0.1.0 round:* `peer_uid.node` built for Node 8 (N-API 3), wrong peer refused in the root container test (52/52).
- [x] **C-5 Supervisor + launcher** (core): `services/supervisor`, privilege-drop launcher from ML
  (MIT, notice), uid allocation with collision checks, `uids.txt` discovery, dirs/sockets/tmpfs/MGVF
  file, child restart with backoff. *Accept:* Linux container test as root with fake uids; supervisor
  never exits when a child crashes.
  *0.1.0 round:* `services/supervisor` + static `native/launcher` (ADR-0024); root container test 52/52; car unverified.

## Phase 4: Providers and TMDB [desk]

- [x] **R-1 Provider interface + normalization** (providers): `packages/providers`, `SourceResult`,
  merge (infohash, URL, title|size|tracker), sort. *Accept:* ≥ 200 synthetic titles parse as expected.
  *Evidence/state:* `packages/providers/common`; 228 hand-written synthetic titles + generated grid, test requires >= 200.
- [x] **R-2 JackettJsonAdapter** (Jackett + JacRed), **R-3 ProwlarrAdapter**, **R-4
  TorrServerSearchAdapter** (optional) (providers): only shapes in API_COMPATIBILITY.
  *Accept:* contract tests (§7) against the local fake server; request-shape assertions (§7.3).
  *Evidence/state:* R-2 and R-3 done: Jackett/JacRed/Prowlarr adapters with contract tests against `tests/contract/mock_servers.js`; R-4 not done (TorrServer search is Unsupported in v1, FEATURE_PARITY #26).
- [x] **R-5 TorrServer control client** (providers): echo, settings probe (MatriX only), torrents
  add/get/drop/list, `/stream` URL builder, preload/stat polling. *Accept:* contract tests; Basic auth
  only to the configured origin, never across redirects.
  *Evidence/state:* `packages/providers/torrserver`: echo, add/get/drop/list, stream URL, preload/stat; ownership rules (foreign torrents never removed), keyed torrent URLs need consent (ADR-0016); contract tests.
- [x] **R-6 TMDB client** (core): user key (v3) / token (v4), limiter ~20 req/s ≤ 6 concurrent, 429
  backoff, cache TTL ≤ 7 days, optional user base URLs, no identifiers appended. *Accept:* fake TMDB
  server tests; key never logged.
  *Evidence/state:* `packages/providers/tmdb` (area providers, not core: placement decision open): v3/v4, limiter, 429 backoff, `include_adult=false`, user base URLs, contract tests. Cache (TTL <= 7 days) and the `en` fallback are Core work, not done (R-6a).
  *0.1.0 round:* Core TMDB cache ≤ 7 days and en-US overview fallback (ADR-0025, docs/CORE.md).
- [ ] **R-7 Smoke-test script** (providers): checks the user's own servers with URLs typed at runtime;
  nothing stored in the repo.

## Phase 5: Catalog UI [desk], input feel [car]

- [~] **U-10 Catalog screens** (ui): home rows, categories/filters, details, seasons/episodes,
  cast/person, collections, search. *Accept:* FEATURE_PARITY §5.1 Planned rows reachable against fakes.
  *0.1.0 round:* home rows, category grids with genre chips + sort, details, seasons/episodes, cast/person, search done; collections and filters open.
- [x] **U-11 Sources screen + file picker** (ui): provider status, TorrServer file list (1-based ids).
  *Accept:* FEATURE_PARITY §5.2 rows reachable against fakes.
  *0.1.0 round:* Sources with streamed results, verdicts, sort, file picker (E2E steps 8, 16).
- [x] **U-12 Settings with validation** (ui + core): "Test" per source via `settings.test`; secrets
  write-only. *Accept:* probes per ADR-0007; empty defaults asserted.
  *0.1.0 round:* `settings.test` per entry, write-only secrets, empty defaults (E2E steps 2-4).
- [~] **U-13 About/Credits + en/ru strings** (ui): TMDB logo + notice (ADR-0008), strings written by us.
  *Accept:* FEATURE_PARITY §5.5 rows; attribution present.
  *0.1.0 round:* About with the TMDB notice (logo drawn as text); EN strings partial (fall back to RU).
- [ ] **U-14 Input feel on the car** (ui) [car]: knob/tilt/press/long-press/touch, U-P10 closed. Human only.

## New tasks from review gaps (desk unless marked)

- [x] **G-1 Static guard accepts OFL font modules** (lead): `test/static_guard.test.js` SPDX check
  accepts `OFL-1.1` for `packages/ui/fonts/ui_font_*.js` only (patch in the UI report).
  *Accept:* npm test + node8.sh green (today: 2 failures, exactly these files).
  *0.1.0 round:* guard requires `OFL-1.1` exactly for the baked atlases; suite green.
- [ ] **U-5a Inter from a pinned upstream release** (ui) [needs approved download]: replace
  `assets/fonts/inter/Inter-V.ttf`, record release + SHA-256 in `assets/fonts/README.md` and
  LICENSE_AUDIT row 16, re-bake. *Accept:* `node tools/bake_fonts.js --check` green on the new file.
- [x] **L-1 Ship the OFL with the app** (release/lead): `licenses/Inter-OFL.txt`, Inter entry in
  `THIRD_PARTY_NOTICES.md`, release package carries it (the app bundle has only `*.js`).
- [x] **U-15 PNG inflate cap on Node 8** (ui): bound inflate output in `png_codec.js` before any
  untrusted PNG (TMDB posters via Core) reaches it. *Accept:* bomb fixture refused on Node 8.16.2.
  *0.1.0 round:* pictures are decoded in Core with caps before allocation and a streaming inflate cap (ADR-0025); the UI no longer decodes TMDB PNGs.
- [ ] **U-16 Refused-picture retry cost** (ui): do not re-decode a refused picture on every frame
  (retry only when room is freed). *Accept:* counter test.
- [ ] **U-17 Software fallback without mgu-render** (ui): decide (ADR) whether the app draws through
  the kit Display when the renderer lacks mgu-render/1.
- [ ] **P-1a C writer reconfigure order** (player): version word 0 first, ftruncate, frame into slot
  0, then the full header (as `dev/mgvf/mgvf.js` `Writer.reconfigure`). *Accept:* test_mgvf reader
  never sees new-size data through the old header.
- [ ] **P-8 Player gaps** (player): test for newest-`time` coalescing; 200 without Content-Length
  closing early; interruptible stop around libavcodec; `clock.fileId`, `open.rect`/`open.fill`,
  `ended`/`buffer`/`stats` events (ADR-0017 §4a); base image pinned by digest.
- [~] **P-9 Frame file ownership in the supervisor** (core/supervisor): create the MGVF file owned by
  the app uid, mode 0660, no "other" bits; start the player with `--peer-uid <app uid>` (the player
  refuses anything else). Car check stays U-V4.
  *0.1.0 round:* supervisor creates the MGVF file and passes `--peer-uid` (ADR-0024); U-V4 on the car open.
- [ ] **C-3a Snapshot generations/checksum** (core): survive bit rot in the current snapshot without
  losing records written since `.bak`.
- [x] **C-4a `peer_uid.node` build** (core): build the ML `SO_PEERCRED` addon for Node 8 / glibc
  2.27, notice + licence. *Accept:* wrong peer refused in a Linux container test.
  *0.1.0 round:* see C-4.
- [ ] **C-5a Socket directory decision** (lead + core): how uid C creates `core.sock` with group A
  (setgid dir, separate dir, or supplementary group); update ARCHITECTURE §3 and ADR-0012.
- [x] **C-6 Core uses providers** (core): Core commands for search/sources/TorrServer add with
  `CONSENT_REQUIRED` handling, `preexisting`/`cinedrive` flags respected, persisted ownership set,
  `publicView()` before the UI, Retry-After > max → "rate limited" error.
  *0.1.0 round:* Core `sources.*`/`playback.*` with consent, ownership set, `publicView()` (docs/CORE.md).
- [x] **R-6a TMDB cache and language fallback in Core** (core): TTL <= 7 days, `en` fallback for
  missing localized text (FEATURE_PARITY #19); decide where the TMDB client lives (TASKS R-6 owner).
  *0.1.0 round:* see R-6.
- [ ] **R-8 Title heuristics** (providers): multi-episode tags (`S02E01E02`), more real-world-shaped
  synthetic cases.
- [ ] **E-3 Emulator video re-check** (emulator): re-run `dev/emu_video_demo/page_check.js` after the
  seam fix; record the output in STATUS.
- [ ] **D-1 Doc sync** (lead): ARCHITECTURE §3/§4.1/§4.4/§6.1/§6.6/§9.4/§10.2 pointers to
  ADR-0011/0012/0017, API_COMPATIBILITY §5.3 (Atmos flag, ADR-0016 §4), PLAYER_RESEARCH §7,
  FEATURE_PARITY §4 `search/multi`, API_COMPATIBILITY §7.2 fixture path; RESEARCH U-P10 items
  (twin-press timing, 700 ms re-show after CLOSED).

## Found in the lead's emulator review (laptop only)

- [ ] **U-18 Focus ring overlaps the poster caption.** The ring of a focused poster encloses the caption
  and reaches the bottom edge of the 638 px layer (docs/screenshots/02_focus_row.png). Acceptance: the
  ring wraps only the poster (or caption moves inside the card), with ≥ 8 px to the layer edge; snapshot
  test updated.
- [ ] **U-19 Hardware BACK closes the app.** (Seen again in the 0.1.0 emulator run on Sources.) In the emulator, the HMI's BACK key (Backspace) leaves CINEDRIVE
  from a sub-screen; the bar button «Назад» and the controller long press pop our stack correctly and
  restore focus. Per docs/MGU_COMPATIBILITY.md the HMI owns the hardware buttons and the inputgate never
  grabs them. Acceptance: confirm on the car (owner's permission) and document; if the HMI offers a
  page-level back hook (hidden focusable components), use it.
- [ ] **E-4 Emulator `[` `]` knob keys.** Typed `]` did not turn the knob in the built-in browser test (the
  mouse wheel did). Check the kit page's key handling; may be a test-harness artefact.
- [x] **D-2 Screenshots.** docs/screenshots/ holds emulator captures (synthetic posters, testsrc2 frame
  decoded by cinedrive-playerd in Docker and shown through the emulator's op 19 patch). Not car photos.
  *0.1.0 round:* docs/screenshots/ replaced by the 0.1.0 emulator set + one real-player MGVF frame (docs/screenshots/README.md).
