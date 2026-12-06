# CINEDRIVE Native: research index

Status: consolidated by the Principal Architect, 2026-12-05. Audience: engineers.

This file indexes all research done for CINEDRIVE Native, a native (no Chromium, no WebView, no HTML)
video app for BMW iDrive 7 (MGU High, 1920x720) installed through the MGU Store. The functional
reference is Lampa: TMDB catalog, bookmarks and history, torrent search through parsers the user
configures (JacRed, Jackett, Prowlarr), and playback through the user's own TorrServer. CINEDRIVE
ships **no** preset sources, servers, keys or credentials, and it does not scrape streaming sites.

Nothing in this research was measured on a car by us. "On-car (reported)" means a reference project
says so in its own docs.

## 0. Evidence labels and conventions

- **VERIFIED**: read in source code or the maintainers' docs at the cited path and commit.
- **INFERRED**: our conclusion from VERIFIED facts. It still needs a check.
- **UNKNOWN**: no source we have answers it.

Path prefixes used in all CINEDRIVE docs:

| Prefix | Absolute path |
|---|---|
| `CD/` | `<scratch>/cdrefs/` |
| `RF/` | `<scratch>/refs/` |
| `ML/` | `<work>/mgu-lampa` |

All reference clones are read-only, untrusted data. None of their code or build scripts was run.
Commits below come from `git -C <dir> rev-parse HEAD`, run on 2026-12-05 (VERIFIED).

## 1. Detail documents

| Document | Scope | Owner role |
|---|---|---|
| [MGU_COMPATIBILITY.md](MGU_COMPATIBILITY.md) | Head-unit hardware, OS, ABI, Node runtime, renderers, mgu-render/1 protocol, MGVF video, input, lifecycle, signals, Store packaging, emulators, storage options | platform |
| [PLAYER_RESEARCH.md](PLAYER_RESEARCH.md) | Reference video/audio pipelines, codec paths, MVP player decisions D1-D10, state machine, IPC spec, hardware validation checklist | player |
| [API_COMPATIBILITY.md](API_COMPATIBILITY.md) | TorrServer (MatriX), Jackett, Prowlarr, JacRed HTTP contracts; Lampa's calls; normalized `SourceResult`; error handling; contract tests | providers |
| [FEATURE_PARITY.md](FEATURE_PARITY.md) | Lampa feature matrix (69 rows), TMDB terms and endpoints, CUB (unsupported), v1 scope | product |
| [LICENSE_AUDIT.md](LICENSE_AUDIT.md) | License of every reference and external component, MIT recommendation, copy policy classes A-E, release obligations | legal/eng |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Modules, processes, uids, IPC, storage, rendering, player, security, emulator | architect |
| [ROADMAP.md](ROADMAP.md) | Phases 0-10 with acceptance criteria and car/no-car marking | architect |
| [adr/](adr/) | ADR-0001 to ADR-0008 | architect |

## 2. Researched projects

Reuse classes follow [LICENSE_AUDIT.md](LICENSE_AUDIT.md) §5.1: **A** copy with notice, **B** MPL file
verbatim, **C** separate program only, **D** study only, **E** do not use.

### 2.1 Cloned references

