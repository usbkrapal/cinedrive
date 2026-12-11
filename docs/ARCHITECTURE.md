# CINEDRIVE Native: architecture

Status: proposed, 2026-12-05. Audience: engineers. Decisions are recorded in [adr/](adr/).
Facts are cited to the research docs ([RESEARCH.md](RESEARCH.md) has the index and the path prefixes
`CD/`, `RF/`, `ML/`). Labels: **VERIFIED**, **INFERRED**, **UNKNOWN**, as in the research docs.
Anything not labelled is a design decision, not a fact.

## 1. Constraints that shape the design

| # | Constraint | Evidence |
|---|---|---|
| C1 | The OAP app runs on MainApp's Node 8 (8.16.2 expected). No `?.`, `??`, ESM, object spread, `Promise.finally` | VERIFIED, MGU_COMPATIBILITY §2.1 |
| C2 | Each app runs as its own uid (12203 and up). An unexpected exit wipes the app's data folder; a second one uninstalls the app (CorruptAppsHandler) | VERIFIED (maintainer statement), MGU_COMPATIBILITY §6 |
| C3 | Drawing goes through mgu-render's socket: draw ops, glyph atlases (no text engine), pictures ≤ 1024 px, 32 MiB of pictures per app, an app silent for 3 s is hidden | VERIFIED in the `1d9dfec` copy; INFERRED for 0.6.21, MGU_COMPATIBILITY §4 |
| C4 | Video: a separate program writes I420 frames into `/dev/shm/mgu-video-<name>` (MGVF); the file must be owned by the app uid, root or `nobody`; the app draws op 19 | VERIFIED, `CD/cauliflowermossgrape_idrive7-apps/kit/renderd/PROTOCOL.md` "Video" |
| C5 | The head unit has no internet route of its own; mgu-uplink lets out only uids registered by tools via `component.json` `internet`/`uids`, never root, and it provides no DNS resolver: names are resolved through the lease `dns` servers (ADR-0027) | VERIFIED (uplink) / INFERRED (resolver), MGU_COMPATIBILITY §10.4 |
| C6 | glibc 2.27, x86-64, loader `/lib/ld-linux-x86-64.so.2`; native code targets glibc ≤ 2.27 or is fully static | VERIFIED, MGU_COMPATIBILITY §1 |
| C7 | Hardware H.264/VP9 decode via the unit's Intel MSDK is car-proven; HEVC is UNKNOWN | MGU_COMPATIBILITY §9, PLAYER_RESEARCH §1 |
| C8 | The only car-proven audio path for our app is BMW MediaPlayer `playFile` on a local file. Direct PCM into SmartX (`smartx:MediaSink_…`, `plug:smartx:CarLifeMedia_…`) is REPORTED audible by two references and UNKNOWN for us; 0.1.7 uses only PCM for the film's sound (ADR-0004 revision 5) and MediaPlayer only for the silent cluster card | PLAYER_RESEARCH §2.1-2.4, MGU_COMPATIBILITY §8 |
| C9 | No preset sources, keys or credentials; no Lampa code; MIT licence | FEATURE_PARITY §1, API_COMPATIBILITY §8, LICENSE_AUDIT §4 |
| C10 | Video only while parked, fail closed | MGU_COMPATIBILITY §7; PLAYER_RESEARCH D8 |

## 2. Modules

| Module | Responsibility | Runtime | Process | Language |
|---|---|---|---|---|
| **UI** | screens, focus engine, input (touch, rotary, tilt, press), layout, retained scene, renderer client, poster upload, i18n, OSD, on-screen keyboard | MainApp Node 8 | `cinedrive` OAP app | JS (Node 8 syntax) |
| **Platform Adapter** | one interface with two implementations (`mgu`, `emu`): renderer socket path, vehicle signals (speed, gear), car audio (AudioManager connect of our PCM route `createPcmRoute`, MediaPlayer for the cluster card; the 0.1.6 cut route `createMediaAudio` kept, unused), lifecycle (visible/focus/shutdown), filesystem roots, uid discovery | Node 8 | inside UI and Service | JS |
| **Core** | settings and secrets, storage (library, history, timecodes), TMDB client and cache, image fetch + JPEG decode + resize, TorrServer control client, playback session broker, request scheduling, rate limiting | system `/usr/bin/node` (Node 8) | `cinedrive-core` | JS (Node 8 syntax) + `jpeg_frame.node`, `peer_uid.node` (N-API 3, from ML, MIT) |
| **Providers** | `ParserProvider` interface with `JackettJsonAdapter` (Jackett + JacRed), `ProwlarrAdapter`, optional `TorrServerSearchAdapter`; normalization to `SourceResult`; title heuristics; merge/sort | Node 8 | library inside Core | JS |
| **Player** | HTTP Range client, RAM ring, demux, HW/SW video decode, A/V pacing, MGVF writer, film sound as PCM into SmartX (0.1.7; ADTS cuts kept, unused), the silent cluster card, state machine | native | `cinedrive-playerd` | C11, static LGPL FFmpeg subset, `dlopen` of unit `libmfxhw64.so`/`libva*.so.1`/`libasound.so.2` |
| **Service** | root supervisor: prepares dirs, sockets, tmpfs and the MGVF file; discovers the app uid; drops privileges; starts and restarts Core and Player; health/status file | system Node 8 (root part) + C launcher | `cinedrive-d.service` | JS + C (privilege-drop launcher derived from `ML/native/backend_launch.c`, MIT) |

