# CINEDRIVE License Audit

Status: draft, 2026-12-05. Scope: every reference repository cloned for CINEDRIVE, our earlier
MGU app (mgu-lampa), and the third-party components CINEDRIVE is likely to ship (FFmpeg, SQLite,
fonts, H.264 software decoder, icon sets).

This is an engineering audit, not legal advice. Before a public release, have the "Recommended
license" and "Obligations" sections reviewed by someone qualified.

Evidence labels used throughout:

- **VERIFIED**: read directly in the cited file or fetched URL during this audit.
- **INFERRED**: a conclusion drawn from verified facts (for example, "the folder license applies to
  this file").
- **UNKNOWN**: not established; needs a check before relying on it.

Local clone roots (read-only, treated as untrusted data; no code from them was run):

- `CD` = `<scratch>/cdrefs/`
- `RF` = `<scratch>/refs/`
- `ML` = `<work>/mgu-lampa`

Commit hashes come from `git -C <dir> rev-parse HEAD`; versions come from `git describe --tags`,
`package.json`, or the in-source version constant cited.

---

## 1. Summary table

| # | Component | URL | Commit (HEAD) | Version | License (as read) | Technologies | CINEDRIVE use |
|---|---|---|---|---|---|---|---|
| 1 | Lampa source | https://github.com/yumata/lampa-source | `a89cca21c4f2f700045a8a4079277bcf80aaa870` | app 3.5.1 (`src/core/manifest.js`); package.json 0.0.1 | GPL-2.0 (`CD/yumata_lampa-source/LICENSE`); package.json says `ISC` (conflict, see 2.1) | Browser JS (ES modules, gulp), TMDB client, IndexedDB | **Study only** (functional reference) |
| 2 | idrive7-apps (MGU App Kit), current | https://github.com/cauliflowermossgrape/idrive7-apps | `15736131e39186c15e5e7641c525fbed6d63db68` | no tag; package.json `mgu-app-kit`, no version; renderer tool 2.1.19 (`kit/renderd/prebuilt/component.json`) | MIT (root `LICENSE`) **except** `kit/renderd/` GPL-3.0-or-later (+ MIT parts), `apps/doom` GPL-2.0 | Node 8 app kit, canvas runtime, C renderer (mgu-render), Python build tools | **Copy allowed** for MIT parts with notice; `kit/renderd` = run as separate program, do not copy |
| 3 | idrive7-apps, older clone | same | `4cc115c941c9ae4a844d71162155b63729c057b9` | none | MIT (`RF/cauliflowermossgrape_idrive7-apps/LICENSE`) | same | Superseded by #2 |
| 4 | RideTube | https://github.com/JustAnotherPU/ridetube | `cad4a9b48996f5770949e2a9d8802cb42cea880a` | tag `v0.7.1` | GPL-3.0-or-later (`LICENSE` + statement in `THIRD_PARTY_LICENSES` line 4) | Node 8 app on the kit, C++ hardware decoder `native/ytdec` (Intel Media SDK over VA-API), yt-dlp | **Study only** (unless we choose GPL-3.0, see section 4) |
| 5 | mgu-media-client | https://github.com/leschi/mgu-media-client | `78b3a951da22ba338959b92ccbc83ede7cc6289c` | 0.6.7 (package.json) | MIT (root `LICENSE`), with MPL-2.0, Apache-2.0 and GPL-3.0 parts (`NOTICE.md`) | Node 8 kit app, h264bsd WASM (tinyh264), AirPlay receiver in C with static FFmpeg 7.1.1 | MIT files: **copy allowed** with notice; `tools/airplay`: study only |
| 6 | TorrServer | https://github.com/YouROK/TorrServer | `cfefc6c99699471d96d781fe3a3e30f300fc56a5` | `MatriX.152` (tag; `server/version/version.go` line 9) | GPL-3.0 (`LICENSE`) | Go torrent streaming server, HTTP API | **HTTP peer only**, user-run server; study API only |
| 7 | Jackett | https://github.com/Jackett/Jackett | `ee02864ee230de17b97f46a578c55507b62ec8af` | no tag in clone; `src/Directory.Build.props` `<Version>0.0.0</Version>` (set at build) | **GPL-2.0** text in `LICENSE`; README has no license statement (see 2.7) | C# / .NET indexer proxy, Torznab API | **HTTP peer only**; study API only |
| 8 | Prowlarr | https://github.com/Prowlarr/Prowlarr | `a5cc0a70c5560b4ff1b5c4857dcab765fb8b27c2` | `majorVersion: '3.1.0'` (`azure-pipelines.yml` line 12); package.json 0.1.0 (frontend) | GPL-3.0 (`LICENSE`, `README.md` line 80, package.json `GPL-3.0`) | C# / .NET + React frontend, Torznab/Newznab API | **HTTP peer only**; study API only |
| 9 | JacRed (fdb fork) | https://github.com/jacred-fdb/jacred | `2a79eab9a48428722f72e76fde490041ffc38737` | tag `3.21.0-oss` | AGPL-3.0 (`LICENSE`, `README.md` lines 10, 111) | C# / .NET torrent tracker aggregator, HTTP API | **HTTP peer only**; study API only |
| 10 | IterioDev car-apps | https://github.com/IterioDev/car-apps | `50e21382200d1732a38916168b9c864cf599fb33` | tag `1.1.100` | **PolyForm Strict 1.0.0** + paid-install permission (`RF/IterioDev_car-apps/LICENSE.md`); listed parts keep own licenses | MGU apps, static FFmpeg tools, Tailscale | **Do not copy, do not derive**; read for orientation only |
| 11 | hexlay idrive7-system-monitor | https://github.com/hexlay/idrive7-system-monitor | `145ca1f72b1e3e13ea9b2fb33ab3300700378077` | package.json 1.0.0 | GPL-3.0-or-later (`LICENSE`; `README.md` line 49); kit MIT (`LICENSE.MIT`) | Kit app | Study only |
| 12 | MGU Browser | https://github.com/pllanaio/mgu-browser | `fe5398a284e701a14a2cc2e13217e3c1a5467ee3` | package.json `mgu-native-browser` 0.16.1 | MIT (`LICENSE`, `LICENSE.md`), third-party parts per `THIRD_PARTY_NOTICES.md` | Node 8 frontend, Chromium engine, C launchers, release packaging | **Copy allowed** (MIT files) with notice; Chromium engine is not used by CINEDRIVE |
| 13 | mgu-lampa (ours) | https://github.com/usbkrapal/mgu-lampa (origin remote) | `4581dba25b7c22f5aac305ebc5d9297b590f6400` | 0.1.1 (package.json) | MIT, "Copyright (c) 2026 mgu-lampa contributors" (`ML/LICENSE`); contains MIT code from MGU Browser and idrive7-apps (`ML/THIRD_PARTY_NOTICES.md`) | Node 8 frontend on app kit + mgu-render; C `native/` launchers | **Copy allowed**; must carry forward the upstream MIT notices it already carries |
| 14 | FFmpeg | https://ffmpeg.org (source: https://git.ffmpeg.org/ffmpeg.git) | n/a (pinned in `native/player/release/ffmpeg.lock`) | 5.1.11, tarball SHA-256 `e64f1d22416723f672da97db6f962d04e778f1826e46992d7ae10314d09ec999` | LGPL-2.1-or-later by default; GPL if GPL parts enabled (https://ffmpeg.org/legal.html) | C demux/decode | Candidate for demux (MKV/MP4/TS) + audio decode; **LGPL build only** |
| 15 | SQLite | https://www.sqlite.org | n/a | UNKNOWN until pinned | Public domain (https://www.sqlite.org/copyright.html) | C embedded DB | Candidate for bookmarks/history |
| 16 | Inter font | https://github.com/rsms/inter | n/a | UNKNOWN until pinned | SIL OFL 1.1, "Copyright (c) 2016 The Inter Project Authors", no Reserved Font Name (raw `LICENSE.txt`) | Font | Candidate UI font |
| 17 | Manrope font | https://github.com/googlefonts/manrope (per OFL.txt) | n/a | UNKNOWN until pinned | SIL OFL 1.1, "Copyright 2018 The Manrope Project Authors", no Reserved Font Name (https://raw.githubusercontent.com/google/fonts/main/ofl/manrope/OFL.txt) | Font | Candidate UI font |
| 18 | h264bsd | https://github.com/oneam/h264bsd | n/a | UNKNOWN | Apache-2.0 (AOSP decoder) + MIT (wrappers), `LICENSE.md` | C software H.264 decoder | Fallback software decoder (only if no HW path) |
| 19 | tinyh264 | https://github.com/udevbe/tinyh264 | n/a | 0.0.7 as used by mgu-media-client (`CD/leschi_mgu-media-client/NOTICE.md`) | Apache-2.0 (`LICENSE`; also `CD/leschi_mgu-media-client/third_party/tinyh264-LICENSE.txt`) | h264bsd compiled to WASM | Not needed for a native app (use h264bsd C directly if at all) |
| 20 | Material Symbols / Material Design Icons | https://github.com/google/material-design-icons | n/a | UNKNOWN | Apache-2.0 (`LICENSE`) | SVG icons | Candidate icon set |
| 21 | Lucide | https://github.com/lucide-icons/lucide | n/a | UNKNOWN | ISC ("Copyright (c) 2026 Lucide Icons and Contributors") + MIT for Feather-derived icons ("Copyright (c) 2013-present Cole Bemis") (`LICENSE`) | SVG icons | Candidate icon set |
| 22 | Tabler Icons | https://github.com/tabler/tabler-icons | n/a | UNKNOWN | MIT, "Copyright (c) 2020-2026 Paweł Kuna" (`LICENSE`) | SVG icons | Candidate icon set |
| 23 | Kit fonts already vendored | in #2 `kit/runtime/fonts/` | (with #2) | (with #2) | Barlow OFL 1.1 (`OFL-Barlow.txt`, "Copyright 2017 The Barlow Project Authors"), Noto Sans SC OFL 1.1; Ubuntu (UFL 1.0) in mgu-lampa `assets/ui-fonts/` | Bitmap atlases (JSON) | Ship only with their license files |

All rows 1-13 and 23: **VERIFIED** from the cited local files. Rows 14-22: license **VERIFIED** from
the fetched URL; version **UNKNOWN** until we pin one.

---

## 2. Per-repository notes

### 2.1 yumata/lampa-source (Lampa)

- License file is the GPL-2.0 text (`CD/yumata_lampa-source/LICENSE`, 339 lines). **VERIFIED**.
- `package.json` declares `"license": "ISC"`. **VERIFIED**. This conflicts with the LICENSE file.
  The README (`README.md`) has no license statement. No per-file SPDX/copyright headers were found
  in `src/` except unrelated strings. Whether it is GPL-2.0-only or GPL-2.0-or-later is **UNKNOWN**
  (the "any later version" lines in the file are the GPL's own boilerplate, lines 245 and 299, not a
  project grant). Treat as **GPL-2.0-only, most restrictive reading**.
- App version 3.5.1, CSS 3.5.0 (`src/core/manifest.js` lines 4-5). **VERIFIED**.
- Contains plugins such as `plugins/online`, `plugins/online_prestige`, `plugins/tmdb_proxy`
  (directory listing). **VERIFIED** that the directories exist; contents not audited. CINEDRIVE must
  not port the online-streaming plugins at all (project rule: no scraping of streaming sites).
- **Decision: study only.** CINEDRIVE re-implements behaviour (screens, flows, TMDB usage) natively
  in a different language and architecture. No Lampa code, strings tables, CSS, images or plugin
  code is copied. Using facts (TMDB endpoints from TMDB's own docs, the parser/TorrServer HTTP
  contracts) is not copying expression. **INFERRED**.
- GPL-2.0-only is incompatible with GPL-3.0 and with Apache-2.0 in one combined work, so even a
  GPL-3.0 CINEDRIVE could not absorb Lampa code. **INFERRED** from the license texts.

### 2.2 cauliflowermossgrape/idrive7-apps (MGU App Kit)

- Root license MIT: "Copyright (c) 2026 cauliflowermossgrape" and "Copyright (c) 2026 小白151
  (GitHub: JackieZ123430), Chinese translation" (`CD/cauliflowermossgrape_idrive7-apps/LICENSE`).
  **VERIFIED**.
- Exceptions stated in `README.md` lines 1019-1036 ("Doom and renderer licences"), **VERIFIED**:
  - `kit/renderd/` is mgu-render by Robert Nisipeanu and IterioDev, **GPL-3.0-or-later**
    (`kit/renderd/LICENSE`); parts taken from the first renderer also stay MIT
    (`kit/renderd/LICENSE.mgu-renderd`); `kit/renderd/inputgate` is MIT; Wayland ivi protocol files
    have their own notices (`kit/renderd/README.md` lines 235-242).
  - The README states apps that talk to the renderer over its socket stay MIT (line 1025).
  - `kit/emu/wasm` and `kit/emu/web/gfx` contain renderer code and are GPL-3.0-or-later.
  - `apps/doom` is GPL-2.0 (doomgeneric).
- `kit/renderd/js/mgu_render_client.js` sits inside the GPL-3.0 folder and has no own license
  header in its first lines. Treat it as **GPL-3.0-or-later**. **INFERRED** from the folder rule.
  The kit's own client `kit/runtime/renderd.js` is outside that folder and therefore MIT.
  **INFERRED**.
- `kit/renderd/PROTOCOL.md` is also inside the GPL folder. Reading it to implement a compatible
  client is fine; do not paste its text into CINEDRIVE docs. **INFERRED**.
- Fonts: `kit/runtime/fonts/OFL-Barlow.txt` (Barlow, OFL 1.1), `OFL-NotoSansSC.txt`;
  `kit/localization/fonts/OFL-NotoSansKR.txt`, `OFL-NotoSansTC.txt`. **VERIFIED**.
- Icons in `kit/icons/*.svg` are the kit's own app icons (README line 748 says the shipped apps'
  icons are drawn as SVG there). License therefore MIT with the repo. **INFERRED**. They are other
  apps' icons; CINEDRIVE should draw its own.
