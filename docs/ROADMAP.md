# CINEDRIVE Native: roadmap

Status: proposed, 2026-12-05. Architecture: [ARCHITECTURE.md](ARCHITECTURE.md). Unknown ids (U-…)
refer to [RESEARCH.md](RESEARCH.md) §4.

Marking:

- **[desk]**: can be done and accepted without the car (macOS/Linux, emulator, fake servers).
- **[car]**: needs the target car (firmware `P18_23w24.2-1-5`, MGU Render 0.6.21 per task statement,
  not yet verified).
- **[car-ro]**: needs only read-only commands on the car.

## Progress

Desk progress only (laptop, Docker, emulator, local MOCK servers); **no [car] step has been done**.
Details and evidence: [STATUS.md](../STATUS.md), [TASKS.md](../TASKS.md),
[CHANGELOG.md](../CHANGELOG.md). Updated 2026-12-06 for the experimental release **0.1.0**.

Release 0.1.0 pulls desk work from Phases 1-9 forward so the whole flow can be installed through the
MGU Store and tried on a car by a human. Its desk side is green (npm test, Node 8.16.2, Docker native
tests, 19/19 E2E with the real release player); its car side is entirely open.

| Phase | Desk progress | Car |
|---|---|---|
| 0 | skeleton, CI, Node 8 gate, static guards, kit fetch done; kit still `9b5e9cf` (not `15736131`, S-2); survey script not written (S-5) | not started |
| 1 | done on the desk: UI framework, every 0.1.0 screen in the emulator against the real Core and MOCK servers (docs/screenshots/), FAKE Core for UI work, Platform Adapter `emu`; open: idle FRAME-rate measurement, keys-only/touch-only walk-through record | n/a |
| 2 | desk done for 0.1.0: UI VIDEO/op 19, release player (glibc 2.27 build, ELF audit, pinned LGPL FFmpeg 5.1.11 subset), MSDK path behind a FAKE MSDK test; open: real MSDK/libva probes | not started |
| 3 | done on the desk: IPC, store, Core contract v1, supervisor + static launcher + `peer_uid.node`, root container test (52/52) | n/a |
| 4 | done on the desk: adapters wired into Core, TMDB cache (≤ 7 days) and en fallback, Source Selection Engine; open: smoke-test script for the user's own servers (R-7) | n/a |
| 5 | mostly done on the desk (see FEATURE_PARITY §5): open: collections, filters, My torrents, "only released" | input feel not started |
| 6 | desk parts only: sessions, SW decode, ADTS files, MediaPlayer adapter written to the docs | not started (U-A1..U-A3, U-V1, U-V3) |
| 7 | desk logic done: park gate (fail closed), drive lock, three modes with consent (ADR-0020/0022), tests | not started |
| 8 | partly: bookmarks, history, continue watching, resume, cache clear; open: timetable, recommended row, resume policy "ask" | n/a |
| 9 | desk done: Store packaging, deterministic archives, dry run, release workflow (never run on GitHub) | not started (install, update, uninstall, U-P5) |
| 10 | not started | not started |

Every phase ends with: tests green under Node 8.16.2 and 8.9.4, `THIRD_PARTY_NOTICES.md` updated for
anything copied (LICENSE_AUDIT §5.2), no preset hosts/keys in the tree (static test), and the
relevant docs/ADRs updated.

---

## Phase 0: Ground truth and skeleton

| Work | Mark |
|---|---|
| Repo skeleton (layout in ARCHITECTURE §11), MIT `LICENSE`, notices, CI with Node 8.16.2/8.9.4, Node 8 syntax gate, static guards (no eval, no preset URLs) | [desk] |
| Pin kit (idrive7-apps `15736131e39186c15e5e7641c525fbed6d63db68`) with a fetch + hash check script (pattern: `ML/tools/fetch_kit.py`, `ML/tools/vendor_check.js`) | [desk] |
| Read-only car survey script that prints, never changes: `/etc/os-release`, `node --version`, `node -p process.versions.openssl`, `ls /usr/lib/mediasdk/`, `cat /etc/mediasdk/plugins.cfg`, `ls -l /dev/dri`, mgu-render version/config (`systemctl cat mgu-render`, conf under `/var/opt/mgu-render/current/`), `ls /usr/lib | grep -i sqlite`, systemd version, `MemTotal`/`MemAvailable`, installed Store components and versions, what App Privacy 1.7.2 installs | [desk] write, [car-ro] run |