Rules:

- The UI never opens a network connection and never stores durable data. Everything that must survive
  lives in Core's state dir (C2).
- Core never draws. Only the app's own renderer connection is shown, because the renderer's
  foreground gate checks the connection's peer uid (VERIFIED, `PROTOCOL.md` "In front";
  MGU_COMPATIBILITY §4.6).
- The Player holds no persistent secrets and writes nothing outside its tmpfs and the MGVF file.
- Providers have no I/O of their own: Core passes them a scoped HTTP function (base URL, auth,
  timeout, size cap). This keeps them testable against fixtures (API_COMPATIBILITY §7).

### 2.1 What runs in Node 8 vs native C

| Work | Where | Why |
|---|---|---|
| Screens, layout, scene graph, focus, display-list recording | Node 8 (UI) | Mandatory for OAP apps (C1); kit runtime is Node 8 and MIT |
| Renderer protocol (HELLO, FRAME, ATLAS, IMAGE, VIDEO, CLAIM, TOUCH) | Node 8 (UI) | Must be the app's connection (foreground gate) |
| SOME/IP: signals, AudioManager, MediaPlayer | Node 8 (UI) via the oap-sdk | ACL is generated from the app's `app.json` (VERIFIED, MGU_COMPATIBILITY §7); media-client does AudioManager connect from the app without root (PLAYER_RESEARCH §2.2) |
| Park gate | Node 8 (UI), enforced again in the Player | Signals live in the app |
| HTTP/JSON to TMDB, parsers, TorrServer control API | Node 8 (Core) | Small JSON payloads; TLS via Node's `https` (OpenSSL version UNKNOWN, U-P2) |
| JPEG decode and resize | Core: C in an N-API addon (`ML/native/jpeg_frame.c`) | No image library on the car for apps (VERIFIED, MGU_COMPATIBILITY §4.4); keeps CPU off the UI process |
| Storage (JSON-lines) | Node 8 (Core) | ADR-0005 |
| Media byte stream, demux, decode, scaling, MGVF, sound decode and PCM writing (ALSA by `dlopen`), the card file | C (Player) | CPU and memory bound, real time; MSDK and alsa-lib are C APIs |
| Privilege drop, `setgroups`, `prctl` | C (launcher) | Node 8 cannot `setgroups` safely before exec; ML pattern |

## 3. Processes, uids and files on the head unit

```
 MainApp (uid 12201)
   └─ cinedrive  [OAP app, Node 8, uid A (12203+), gid A]
        │  /run/mgu-render/render.sock  (renderer, group tm_oap_app)
        │  SOME/IP via oap-sdk: Vehicle2, VehicleInformation, DataPowerTrain2, FrontCCU,
        │                        AudioManager CommandControl, MediaPlayer OapGenericMedia
        ├──▶ /run/cinedrive/core.sock    (JSON lines)  ──▶ cinedrive-core
        └──▶ /run/cinedrive/player.sock  (JSON lines)  ──▶ cinedrive-playerd

 systemd: cinedrive-d.service  (root supervisor, /usr/bin/node .../service/launch.js)
   ├─ cinedrive-core    [uid C "cinedrive", internet uid]           state: /var/opt/cinedrive-d/state (0700)
   │       └──▶ /run/cinedrive/player-ctl.sock (C only) ──▶ cinedrive-playerd
   └─ cinedrive-playerd [uid P "cinedrive-player", internet uid, groups P, video, mgu_alsa (primary when present)]
           writes /dev/shm/mgu-video-cinedrive (owner A, group P, 0660)  ──▶ mgu-render reads (op 19)
           writes PCM S16/48 kHz through libasound (dlopen) ──▶ SmartX smartx:MediaSink_… or plug:smartx:CarLifeMedia_…
                  (lock files /run/smartx/smartx_<device>_p.lock; UI connects the AudioManager route)
           writes /run/cinedrive-media/<session>/card-<n>.aac (tmpfs 64m) ──▶ BMW MediaPlayer reads (silent card:
                  title and poster on the cluster; the 0.1.6 a-<n>.aac cuts are kept in the code, unused)
```