- `NOTICE.zh-CN.md` asks redistributors to keep the upstream license, copyright and the translation
  credit, and says it adds no restriction beyond MIT. **VERIFIED**.
- The BMW `oap-sdk` is proprietary and must be extracted from the owner's own head unit, not
  distributed (`NOTICE.zh-CN.md`, last paragraph; also `RF/pllanaio_mgu-browser/THIRD_PARTY_NOTICES.md`).
  **VERIFIED**.
- Older clone `RF/cauliflowermossgrape_idrive7-apps` at `4cc115c9...`: same MIT text. **VERIFIED**.

### 2.3 JustAnotherPU/ridetube (RideTube)

- `LICENSE` is GPL-3.0; `THIRD_PARTY_LICENSES` line 4: "RideTube itself is GPL-3.0-or-later".
  **VERIFIED**.
- Third-party parts listed in `THIRD_PARTY_LICENSES` (**VERIFIED**):
  1. `kit/` idrive7-apps, MIT.
  2. `native/ytdec` decoder files (`src/decoder_msdk.*`, `src/nal_reader.*`, tests, tools, abi
     symbols, Dockerfile): Copyright (C) 2026 Robert Nisipeanu, from waze-on-cluster,
     GPL-3.0-or-later; `abi/libvsomeip3.so.3.symbols` MPL-2.0. Header of
     `native/ytdec/src/decoder_msdk.h` confirms `SPDX-License-Identifier: GPL-3.0-or-later` and the
     origin `robertnisipeanu/idrive-apps native/waze-on-cluster`.
  3. `native/ytdec/abi/include/mfx`: Intel Media SDK headers, MIT, Copyright (c) 2007-2019 Intel.
  4. `native/jap-ridetube-d/vendor/jpeg-js` 0.4.4, BSD-3-Clause.
  5. yt-dlp zipapp built at release (Unlicense; ejs: Unlicense AND MIT AND ISC).
  6. Fonts: Ubuntu (UFL 1.0), Noto Sans SC / KR (OFL 1.1).
  8. SponsorBlock data, CC BY-NC-SA 4.0 (runtime API).