| # | Project | URL | Local path | Commit | Version | License | Tech | MGU compatibility | Reuse | Limits / notes |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Lampa source | https://github.com/yumata/lampa-source | `CD/yumata_lampa-source` | `a89cca21c4f2f700045a8a4079277bcf80aaa870` | app 3.5.1 (`src/core/manifest.js`) | GPL-2.0 `LICENSE` vs `ISC` in `package.json`; treated as GPL-2.0-only (LICENSE_AUDIT §2.1) | Browser JS, jQuery/DOM, TMDB client, localStorage | Not runnable natively (DOM/HTML) | **D** (behaviour only) | Hard-coded TMDB key (`src/core/tmdb/tmdb.js` lines 52-55) must never be reused; TMDB proxies/mirrors and CUB backend not carried over (FEATURE_PARITY §2-3) |
| 2 | idrive7-apps (MGU App Kit) | https://github.com/cauliflowermossgrape/idrive7-apps | `CD/cauliflowermossgrape_idrive7-apps` | `15736131e39186c15e5e7641c525fbed6d63db68` | no tag; renderer tool 2.1.19 (`kit/renderd/prebuilt/component.json`) | MIT, except `kit/renderd/` GPL-3.0-or-later, `kit/emu` wasm/gfx GPL-3.0, `apps/doom` GPL-2.0 | Node 8 kit runtime, C renderer (copy of mgu-render at mgu-store `1d9dfec`), WASM emulator, Python build | Car-proven kit (IA apps, RideTube) | **A** for MIT parts (`kit/runtime/*.js`, `kit/tools/*`); **C** for `kit/renderd`; **D** for `PROTOCOL.md` | `kit/runtime/renderd.js` has no `VIDEO`/`X_PIXMAP` support (grep, VERIFIED); emulator draws nothing for op 19 (`docs/emulator.md` "Limits") |
| 3 | idrive7-apps, older clone | same | `RF/cauliflowermossgrape_idrive7-apps` | `4cc115c941c9ae4a844d71162155b63729c057b9` | none | MIT | same | same | superseded by #2 | ML vendors kit at `9b5e9cf8a49399939d51d3458fb29b6a3cec8346` (`ML/.kit/KIT_COMMIT`) |
| 4 | RideTube | https://github.com/JustAnotherPU/ridetube | `CD/JustAnotherPU_ridetube` | `cad4a9b48996f5770949e2a9d8802cb42cea880a` | v0.7.1 | GPL-3.0-or-later | Node 8 kit app, root daemon on jap-node22, C++ `ytdec` (Intel MSDK over VA-API) writing MGVF, MediaPlayer audio | On-car (reported) on G05/X5 firmware `P18_23w44.2-1-3` (`README.md` "Tested on"); 720p30 HW decode about 17 % of a core (`native/ytdec/README.md`) | **D** | Only H.264/VP9 HW; no HEVC/AV1/HDR (`README.md` "Known limits"); daemon runs as root; uses yt-dlp (class E) |
| 5 | mgu-media-client | https://github.com/leschi/mgu-media-client | `CD/leschi_mgu-media-client` | `78b3a951da22ba338959b92ccbc83ede7cc6289c` | 0.6.7 | MIT, with MPL-2.0 (`cluster_render_client.js`), Apache-2.0 (`h264.wasm`, tinyh264), GPL-3.0 (`tools/airplay`) parts | Node 8 app, WASM h264bsd (Baseline only), growing ADTS file to MediaPlayer, `shmvideo.js` MGVF writer | MediaPlayer route works on car (PLAYER_RESEARCH §2.2); AirPlay "Not tried on a car yet" | **A** for original MIT files (with notice); **B** MPL file; **D** `tools/airplay` | `apps/media/parkgate.js` has a `return true` TEST OVERRIDE in `isParked()`: never copy (MGU_COMPATIBILITY §7) |
| 6 | TorrServer | https://github.com/YouROK/TorrServer | `CD/YouROK_TorrServer` | `cfefc6c99699471d96d781fe3a3e30f300fc56a5` (shallow) | MatriX.152 (`server/version/version.go` line 9) | GPL-3.0 | Go torrent streaming server, JSON action API, `/stream` with HTTP ranges | HTTP peer, runs on user's machine | **D** (API study); HTTP peer only | 1.1.x API unknown; `/gst` only in `-gst` builds; WAF behaviour unknown (API_COMPATIBILITY §9) |
| 7 | Jackett | https://github.com/Jackett/Jackett | `CD/Jackett_Jackett` | `ee02864ee230de17b97f46a578c55507b62ec8af` | 0.0.0 (set at build, `src/Directory.Build.props`) | GPL-2.0 text in `LICENSE` | C#/.NET, JSON manual search + Torznab | HTTP peer | **D**; HTTP peer only | Key only as query `apikey`/`passkey`; proxy `Link` URLs embed the key (secret) |
| 8 | Prowlarr | https://github.com/Prowlarr/Prowlarr | `CD/Prowlarr_Prowlarr` | `a5cc0a70c5560b4ff1b5c4857dcab765fb8b27c2` | 3.1.0 (`azure-pipelines.yml` line 12) | GPL-3.0 | C#/.NET, `/api/v1/search` | HTTP peer | **D**; HTTP peer only | Internal errors return `200 []`; download/magnet URLs are proxies with the key |
| 9 | JacRed (fdb fork) | https://github.com/jacred-fdb/jacred | `CD/jacred-fdb_jacred` | `2a79eab9a48428722f72e76fde490041ffc38737` | 3.21.0-oss | AGPL-3.0 | C#/.NET, Jackett-compatible `/api/v2.0/indexers/{status}/results`, `/api/v1.0/conf` probe | HTTP peer | **D**; HTTP peer only | Docs list fields the code does not return (API_COMPATIBILITY key facts) |
| 10 | IterioDev car-apps | https://github.com/IterioDev/car-apps | `RF/IterioDev_car-apps` | `50e21382200d1732a38916168b9c864cf599fb33` | 1.1.100 | PolyForm Strict 1.0.0 | static LGPL FFmpeg tools (`mgu-drplay`), MSDK `mgu-camcluster` | Car-tested in their own uses (PLAYER_RESEARCH §2.3) | **E** (orientation only) | No derivatives allowed |
| 11 | hexlay idrive7-system-monitor | https://github.com/hexlay/idrive7-system-monitor | `RF/hexlay_idrive7-system-monitor` | `145ca1f72b1e3e13ea9b2fb33ab3300700378077` | 1.0.0 | GPL-3.0-or-later (kit MIT) | Kit app | Source of Node 8.9.4/8.16.2 CI matrix (`.github/workflows/tests.yml`) | **D** | |
| 12 | MGU Browser | https://github.com/pllanaio/mgu-browser | `RF/pllanaio_mgu-browser` | `fe5398a284e701a14a2cc2e13217e3c1a5467ee3` | 0.16.1 | MIT | Node 8 frontend, private Chromium engine tool, C launchers, N-API addons, audio bridge | Node 8.16.2 / N-API 4 with addons on one car (`docs/HEADUNIT_READINESS.md`) | **A** (MIT files, with notice) | Audio bridge never heard on speakers; Chromium engine not used by CINEDRIVE |
| 13 | mgu-lampa (ours) | https://github.com/usbkrapal/mgu-lampa | `ML/` | `4581dba25b7c22f5aac305ebc5d9297b590f6400` | 0.1.1 | MIT (carries MGU Browser and idrive7-apps MIT notices, `ML/THIRD_PARTY_NOTICES.md`) | Node 8 kit app + root launcher (`runtime/launch.js`), C privilege-drop launcher (`native/backend_launch.c`), `peer_uid.c` N-API, `jpeg_frame.c`, `audio_bridge.c`, release packaging, laptop emulator `dev/emu.js` | Installed from Store; Chromium path showed no HEVC picture and no AC-3/E-AC-3/DTS sound (`ML/README.md`, FEATURE_PARITY key facts) | **A** | Emulator has no video; long-press encoding unverified on car (`ML/docs/DEVELOPMENT.md`) |