| Item | Owner:group, mode | Created by | Notes |
|---|---|---|---|
| `/var/opt/cinedrive-d/current/`, `versions/` | root, read-only to C/P | mgu-deploy | layout INFERRED (MGU_COMPATIBILITY §10.4) |
| `/var/opt/cinedrive-d/state/` | C:C 0700 | supervisor | config + secrets + library logs (ADR-0005) |
| `/var/opt/cinedrive-d/cache/` | C:C 0700 | supervisor | TMDB JSON and JPEG cache, TTL ≤ 7 days, size cap 64 MiB |
| `/run/cinedrive/` | root:A 0750 | supervisor | sockets and decoded images |
| `/run/cinedrive/core.sock` | C:A 0660 + `SO_PEERCRED` uid == A | Core | same pattern as ML (`ML/runtime/check.js` line 20: owner service uid, group app uid, 0660; `ML/native/peer_uid.c`) |
| `/run/cinedrive/player.sock` | P:A 0660 + `SO_PEERCRED` uid == A | Player | PLAYER_RESEARCH D10 proposed `<app uid>:root 0600`; we keep the socket owned by its server and gate by peer uid |
| `/run/cinedrive/player-ctl.sock` | P:C 0660 + `SO_PEERCRED` uid == C | Player | session open with URL + credentials (§5.3) |
| `/run/cinedrive/img/` | C:A 0750, files 0640 | Core | decoded premultiplied RGBA posters for the UI to upload (§6.4) |
| `/run/cinedrive-media/` | tmpfs `size=64m`, P:P 0711, files 0644 (group: the player's primary group, `mgu_alsa` when present) | supervisor `ExecStartPre` | 0.1.7: only the silent card (≤ 60 min, about 2.2 MB with its tag), one per session, truncated and removed at stop; the 0.1.6 cuts are unused (PLAYER_RESEARCH §5.5; RT uses 0711) |
| `/dev/shm/mgu-video-cinedrive` | A:P 0660 | supervisor (root) before Player start | renderer owner rule (C4); acceptance of 0660 + group writer is **UNKNOWN** (U-V4); fallback in §7.6 |

- App uid discovery: the supervisor reads MainApp's `uids.txt` (`<uid>=<appId>` lines), as ML does
  (`ML/runtime/setup.js` line 13 comment). App gid == app uid is INFERRED from ML's socket check
  (`ML/runtime/check.js` line 20). Until the app is installed and has a uid, the supervisor waits
  (ML `waiting_for_app` state, `ML/runtime/launch.js`).
- Uids C and P: fixed numbers chosen outside MainApp's ranges with collision checks against
  `/etc/passwd` and `/var/opt/mgu-uplink/uids.d` (ML pattern, `ML/runtime/setup.js`), registered for
  egress through `component.json` `"internet": true, "uids"` (VERIFIED field use, MGU_COMPATIBILITY
  §10.4). Whether LAN-only access also needs this is UNKNOWN (U-P8); we register both anyway.
- Units: `Restart=always`, `RequiresMountsFor=/var/opt`, after `persistency-fs.target`; mgu-deploy
  adds `LimitCORE=1` (VERIFIED, MGU_COMPATIBILITY §10.4). Player child: `NoNewPrivileges`,
  `PR_SET_DUMPABLE 0`, memory cap 320 MiB (PLAYER_RESEARCH D9). Whether the unit's systemd supports
  `MemoryMax=` or only `MemoryLimit=` is UNKNOWN; ML uses `MemoryLimit=` (`ML/units/mgu-lampa-backend.service`).
- recmgr: tool services are whitelisted only from the next boot (VERIFIED, MGU_COMPATIBILITY §6).
  The first install therefore asks for one head-unit reboot. "The lifecycle manager reboots the head
  unit when a service stops" (VERIFIED maintainer statement): the supervisor must never exit on a
  child failure; it restarts children itself with backoff.

## 4. Interprocess communication

### 4.1 Transport and framing (all three sockets)

- Unix stream sockets, UTF-8 JSON, one object per line (`\n`). Max line 64 KiB (PLAYER_RESEARCH §7).
  A longer line closes the connection.
- First message is `hello {proto, app, version}`; the server answers `hello {proto, version, caps}`.
  A major `proto` mismatch closes the connection with `error {code:"proto"}`; the UI shows "update
  required".
- Requests carry `id` (u32, client-chosen); replies echo it: `{ev:"reply", id, ok, err?, data?}`.
  Events have no `id` and carry a per-connection monotonically increasing `seq`.
- Peer check: `SO_PEERCRED` on accept; wrong uid → close without reading.
- Each side times out a request (default 10 s; search uses the parser timeout + 2 s). A server never
  blocks its loop on one client.
- Backpressure: Core and Player queue at most 256 outgoing events per client; `time`/`buffer`/`stats`
  events are coalesced (newest wins) when the queue is full.

### 4.2 Validation

- Every incoming message is checked by a hand-written schema table (no dependency; Node 8 safe):
  type of each field, string length caps (URLs ≤ 2048, titles ≤ 512, queries ≤ 256), integer ranges,
  enum sets. Unknown fields are ignored; unknown commands get `err:"unknown_cmd"`.
- The C player uses a small, bounded JSON reader (strict UTF-8, depth ≤ 8, no floats beyond what the
  spec needs). It must be fuzzed (Phase 10).
- Commands that are invalid in the current state return `err:"bad_state"` without changing state
  (PLAYER_RESEARCH §6).
- Data from providers is validated in Core before it reaches the UI: normalized to `SourceResult`
  (API_COMPATIBILITY §5), control characters stripped, strings truncated for display, numbers
  range-checked. The UI only receives normalized objects.

### 4.3 UI ↔ Core API (`core.sock`, proto 1)

**Normative contract: [CORE_API.md](CORE_API.md) and `packages/core_api/schemas.js` (API 1.0.0,
[ADR-0021](adr/0021-core-api-contract-v1.md)).** The method names there replace the examples
below: `catalog.home/row/search/details/season/person/genres/discover`, `image.get`,
`sources.find` (+ `sources.partial`/`sources.done` events), `playback.files/prepare` (TorrServer add
and the player session, replacing `torrent.*` and `play.prepare`), `library.bookmark.*`,
`library.progress.*`, `library.history.*`, `library.continue.list`, `diag.status`, `cache.clear`,
`cancel {target}`. The table below is kept for history.

Request families (names are ours; shapes are defined in code with the schema table):

| Family | Examples | Notes |
|---|---|---|
| `settings.*` | `get`, `set`, `test` (probe one configured source) | secrets are write-only from the UI's view: `get` returns `{set:true}` instead of the value |
| `catalog.*` | `home`, `list`, `details`, `season`, `person`, `search` | TMDB endpoints as listed in FEATURE_PARITY §4; results already localized and size-limited |
| `image.get` | `{path, size}` → event `image {key, file, w, h}` | §6.4 |
| `sources.search` | `{tmdbType, tmdbId, title, originalTitle, year, season?}` | runs all configured providers in parallel, streams `sources.partial` events, then `sources.done` with per-provider status |
| `torrent.*` | `add`, `files`, `drop`, `list` | TorrServer control (API_COMPATIBILITY §1); add prefers magnet/infohash |
| `play.prepare` | `{sourceId, fileId, startMs}` → `{session}` | §5.3 |
| `library.*` | `bookmark.set/del/list`, `history.list`, `timecode.get/set`, `continue.list` | ADR-0005 |
| `status` | supervisor/core health, versions, free space | for the diagnostics screen |

### 4.4 UI ↔ Player API (`player.sock`)

**Normative: [PLAYER_CLIENT.md](PLAYER_CLIENT.md)** (`packages/player_client/`, ADR-0021 §8): Core
sends `session.open {session, url, auth?, title, ttlMs}` on `player-ctl.sock`; the UI sends
`open {session, startMs, autoplay, audioTrack, audioRoute}` on `player.sock`; new error `bad_session`.

As specified in PLAYER_RESEARCH §7 (commands `hello, open, play, pause, seek, stop, selectAudio,
video, clock, audioPlayer, offset, stats, quit`; events `hello, reply, state, info, audioFile,
audioAppend, time, buffer, video, stats, ended, error`), with one change: `open` takes
`{session, startMs, autoplay, audioTrack, rect, fill, audioRoute}` and **no `url`**. The session
token is issued by Core (§5.3).

## 5. Data and control flows

### 5.0 Name resolution (ADR-0027)

mgu-uplink gives the service uids a route but no resolver. Every outbound request of Core goes
through `packages/networking/http.js` with `lookup` = `packages/networking/uplink_dns.js`: it resolves
IPv4 names through the `dns` servers of `/run/mgu-uplink/lease.json` (re-read when the lease
changes), falls back to the system resolver when there is no lease, and skips IP literals and
`localhost`. The player does the same for TorrServer host names (`native/player/src/dns.c`). Failures
keep a cause (`dns`, `tls`, `cause`) up to the UI (CORE_API.md §9.1). Not verified on a car.

### 5.1 Browse

UI `catalog.home` → Core checks the JSON cache (TTL ≤ 7 days, FEATURE_PARITY §2) → TMDB with the
user's key through a client-side limiter (about 20 req/s, ≤ 6 concurrent, backoff on 429;
FEATURE_PARITY §2) → normalized rows → UI. Posters: UI asks `image.get` only for visible cards plus
one screen ahead.