- Technically the most relevant reference: hardware H.264/VP9 decode on the MGU through Intel Media
  SDK (`libmfxhw64.so`, API 1.24) over VA-API (`decoder_msdk.h` comment). **VERIFIED** (as a code
  comment; runtime behaviour not tested by us).
- RideTube is a YouTube client using yt-dlp. CINEDRIVE takes **nothing** from its YouTube/yt-dlp
  side (project rule). Only the decode/display pipeline is of interest.
- **Decision: study only** under the recommended MIT license. See section 4 for what changes if
  CINEDRIVE goes GPL-3.0.

### 2.4 leschi/mgu-media-client

- Root MIT, "Copyright (c) 2026 Leopold Pöchinger / IbexData GmbH" (`LICENSE`). **VERIFIED**.
- `NOTICE.md` (**VERIFIED**):
  - `kit/` from idrive7-apps, MIT.
  - `apps/media/cluster_render_client.js`: from robertnisipeanu/idrive-apps
    (`native/cluster-render/js`, cluster-render 0.8.6), **MPL-2.0**, used verbatim.
  - `apps/media/h264.wasm`: h264bsd compiled to WASM from tinyh264 0.0.7, **Apache-2.0**;
    `apps/media/h264dec.js` is the project's own (MIT) loader.
  - `tools/airplay` (separate program): **GPL-3.0-or-later**, statically linking UxPlay `lib/`
    (GPL-3.0 and LGPL-2.1), FFmpeg 7.1.1, OpenSSL 3.0.15, libplist 2.6.0, mDNSResponder client
    (BSD) (`tools/airplay/LICENSES.txt`).
  - Remaining `apps/media/` files and `test/` are original MIT.