Acceptance:

- CI runs and fails on a planted `eval`, a planted `http://` host constant, and Node ≥ 10 syntax.
- Survey output recorded in `docs/CAR_SURVEY.md` with the exact firmware string; U-P1, U-P2, U-P3
  (partially), U-P4, U-P6, U-V1 (plugin list) answered or explicitly still open.
- If no HEVC plugin and SW HEVC is impossible: product note that HEVC releases are refused (ADR-0003).

## Phase 1: Native UI proof of concept in the emulator — [desk]

Goal: the UI stack (Node 8 app, kit renderer client, retained scene, focus, fonts, images) works in the
kit emulator with fake data and a fake Core.

Steps:

1. `apps/cinedrive/app.json` (layer mode, `_optional` signals for speed/selector/FrontCCU,
   `maxDiskUsage` small since nothing durable lives there) and `main.js` entry.
2. Platform Adapter interface + `emu` implementation (signals from the emulator panel; lifecycle events).
3. Vendored kit runtime client (`renderd.js`, `record.js`, `fonts.js`, `text-layout.js`), explicit
   socket order, HELLO with `proto=mgu-render/1`, layer `X_MODE`, `PLACE` 1920x720.
4. Retained scene (`Box`, `Text`, `Image`, `Group`, `Cached`), per-node recorded op buffers, dirty
   propagation, layout pass, "send only when dirty + 1 s keep-alive".
5. Inter (OFL) Latin + Cyrillic atlases at 3-4 sizes via the kit bake tool; splitter for atlases taller
   than 2048 rows into 512-row pieces; missing-glyph fallback.
6. Focus engine (rotate/tilt/press/long-press/touch) and a screen stack with depth limit.
7. Screens with synthetic fixtures: Home (3 rows of cards), Details, Sources list, Search with our
   on-screen keyboard (en/ru), Settings (source fields, all empty by default), About/Credits (TMDB
   attribution text placeholder).
8. Fake Core on `core.sock` speaking the real JSON-lines protocol with schema validation; synthetic
   poster RGBA files written to the image dir (generated gradients, no TMDB content).
9. Picture budget manager (24 MiB, ≤ 56 slots, LRU + `DROP_IMAGE`).

Acceptance criteria:

- Runs in the kit emulator on macOS and on Linux from one command (`npm run emu`).
- Every screen is reachable and usable with the knob/tilt/press keys alone, and with touch alone.
- Idle on any screen: ≤ 1 FRAME per second sent (counted by the emulator's stats).
- A focus move re-records ≤ 3 nodes (unit-tested on the scene) and sends one FRAME.
- Cyrillic and Latin strings render; an atlas taller than 2048 rows is split (unit test on the baker
  output).
- Scrolling 200 cards never exceeds 24 MiB / 56 picture slots (counter asserted in a test).
- Killing the fake Core shows an error screen; the app process does not exit.
- All JS passes on Node 8.16.2.

## Phase 2: Video proof of concept — [desk] then [car]

Goal: a C player writes MGVF frames that the app shows through op 19, first in the emulator, then on
the car.

Steps (desk):

1. `native/playerd/mgvf.c`: MGVF writer from the PROTOCOL.md facts (header words, slots, write order),
   unit tests that read back header and slots; `dev/mgvf-testsrc` writing a moving test pattern with
   frame counter at 1280x720@30.
2. `src/ui/render/video_ext.js`: `VIDEO` message (type 13) + op 19, re-sent after every `PLACE`;
   player screen with OSD drawn after op 19.
3. Emulator video support (ARCHITECTURE §10.2 option 1; option 2 only if option 1 cannot show the
   frame).
4. `playerd` skeleton: both sockets, `hello`, session open from a fake Core, `open/play/pause/seek/
   stop/video`, state events; own HTTP/1.1 Range client; custom AVIO; libavformat (matroska, mov);
   libavcodec SW H.264; scaling to I420 ≤ 1280x720; wall-clock pacing (no audio yet).
5. Pinned LGPL FFmpeg allow-list build script (no `--enable-gpl`, `--enable-nonfree`,
   `--enable-version3`); configure line recorded.
6. Fake TorrServer `/stream` route serving a **synthetic** clip we generate ourselves (test pattern +
   tone) with `Range`/`206`/`Content-Range`; seek and reconnect tests.
7. Cross build for glibc 2.27 (Ubuntu 18.04 container or zig `x86_64-linux-gnu.2.27`), `readelf`
   audit of every ELF (max GLIBC symbol version, NEEDED list, interpreter).
8. MSDK probe tool (`dlopen` `libmfxhw64.so`, query H.264/HEVC decode support) and libva probe
   (`vaQueryConfigProfiles`), both read-only.

Steps (car):

9. Install a dev build (Phase 9 packaging may be a minimal subset here) and show `mgvf-testsrc` via op
   19 in layer mode; then SW-decoded H.264 from a TorrServer on the user's LAN; then run the probes.

Acceptance criteria:

- [desk] MGVF unit tests pass; ASan/UBSan clean on the host build; the emulator shows the synthetic
  clip at the op 19 rect; pause shows a still frame; seek lands within one GOP of the target; link drop
  of 10 s recovers without restart.
- [desk] Release ELF needs GLIBC ≤ 2.27 and only unit-provided libraries (or none).
- [car] Test pattern visible at 30 fps for 10 minutes, frame counter has no stalls > 100 ms (filmed).
- [car] MGVF ownership option (A:P 0660) accepted or rejected → U-V4 closed; if rejected, the
  `cinedrive-vout` fallback (ARCHITECTURE §7.6) is scheduled into Phase 6.
- [car] MSDK/libva probe output recorded → U-V1 closed; SW H.264 High 720p CPU measured → U-V3 closed.

## Phase 3: Service, Core server, storage, IPC — [desk]

- Root supervisor (`service/launch.js`), privilege-drop launcher, uid allocation with collision checks,
  `uids.txt` app-uid discovery, dir/socket/tmpfs/MGVF preparation, child restart with backoff, status
  file.
- Core server, schema tables, `SO_PEERCRED` checks (`peer_uid.node`), secrets redaction in logs.
- Store per ADR-0005: snapshot + log, torn-line recovery, compaction, migrations, budgets.

Acceptance: crash-at-every-write test (kill after each syscall boundary in a loop) never loses an
acknowledged record and never yields an unreadable store; wrong-peer connections are refused; secrets
never appear in logs (test greps captured logs for fixture secrets); supervisor never exits when a child
crashes. Linux integration test runs the supervisor as root in a container with fake uids.

## Phase 4: Providers and TMDB — [desk]

- TMDB client with the user's key (v3 key or v4 token, U-T2), limiter (about 20 req/s, ≤ 6 concurrent,
  429 backoff), cache TTL ≤ 7 days, optional user-entered HTTPS base URLs, no identifiers appended.
- `JackettJsonAdapter` (Jackett + JacRed), `ProwlarrAdapter`, `TorrServerSearchAdapter` (optional),
  normalization, title heuristics written by us, merge/sort.
- TorrServer control client: `/echo`, `/settings get` probe (MatriX only), `/torrents` add/get/drop/list,
  `/stream` URL builder, `&preload`/`&stat` polling.

Acceptance: all contract tests in API_COMPATIBILITY §7 pass against the local fake server; request-shape
assertions (§7.3) pass; ≥ 200 synthetic titles parse as expected; a smoke-test script exists for the
user's own servers (URLs typed at runtime, never stored in the repo).

