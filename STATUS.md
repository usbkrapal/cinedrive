# CINEDRIVE status

Updated 2026-12-11 (0.1.7 release candidate; the sections below are the branches it was merged from, then 0.1.6 and older). Everything below was run on a laptop (macOS arm64) or in
Docker (linux/amd64 under emulation in colima). **No car results exist for 0.1.5 or 0.1.7.** The owner ran 0.1.6 on the car;
the owner's report (human, not a test result of ours) is recorded in CHANGELOG.md "0.1.7", ADR-0028 revision 2 and ADR-0020 revision 6. Emulator and Docker results
say nothing about the head unit. Car observations of 0.1.1 to 0.1.3 were reported by a human and are marked as such.

## 0.1.7 release candidate (branch pcm017), 2026-12-11

**Desk: done. Car: not run.** 0.1.6 was run on a car by the owner (human report: a dropout of about half a second at
every sound file change, some catalogue tiles empty, no «Отправить отчёт» in Diagnostics, and the wish to drop «Выключить
видео»; CHANGELOG.md "0.1.7", ADR-0028 revision 2, ADR-0020 revision 6); 0.1.7 answers that report and has not been run
on a car. pcm017 = 0.1.6 (release016) + int017 + rep017 + aud017 + the PCM film sound (pcm017, pcm017ui,
pcm017sup). Versions 0.1.7 in `package.json`, `apps/cinedrive/app.json`, `mgu-repo.json` (`requires["cinedrive-d"]`), Core's
default, the app constant and the release player's `--version`. Update the app and `cinedrive-d` together; nothing else is
manual (docs/INSTALL.md). The per-branch sections below are kept as written; where their test counts differ from this
summary, this summary (the later run on the merged tree) is the one to read.

**What is in** (CHANGELOG.md "0.1.7"):
- The film's sound goes only as one S16 / 48 kHz PCM stream from `cinedrive-playerd` into SmartX (`media_sink`, then
  `carlife`); no MediaPlayer route for the film's sound, no fallback, no setting; a silent film with the reason on screen
  when PCM cannot work (ADR-0004 revision 5). Title and poster for the cluster come from a silent card file.
- Launcher and supervisor: `mgu_alsa` as the player's primary group, `--smartx-gid`, status.json `audio`.
- No «Выключить видео» button in the player (ADR-0020 revision 6); title and poster on the cluster always on
  (`player.carInfo` is a legacy key).
- Picture loading fix: at most 6 `image.get` calls at once, `busy` asked again after 2 s, a redraw when a pause ends.
- Diagnostics always shows «Отправить отчёт»; the known / unknown error rule (ADR-0028 revision 2).
- Fewer audio file switches and a quiet switch (aud017): in the code, no longer used by the film (PCM replaces that route).

**Test results** (numbers copied from the sections below; the last full `npm test` of the final docs tree is the first row):

| Run | Result |
|---|---|
| `npm test`, Node 23.7.0, final tree of this docs commit (2026-12-11) | pass 3180, fail 0, skip 0 |
| `sh test/node8.sh`, Node 8.16.2 (PCM round 2) | pass 3150, fail 0, skip 30 |
| `sh release/dry_run.sh` (PCM round 2) | `cinedrive-d@0.1.7.tgz`, `cinedrive@0.1.7.tgz`, catalog `requires["cinedrive-d"]` `0.1.7` (dryRun, never publishable) |
| release player build (Ubuntu 18.04, gcc 7.5, glibc 2.27), round 2 | unit tests 0 failed, `audit: PASS`; round 1: `test_aring` 29353 checks, `test_atrans` 4463, `test_card` 34, `test_pcm` 110, all 0 failed |
| `sh native/player/test/run_docker.sh -k pcm` (dev build, Debian 12) | ctest `100% tests passed, 0 tests failed out of 14`; `integration: pass 22, fail 0 (354.0s)` |
| `sh tests/e2e/run_docker.sh` (real release player + FAKE libasound, Node 8.16.2), round 2 | `e2e: pass 25, fail 0 (42608 ms)`; +10 s step: 0 near-silent blocks after the landing, `driftMs` `[0,0,-1,-1,0,0]` |
| `node tests/e2e/run.js` (FAKE player, macOS, Node 23.7.0), round 1 | `e2e: pass 25, fail 0` (not rerun in round 2) |
| aud017: `run_docker.sh` (dev) with `quiet` | ctest 11/11; `integration: pass 78, fail 0` (also with sanitizers) |
| aud017: `test_release.sh` Debian 12 / Ubuntu 18.04 | `integration: pass 78, fail 0` / `pass 78, fail 0` |
| aud017: audio rig, 36 cases, `--jobs 1` | `audio rig: 35 of 36 ok`; the failure `play/events` is known since 0.1.5 (FAKE car timing) |

Not run in this tree: the full player integration suite, `test_release.sh`, the launcher container test and the bench
after the PCM merge (the PCM round ran `-k pcm` only); the aud017 rows above are from before the PCM merge; the 0.1.7
`test/node8.sh` count above is from PCM round 2, not from the docs commit. The docker matrix of the release was running
while these docs were written; its results are not in this file.

**UNVERIFIED on the car (everything; none of it can be checked on a laptop):**
- PCM audible at all on `media_sink` and on `carlife` (device names and the 8-channel layout are INFERRED).
- The SmartX lock: who owns the MediaSink lock file, whether our lock rule matches the system's (name INFERRED), `mgu_alsa`
  on unit 23w24.
- Latency offset 0: the cabin delay of the PCM against the picture (`PCM_OFFSET_MS`), the writer's CPU on the Apollo Lake.
- The card (silent file for the cluster) against our PCM on the MediaSink: a conflict is possible; the CarLife spoof's side
  effects.
- RAM for the 192 MiB video queue (the 1500 MB step is from a reported "about 2 GB available"; a full queue was never
  measured on the MGU).
- Also still open: the cluster title and poster (CAR_TEST_PLAN K), pictures (REL-47), the Diagnostics button reason (the owner's
  photo of the «Стоянка» line), the AC-3 / DTS checks of 0.1.6.

## 0.1.7 PCM: the film's sound as one PCM stream into SmartX (branch pcm017, ADR-0004 revision 5), 2026-12-11