### 5.2 Find sources

UI `sources.search` → Core fans out to each enabled provider with its timeout (default 15 s, max 120 s;
API_COMPATIBILITY §6) → partial results stream back → merge key infohash first, then URL, then
title|size|tracker (API_COMPATIBILITY §5.4) → default sort seeders descending.

### 5.3 Play

1. UI `torrent.add {sourceId}` → Core POSTs `/torrents {action:"add", link:<magnet or infohash>, ...}`
   with Basic auth when configured; polls `get` every 2 s up to 45 tries (API_COMPATIBILITY §1.5, §6).
2. UI shows files (1-based ids, VERIFIED `server/torr/torrent.go:443`), user picks one.
3. UI `play.prepare {sourceId, fileId, startMs}` → Core builds
   `/stream/<basename>?link=<infohash>&index=<id>&play` (API_COMPATIBILITY §8 decision 2), sends
   `session.open {session, url, headers:{Authorization}, title}` on `player-ctl.sock`, and returns the
   random 128-bit `session` token to the UI. The token is valid for 60 s and for one `open`.
4. UI sends `open {session, ...}` on `player.sock`. The player resolves, probes, and emits `info`,
   `video` events. The UI performs AudioManager connect + `audioCut` + MediaPlayer `playFile`,
   forwards `currentItemTime` as `clock`, and draws op 19 only while the park gate is open.