### 2.2 Platform components on the car (not cloned)

| Component | Target version | Source of version | License | Evidence we have | Status |
|---|---|---|---|---|---|
| Firmware | `P18_23w24.2-1-5` | task statement | BMW proprietary | references tested on `P18_23w44.2` / `-1-3` only | UNKNOWN whether identical in relevant areas |
| MGU Render (`mgu-render`) | 0.6.21 | task statement | UNKNOWN (second-hand: mgu-store GPL-3.0-or-later, `RF/pllanaio_mgu-browser` notices) | protocol copy at mgu-store `1d9dfec` in `CD/.../kit/renderd/` | 0.6.21 behaviour INFERRED |
| MGU Deploy | 0.8.19 | task statement | UNKNOWN | `component.json` fields used by RT/IA/MC/ML (MGU_COMPATIBILITY §10.4) | exact semantics INFERRED |
| MGU Python | 1.0.3 | task statement | UNKNOWN | RT runs tool code with it (`RT/native/jap-ridetube-d/README.md`) | stdlib (`sqlite3`) UNKNOWN |
| App Privacy | 1.7.2 | task statement | UNKNOWN | no reference mentions it | **UNKNOWN** what it does |
| jap-node22 | 22.23.4 | `RT/tools/release.py` `NODE22` | UNKNOWN | Store tool, about 49 MB | not required by CINEDRIVE (ADR-0001) |
| mgu-inputgate | 1.0.0 (RT requirement) | `RT/README.md` "Requirements" | UNKNOWN | knob/press/tilt GRAB; buttons never held | optional for CINEDRIVE |
| mgu-render-id7-touch | n/a | `RT/native/mgu-render-id7-touch/component.json` | UNKNOWN | full-width touch | optional |
| System Node | 8.16.2 expected | HX/IA CI, MB on-car report | MIT (Node.js) | MGU_COMPATIBILITY §2.1 | UNKNOWN on target firmware |
| Intel Media SDK `libmfxhw64.so` (API 1.24), `libva.so.1` | on unit | `RT/native/ytdec/abi/*.symbols` | proprietary/MIT headers | VP9 plugin listed; HEVC plugin not seen | HEVC **UNKNOWN** |