**Desk: done. Car: not run.** The owner's decision after the 0.1.6 car report (a dropout at every sound file change):
the film's sound goes only as one continuous S16 / 48 kHz PCM stream from `cinedrive-playerd` into SmartX
(`media_sink`, then `carlife`); no MediaPlayer route for the film's sound, no fallback, no setting; a silent film with
the reason on screen when PCM cannot work. The MediaPlayer cut code and its tests stay, unused by the UI. Versions are
0.1.7 (`package.json`, `app.json`, `mgu-repo.json` `requires["cinedrive-d"]`, the app constant, Core's default and the
player's `--version` from the release build); update the app and `cinedrive-d` together.

- Player (plan Part 1): `pcm.c`, `aring.c`, `card.c`, PCM mode of `atrans.c`, writer thread, audio-master clock,
  `audioOut` / `carCard`, watchdog. UI (Part 2): `pcm_route_mgu/emu.js`, `pcm_bridge.js`, `createPcmRoute`, notices.
  Launcher and supervisor (Part 3 §4.1): `mgu_alsa` primary gid, `--smartx-gid`, status.json `audio`.
- Real-player e2e (Part 3 §4.2): `tests/e2e/run_docker.sh` now starts the release player with `--pcm-test --pcm-lib`
  and the FAKE libasound built by `release/build.sh`; the FAKE gained `FAKE_ASOUND_KNOBS` (open faults from a file read
  at every open, so one long-running player can be given `media_sink` / `carlife` faults mid-run).
- Results (this tree, 2026-12-11; the release player rebuilt from it with `sh native/player/release/build.sh`):
  - `sh native/player/release/build.sh`: unit tests with gcc 7.5 / glibc 2.27 `test_aring: 29353 checks, 0 failed`,
    `test_atrans: 4463 checks, 0 failed`, `test_card: 34 checks, 0 failed`, `test_pcm: 110 checks, 0 failed` (the other
    unit tests 0 failed), `audit: PASS`.
  - `sh native/player/test/run_docker.sh -k pcm` (dev build, Debian 12): ctest `100% tests passed, 0 tests failed out
    of 14`; `integration: pass 22, fail 0 (354.0s)` (pcm_open_write, pcm_clock_follows_audio, pcm_no_snaps,
    pcm_av_sync_codecs, pcm_seek_long_gop, pcm_gate_never_on_and_open_fail, pcm_start_together,
    pcm_pause_seek_drop_refill, pcm_xrun_recover, pcm_open_hang, pcm_write_hang, pcm_hang_at_stop,
    pcm_stale_open_outcome, pcm_on_after_end_or_error, pcm_stall, pcm_gate_orphan_disconnect, pcm_lib_missing_and_env,
    pcm_route_names, pcm_no_audio_track, pcm_mode_guards, pcm_memory, pcm_real_alsa_lib). The full integration suite,
    `test_release.sh`, the launcher container test and the bench were not run in this round.
  - `sh tests/e2e/run_docker.sh` (REAL release player + FAKE libasound, REAL UI, Core, PCM bridge and route on the
    EMULATED AudioManager / MediaPlayer, Node 8.16.2, ubuntu:18.04): `e2e: pass 25, fail 0 (42507 ms, player real, node
    v8.16.2)`. Play: `media_sink`, written 48039 frames/s, xruns 0, `clock` `pcm`, consumed 440 Hz tone RMS 2046, card
    opened and shown; +10 s: landed +10.0 s, position advanced 3035 ms in 2805 ms of wall time (limit
    ±400 ms), the device stayed open (1 open); `media_sink` refused (`fail:-2`):
    `carlife` 49054 frames/s, RMS 2042, lock made 0660, 287 restored; both refused: «Нет звука: звуковой выход не
    найден», film plays. A first run failed only the «Продолжить» steps because +10 s left the 60 s clip ≥ 90 %
    watched; the step now seeks back 10 s.
  - Round 2 (review fixes: the +10 s sound check now starts at the press, and versions 0.1.7): release player rebuilt
    (`-DCD_VERSION="0.1.7"`, unit tests 0 failed, `audit: PASS`); `sh tests/e2e/run_docker.sh`: `e2e: pass 25, fail 0
    (42608 ms, player real, node v8.16.2)`. Step 9a measures what the device consumed from the press of «+10 с» on:
    156 blocks of 20 ms, 0 near-silent up to 1 s after the landing (limit 25 = 500 ms for the seek's flush) and 0 after
    it (limit 0), 48640 frames/s consumed from the landing on (limit ≥ 90 % of 48000), `status.pcm.driftMs` (heard
    minus the clock the picture follows) `[0,0,-1,-1,0,0]` over the 3 s after it (limit ±150 ms); then the steady 4 s
    window: 47863 frames/s, 0 of 200 near-silent blocks, xruns 0. `npm test` `pass 3180, fail 0, skip 0`;
    `sh test/node8.sh` `pass 3150, fail 0, skip 30`; `sh release/dry_run.sh` `cinedrive-d@0.1.7.tgz`,
    `cinedrive@0.1.7.tgz` (catalog `requires["cinedrive-d"]` `0.1.7`; dryRun, never publishable). The FAKE-player
    e2e (`node tests/e2e/run.js`) was not rerun in round 2.
  - `node tests/e2e/run.js` (FAKE player, macOS, node v23.7.0): `e2e: pass 25, fail 0` (step 9a skipped: REAL only).
  - `npm test` (Node 23.7.0): `pass 3179, fail 0, skip 1`. `sh test/node8.sh` (Node 8.16.2): `pass 3150, fail 0, skip 30`.
  - `sh release/dry_run.sh` (round 1, before the bump): `dry_run.sh: artifacts in …/build/release` (cinedrive-d@0.1.6.tgz,
    cinedrive@0.1.6.tgz, catalog.json, SHA256SUMS; dryRun, never publishable); round 2 above: 0.1.7.
- Docs: ADR-0004 revision 5 (current), ADR-0024 / ADR-0022 / ADR-0033 notes, ARCHITECTURE, PLAYER.md, PLAYER_CLIENT
  §2.3 (PCM bridge) / §2.4 (cuts, kept), PLATFORM.md §5.0, UI.md notices, MGU_COMPATIBILITY §8, PLAYER_RESEARCH D6/D7/D9,
  LICENSE_AUDIT (no media-client bytes; our own card frame), INSTALL (update both together), CAR_TEST_PLAN "0.1.7 звук
  PCM", PLAYER_CHECKLIST §4.0.
- **Unverified on car: everything.** Whether either device is audible, the MediaSink lock (name INFERRED) and its
  owner, `mgu_alsa` on 23w24, a conflict between the card and our PCM on the MediaSink, the 8-channel copy, the cabin
  latency (offset 0), the CarLife spoof's side effects, the writer's CPU on the Apollo Lake.

## 0.1.7 (branch int017): no off button in the player; cluster title and poster always on, 2026-12-11

**Desk: done. Car: not run.** The owner's requests after a car test of 0.1.6 (human report):
- ADR-0020 revision 6: «Выключить видео» / «Не показывать в пути» (`pl:vimOff`) removed from the player (panels, audio
  list, full screen), moving and parked. Off while moving: «Пауза» in the player, Settings → «Воспроизведение в
  движении» → «Пауза» / «Отозвать согласие» (unchanged, `app.driveOff`). The kit's `holdTap` rule went with it.
- The Settings item «Название и постер на приборах (экспериментально)» removed; Core always builds the car media tag
  (player with cap `audio_tag`); `player.carInfo` is a legacy key, accepted and stored, ignored (no API bump).
- Tests (this branch with the parallel poster work in the tree): `npm test` Node 23.7.0 pass 2984, fail 0, skip 1;
  `sh test/node8.sh` Node 8.16.2 pass 2955, fail 0, skip 30; `node tools/app_bundle.js` ok.
- Unverified: everything about the car; whether the cluster shows the title and poster is still CAR_TEST_PLAN K.
## After 0.1.6: report button and the error rule (branch rep017), 2026-12-11

**Desk: done. Car: not run.** Car report (human, 0.1.6): «Отправить отчёт» was not in Diagnostics; the owner's
rule: the button must appear at any unknown error, a known error is shown to the user.

- Why the button was missing: NOT PROVEN. Desk facts: Core always announces `report` (repo and released
  package); the released UI equals the repo except require paths; at 1790x638 the button fits (x 1521..1819 of
  1898); nothing between 0.1.5 and 0.1.6 touches `canReport`. `kit.canReport` simply left it out when the park
  gate did not read parked (fail-closed) or Core was not up. INFERRED most likely: the gate read not parked.
  The owner's photo of the «Стоянка» line would settle it.
- Fix: Diagnostics always shows «Отправить отчёт» (review: the dim line alone only explained the gap). When the
  report cannot be sent now the press says why (toast; no preview while the gate does not read parked) and a dim
  line under the header says it too, with the gate's reason in Russian words; the reason is logged once; the
  line clears on Core's 'up' event. The cause in the car is still NOT PROVEN: if the gate does not read parked
  while the car stands, the preview is still refused (ADR-0028, fail-closed), but the button is there and says why.
- The error rule (docs/UI.md «Errors», ADR-0028 revision 2): `kit.errorInfo` (one table, `err.*`), `kit.errorBox`,
  `kit.reportControl`, `kit.errorReport`, `kit.toastError`; applied to Home (box, rows, hero), Browse, Filter,
  Search, Library, Details (box, episodes), Person, Sources (status, failure note, provider chips), the player
  error state, Settings «Проверить», the host's screen error frame (`host.errorExtra`, no raw exception text).
  Known errors in Sources / player / Settings no longer offer the button. Toast-only unknown errors are kept as
  `app.lastError`, shown in Diagnostics and carried by its report. No Core or contract change.
- Review fixes: `upstream` is KNOWN only with a remote HTTP status (Core's catch-all for exceptions is
  UNKNOWN); `player_down` is UNKNOWN; the player keeps the error's detail and cause; an UNKNOWN provider chip
  error adds `src:report`; the Home hero and the player status line say why when the button cannot be offered;
  `app.lastError` is dropped after a sent report or 30 minutes and shows its age; long toasts wrap inside the
  safe area. Search and Filter use the same helper but have no dedicated test.
- Tests: `apps/cinedrive/test/error_rule.test.js` (26), updated report / flows / player_trouble / wait_status / net_status.
  `npm test` (Node 23.7.0): pass 3017, fail 0, skip 1. `sh test/node8.sh` (Node 8.16.2): pass 2988, fail 0, skip 30.
  `node tools/app_bundle.js`: ok.
- UNVERIFIED ON CAR: everything above.
## After 0.1.6: the half-second dropout at every audio file change (branch aud017), 2026-12-11

**Desk: done. Car: not run.** Owner's car report on 0.1.6: sound in sync for every codec, but about 0.5 s of silence
"when the downloaded track ends". Cause (code, ADR-0004 revision 4): BMW's MediaPlayer stops the old file at once on
`playFile` and starts the next one only after its own switch time (`gap`, learned as `ahead.rot`); that cannot be
removed. Done: (A) fewer switches: video queue 300 s / 192 MiB / 24000 packets while `MemAvailable` ≥ 1500 MB (64 MiB
below, 16 MiB below 600 MB, 100 MB hysteresis upwards), AAC store 32 MiB, one cut ≤ 24 MiB of sound (`capped`, two
files + tags fit the 64 MiB tmpfs), flags `--mid-mem-mb`, `--cut-max-bytes`; (B) the switch at a quiet place: cap
`audio_quiet`, `audioCut {quietFromMs, quietToMs, holeMs}` → the player decodes the stored AAC (≤ 20 s, without the
lock), picks the quietest `holeMs` + 100 ms window (`src/quiet.c`; within 1 dB the latest) and replies `switchMs`,
`switchDueMonoMs`, `quietDb`; plain cut with `quietWhy` on any failure; `short_audio` when the next file would be
shorter than `minMs` (30 s from the bridge). The bridge asks once per file at ≤ 15 s left and calls `playFile` on a
timer at `switchDueMonoMs` with ROTATE's checks; fallback ROTATE 2.5 s / 1.2 s. `snd` lines gain `quiet=<dB> move=<ms>`.
Docs: PLAYER.md §2, §3, §4.3, §7, §8; PLAYER_CLIENT.md §2, §2.3; ADR-0004 revision 4. CLAUDE.md's ADR table row for
0004 still says "revision 3" (not edited by this branch).

| Run (laptop / Docker linux/amd64) | Result |
|---|---|
| `npm test`, Node 23.7.0 | pass 2999, fail 0, skip 1 |
| `sh test/node8.sh`, Node 8.16.2 | pass 2970, fail 0, skip 30 |
| `run_docker.sh` (dev, ctest incl. new `quiet`) | 11/11 ctest; `integration: pass 78, fail 0` |
| `CD_PLAYER_SANITIZE=1 run_docker.sh` | 11/11 ctest; `integration: pass 78, fail 0` |
| release build (Ubuntu 18.04, gcc 7.5, FFmpeg 5.1.11) | `quiet: 39 checks, 0 failed`, audit PASS, test_audit PASS |
| `test_release.sh` Debian 12 / Ubuntu 18.04 | `integration: pass 78, fail 0` / `pass 78, fail 0`; kept cuts measured: 32, fail 0 |
| `node tests/e2e/run.js --media` (FAKE player, synthetic file) | `e2e: pass 21, fail 0` |
| audio rig, all 36 default cases, `--jobs 1` | see below |
| quiet switch, synthetic clips (1.5 s silence at 8.0-9.5 s) | switch time 8.950-9.450 s (−120 dB, AAC) and 8.972-9.472 s (−95 dB, AC-3 → AAC); reply after 11-18 ms (ASan 20-28 ms) |
| memory, 107 MiB 30 Mbit/s clip, 192 MiB cap | whole clip queued (92.6 MiB), peak RSS 163.5 MiB + 0.91 MiB files |

Audio rig (release player of this branch, FAKE car, `--jobs 1`): `audio rig: 35 of 36 ok, 0 with the 0.1.3 freeze,
3163 s`; the one failure is `play/events: inSyncPct 77 < 93`, a known failure on 0.1.5 and 0.1.6 (FAKE car timing).
An earlier run of this branch (switch at the earliest quiet window) failed `seek/slow-calls` (`soundPct` 80.4-82.9 <
85, every run): its seeks come every 15-20 s, and an early switch was wasted when the seek followed. 0.1.6 code with the
0.1.6 player in the same case: 85.2 (ok) and 84.9 (FAIL), a borderline case already. With ties going to the latest
window: 84.9 (FAIL) and 85.2 (ok) in two runs of the case alone, ok in the full run. One `quiet switch: none (late)`
in `play/elapsed-fast` (a car clock that runs fast): the plain cut was played at once, as designed.

**Not verified (car):** everything above: that a quiet half second hides the switch, that the switch time is steady
enough for the ±50 ms margin, the player's RAM with a 192 MiB queue on the MGU (the 1500 MB step is from the reported
"about 2 GB available"), the decode CPU on the Apollo Lake, timer accuracy in MainApp's Node 8. A full 192 MiB queue
was not measured (the test clip is smaller). A video resync re-reads up to the larger window from TorrServer.

## 0.1.6: integration (branch int016), 2026-12-10

**Released 2026-12-10. Desk: done. Car: not run.** int016 = https016 + jpeg016 + cluster016 + codec016 (four sections below, one per
branch; their task ids are renumbered REL-41 ... REL-55 in TASKS.md). Version 0.1.6 in `package.json`, `apps/cinedrive/app.json`,
`mgu-repo.json` (`requires["cinedrive-d"]`), Core's default and the app's version constant; the player's own source
version is unchanged. `BUILD_FLOOR` is not moved (release step, REL-53).

Test results of the release candidate are in the next subsection.

### Release test results, HEAD 763c115 (2026-12-10)

**Desk: done. Car: not run.** Nothing was run on a car. Everything below ran on a laptop (macOS arm64) or in Docker
(linux/amd64 under emulation).

| Run | Result |
|---|---|
| `npm test`, Node 23.7.0 | pass 2989, fail 0, skip 1 |
| `sh test/node8.sh`, Node 8.16.2 | pass 2960, fail 0, skip 30 |
| the same suite, Node 8.9.4 | pass 2960, fail 0, skip 30 |
| release player build (Ubuntu 18.04, glibc 2.27, FFmpeg 5.1.11) | ok, reports version 0.1.6, audit PASS |
| `test_release.sh`, Debian 12 | integration: pass 75, fail 0 |
| `test_release.sh`, Ubuntu 18.04 | integration: pass 75, fail 0; kept cuts measured: 32, fail 0 |
| ASan + UBSan, `-k transcode_` | pass 10, fail 0 |
| ASan + UBSan, `-k tag` | pass 2, fail 0 (no sanitizer reports in either run) |
| launcher container test | pass 52, fail 0 |
| e2e Docker, real player, Node 8.16.2, AAC fixture | pass 21, fail 0 |
| e2e Docker, AC-3 5.1 fixture, 3 runs | 2 runs pass 21, fail 0; 1 run failed (see below) |
| real chain, https | pass 9, fail 0 |
| real chain, stutter cases (Core fsync slowed to 0.5-3 s, 300 s each) | stutter-plain, stutter-fsync, stutter-fsync-jpeg, stutter-jpeg: all ok, waitS 0, underruns 0 |
| dry run of the packages | cinedrive@0.1.6.tgz and cinedrive-d@0.1.6.tgz built |
| leak scan of the lines added since 0.1.5 | no hits (one 40-character placeholder hash of '2' digits in a test) |

The failed e2e run (AC-3 5.1 fixture, step «play», assertion «the player takes the clock») is a borderline of the test, not of the
player: the bridge deliberately sends no clock tick when the sound is already inside the player's dead band (|sync| about 150 ms in
that run). It is not related to transcoding. The assertion is to be fixed in 0.1.7 (TASKS.md).