## Phase 5: Catalog UI — [desk], input feel [car]

Home rows, categories/filters, details, seasons/episodes, cast/person, collections, search, sources
screen with provider status, TorrServer file picker, settings with validation ("Test" button), About/
Credits with TMDB logo and notice, en/ru strings written by us.

Acceptance: [desk] every Planned row of FEATURE_PARITY §5.1-5.2 and §5.5 reachable in the emulator
against fakes; TMDB attribution present. [car] knob/tilt/press/long-press and touch work on the target
(U-P10 closed); text entry usable while parked.

## Phase 6: Player MVP integration — [car]

- MSDK decode loop (from Intel MIT headers), SW fallback with `degraded` flag, HEVC gate.
- AAC passthrough to rotating ADTS files; UI car-audio adapter: AudioManager connect,
  MediaPlayer `playFile`/`setTime`/pause/play, `currentItemTime` → `clock`; A/V offset setting.
- Session broker in Core; buffering screen with `&preload`/`&stat`.
- PCM route behind an experimental setting (off by default).

Acceptance: PLAYER_RESEARCH §9 checklist items for video decode, MediaPlayer route and network are run
and recorded; H.264 High 1080p source plays at ≤ 1280x720 output for 30 minutes with < 1 % dropped
frames and measured A/V offset within ±80 ms after calibration; seek ≤ 5 s on a well-seeded torrent;
U-A1, U-A2, U-A3, U-N1 closed; non-AAC tracks show `unsupported_audio_codec` cleanly.

## Phase 7: Park gate, lifecycle, safety — [desk] logic, [car] validation

- Gate per ARCHITECTURE §9.5 in UI and Player; Suspended state on focus loss, audio source loss, power
  state; reconnect of UI ↔ Player after app restart.

Acceptance: [desk] gate unit tests cover stale, invalid (65535), missing signals, selector absent/
present, flapping; [car] video hidden within one 2 s speed read cycle when speed ≥ 1 km/h or the
selector leaves P, audio continues; reversing camera hides video (renderer `yield_surfaces`);
app to background/foreground, head-unit sleep/wake and player crash recover without data loss
(U-P7, U-P11 closed).

## Phase 8: Library — [desk]

Bookmarks, history, continue watching, timecodes with resume policy "ask", timetable and "recommended"
from TMDB (FEATURE_PARITY §5.4), "Clear TMDB cache".

Acceptance: library survives app reinstall and app data wipe (Core-owned), compaction under 5000
entries finishes < 500 ms on the desktop (car number recorded in Phase 10), resume returns within one
GOP of the saved position.

## Phase 9: Packaging and Store — [desk] build, [car] install

- `mgu-repo.json`/`catalog.json` (schema 2 Releases), app artifact without `node_modules/oap-sdk`, tool
  `component.json` (`files`, `units`, `enable`, `recmgr`, `internet`, `uids`, `requires`
  mgu-render ≥ tested version, mgu-deploy tested version, optional mgu-inputgate/id7-touch), icon
  ≤ 128 KiB, release notes with codec/patent position, FFmpeg source tarball + configure line.

Acceptance: [desk] build reproducible (same sha256 twice), `readelf` audit and notices check in CI;
[car] fresh install → one reboot → app works; update keeps library; uninstall removes units, sockets,
tmpfs, MGVF file and leaves no AudioManager connection (PLAYER_RESEARCH §9); rollback behaviour recorded
(U-P5).

## Phase 10: Hardening and beta — [desk] + [car]

- Fuzz the player's JSON reader and HTTP response parser; static analysis; memory soak 2 h (RSS flat,
  `MemAvailable` > 600 MB); 10 % packet loss test; security review against ARCHITECTURE §9; legal
  review decision on AC-3/E-AC-3/DTS + AAC encoder (ADR-0004) and on FFmpeg static vs shared.

Acceptance: no crash in 24 h of fuzzing per target; 2 h soak passes on the car; legal decisions
recorded as ADRs; beta release published with full notices.