### 2.3 External components and services (planned or candidate)

| Component | URL | Version | License | Planned use | Status |
|---|---|---|---|---|---|
| FFmpeg | https://ffmpeg.org | to pin (n7.1.x candidate) | LGPL-2.1-or-later build only (https://ffmpeg.org/legal.html) | demux (matroska, mov), SW H.264 fallback, audio decode (ADR-0003, ADR-0004) | version UNKNOWN until pinned |
| Intel MSDK headers | Intel upstream (also in `CD/JustAnotherPU_ridetube/native/ytdec/abi/include/mfx`) | API 1.24 | MIT | our own MSDK decode loop via `dlopen` | prefer Intel upstream copy |
| libjpeg N-API addon (`ML/native/jpeg_frame.c`, ours, MIT) + private libjpeg | `ML/` | with ML | MIT (addon); libjpeg-turbo licence to record in notices | **primary** poster JPEG decode in Core (input capped at 2 MiB by the addon) | N-API 3 addon; Node 8 N-API addons load on a car (MB report) |
| jpeg-js | github.com/jpeg-js/jpeg-js (per `CD/JustAnotherPU_ridetube/THIRD_PARTY_LICENSES` line 58) | 0.4.4 in RT | BSD-3-Clause | fallback decoder only | RT runs it on jap-node22, **not** Node 8 (`CD/JustAnotherPU_ridetube/tools/check_node8.sh` line 3): Node 8 compatibility UNKNOWN |
| Inter font | https://github.com/rsms/inter | to pin | OFL 1.1 | UI atlases (Latin + Cyrillic) | candidate |
| Tabler Icons or Lucide | https://github.com/tabler/tabler-icons / https://github.com/lucide-icons/lucide | to pin | MIT / ISC+MIT | icons baked to atlas | pick one |
| SQLite | https://www.sqlite.org | n/a | public domain | **not used in v1** (ADR-0005) | rejected for now |
| TMDB API | https://developer.themoviedb.org | v3 | TMDB API Terms (non-commercial, attribution, cache ≤ 6 months) | catalog with the user's own key (ADR-0008) | Russia/Belarus access INFERRED blocked |

## 3. Cross-document conflicts resolved by the architect

| Conflict | Documents | Resolution |
|---|---|---|
| PLAYER_RESEARCH D5 re-encodes AC-3/E-AC-3/DTS to AAC with FFmpeg's AAC **encoder**; LICENSE_AUDIT §3.1 says "Do not ship an HEVC or AAC encoder" | PLAYER_RESEARCH §5.1, LICENSE_AUDIT §3.1 | ADR-0004: the MVP ships **AAC passthrough only**. The transcode path is built behind a compile-time flag that is **off** in release builds until a legal review decides. Non-AAC audio is reported as `unsupported_audio_codec` unless the PCM route (experimental) is enabled and validated. |
| PLAYER_RESEARCH §7 `open` carries the stream `url` from the UI app; API_COMPATIBILITY decision 3 sends Basic auth on media requests | PLAYER_RESEARCH §7, API_COMPATIBILITY §8 | ARCHITECTURE §5: the Core opens a playback session with the player over a private control socket (URL and credentials), and the UI only passes an opaque `session` token. Credentials never enter the app uid. |
| MGU_COMPATIBILITY recommends one tool uid; PLAYER_RESEARCH D9 a dedicated player uid | MGU_COMPATIBILITY §13, PLAYER_RESEARCH D9 | Two non-root uids: `cinedrive` (Core, holds secrets) and `cinedrive-player` (parses untrusted media, holds no secrets). ARCHITECTURE §3. |
| kit `runtime/renderd.js` lists the community socket first in `SOCKETS` while its comment says the Store's renderer comes first (`CD/.../kit/runtime/renderd.js` line 27) | MGU_COMPATIBILITY §3 | CINEDRIVE sets the socket order explicitly (`/run/mgu-render/render.sock` first) and verifies on the car (ARCHITECTURE §6). |