### Audio rig, 0.1.6 (`tests/e2e/audio_rig`, `--jobs 1`; a fake car, not a car)

| Run | Result |
|---|---|
| tag off | 34 of 36 ok, 0 with the 0.1.3 freeze |
| tag on | 35 of 36 ok |

The failing cases are `play/events` (inSyncPct 75-90, limit 93) and `play/late-ticks` (false stalls, the recovery gives up, gap
12-29 s). This is **not a 0.1.6 regression.** A bisect over 14 runs (0.1.5 app and player, 0.1.6 app and player, every cross
combination, and each 0.1.6 branch) shows the same mechanism in every run, 0.1.5 included; the 0.1.5 baseline also failed
`play/events` («inSyncPct 86.4 < 93»). The rig, the app's sound code (`packages/platform/media_audio_mgu.js`,
`media_audio_bridge.js`) and the player's AAC path are unchanged since 0.1.5. The sound path of 0.1.5 played in the car (owner's
report). Causes:

1. `play/events`: the FAKE car sends `currentItemTime` events from a free-running 250 ms timer, so an event value is up to 250 ms
   old, and the app treats events as fresh. Whether the real car does the same is UNKNOWN.
2. `play/late-ticks`: with getter answers up to 1.2 s late, the 2 s stall watchdog fires while an answer is still on its way
   (REST_MS 1200 + delay), and 4 false stalls within 20 s use up the recovery ladder.