- Useful precedent for FFmpeg on the MGU (`tools/airplay/src/build.sh` lines 22-24, **VERIFIED**):
  FFmpeg n7.1.1 configured with `--disable-everything --disable-programs --disable-autodetect
  --enable-static --disable-shared --enable-version3 --enable-openssl --enable-network
  --enable-decoder=h264,hevc,aac,alac,mp3 --enable-parser=... --enable-demuxer=hls,mpegts,mov,aac,mp3,h264
  ...`. No `--enable-gpl`, no `--enable-nonfree`. `LICENSES.txt` labels the result
  "LGPL-3.0-or-later (built with --enable-version3, without GPL parts)". Note: `--enable-openssl`
  is why `--enable-version3` was needed there (Apache-2.0 OpenSSL 3 is compatible with (L)GPL v3,
  not v2). **INFERRED**.
- **Decision:** MIT files (`apps/media/*` except the two third-party files) may be copied with the
  MIT notice. `cluster_render_client.js` may be used verbatim only as a separate MPL-2.0 file with
  its header (MPL is file-level copyleft). `tools/airplay`: study only.
- 0.1.7 PCM (ADR-0004 revision 5): a later media-client checkout read for facts only (`receiver.c`,
  `SPDX-License-Identifier: GPL-3.0-or-later`; `ownsound.js`): the MediaSink device name, its 8 channels and that it
  waits for sound before showing a card. **Nothing copied**: no code, no bytes, no constants beyond the public device
  name. The silent car card is made from our own frame: in the player by `cd_at_silent_adts()` (FFmpeg's native AAC
  encoder on zeros, `native/player/src/atrans.c`, printed by `native/player/test/test_card --emit-frame FILE`), and
  for the FAKE player by `dev/lib/silent_adts.js` (a 14-byte AAC-LC frame written bit by bit from the AAC syntax, MIT,
  ours). No media-client card file or bytes are in the repository or the release.

### 2.5 YouROK/TorrServer

- `LICENSE`: GPL-3.0 text. README links the license via badge only (`README.md` lines 9-10).
  "or later" status **UNKNOWN**. **VERIFIED** for the license file.
- Version `MatriX.152` (`server/version/version.go` line 9; also the tag). **VERIFIED**.
- **Decision:** CINEDRIVE talks to the user's own TorrServer over HTTP only. GPL does not reach a
  separate program that communicates at arm's length over a network protocol. No TorrServer code
  (Go handlers, web UI, structs) is copied. API endpoints used must be cited from its source in
  the API doc, not from memory. **INFERRED**.

### 2.6 jacred-fdb/jacred

- `LICENSE`: AGPL-3.0; `README.md` line 111: "AGPL-3.0. См. файл LICENSE". Tag `3.21.0-oss`.
  **VERIFIED**.