5. On `time` events the UI throttles `library.timecode.set` to Core (every 10 s and on pause/stop).

### 5.4 Resume and history

Local history is the source of truth; TorrServer `/viewed` is secondary (API_COMPATIBILITY §8
decision 8). Timecodes are keyed `(tmdbType, tmdbId, season, episode)` (FEATURE_PARITY decisions).

## 6. Rendering

### 6.1 Approach

- Reuse the renderer protocol, not a new engine: mgu-render/1 native dialect, **layer** placement,
  full-screen 1920x720 layout (ADR-0002). The client is the idrive7-apps kit runtime (`kit/runtime/
  renderd.js`, `record.js`, `fonts.js`, `text-layout.js`; MIT, class A) vendored at a pinned commit.
- The kit client has no `VIDEO` message or op 19 (VERIFIED by grep of
  `CD/cauliflowermossgrape_idrive7-apps/kit/runtime/renderd.js` at `15736131`). We add them in our own
  file (`src/ui/render/video_ext.js`) from the facts in `PROTOCOL.md` "Video" (class D: facts only,
  no code copied from `kit/renderd`).
- Socket order is set explicitly through `MGU_RENDERD_SOCKET`-style configuration: Store socket
  `/run/mgu-render/render.sock` first, community socket second (RESEARCH §3).

### 6.2 Retained scene

- The UI keeps a tree of nodes: `Box` (rect/rrect/gradient/stroke), `Text` (glyph run from a baked
  atlas), `Image` (picture id), `Video` (op 19 rect), `Group` (clip, alpha, transform), `Cached`
  (subtree drawn into a renderer `LAYER`).
- Each node keeps its last recorded op bytes. A change marks the node and its ancestors dirty; only
  dirty nodes are re-recorded, and the FRAME payload is the concatenation of cached buffers in paint
  order.
- Layout is a separate pass, run only for subtrees whose size inputs changed (text, data, viewport).
- Paint order is draw order. The player OSD is drawn after op 19 in the same frame (INFERRED from
  painter's-order semantics of the op list; verify in the emulator and on the car).

### 6.3 Dirty-region redraw, honestly scoped

The renderer protocol has no partial FRAME update: a FRAME is the app's full op list (INFERRED from
`PROTOCOL.md` op table). What we can save, and do:

1. **Do not send frames when nothing changed.** The renderer redraws video frames by itself ("so the
   app sends frames for its own changes", VERIFIED, `PROTOCOL.md` "Video"). The UI sends a FRAME only
   when the scene is dirty, plus a keep-alive every 1 s (the last buffer again) to satisfy the 3 s
   liveness rule.
2. **Re-record only dirty subtrees** (§6.2), so a focus move costs two small buffers, not a full rebuild.
3. **Cache static parts in `LAYER`s** (type 6, drawn once into a texture; op 19 does nothing inside a
   LAYER, VERIFIED): backgrounds, screen chrome, keyboard keys.
4. **Pixmap region updates** (`X_PIXMAP`/`X_PIXELS`, ≤ 64 rects, VERIFIED MGU_COMPATIBILITY §4.4) are
   available for pixel content that changes in parts; not needed in v1.
5. Animations (focus ring, row scroll) run at most at 30 fps with the renderer's `FPS` cap during the
   animation only, then return to idle.

### 6.4 Images

- Core fetches TMDB JPEGs at the nearest valid size (posters w300, backdrops w780/w1280;
  FEATURE_PARITY §4), decodes with Core's own pure-JS JPEG (baseline and, since 0.1.6, progressive) / PNG decoders (input ≤ 2 MiB,
  size caps before allocation; [ADR-0025](adr/0025-core-implementation-0-1-0.md), [CORE.md](CORE.md)
  §5; the libjpeg addon idea is dropped for 0.1.0), scales to the exact card size, premultiplies,
  and writes RGBA to `/run/cinedrive/img/<key>.rgba` (0640, group A; LRU). The dir is tmpfs, so the
  LRU budget on mgu is min(¾ `cache.maxMB`, 32 MiB) of RAM (UNVERIFIED ON CAR). Decode, resize and
  premultiply run in ~8 ms slices so Core's IPC loop stays responsive. The UI reads the file and
  sends `IMAGE` (≤ 1024x1024, VERIFIED). Decode cost on the car: UNVERIFIED ON CAR.
- The UI keeps a picture budget of 24 MiB (limit 32 MiB per app, VERIFIED) and at most 56 of the 64
  picture/pixmap slots, LRU-evicted with `DROP_IMAGE`. A 300x450 poster is 0.51 MiB (arithmetic).
- Broken images are counted; after repeated failures the UI shows "TMDB images unreachable" and never
  switches hosts automatically (FEATURE_PARITY row 69).

### 6.5 Text

- Baked alpha atlases from one OFL font (Inter candidate, LICENSE_AUDIT §3.3) for Latin + Cyrillic at
  3-4 sizes, using the kit's bake tools. Atlases taller than 2048 rows are split into 512-row pieces
  (VERIFIED on-car problem, MGU_COMPATIBILITY §4.3).