A fix (wait for an answer that is on its way; use events only as a lower limit) passed the rig 4 of 4, but a review found that it
raises the getter calls to the car to about 7 per second in some cases. It is held back for 0.1.7 and needs a car report first.

### Known limits of 0.1.6

- No car result exists for 0.1.6. Every check in docs/CAR_TEST_PLAN.md is still open.
- The sound clock can misjudge sync when the car's `currentItemTime` events are old or its getter answers are late (the rig cases
  `play/events` and `play/late-ticks`); present since 0.1.5; fix planned for 0.1.7 after a car report.
- The e2e assertion «the player takes the clock» fails in some runs of the AC-3 5.1 fixture (test only); fix planned for 0.1.7.
- Whether the car's media display shows the title and poster (`player.carInfo`, off by default) is unknown (CAR_TEST_PLAN K).
- Open items of REL-55: the CPU of the sound thread on the Apollo Lake, a real DTS-HD stream, a 6-channel track without a
  layout taken as 5.1, the `fast` AAC coder.

## 0.1.6: title and poster on the car's media display (experimental, branch cluster016)

**Desk: done. Car: not run.** Setting `player.carInfo` («Название и постер на приборах (экспериментально)», off by
default): `packages/core/car_media_tag.js` builds an ID3v2.3 tag (TIT2 + APIC poster), sent in `session.open` as
`audioTag` (cap `audio_tag`); `native/player/src/id3tag.[ch]`; `cd_player_audio_cut` writes the tag in front of each ADTS
cut plus TPE1 «start / length». With the setting off the files are as before. Whether the car's media display shows the
title and poster, and whether the file bar still freezes the film, is unknown: CAR_TEST_PLAN section K (REL-49).
Details and the desk results of the player tests: docs/PLAYER.md §4.3 "Car media display".