- AGPL section 13 obliges whoever **runs a modified JacRed** as a network service to offer its
  source to the service's users. That is the server operator's (the user's) concern, not a client's.
  CINEDRIVE does not include, modify or host JacRed. **INFERRED**.
- **Decision:** HTTP peer only; no code reuse.

### 2.7 Jackett/Jackett

- `LICENSE` is the **GPL-2.0** text (340 lines). **VERIFIED**. The README's "License and Credits"
  section (`README.md` lines 1535-1541) names no license. Whether "or later" applies is **UNKNOWN**.
- **Decision:** HTTP (Torznab) peer only; no code reuse. Indexer definitions (YAML in Jackett) are
  part of the GPL work: do not bundle them.

### 2.8 Prowlarr/Prowlarr

- `LICENSE` GPL-3.0; `README.md` line 80 "GNU GPL v3"; package.json `GPL-3.0`. Version 3.1.0
  (`azure-pipelines.yml` line 12). **VERIFIED**.
- **Decision:** HTTP peer only; no code reuse.

### 2.9 IterioDev/car-apps (older ref)

- `RF/IterioDev_car-apps/LICENSE.md`: **PolyForm Strict License 1.0.0** with an extra "paid
  installation" permission; forbids changes, redistribution and derivative works, and requires the
  credit lines to stay. **VERIFIED**.
- Not-covered parts keep their own licenses: Tailscale (BSD-3), FFmpeg (LGPL-2.1, `LICENSE.ffmpeg`
  in `tools/iteriodev-drplay` and `tools/iteriodev-turnview`), libjpeg-turbo, OpenH264, GPL-3.0
  camcluster code, MPL-2.0 cluster render client, and MIT code ported from idrive7-apps. **VERIFIED**.
- **Decision: do not copy anything** from this repo, and do not use it as a template for structure.
  If an idea from it is needed, get it from an MIT/MPL original (idrive7-apps, robertnisipeanu
  repos) instead.

### 2.10 hexlay/idrive7-system-monitor (older ref)

- GPL-3.0-or-later (`README.md` line 49), with the idrive7-apps MIT notice kept in `LICENSE.MIT`;
  `kit/renderd` keeps its own licences. **VERIFIED**.
- **Decision:** study only. Nothing in it is needed by CINEDRIVE.

### 2.11 pllanaio/mgu-browser (older ref)

- `LICENSE` MIT, "Copyright (c) 2026 Leon Pllana and contributors"; `LICENSE.md` (German) says the
  owner's own code is MIT since 5 November 2026 and third-party files keep their licenses.
  **VERIFIED**.
- `THIRD_PARTY_NOTICES.md` (**VERIFIED**): parse5 6.0.1 (MIT), idrive7-apps kit at
  `9b5e9cf8a49399939d51d3458fb29b6a3cec8346` (MIT), Debian Chromium with corresponding source,
  musl (MIT), libjpeg-turbo, DejaVu Sans, Ubuntu fonts (UFL 1.0). It also states that
  robertnisipeanu/mgu-store licenses its own code under **GPL-3.0-or-later** and that MGU Browser
  only implements its public package/IPC interfaces.
- **Decision:** MIT files may be copied with notice. Chromium engine is irrelevant (CINEDRIVE has no
  web engine).

### 2.12 mgu-lampa (ours)

- MIT, "Copyright (c) 2026 mgu-lampa contributors" (`ML/LICENSE`); `package.json` `"license": "MIT"`,
  version 0.1.1. HEAD `4581dba25b7c22f5aac305ebc5d9297b590f6400`. **VERIFIED**.
- `ML/THIRD_PARTY_NOTICES.md` (**VERIFIED**) records that much of it is copied or forked from MGU
  Browser (MIT, commit `fe5398a2...`), including `native/` launchers; `native/audio_bridge.c` starts
  with `SPDX-License-Identifier: MIT` / `Copyright (c) 2026 Leon Pllana`. The kit is fetched at
  idrive7-apps commit `9b5e9cf8...` (`ML/.kit/KIT_COMMIT`). Ubuntu fonts in `assets/ui-fonts/` are
  UFL 1.0 (`assets/ui-fonts/LICENSE.txt`).
- `ML/.kit/kit/renderd` contains the GPL-3.0 renderer folder (it is part of the fetched kit).
  **VERIFIED** (license files present).
- **Decision:** reuse is allowed, but CINEDRIVE inherits the notices: Leon Pllana (MGU Browser) and
  cauliflowermossgrape (kit) copyright lines must travel with any copied file. `native/jpeg_frame.c`
  and `native/audio_bridge.c` must keep their SPDX headers.
- 0.1.7: `native/player/src/pcm.c` `cd_pcm_lock_check` is derived from `native/audio_bridge.c` `check_lock` (MIT,
  "Copyright (c) 2026 Leon Pllana"), with the notice in `THIRD_PARTY_NOTICES.md`.

---

## 3. External components (not cloned)

### 3.1 FFmpeg

Source: https://ffmpeg.org/legal.html (fetched 2026-12-05). **VERIFIED** points:

- FFmpeg is LGPL-2.1-or-later; optional GPL-2.0-or-later parts make the whole build GPL if used.
- Checklist for LGPL use: build without `--enable-gpl` and without `--enable-nonfree`; distribute
  the exact FFmpeg source matching the binaries; document changes and the configure line; host the
  source next to the binary; credit FFmpeg; do not forbid reverse engineering; do not use GPL
  libraries such as libx264 alongside.
- The page prefers dynamic linking. It does not give a static-linking recipe.

CINEDRIVE build rules (**decisions**):

1. Configure with `--disable-everything` plus an explicit allow-list (demuxers: matroska, mov,
   mpegts, avi if needed; parsers: h264, hevc, aac, ac3; audio decoders as required). Never pass
   `--enable-gpl` or `--enable-nonfree`. Do not enable libx264/libx265, libfdk-aac, or postproc.
2. Prefer **shared libraries** (`--enable-shared --disable-static`) shipped beside our binary. This
   keeps the LGPL "relink" obligation trivial: the user can replace the `.so` files.
3. If we must link statically (single binary for MGU Deploy), LGPL-2.1 section 6 requires that we
   also provide our application's object files (or source) so a user can relink against a modified
   FFmpeg. With an MIT CINEDRIVE that is satisfied by publishing CINEDRIVE's full source plus build
   scripts. **INFERRED** from the LGPL-2.1 text; confirm in review.
4. If `--enable-version3` is used (e.g. with OpenSSL 3 / Apache-2.0 libs, as mgu-media-client did),
   FFmpeg becomes LGPL-3.0-or-later, which adds the LGPL-3 installation-information duty for
   "User Products" (GPL-3 section 6 via LGPL-3 section 4(e)). A car head unit is plausibly a User
   Product. Avoid `--enable-version3` unless needed. **INFERRED**.
5. Every release ships `LICENSES/FFmpeg-LGPL-2.1.txt`, the exact configure line, the FFmpeg version
   and git hash, and either the source tarball in the release or a written offer valid 3 years.
   Recommended: attach the source tarball to the same release page.

Patents note (**INFERRED / not legal advice**): H.264/AVC, HEVC/H.265 and AAC are covered by patent
pools (Via LA, which absorbed MPEG LA; Access Advance for HEVC; Via LA for AAC). The FFmpeg legal
page says FFmpeg cannot say whether it uses patented algorithms and that commercial products may be
asked for fees. Copyright licenses (LGPL/MIT) do not grant patent rights for these codecs.
Mitigations:

- Prefer the head unit's own hardware decoder (Intel Media SDK path seen in RideTube's
  `decoder_msdk.h`): the device maker licensed that codec implementation. Whether that license
  covers third-party apps using it is **UNKNOWN**.