- Missing glyphs: map to the base letter where a decomposition exists, else a placeholder box. No RTL
  or complex shaping in v1.

### 6.6 Input

- Focus graph per screen: knob rotates within a row or list, tilt moves between rows/columns, press
  is enter, long press is "back" in our UI (ML precedent; encoding on car UNKNOWN, U-P10), HMI BACK
  closes the app's top screen (kit behaviour, MGU_COMPATIBILITY §5.3).
- Touch: CLAIM rects for the app area (≤ 16 rects); the back column x 0..84 stays with the HMI unless
  `mgu-render-id7-touch` is installed (optional).
- Without `mgu-inputgate` the HMI keeps north/west; with it (optional) the knob is grabbed while the
  app is in front.
- Text entry: our own on-screen keyboard (Latin + Cyrillic layouts, touch and knob). No system IME is
  documented in any reference (U-P12).

## 7. Player process design

Normative spec: PLAYER_RESEARCH §5-7. Summary and the deltas we decide here:

### 7.1 Threads

`ctl` (two sockets, state machine), `net` (HTTP/1.1 Range client, keep-alive, RAM ring 64 MiB),
`demux` (libavformat over a custom `AVIOContext`), `vdec` (MSDK or libavcodec), `vout` (pacing +
MGVF write), `audio` (0.1.7: decode to S16/48 kHz into a 3 s ring; the 0.1.6 ADTS remux/AAC making for cuts is kept,
unused), `cd-pcm` (0.1.7: the writer into SmartX, one per session). Queues are bounded by time and bytes
(PLAYER_RESEARCH §5.4).

### 7.2 Decode path (ADR-0003)

MSDK first (`dlopen("libmfxhw64.so")`, our own decode loop from Intel's MIT headers), libavcodec SW
H.264 fallback (`degraded` flag), HEVC only when a hardware path is proven, else
`unsupported_video_codec` at preflight.

### 7.3 Output

MGVF 3 slots, I420, BT.709 limited (BT.601 for SD), picture capped at 1280x720 (PLAYER_RESEARCH D4).
Write order: fill slot `(slot+1) % nslot`, store `slot`, then `seq+1` (VERIFIED, PROTOCOL.md).

### 7.4 Audio (ADR-0004)

**0.1.7 (ADR-0004 revision 5, PLAYER.md §4.3b):** the film's sound goes only as one continuous S16 / 48 kHz PCM
stream from the player into SmartX. The UI connects the AudioManager route (`media_sink` first, then `carlife`) and
sends `audioOut {on, route}`; the player maps the route to a compiled-in device, checks the SmartX lock and writes.
While the device consumes, the film clock follows the heard position (audio master); otherwise the free monotonic
clock runs and the picture never waits. Failure = a silent film with the reason on screen; no fallback. The UI plays
the player's silent `carCard` on MediaPlayer for the cluster's title and poster (`media_sink` only). Unverified on car.

**0.1.0-0.1.6 (kept in the code, unused by the 0.1.7 UI):** AAC tracks are remuxed to finished ADTS files in `/run/cinedrive-media`, cut on request; the UI drives MediaPlayer.
The player's own clock is the master; `clock` lines from the UI correct it within limits (ADR-0004 revision 2). Non-AAC tracks (AC-3, E-AC-3, DTS,
TrueHD, MP3, MP2, Opus, Vorbis, FLAC, PCM) are decoded, mixed to stereo and encoded as AAC-LC by the player since 0.1.6
(ADR-0004 revision 3, PLAYER.md §4.3a); other codecs: `unsupported_audio_codec`.

### 7.5 Network

Our own minimal HTTP/1.1 client in C: Range requests, Basic auth header from the session, read-idle
timeout 15 s, retries 1, 2, 4, 8 s then every 15 s for 2 min (PLAYER_RESEARCH §5.6). Plain `http://`
only in the MVP (TorrServer usually runs on the LAN); `https://` TorrServer is UNSUPPORTED until a TLS
library is chosen (candidates must be MIT/BSD/Apache and build for glibc 2.27). The UI warns that
Basic auth over plain HTTP is visible on the network.

### 7.6 MGVF ownership fallback

If the renderer rejects the A:P 0660 file (U-V4), the fallback is to run the **video writer** as
`nobody` in a separate small process (`cinedrive-vout`) that receives decoded I420 frames from the
player over a shared-memory ring and writes MGVF, owned by `nobody` (accepted owner, VERIFIED). The
player keeps its own uid for network egress. Running the whole player as `nobody` is rejected because
it would require registering `nobody` for internet egress.

### 7.7 Fail-safe rules

- The player starts every session with video **off**; it decodes and writes frames only after
  `video {on:true}`.
- If `player.sock` disconnects, the player sets video off, pauses, and keeps the session for 30 s
  for a reconnect, then stops.
- Idle MSDK session closed after 60 s with video off or paused (RideTube measured about 4 % of a core
  idle cost, VERIFIED MGU_COMPATIBILITY §9).