## 0.1.6: https film without stops (ADR-0034, branch https016), 2026-12-09

**Desk: done. Car: not run.** ADR-0034: periodic progress saves without fsync (`durable: false`, API 1.4) and
compactions waiting while a film plays; the https relay in its own Node process (fallback: in Core); loop-stall,
slow-save and TLS diagnostics (log, `diag.status.relay`, report, Diagnostics screen); setting «TLS 1.2 для
TorrServer». Files: `packages/storage/collection.js`, `packages/core/{library,play_activity,relay_host,stream_proxy,
core_service,core_api,core_playback,report_compose}.js`, `packages/log/loop_monitor.js`, `packages/networking/http.js`,
`packages/core_api/{schemas,core_api_settings}.js`, `services/cinedrive-core/{main,relay_main}.js`, `release/build.py`
(new entry), `apps/cinedrive/{screen_player,screen_settings,screen_diag,cd_strings}.js`, `tests/e2e/real_chain/*`, docs.

### Desk proof (tests/e2e/real_chain car rig, cases `stutter-*`; not a car)

REAL TorrServer MatriX.152 over https, real torrent, REAL Core + UI on Node 8.16.2 (ubuntu:18.04), REAL release player
(SW decode; binary of the unchanged 0.1.5 player source). `film.mp4` 1280x536 H.264 + AAC, 1.57 Mbit/s. Core's every
fsync/fdatasync delayed by a random 0.5-3 s (`slow_fsync.c`, LD_PRELOAD on Core only). 300 s measured after the film
first played. "0.1.5" = a clone of the released tree with the same player binary.

| Run | Link | Car tcp_rmem max | Core fsync | 0.1.5 play / wait, underruns | 0.1.6 play / wait, underruns |
|---|---|---|---|---|---|
| A | 2.0 Mbit/s (1.27x), +60 ms | Linux default (6 MiB) | none | 299.9 / 0 s, 0 | not run |
| A | same | same | 0.5-3 s (62 delayed fsyncs) | 300 / 0 s, 0 | not run |
| A | same | same | 0.5-3 s + JPEG decodes (7033) | 300 / 0 s, 0 | not run |
| B | 1.9 Mbit/s (1.21x), +60 ms | 256 KiB | none | **300 / 0 s, 0** | not run |
| B | same | same | 0.5-3 s | **241.3 / 58.7 s, 12 underruns**; picture stood 12 times, 47 s, longest 7.1 s; play stretches 22.6, 48, 15.2, 28.4, 28.9, 16, 9.8, 20.8, 4.2, 3.9, 14.3 s; waits 3-8 s | **300 / 0 s, 0** (4 delayed fsyncs, none from periodic saves) |
| B | same | same | 0.5-3 s + JPEG decodes on Core's loop | not run | **300 / 0 s, 0** (10116 decodes) |
| B | same | same | 0.5-3 s + JPEG, 0.1.6 with the relay inside Core (`CINEDRIVE_RC_CORE_RELAY=0`: only the fsync fix) | | **300 / 0 s, 0** (10034 decodes) |

- **What this shows:** with Linux's default receive buffers (A), 0.5-3 s blocks of Core's loop did **not** make 0.1.5
  stutter at 1.27x: the kernel kept receiving while Core was blocked (about 71 MB relayed in 310 s, 1.85 Mbit/s). With the
  car namespace's TCP receive buffer capped at 256 KiB (B), the same blocks reproduce the car's pattern (play, wait
  3-8 s, play shorter and shorter), and the control without the slow fsync plays clean. 0.1.6 plays clean in B, also
  with picture decoding running on Core's loop, and also with only the fsync fix. **The car's TCP buffer sizes and
  fsync times are UNKNOWN**; that this is the car's cause stays unproven (the car report is the only car fact).
- 0.1.6's Core still logged 4 `loop stall`s of 1.6-2.9 s in each run (durable fsyncs at prepare time and the like,
  `relays: 1` for two of them); the film did not notice, because the relay is in its own process.