- Keep CINEDRIVE free and non-commercial; do not sell it or bundle it with hardware.
- Do not ship an HEVC or AAC **encoder**. Decide per codec whether to include FFmpeg's software
  HEVC/AAC decoders; document the choice in the release notes.
  **Superseded for 0.1.6 by the owner's decision in [ADR-0033](adr/0033-non-aac-sound.md):** FFmpeg's native AAC
  encoder and the LGPL decoders for AC-3, E-AC-3, DTS (core), TrueHD, MP3, MP2, Opus, Vorbis, FLAC, AAC and PCM ship in
  the release player, with libswresample; still no GPL, nonfree or version3 parts, no external codec library, no other
  encoder. The patent position recorded there is the owner's (AC-3 and DTS patents expired), not legal advice.

### 3.2 SQLite

https://www.sqlite.org/copyright.html: "All of the code and documentation in SQLite has been
dedicated to the public domain by the authors." **VERIFIED**. No notice required; we will still
credit it in `THIRD_PARTY_NOTICES.md`. Pin a version (amalgamation) when adopted.

### 3.3 Fonts: Inter, Manrope (and kit fonts)

- Inter: OFL 1.1, "Copyright (c) 2016 The Inter Project Authors (https://github.com/rsms/inter)",
  no Reserved Font Name (https://raw.githubusercontent.com/rsms/inter/master/LICENSE.txt). **VERIFIED**.
- Manrope: OFL 1.1, "Copyright 2018 The Manrope Project Authors (https://github.com/googlefonts/manrope)",
  no Reserved Font Name (https://raw.githubusercontent.com/google/fonts/main/ofl/manrope/OFL.txt).
  **VERIFIED**. (`https://github.com/sharanda/manrope` returned 404 during this audit.)
- OFL obligations: ship the OFL text and copyright with the font or any derived bitmap atlas; the
  font (and derivatives) may not be sold on its own; derivatives stay OFL. Because neither font has
  a Reserved Font Name, renamed derived atlases are not required, but we will name them e.g.
  "Inter (CINEDRIVE atlas)" for clarity. Embedding a font in an app does not make the app OFL.
- Barlow / Noto Sans SC (kit, OFL 1.1) and Ubuntu (UFL 1.0, mgu-lampa) follow the same pattern;
  UFL 1.0 also requires derivatives to stay UFL.

### 3.4 h264bsd / tinyh264

- h264bsd (https://github.com/oneam/h264bsd, `LICENSE.md`): Apache-2.0 for the AOSP-derived decoder,
  "Copyright (C) 2009 The Android Open Source Project", and MIT for wrappers, "Copyright (c)
  2013-2022 Sam Leitch". **VERIFIED**.
- tinyh264 (https://github.com/udevbe/tinyh264, `LICENSE`): Apache-2.0. **VERIFIED**. It is h264bsd
  compiled to WASM (`CD/leschi_mgu-media-client/NOTICE.md`); a native app should use h264bsd C directly.
- Apache-2.0 obligations: ship the license text, keep NOTICE/copyright headers, mark modified files.
  Apache-2.0 is compatible with MIT-licensed CINEDRIVE (and with GPL-3.0, not with GPL-2.0-only).
- h264bsd is Baseline-profile oriented and slow; it is a fallback only. Patent note of 3.1 applies.

### 3.5 Icon sets

| Set | License | Notice to ship | Source |
|---|---|---|---|
| Material Symbols / Material Design Icons | Apache-2.0 | Apache-2.0 text | https://raw.githubusercontent.com/google/material-design-icons/master/LICENSE |
| Lucide | ISC (+ MIT for Feather-derived icons) | both copyright lines | https://raw.githubusercontent.com/lucide-icons/lucide/main/LICENSE |
| Tabler Icons | MIT | copyright line | https://raw.githubusercontent.com/tabler/tabler-icons/main/LICENSE |

All **VERIFIED** (license); versions **UNKNOWN** until pinned. Recommendation: pick **one** set
(Tabler or Lucide: MIT/ISC, simplest notices), rasterize at build time, record the set's version and
the list of glyphs used. Do not use BMW HMI icons or icons extracted from the head unit (material
"from the car's own software ... belongs to its owners", `RF/IterioDev_car-apps/LICENSE.md` "Not
covered"; also `RF/pllanaio_mgu-browser/THIRD_PARTY_NOTICES.md`). Do not reuse other apps' icons
from `kit/icons`.

### 3.6 Runtime-only dependencies (not shipped by us)

- **MGU Store components** (MGU Render 0.6.21, MGU Python 1.0.3, MGU Deploy 0.8.19, App Privacy
  1.7.2 per the target config): distributed by robertnisipeanu/mgu-store, whose own code is
  GPL-3.0-or-later according to `RF/pllanaio_mgu-browser/THIRD_PARTY_NOTICES.md`. **INFERRED**
  (we have not cloned mgu-store; exact per-component licenses **UNKNOWN**). CINEDRIVE talks to
  mgu-render over its socket protocol and is installed by MGU Deploy; it does not include their
  code. The idrive7-apps README (line 1025) takes the same position for its MIT apps.
- **BMW oap-sdk**: proprietary; never committed or redistributed.
- **TMDB API**: terms of use (attribution, API key supplied by the user) are a service-terms
  matter, not a code license; tracked in the API/security docs, not here. **UNKNOWN** details.

---

## 4. Recommended license for CINEDRIVE

### Recommendation: **MIT**

Conditions under which MIT is valid (all must hold):

1. Code we copy comes only from MIT/ISC/BSD/Apache-2.0/public-domain sources (idrive7-apps kit
   outside `kit/renderd` and `kit/emu/{wasm,web/gfx}`, mgu-lampa, MGU Browser, mgu-media-client
   original files, h264bsd, SQLite).
2. We do **not** copy from RideTube, TorrServer, Prowlarr, Jackett, JacRed, Lampa, hexlay, or
   `kit/renderd`; their designs may be studied and re-implemented independently.
3. FFmpeg is used as an LGPL build (section 3.1) and kept as a separately replaceable library.
4. MPL-2.0 files, if used verbatim (e.g. a cluster render client), stay in their own files with
   their headers (MPL is file-level, compatible with an MIT larger work).

Why MIT:

- Consistent with our earlier app (mgu-lampa, MIT) and its upstreams (MGU Browser, idrive7-apps),
  so we can reuse that code without relicensing questions.
- Lets the MGU community reuse CINEDRIVE pieces freely, the way we reused theirs.
- Fewer per-release duties (no corresponding-source machinery for our own code), although we will
  publish full source anyway.

### Alternative: **GPL-3.0-or-later** (only if we reuse RideTube code)

| | MIT | GPL-3.0-or-later |
|---|---|---|
| May copy RideTube's `native/ytdec` (MSDK hardware decoder, NAL reader) | No, re-implement from Intel MSDK docs/headers (headers are MIT) | Yes, with notices, keeping "modified by" marks (GPL-3 s.5(a)) |
| May copy mgu-render client from `kit/renderd/js` / renderer code | No | Yes |
| May copy Lampa code | No (GPL-2.0) | **Still no** (GPL-2.0-only is incompatible with GPL-3.0) |
| Reuse of MIT/Apache/ISC code | Yes | Yes (all compatible with GPL-3.0) |
| Obligations per release | Notices only | Full corresponding source, installation information for User Products (s.6), license text, no added restrictions |
| Others reusing CINEDRIVE | Anyone, any license | Only GPL-3-compatible projects |
| FFmpeg | LGPL build | LGPL or GPL build both possible |

Tradeoff in one line: GPL-3.0 buys us a proven, car-tested hardware decode path (RideTube /
waze-on-cluster) at the cost of copyleft for the whole app and losing easy reuse by MIT projects.
Mixed licensing is possible: keep CINEDRIVE MIT and ship a GPL-3.0 decoder as a **separate
executable** talking over a pipe/socket (the pattern idrive7-apps uses for `kit/renderd` and
mgu-media-client uses for `tools/airplay`). If we take that route, the decoder helper is GPL-3.0,
ships with its source, and the IPC boundary must be a genuine arm's-length interface (no shared
address space, no linking). **INFERRED**; review before adopting.

### Servers we only talk to (JacRed AGPL, TorrServer GPL-3, Jackett GPL-2, Prowlarr GPL-3)

CINEDRIVE never bundles, links, or modifies them; the user runs them and enters their URLs.
Communicating with a separate program over HTTP does not create a derivative work, and AGPL s.13
binds operators of modified JacRed instances, not clients. No obligations for CINEDRIVE beyond not
copying their code or data files (e.g. Jackett indexer YAML). **INFERRED**.

---

## 5. Copy policy

### 5.1 Classes

| Class | Meaning | Sources |
|---|---|---|
| **A: copy allowed** | Files may be copied verbatim or modified. Keep the original copyright + license notice in the file header (or in a `VENDOR.json`/notice entry for files without headers), add a line to `THIRD_PARTY_NOTICES.md`, ship the license text under `licenses/`. | idrive7-apps (MIT parts only), mgu-lampa, MGU Browser (own MIT files), mgu-media-client (original MIT files), h264bsd (Apache-2.0 + MIT), SQLite, Intel MSDK headers (MIT, as found in RideTube `native/ytdec/abi/include/mfx`; prefer getting them from Intel upstream), chosen icon set, Inter/Manrope (OFL) |
| **B: verbatim, separate file** | Use only as an unmodified or clearly-marked file keeping its own license header. | MPL-2.0 files (e.g. robertnisipeanu cluster render client, via mgu-media-client) |
| **C: separate program only** | May be installed/launched beside CINEDRIVE and talked to over IPC; its code is not copied into our sources. | `kit/renderd` (mgu-render, GPL-3.0), MGU Store components, FFmpeg as shared libs (LGPL) |
| **D: study only** | Read to understand behaviour, protocols, data formats. Re-implement from scratch; no copy-paste, no line-by-line translation, no copying of comments, identifiers sequences or string tables. | Lampa (GPL-2.0), RideTube (GPL-3.0), TorrServer (GPL-3.0), Jackett (GPL-2.0), Prowlarr (GPL-3.0), JacRed (AGPL-3.0), hexlay monitor (GPL-3.0), `kit/renderd/PROTOCOL.md` and `kit/renderd/js/*`, mgu-media-client `tools/airplay` |
| **E: do not use** | Not even as a structural template. | IterioDev car-apps (PolyForm Strict), BMW oap-sdk, BMW HMI fonts/icons/texts, Lampa online/streaming plugins, RideTube yt-dlp/YouTube code |

### 5.2 Rules for engineers

1. Before copying any file, look it up in section 1. If the source is not class A or B, stop.
2. Record each copied file in `THIRD_PARTY_NOTICES.md` with: source repo URL, commit hash, original
   path, license, and "verbatim" or "modified". Keep a `VENDOR.json` with SHA-256 of verbatim files
   (mgu-lampa's `tools/vendor_check.js` pattern).
3. Keep SPDX headers. New CINEDRIVE files start with `SPDX-License-Identifier: MIT`.
4. For class D, write the clean-room note in the PR: which reference was read and which document
   (API description, protocol facts) the implementation was written from. API facts used must be
   cited from source files or official docs (project rule).
5. Never commit preset servers, parser URLs, API keys or credentials, and never vendor indexer
   definitions or tracker lists from Jackett/Prowlarr/JacRed.
6. Fonts and icons: commit the license text next to the asset; generated atlases inherit the font
   license.

---

## 6. Obligations checklist per release (MIT recommendation)

- [ ] `LICENSE` (MIT, CINEDRIVE contributors) at repo root and inside the installed package.
- [ ] `THIRD_PARTY_NOTICES.md` updated; `licenses/` contains: idrive7-apps MIT, MGU Browser MIT
      (if any of its files, or mgu-lampa files derived from it, are used), mgu-media-client MIT (if
      used), Apache-2.0 (h264bsd / icons as applicable), MIT h264bsd wrapper notice, OFL 1.1 per font
      with its copyright line, UFL 1.0 if Ubuntu atlases are kept, MPL-2.0 for any class-B file,
      LGPL-2.1 for FFmpeg, SQLite public-domain note.
- [ ] FFmpeg: exact version + git hash, full configure line, source tarball attached to the same
      release (or written offer, 3 years), note that the libraries may be replaced; statement that
      CINEDRIVE does not forbid reverse engineering for debugging such modifications.
- [ ] If FFmpeg is statically linked: CINEDRIVE source + build scripts published for the same
      release so users can relink.
- [ ] The renderer (`kit/renderd`) is not bundled by us unless needed; if we ship the kit's prebuilt
      renderer tool, we ship its `LICENSE` (GPL-3.0) and `LICENSE.mgu-renderd`, and point to its
      corresponding source (idrive7-apps commit) since GPL-3 s.6 applies to that binary.
- [ ] No BMW SDK files, fonts or icons in the package.
- [ ] About screen credits: FFmpeg, TMDB attribution (per TMDB terms, see API doc), fonts, icon set.
- [ ] Release notes state codec/patent position (section 3.1).

---

## 7. Unknowns to resolve

1. Lampa: GPL-2.0 file vs `ISC` in package.json; "only" vs "or later". (Irrelevant if study-only
   holds, but record the answer.)
2. Jackett: GPL-2.0 license file, no license statement in README; "or later" unknown.
3. TorrServer: GPL-3.0 "only" vs "or later" not stated.
4. Exact licenses of each MGU Store component (mgu-render 0.6.21, mgu-deploy 0.8.19, mgu-python
   1.0.3, App Privacy 1.7.2): robertnisipeanu/mgu-store not cloned; only second-hand statement
   (MGU Browser notices) that its code is GPL-3.0-or-later.
5. Whether the head unit's hardware codec license (Intel Media SDK on MGU) covers third-party apps.
6. Whether a car head unit counts as a "User Product" for LGPL-3/GPL-3 installation information (we
   avoid the question by staying on LGPL-2.1 FFmpeg).
7. Pinned versions for FFmpeg, SQLite, Inter, Manrope, h264bsd, and the icon set.
8. Static vs shared FFmpeg on the MGU (depends on MGU Deploy packaging and the target's libc); see
   the build/architecture docs.
9. TMDB terms of use and attribution requirements (service terms, not covered here).
10. Contents of Lampa `plugins/*` were not audited (not needed under class E).