## 8. Storage

Decision ADR-0005: a JSON-lines append log with snapshots and migrations, in Core's state dir.

- **Why not SQLite:** Node 8 has no SQLite; no reference ships an SQLite addon for the car; whether
  `libsqlite3` exists on the unit is UNKNOWN; `node:sqlite` needs jap-node22 (third-party, about
  49 MB, flag status UNKNOWN) (MGU_COMPATIBILITY §12). Our data is small (thousands of rows).
  A self-built SQLite N-API addon is possible (N-API 3/4 addons load on a car, MB report) and stays the
  upgrade path if data grows.
- **Files** (`/var/opt/cinedrive-d/state/`, 0600):
  - `config.json`: sources (TMDB key, parser URLs/keys, TorrServer URL/credentials), preferences.
    Rewritten atomically (write `*.tmp`, `fsync`, `rename`, `fsync` dir).
  - `<collection>.snap.json` + `<collection>.log.jsonl` for `bookmarks`, `history`, `timecodes`.
    Snapshot header `{"schema":N,"collection":"bookmarks","count":k}`. Log lines
    `{"op":"put"|"del","k":"movie:603","v":{...},"t":1733400000000}`.
- **Load:** read snapshot, replay log; a torn last line (no `\n` or invalid JSON) is dropped and the
  file truncated to the last good line.
- **Compaction:** when the log exceeds 512 lines or 256 KiB, write a new snapshot atomically, then
  truncate the log. One `.bak` snapshot is kept.
- **Migrations:** `src/core/store/migrations/NNN_name.js`, pure functions `(record) → record`, run in
  order on load when `schema < CURRENT`; result written as a new snapshot before the old one is
  replaced. Downgrade: a newer schema than the code knows opens read-only and the UI says so.
- **Budgets:** bookmarks ≤ 5000, history ≤ 2000, timecodes ≤ 5000 (LRU eviction). TMDB data in records
  is limited to ids, type, title, poster path, year (TMDB cache rule, FEATURE_PARITY §2).
- **Cache:** `/var/opt/cinedrive-d/cache/` with TTL ≤ 7 days and a 64 MiB cap; "Clear TMDB cache"
  action.
- **Export/import:** a JSON file export of library + settings without secrets (post-v1 idea).

## 9. Security model

### 9.1 Least privilege

| Process | uid | Can | Cannot |
|---|---|---|---|
| UI | A (MainApp) | renderer, declared signals, AudioManager/MediaPlayer, `core.sock`, `player.sock`, read `/run/cinedrive/img` | network (no uid registration), read secrets |
| Core | C | network egress, state/cache dirs, `player-ctl.sock` | renderer, `/dev/dri`, video file |
| Player | P (+ groups `video`, `mgu_alsa`; ADR-0024) | network egress, `/dev/dri/renderD128`, MGVF file (group write), media tmpfs, SmartX PCM devices and their lock files (`--smartx-gid`; only compiled-in devices, a foreign lock is never changed) | state dir, secrets at rest |
| Supervisor | root | create dirs/sockets/tmpfs/MGVF file, read `uids.txt`, spawn | runs no network code and parses no remote data |

### 9.2 Secrets

- Stored only in Core's `config.json` (0600, uid C). Never logged; logs show host only.
  Jackett/Prowlarr proxy URLs embed keys and are treated as secrets (API_COMPATIBILITY §8).
- Sent only to the origin they belong to: Basic auth only to the configured TorrServer origin; no
  credentials forwarded across redirects to another origin.
- The Player receives credentials per session in memory over `player-ctl.sock`.

### 9.3 No remote code

- No plugins, no downloaded JS, no `eval`/`new Function`/`vm`, no `require` of computed paths. A static
  test fails the build if these appear (ML precedent: `ML/test/static_guard.test.js`).
- No preset hosts in code or config; a test scans the package for URLs other than an allow-list of
  documentation strings and TMDB's official hosts (which are used only with the user's key).

### 9.4 Untrusted input

- Provider and TMDB responses: size caps (JSON ≤ 8 MiB, JPEG ≤ 2 MiB), parse errors contained per
  provider, normalized before use.
- Media files: parsed only in the Player (separate uid, memory cap, no secrets at rest). FFmpeg built
  with the smallest allow-list (ADR-0006). Fuzz the JSON reader and the MGVF/ADTS writers' inputs.
- User-entered URLs: `http`/`https` only, no userinfo in URL (credentials go in their own fields),
  length ≤ 2048.

### 9.5 Park gate (fail closed)

- Inputs: speed `Vehicle2.statusCarSpeed2.speedVehicleCentreOfGravity × 0.015625` km/h, 65535 =
  invalid, re-read every 2 s; selector `statusGearboxDrive.statusActualStageDrive` (P = 1) or
  `DataPowerTrain2.statusGearSelectionDrive` (P = 3) (VERIFIED code, MGU_COMPATIBILITY §7).
- Rule: video allowed only when speed is valid, younger than 5 s and < 1 km/h, **and** (selector is P,
  or no selector signal exists on this car). Anything else is "driving". Signals are `_optional` in
  `app.json` so install never fails; a missing speed signal means video is never shown.