## 4. Consolidated UNKNOWN list

Each item names where it was raised and how it gets resolved. "Car" means a read-only check or a test
on the target vehicle (ROADMAP Phase 0 or the named phase).

### 4.1 Platform

| ID | Unknown | Raised in | Resolution |
|---|---|---|---|
| U-P1 | Whether firmware `P18_23w24.2-1-5` matches the references (tested on 23w44.2) in renderer, signals, MediaPlayer and uplink behaviour | MGU_COMPATIBILITY §0; PLAYER_RESEARCH §1 | Car, Phase 0 |
| U-P2 | System Node version on this firmware (8.16.2 expected) and its OpenSSL / TLS versions | MGU_COMPATIBILITY §2.1 | Car, Phase 0 (`node --version`, `node -p process.versions.openssl`) |
| U-P3 | What App Privacy 1.7.2 does; whether it restricts network, signals or files for third-party apps | MGU_COMPATIBILITY §0 | Car + Store docs, Phase 0 |
| U-P4 | Differences between mgu-render 0.6.21 and the `1d9dfec` copy (video section, limits, X_READY caps) | MGU_COMPATIBILITY §3; PLAYER_RESEARCH §10.12 | Car (read X_READY version/caps, config), Phase 0/2 |
| U-P5 | mgu-deploy 0.8.19 exact `component.json` semantics, rollback, uninstall data deletion, version-dir layout | MGU_COMPATIBILITY §10.4-10.5 | Phase 9 install tests on car |
| U-P6 | Whether `sqlite` exists on the unit; whether mgu-python 1.0.3 has `sqlite3`; whether `node:sqlite` on jap-node22 22.23.4 needs a flag | MGU_COMPATIBILITY §12 | Car, Phase 0 (informational only; ADR-0005 does not depend on it) |
| U-P7 | How strictly MainApp enforces `maxDiskUsage`, `cpuLimit`, `memoryKB`; whether a hidden app keeps receiving signals and ticks | MGU_COMPATIBILITY §6 | Car, Phase 7 |
| U-P8 | Whether a LAN-only TorrServer needs mgu-uplink uid registration like internet access; whether the app uid can get egress | MGU_COMPATIBILITY §10.4; PLAYER_RESEARCH §10.9 | Car, Phase 0/6 |
| U-P9 | Embed placement and video in embed mode | MGU_COMPATIBILITY §4.6 | Out of v1 scope (layer only) |
| U-P10 | Controller long-press encoding; touch PDU details on the target | MGU_COMPATIBILITY §5.3 | Car, Phase 5 |
| U-P11 | Gear/selector signal behaviour on a real car | MGU_COMPATIBILITY §7 | Car, Phase 7 |
| U-P12 | Text input method (system IME vs own on-screen keyboard vs touchpad handwriting) | FEATURE_PARITY §7.2 | Design decision: own on-screen keyboard (ARCHITECTURE §6.6); IME availability stays UNKNOWN |
| U-P13 | Glyph coverage beyond Latin/Cyrillic (CJK etc.) and atlas memory on 0.6.21 | MGU_COMPATIBILITY §4.3; FEATURE_PARITY §7.3 | Phase 5 fallback rule; car check of atlas limits |
| U-P14 | Whether the unit is a GPL-3/LGPL-3 "User Product" | LICENSE_AUDIT §7.6 | Avoided by LGPL-2.1 FFmpeg (ADR-0006) |

### 4.2 Player, codecs, audio