- TLS: TorrServer's Go TLS and the official node:8.16.2 binary (OpenSSL 1.0.2) negotiated TLSv1.2
  ECDHE-RSA-AES128-GCM-SHA256, sessions resumed. The car's Node with OpenSSL 1.1.1t may negotiate TLS 1.3: not testable
  here (the setting «TLS 1.2 для TorrServer» and the report's `status.relay.last.tls` are for the car).
- **Relay process restart** (`relay-restart`, 20 Mbit/s, 256 KiB): SIGKILL of the relay process after 40 s of film;
  Core started it again 0.9 s later on the same port (`relay process started … restarts 1`); the player reconnected to
  its old URL about 10 s later (its backoff) and read 7.0 MB more; the picture never stood (`pictureStoodS` 0).
- **Memory:** the relay process's RSS 56-69 MB (Node 8.16.2, heap cap 64 MB) while relaying; Core's MemoryLimit is
  640 MiB. Not measured on the unit.
- Timing overlap: another workflow's car rig (`cdcar87910`, 8 containers) shared the Docker VM during the 0.1.5 runs
  A and B; `npm test` ran on the laptop during the last 0.1.6 run (relay inside Core). Each run lasted about 7 min per
  case; the ones that matter (B) were repeated in the same conditions on both versions.

| Tests | Result |
|---|---|
| `npm test`, Node 23.7.0 | 2934 pass, 0 fail, 1 skip (no `build/native`) |
| `sh test/node8.sh`, whole suite, Node 8.16.2 | 2902 pass, 0 fail, 33 skip |

New tests: `packages/storage/test/durable.test.js`, `packages/core/test/relay_host.test.js` (separate process, no token
in argv/env/logs, restart on the same port with the same tokens, fallback into Core, ends with Core also on SIGKILL),
`packages/core/test/relay_diag.test.js`, `packages/networking/test/tls12.test.js`, `apps/cinedrive/test/{progress_durable,
relay_diag_ui,tls12_setting}.test.js`, a case in `core_playback_relay.test.js`. The kit emulator runs Core on the host's
Node, the same code as these tests (macOS, Node 23); the simulator container `cinedrive-simulator` was left alone and
not used. `core_playback_handoff.test.js` failed under Node 8.16.2 in Docker also on the 0.1.5 tree (stage time by the
VM's wall clock); its limit is now 2.2 s instead of 2.4 s.

### Review fixes (2026-12-09)

- **major, relay_host:** a token revoked (or `revokeAll`) between a restarted process's `ready` and its start reply
  was restored by the new process and kept being served. Now Core sends the revoke right after the start reply.
  Test: revoke / revokeAll inside that window -> 404 (failed before the fix).
- **major, idle compaction:** for https films the leave save still finds the relay open, so deferred compactions
  only ran during the next film (at the 1 MiB bound). Core now runs `library.maintain()` and the selection history's
  `maintain()` every 10 s while the gate is open (fsync of lazy lines + deferred compactions). Tests: three simulated
  1.5 h https films, 0 compactions during play, compactions between films; Core's `maintain()` waits while playing.
- **minor:** the fallback in Core takes the process's old port once the process has exited, so the running film's URL
  keeps working (test: old URL 206 after the switch); a SIGTERM / code 0 exit is logged at info, not counted as a
  crash and restarted only while a film is relayed (a closing process's `ended {why: closed}` no longer drops Core's
  registry entry); Core's stop closes the relay host first.
- **minor:** the selection-history (`playok`) record from a periodic save is written without fsync, and
  `progress.save slow` / `slowSaves` now time `onProgressSaved` too.
- **minor, docs:** the power-cut loss is 40-50 s with Linux defaults (writeback 30-35 s + journal commit up to 5 s +
  the 10 s save interval), not 35-40 s; the desk proof is consistent with the fsync hypothesis, not a proof: its play
  stretches (4-48 s) do not match the car's 5-8 s cadence, and 0.1.6's clean result follows from no fsync during play.

Rerun of the desk proof after these fixes (one run, case `stutter-fsync`, run B conditions: 1.9 Mbit/s, car tcp_rmem
max 256 KiB, Core fsync 0.5-3 s, 300 s, player binary of the unchanged 0.1.5 source): **300 / 0 s, 0 underruns**, picture
never stood; Core delayed one fsync in the whole run (2.6 s, before the film was relayed: `loop stall` with `relays: 0`),
the builder's run had 4; `slowSaves` 0, the relay process's loop 0 stalls, TLSv1.2 ECDHE-RSA-AES128-GCM-SHA256 resumed,
relay RSS 64 MB. Only `cinedrive-simulator` (left alone) shared the Docker VM during the run; no other workflow overlapped.

| Tests after the review fixes | Result |
|---|---|
| `npm test`, Node 23.7.0 | 2941 pass, 0 fail, 1 skip |
| `sh test/node8.sh`, whole suite, Node 8.16.2 | 2909 pass, 0 fail, 33 skip |

Not done: a car run (REL-54), a release build. (The measurements above were taken on the https016 branch before the merge
with the other three; the progressive JPEG decoder of jpeg016 runs in slices on Core's loop like the baseline one used
here.)

## 0.1.6: progressive JPEG pictures (branch jpeg016), 2026-12-09

**Desk: done. Car: not run.** Cause of the 0.1.5 car report (`picture not usable`, `JPEG: unsupported progressive
JPEG`): Core's JPEG decoder refused progressive JPEG. Desk probe of image.tmdb.org (8 well-known posters/backdrops,
sizes w92 … w1280, h632, original, read with `jpegInfo`): every size from w92 to original was progressive for some
picture and baseline for another (e.g. one poster: w342, w780 progressive; w500, w1280 baseline); h632 was baseline
for all 8, too few to rely on. So no size choice avoids progressive files: the decoder now reads them (REL-46).
Also: one retry at the next smaller size for an unusable size, placeholder without retries for unusable pictures,
UI retry pause 15 s doubling to 5 min (CHANGELOG 0.1.6).

| Run | Result |
|---|---|
| `npm test`, Node 23.7.0 (fresh clone without `.kit/`) | 2882 pass, 0 fail, 10 skip (kit and `build/native` tests); the 9 kit tests then with `.kit/`: 25 pass, 0 fail |
| `sh test/node8.sh`, whole suite, Node 8.16.2 | 2859 pass, 0 fail, 33 skip |
| Progressive fixtures vs their lossless baseline twins (`jpegtran`) | identical pixels (4:2:0, 4:4:4 + restarts, grey, 4:2:2 with 12 scans) |
| Our decode vs libjpeg-turbo 3.2.1 `djpeg` | fixtures 52.5-60.5 dB PSNR; 8 real TMDB progressive files (desk only, not committed) 52.9-54.9 dB |

`node --expose-gc dev/jpeg_bench.js` (decode + resize into 1024 px, 8 ms slices; median time, worst event-loop block
over the runs). "alloc" = exact worst-case bytes of the big arrays held at once; "hwm" = VmHWM growth of a fresh Linux
process over one decode, which includes about 20 MB of first-run JIT/heap growth (a 300x450 baseline poster alone
shows +22 MB there).

| Picture | M1, Node 23 (native) | Docker linux/amd64 under emulation on the M1, Node 8.16.2 |
|---|---|---|
| progressive 500x750 poster (fixture, 78 KiB) | decode 55 ms, +resize 83 ms, longest block 13-14 ms, alloc ≤ 5.8 MB | decode 131 ms, +resize 207 ms, longest block 16 ms, rss +8 MB, hwm +26 MB |
| progressive 1280x720 backdrop (fixture, 187 KiB) | decode 128 ms, +resize 155 ms, longest block 13-17 ms, alloc ≤ 9.9 MB | decode 282 ms, +resize 373 ms, longest block 15 ms, rss +17 MB, hwm +32 MB |
| progressive 1280x1920 TMDB w1280 poster (desk only) | decode 307 ms, +resize 357 ms, longest block 10.5 ms, alloc ≤ 23 MB | decode 688 ms, +resize 823 ms, longest block 12 ms, rss +22 MB, hwm +50 MB |
| baseline 300x450 poster (fixture, for comparison) | decode 20 ms, longest block 10-15 ms | decode 47 ms, longest block 16 ms |

Longest single decode step after the colour-conversion change: ≤ 3.8 ms on the M1 (1280x1920; was 7-12 ms). The
longest block is the 8 ms slice plus one step, plus GC pauses.
**Not measured:** anything on the Apollo Lake Atom (time, blocks, memory), the film relay while pictures decode,
Node 8.9.4, the next-smaller-size fallback against real TMDB answers (only fakes), what TMDB returns for CMYK or
arithmetic pictures (none found). Docker timings are emulated amd64 and say nothing about the car. The memory deltas
from `process.memoryUsage()` are sampled between slices and depend on GC timing.

## 0.1.6: «Звук AC3, E-AC3, DTS» (ADR-0033, branch codec016), 2026-12-09

**Desk: done (player, app, Core, docs). Car: not run.** Owner's decision: AC-3, E-AC-3, DTS and other common non-AAC tracks must
play. The player decodes them, mixes to stereo and encodes AAC-LC 160 kbit/s 48 kHz into the existing store (ADR-0004
revision 3, docs/PLAYER.md §4.3a); the MediaPlayer path and every silence rule are unchanged. Release FFmpeg: the LGPL
decoders, FFmpeg's AAC encoder and libswresample, audited as an exact allow-list.

| Run | Result |
|---|---|
| `sh native/player/test/run_docker.sh` (dev build, Debian 12, image `cinedrive-player-dev:df-568f532d9561`) | unit 9 of 9 (incl. `atrans`), integration 69 pass, 0 fail |
| same with `CD_PLAYER_SANITIZE=1` (ASan + UBSan) | unit 9 of 9, integration 69 pass, 0 fail, no sanitizer report |
| `sh native/player/release/build.sh` (Ubuntu 18.04, gcc 7.5, FFmpeg 5.1.11) | unit tests incl. `test_atrans` pass, audit PASS, 4.9 MiB stripped |
| `sh native/player/release/test_release.sh` | Debian 12: 69 pass, 0 fail; Ubuntu 18.04 (glibc 2.27): 69 pass, 0 fail |

Sync of the made AAC against the film time: −0.6 … +22.4 ms for every codec (the rest is the source encoder's delay),
the same after seeks, track switches, rebuffering, holes, a layout change and over 20 minutes (no drift). CPU of the
audio chain on the desk: 86-106 s per hour of film on one thread in a tight loop (2.4-3 % of a core under Rosetta),
270 s per hour in 20 minutes of real-time play (whole player 287 s, RSS 52 MB); figures and the
not-verified list in PLAYER.md §4.3a.

**App, Core and docs (ADR-0033), desk: done.** The UI client keeps `playable`/`transcode` (before, `player_schemas.js`
dropped them, so the UI would have greyed AC-3 even with the new player); the audio list and «Язык озвучки» decide from
`playable` (a player without it: AAC only), rows say «Дорожка N · AC3 · 5.1»; a refused codec is named («плеер не умеет
воспроизводить звук WMA»). Core reads `audio_transcode` from the ctl hello (assumed until the first hello); Source
Selection ranks AC-3/E-AC-3/DTS/TrueHD releases as playable (`info`, detail `transcode`, −10…−40 points; contract v1
codes unchanged), sources show «Звук AC3». FAKE player (`ac3-only`, `--legacy-audio`), FAKE Core and the simulator's
film (Russian AC-3 5.1 + English AAC) follow.

| Run (app, Core, docs) | Result |
|---|---|
| `npm test`, Node 23.7.0 | 2884 pass, 0 fail, 10 skip |
| `sh test/node8.sh`, whole suite, Node 8.16.2 | 2861 pass, 0 fail, 33 skip |
| the new simulator film's ffmpeg line, 3 s, in `cinedrive-player-dev:latest` | streams h264, ac3 5.1 rus (default), aac 2.0 eng |

Not run: the simulator itself with the new image (not rebuilt; the running `cinedrive-simulator` was left alone), the
Docker E2E and real_chain with the release player of this branch, the audio rig. The Node 8 run shared the Docker VM
with another workflow's containers (the `cdcar*` set was up when it began). Version numbers were still 0.1.5 on that branch; the integration sets 0.1.6 (REL-52).

## 0.1.5: integration, 2026-12-07

**Desk: done. Car: not run.** 0.1.5 = the unpublished 0.1.4 + official TMDB hosts, «Другой DNS для TMDB» and rows of 50
(ADR-0031) + «Фильтр» + audio list and dubbing + calm behaviour when the link drops and a film that goes on after a Core
restart (ADR-0029) + one must-be-silent state machine for the sound (ADR-0004 point 7) + track titles and the language
choice in the player. One Core API 1.3.0. The BMW BACK prototype was taken out again (ADR-0032 stays as a proposal).

| Run with everything merged | Result |
|---|---|
| `npm test`, Node 23.7.0 | 2824 pass, 0 fail, 1 skip (no `build/native`) |
| `sh test/node8.sh`, whole suite, Node 8.16.2 | 2792 pass, 0 fail, 33 skip |
| `sh native/player/test/run_docker.sh` (dev build, Debian 12) | 63 pass, 0 fail (integration) |

| Run before the last three parts were merged | Result |
|---|---|
| `sh tests/e2e/run_docker.sh`, real player, Node 8.16.2 | 21 pass, 0 fail |
| `tests/e2e/real_chain`, phase full (real TorrServer, swarm and player) | 22 pass, 0 fail |
| simulator demo mode with `dev/tmdb_mock_preload.js` | by hand: catalogue, «Фильтр», sources, the film plays |

`tests/e2e/audio_rig` on the sound branch alone, with an older release player: 35 of 36. The miss is `play/late-ticks`
(sound 62 % of the time, one gap of 29.9 s); see «Silence round» below. Open. All repeats named there shared the Docker VM with the Node 8
or the native run above, the failed one with the Node 8 run; repeat them on an idle VM.
Two tests measured a minimum time with `Date.now()` and failed falsely in the Docker VM, whose wall clock steps back about
127 ms every 10 s; they now use a monotonic clock, with the same limits.
How driving in «Пауза», calls and a film that is opened again work together was tested with the real player screen, sound
bridge and car adapter on the EMULATED MediaPlayer with a FAKE film player (`player_combined.test.js`).

Not run with everything merged: the Docker E2E and real_chain with the real player (real_chain's scripts changed in the
merge), the audio rig, a release build of the 0.1.5 player, release.yml. Not run at all here: real parsers' titles.
Quad9 from the Mac and from Node 8.16.2 worked over DoH and plain DNS; in one Docker run the first lookups took
3.2 s and 2.1 s.
Must be checked on the car: the ten checks at the top of docs/CAR_TEST_PLAN.md; also 9.9.9.9 through mgu-uplink (443, 53), and `http2` in the unit's Node.

### Release review, 2026-12-07

**Desk: done. Car: not run.** Three reviews of the merged code (simulator walk, driving and calls, upgrade and titles). Every
major finding is fixed with tests (CHANGELOG 0.1.5; `review_015.test.js`, `player_combined.test.js`, `media_audio.test.js`,
`dubbing.test.js`, `core_playback.test.js`). `native/` did not change in this round.

| Run with the fixes | Result |
|---|---|
| `npm test`, Node 23.7.0 | 2877 pass, 0 fail, 1 skip (no `build/native`) |
| `sh test/node8.sh`, whole suite, Node 8.16.2 | 2845 pass, 0 fail, 33 skip |

Not repeated after the fixes: the simulator walk, the audio rig, the Docker E2E, real_chain. How a call looks to us (a new
connection during it is suspended) is an assumption about the car.

Known limits, left for later:

- Owner decisions: BMW's BACK key or arrow leaves the film playing unseen (ADR-0032); «Повторить» on an open Sources screen
  searches in motion, while the player's «Найти другую озвучку» is locked.
- Calls: one that begins and ends while we have no audio connection is not noticed; a car that refuses a new connection during
  a call looks like a fault, and the sound can come back by itself (ADR-0004).
- «Смотреть» in Details starts a half-watched film from 0:00 by design; «Продолжить» beside it has the first focus.
- After Back from a section to the screen below, the focus is on the rail item that was pressed there.
- The quick setup does not try the two servers; its second page is also numbered step 2 of 6.
- «Отозвать согласие» acts on one press, also while parked.
- In «Только звук» the view without a picture names the mode twice.
- The overview in Details is cut after two lines, captions on Home after about seven characters; nothing shows the rest.
- Dubbing titles not read: a studio in an anime title without a year or season («Kita no Kaze - AniLibria.TV [WEBRip …]»),
  «РУ, СТ» as original, English in «[EN / EN, RU Sub]», «Original (Ita)» in mixed case.

## 0.1.4: the picture runs on its own clock, sound from finished files (ADR-0004 revision 2), 2026-12-06

**Desk: done. Car: not run.**

What the car showed with 0.1.3 (owner report with a recording, not measured by us): a 720p H.264 + AAC film from an
https TorrServer opened through Core's relay (12-15 MB read per session, hardware decode probe ok) and a picture
appeared. The owner heard film sound for the first seconds (about 2 s once, about 5 s another time); then sound and
picture stood still and the shown time alternated 0:02 / 0:03 about every 1.5 s; after +10 s the same at 0:11 / 0:12. The UI log had «route connected» and `playFile`, and no error.
Cause: INFERRED, not proven (ADR-0004 revision 2).

Done on the desk: see CHANGELOG 0.1.5.

Sound branch before the merge with the new player panel (laptop): `npm test` 2286 pass, 0 fail (Node 23.7.0);
`test/node8.sh` 2256 pass, 0 fail, 30 skip (8.16.2); player integration 61/61, also with ASan/UBSan; release player
61/61 on the second run (a first run failed 42 cases, all waiting for clips; cause unknown, not repeated); e2e with the
real player 20/20; `tests/e2e/audio_rig` 34 of 36, no freeze. The two misses: a car that opens files very slowly and a
car clock that runs fast, both with sound out of step with the picture.

Not run: anything on a car; release.yml.

Must be checked on the car: whether there is sound at all; the gap at each new audio file and after a seek; whether
events or only polls arrive; whether PAUSE silences the car; HE-AAC and multichannel AAC; memory with 64 MiB of
read-ahead; whether the radio is heard between two audio routes. The emulated and FAKE cars follow the notes of other
projects, not BMW's code.

### Silence round after the safety check of c398c11, 2026-12-07

**Desk: done. Car: not run.** Film sound could go on, or come back by itself, when it must be silent. Now one
"must be silent" machine (ADR-0004 points 7 and 8, ADR-0020 «Пауза»).

Last film sound after a pause on the emulated car (time updates every 250 to 2000 ms in 16 phases, calls of 0 / 60 /
300 ms): good car 0 / 25 / 125 ms; PAUSE ignored, or PAUSE and STOP ignored, 1475 / 1525 / 1625 ms. With calls of 2 s
(updates every 250 ms): 1.0 s on a good car, 2.5 s with PAUSE ignored. With `playerState` telling nothing or claiming PAUSE
while playing: up to 2.7 s, and 3.4 s if STOP is ignored too.

`npm test` 2541 pass, 0 fail, 1 skip (Node 23.7.0). Node 8.16.2 in Docker (platform, app, player client, syntax, static
guard): 1432 pass, 0 fail. The whole suite was not run on Node 8 in this round.

`tests/e2e/audio_rig` with the release player (SHA-256 d38b0f22…): 35 of 36, no freeze. Sound after a pause: 0.02 s,
0.55 s with PAUSE ignored, 1.52 s with STOP ignored too (extra run). Miss: `play/late-ticks` (a car that answers up to
1.2 s late): false stalls, then «Без звука» although the car plays. Repeated: new code 2 of 3 ok, c398c11 3 of 3 ok; in a
simulation with the same 60 seeds both give 218 false stalls and give up in 20 runs, so it is older than this round. Open.

Must be checked on the car: PAUSE and disconnect sent beside the kit's call queue; whether 200 ms after `shutdown` are
enough; what happens to the sound when the app is killed; what navigation prompts do to the state of our connection.

## 0.1.4: full-screen film (ADR-0030, ADR-0020 rev 5)

**Desk: done. Car: not run.** Film over 1920x720, parked and in armed mode 3 in motion; agreement
version 3. Needs the auto-hiding player controls (`scr.osd`): without them the old area is used. Emulator
screenshots were taken with those controls merged in a scratch copy. Node 8.16.2 in Docker (apps, ui, core, core_api,
platform, syntax, static guard): 1509 pass, 0 fail, 1 skip. After the review fixes (return from the camera, frame before
SHOW 1, undrawable frame): whole suite on Node 23.7.0 2261 pass, 0 fail, 1 skip; Node 8.16.2 (app, ui, syntax, static
guard) 1193 pass, 0 fail, 1 skip. Unverified on the car: everything in CAR_TEST_PLAN item 25, above all
the cameras, parking sensors and Check Control messages over a full-screen film.

## 0.1.4: player controls, full-screen film and far seeking together, before the merge with the sound fix

**Desk: done. Car: not run.** Whole suite: pass 2379, fail 0, skip 1 (113955 ms, node v23.7.0). App, ui, syntax and static guard tests in Docker: pass 1311, fail 0, skip 1 (246269 ms, node v8.16.2).
Not run against the native player: absolute seeks from the pending target were tested with a FAKE that keeps its old
clock while seeking. With the film's sound: `apps/cinedrive/test/player_combined.test.js` (real player screen, sound
bridge and car adapter; EMULATED MediaPlayer, FAKE film player).

## 0.1.3: https relay, reports, passenger Search and Settings (ADR-0028, ADR-0029, ADR-0020 rev 4)

**Released. Car: run by the owner; the result is under "0.1.4: the picture" above.** The rest of this section was written before.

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
Core (mode 0644 recorded; INFERRED install as root). (The question about a
user-set TMDB address is closed by ADR-0031.)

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
- The TMDB v4 token for every endpoint, tmpfs free space (not checked on Node 8). Progressive JPEG decode
  time and memory on the Atom (0.1.6, desk numbers only).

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