- Enforcement in two places: the UI stops drawing op 19 and sends `video {on:false}`; the Player stops
  decoding/writing frames. Audio continues (PLAYER_RESEARCH D8).
- Written by us; `CD/leschi_mgu-media-client/apps/media/parkgate.js` is not copied (TEST OVERRIDE).
- No setting enables video while driving in v1.

### 9.6 Crash safety of the app

The UI process must never exit unexpectedly (C2). All handlers are wrapped; errors are reported to
Core's log and shown as an error screen; the UI holds no state worth losing. The kit's `uncaughtException`
→ `process.exit(1)` behaviour (VERIFIED, MGU_COMPATIBILITY §6) is kept as last resort only.

## 10. Same code on macOS/Linux: emulator and simulator

### 10.1 What runs where

| Component | Car | Desktop (macOS/Linux) |
|---|---|---|
| UI | MainApp Node 8 | kit emulator `kit/tools/emu.js` runs the app under host Node with `hu-stub.js` (VERIFIED, `CD/cauliflowermossgrape_idrive7-apps/docs/emulator.md`); our dev launcher modelled on `ML/dev/emu.js` |
| Renderer | mgu-render | kit emulator page: `gfx.c` in WebAssembly + WebGL 2 (GPL-3.0, run as a separate dev tool, not shipped) |
| Platform Adapter | `mgu` (oap-sdk signals, AudioManager PCM route `pcm_route_mgu.js`, MediaPlayer card) | `emu`: signals from the emulator panel; car audio simulated (`pcm_route_emu.js` over the EMULATED AudioManager/MediaPlayer: sources 901/287, sink 1024, CarLife availability, calls); the player's PCM goes into nothing audible (FAKE player counters, or the test-only FAKE libasound in the desk e2e) |
| Core | `/usr/bin/node` as uid C | host Node, state dir under `.dev/state`, same code |
| Providers' servers | user's servers | local fake HTTP server serving synthetic fixtures (API_COMPATIBILITY §7) |
| Player | glibc 2.27 build, MSDK + SW | host build, SW decode only; MGVF written to `$CINEDRIVE_SHM_DIR` (macOS has no `/dev/shm`) |
| Video display | renderer reads MGVF | **new work**: emulator reads MGVF and shows it at the op 19 rect (§10.2) |

Selection is by one environment variable (`CINEDRIVE_PLATFORM=mgu|emu`) read by the Platform Adapter
factory; no other module branches on platform.

### 10.2 Emulator video support (new)

No emulator draws op 19 today (VERIFIED, MGU_COMPATIBILITY §11). Plan:

1. Preferred: extend the MIT parts of the emulator (`kit/tools/emu.js` server side, the page script)
   to read the MGVF file named by `VIDEO`, track op 19 rects from FRAME payloads, and show frames in a
   second canvas placed under a transparent WebGL canvas. Whether the emulator canvas can be made
   transparent without touching the GPL gfx code is UNKNOWN; if not, the video canvas sits on top and
   the OSD is checked separately.
2. Alternative: patch the GPL `emu_gfx.c` to implement op 19. That patch stays GPL-3.0, lives in a
   separate dev-only directory, and is never shipped in the app (LICENSE_AUDIT class C).
3. Pixel-exact checks on Linux CI: `mgu-renderd --replay` in Docker with Mesa, which already reads
   `/dev/shm` frame files in its tests (VERIFIED, `CD/cauliflowermossgrape_idrive7-apps/kit/renderd/README.md` "Test without a car"),
   used as a separate program at a pinned commit.

### 10.3 Node 8 fidelity

CI runs all JS tests under Node 8.16.2 and 8.9.4 (HX CI matrix, MGU_COMPATIBILITY §2.1) plus a syntax
gate like `ML/test/syntax_node8.test.js`. Desktop development may use a newer Node, but nothing ships
that has not passed on 8.16.2.

## 11. Repository layout (planned)

```
apps/cinedrive/            app.json, icon.png, main.js (UI entry)
src/ui/                    screens, scene, layout, focus, render (kit client + video_ext), i18n
src/core/                  server, settings, store (+migrations), tmdb, images, torrserver, session
src/providers/             jackett_json.js, prowlarr.js, torrserver_search.js, normalize.js, titles.js
src/platform/              index.js (factory), mgu/*, emu/*
src/shared/                ipc (framing, schema), log (redaction), constants
service/                   launch.js (root supervisor), setup.js
native/launcher/           privilege-drop launcher (from ML backend_launch.c, MIT, with notice)
native/addons/             jpeg_frame.c, peer_uid.c (from ML, MIT)
native/playerd/            C11 player; third_party/ffmpeg build script (LGPL allow-list)
units/                     cinedrive-d.service
dev/                       emu launcher, fake core, fake providers, mgvf tools
test/                      unit, contract (fixtures), syntax, static guards
release/                   build, component.json, catalog.json, notices
licenses/, THIRD_PARTY_NOTICES.md, LICENSE (MIT)
```