| ID | Unknown | Raised in | Resolution |
|---|---|---|---|
| U-V1 | **Hardware HEVC/H.265** (MSDK plugin or VA-API profile), Main10, AV1, HDR | MGU_COMPATIBILITY §9; PLAYER_RESEARCH §10.2 | Car, Phase 0 (`/etc/mediasdk/plugins.cfg`, `/usr/lib/mediasdk/`), libva probe in Phase 2 |
| U-V2 | Whether FFmpeg VA-API hwaccel builds against the unit's libva 1.x | PLAYER_RESEARCH §10.3 | Phase 2 build experiment |
| U-V3 | CPU cost of SW H.264 High 720p and SW HEVC on Apollo Lake | PLAYER_RESEARCH §10.7 | Car, Phase 2 |
| U-V4 | Renderer acceptance of an MGVF file owned by the app uid, mode 0660, written by a group member | PLAYER_RESEARCH §10.8 | Car, Phase 2 |
| U-A1 | MediaPlayer `OapGenericMedia` and AudioManager source/sink names usable from a non-root OAP app on 23w24 | PLAYER_RESEARCH §10.1 | Car, Phase 6 |
| U-A2 | `currentItemTime` cadence/jitter and MediaPlayer-to-speaker latency | PLAYER_RESEARCH §10.4 | Car, Phase 6 |
| U-A3 | Codecs MediaPlayer `playFile` accepts (multichannel AAC, AC-3, E-AC-3, DTS) | MGU_COMPATIBILITY §8; PLAYER_RESEARCH §10.5 | Car, Phase 6 |
| U-A4 | Whether a SmartX PCM route is audible from a third-party process; the lock gid | PLAYER_RESEARCH §10.6 | Car, Phase 6 (experimental) |
| U-A5 | Patent/licensing status of AC-3/E-AC-3/DTS decoders and an AAC encoder in a free app | LICENSE_AUDIT §3.1; PLAYER_RESEARCH §10.11 | Legal review before enabling transcode (ADR-0004) |
| U-A6 | Whether the MSDK codec licence covers third-party apps | LICENSE_AUDIT §7.5 | Legal review |
| U-N1 | TorrServer seek and piece latency on real swarms (MP4 moov at end, MKV without Cues) | PLAYER_RESEARCH §10.10 | Phase 6 measurements against the user's own server |

### 4.3 Providers and catalog

| ID | Unknown | Raised in | Resolution |
|---|---|---|---|
| U-R1 | TorrServer 1.1.x API | API_COMPATIBILITY U1 | Unsupported by decision (probe rejects) |
| U-R2 | Which MatriX release added `/play`, `/viewed`, `torrs://`, `/torznab/search` | API_COMPATIBILITY U2 | Feature probing at runtime |
| U-R3 | `/echo` string formats across builds and forks | API_COMPATIBILITY U3 | Store as opaque string |
| U-R4 | Jackett `Indexers[].Status` serialization, `Category[]` bad input, server-side deadline | API_COMPATIBILITY U4-U5 | Tolerant parsing; user smoke test |
| U-R5 | Prowlarr `IndexerCategory` shape, auth failure status, `limit`/`offset` scope | API_COMPATIBILITY U6 | Tolerant parsing; user smoke test |
| U-R6 | JacRed JSON casing, `videotype` values, `ffStream.tags`, id queries | API_COMPATIBILITY U7 | Case-insensitive field lookup; user smoke test |
| U-R7 | TorrServer WAF behaviour for clients without `Origin`/`Referer` | API_COMPATIBILITY U8 | User smoke test |
| U-R8 | Whether the native HTTP stack can attach `Authorization` to media requests | API_COMPATIBILITY U9 | Resolved by design: our own C HTTP client in the player (ARCHITECTURE §7) |
| U-T1 | Scope/date of TMDB's Russia/Belarus suspension; reachability from the car's network | FEATURE_PARITY §2, §7.4 | User's network; optional user-entered base URLs |
| U-T2 | Whether a TMDB v4 read token works as Bearer for every v3 endpoint used | FEATURE_PARITY §7.5 | Phase 4 check against TMDB docs and the user's key |
| U-T3 | Which Jackett query extras (`title`, `title_original`, `year`, `is_serial`, `genres`) stock Jackett ignores | FEATURE_PARITY §7.6 | Phase 4 source reading + smoke test |

### 4.4 Product, legal, safety

| ID | Unknown | Raised in | Resolution |
|---|---|---|---|
| U-L1 | Lampa GPL-2.0 vs ISC; Jackett/TorrServer "or later" | LICENSE_AUDIT §7.1-7.3 | Irrelevant while study-only holds |
| U-L2 | Exact licences of MGU Store components | LICENSE_AUDIT §7.4 | We do not bundle them |
| U-L3 | Pinned versions of FFmpeg, fonts, icon set | LICENSE_AUDIT §7.7 | Pin in Phase 1/2 |
| U-L4 | Static vs shared FFmpeg under MGU Deploy | LICENSE_AUDIT §7.8 | ADR-0006: static allowed only with full source + build scripts published |
| U-S1 | Legal/UX rules for video while moving in each market | FEATURE_PARITY §7.8 | Fail-closed park gate; no "video while driving" option in v1 |
