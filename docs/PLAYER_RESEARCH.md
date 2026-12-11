# CINEDRIVE Player Research

Status: research + recommendation for the MVP player. Written 2026-12-05.
Audience: engineers building CINEDRIVE's playback path on BMW iDrive 7 (MGU High, 1920x720).

This is an engineering study, not a test report. Nothing below was run on a car by the author. Every
claim is tagged:

- **VERIFIED**: read in source code or docs at the cited path and commit.
- **INFERRED**: a reasoned conclusion from verified facts; may be wrong; needs a car test.
- **UNKNOWN**: not established by any source we have; must be measured on the target car.

"Car-proven" below means the reference project's own docs say it ran on a car. We did not see it run.

The reference clones were only read (and binaries were only inspected with `strings`/`objdump -p`).
No code or build script from them was executed.

---

## 0. Sources

| Short name | Path (read-only) | Commit | License (top level) |
|---|---|---|---|
| RideTube | `<scratch>/cdrefs/JustAnotherPU_ridetube` | `cad4a9b48996f5770949e2a9d8802cb42cea880a` | GPL-3.0-or-later (`LICENSE`, `native/jap-ridetube-d/component.json` `"license"`) |
| media-client | `.../cdrefs/leschi_mgu-media-client` | `78b3a951da22ba338959b92ccbc83ede7cc6289c` | MIT, with Apache-2.0 / MPL-2.0 / GPL-3.0 parts (`NOTICE.md`) |
| IterioDev | `<scratch>/refs/IterioDev_car-apps` | `50e21382200d1732a38916168b9c864cf599fb33` | PolyForm Strict 1.0.0 (`LICENSE.md`); `mgu-camcluster` GPL-3.0-or-later (`tools/iteriodev-turnview/LICENSE.camcluster`) |
| idrive7-apps kit | `.../cdrefs/cauliflowermossgrape_idrive7-apps` | `15736131e39186c15e5e7641c525fbed6d63db68` | MIT (kit) |
| mgu-browser | `.../refs/pllanaio_mgu-browser` | `fe5398a284e701a14a2cc2e13217e3c1a5467ee3` | MIT |
| mgu-lampa (ours) | `<work>/mgu-lampa` | `4581dba25b7c22f5aac305ebc5d9297b590f6400` | MIT (`LICENSE`) |
| TorrServer | `.../cdrefs/YouROK_TorrServer` | `cfefc6c99699471d96d781fe3a3e30f300fc56a5` (version string `MatriX.152`, `server/version/version.go:9`) | GPL-3.0 (HTTP peer only; see `docs/LICENSE_AUDIT.md`) |
| Lampa | `.../cdrefs/yumata_lampa-source` | `a89cca21c4f2f700045a8a4079277bcf80aaa870` | functional reference only |

`.../cdrefs` = `<scratch>/cdrefs`. Paths in the sections below
are relative to each repo's root unless written in full.

License reuse decisions are owned by `docs/LICENSE_AUDIT.md` (recommends MIT for CINEDRIVE; RideTube
and IterioDev = study only; media-client MIT files and mgu-lampa/mgu-browser MIT files reusable with
notice). This document follows those decisions.

---

## 1. Platform facts that drive the player design

| Fact | Status | Source |
|---|---|---|
| CPU: Intel Apollo Lake, GPU Intel HD 505 | VERIFIED (as stated by RideTube) | RideTube `native/ytdec/README.md` lines 3-4 |
| 4 CPU cores (system load reported "% of 400") | VERIFIED (measurement table) | RideTube `native/ytdec/README.md`, "Measured on the unit" |
| RAM 5.6 GB, about 2 GB `MemAvailable`, zram swap | VERIFIED (as stated) | RideTube `native/jap-ridetube-d/README.md`, "Videos in RAM (WP8)" |
| Head unit has Intel Media SDK `libmfxhw64.so` (API 1.24), `libva.so.1`, `libva-drm.so.1`, render node `/dev/dri/renderD128` (`root:video 0660`) | VERIFIED (as stated) | RideTube `native/ytdec/README.md` ("Build", "Running as nobody"); `native/ytdec/src/decoder_msdk.h` header comment; `objdump -p` of IterioDev `tools/iteriodev-turnview/mgu-camcluster` NEEDED entries |
| MSDK plugin config `/etc/mediasdk/plugins.cfg` lists a VP9 decoder plugin `/usr/lib/mediasdk/libmfx_vp9d_hw64.so` | VERIFIED (as quoted) | RideTube `native/ytdec/abi/include/mfx/mfxplugin.h` line 22; `src/decoder_msdk.cpp` line 90 |
| Whether `plugins.cfg` also lists an HEVC decoder plugin | **UNKNOWN** | Only the VP9 entry is quoted anywhere |
| `libva.so.1` soname means a libva 1.x (pre-2.0) VA-API on the unit | INFERRED | soname only; modern FFmpeg VA-API hwaccel may need a newer VA-API (UNKNOWN until built against the unit's headers) |
| Node on the car for OAP apps is Node 8 (8.16 cited); WebAssembly loads there | VERIFIED | media-client `README.md` "Develop"; `apps/media/h264dec.js` loads `h264.wasm` with `WebAssembly.Instance` |
| mgu-render video layer: player writes I420 frames to `/dev/shm/mgu-video-<name>` (MGVF, 64-byte header, 1..4 slots), app draws op 19 | VERIFIED | idrive7-apps `kit/renderd/PROTOCOL.md` "Video" (identical text in mgu-lampa `.kit/kit/renderd/PROTOCOL.md`) |
| MGVF file must be a regular file owned by the app's uid, root or `nobody`; at most 4 videos per app; w,h even 16..2048; matrix BT.601/BT.709; range limited/full | VERIFIED | same, "Path" and "File" bullets |
| Video memory limit: w×h×3 bytes per video, 12 MiB per app, 32 MiB all apps | VERIFIED | same, "Limits" bullet |
| A shown app must still send at least one message a second or it is hidden after 3 s | VERIFIED | same, first paragraph of "Video" |
| The Video section applies to MGU Render 0.6.21 (our target) | INFERRED | RideTube's service requires `mgu-render` 0.6.11 and uses op 19 (`native/jap-ridetube-d/component.json` `requires`); 0.6.21 > 0.6.11. Not read from a 0.6.21 tree |
| `mgu-uplink` lets out only listed uids, never root; a tool declares `"internet": true, "uids": "<file>"` in `component.json` | VERIFIED (as stated) | RideTube `native/jap-ridetube-d/README.md` "Internet: the fetch uid"; `component.json` |
| None of the references states testing on firmware `P18_23w24.2-1-5` | VERIFIED (absence) | RideTube tested on `P18_23w44.2-1-3` (`README.md` line 103); media-client names no firmware |

---

## 2. Reference pipelines

### 2.1 RideTube (JustAnotherPU/ridetube): hardware H.264/VP9 via MSDK, audio via BMW MediaPlayer

Components: `native/jap-ridetube-d/ytd.js` (root daemon, Node 8), `native/jap-ridetube-d/ytfetch.py`
(fetcher in mgu-python, as a dedicated "fetch uid"), `native/ytdec` (C++ decoder process),
`apps/jap_ridetube` (Node 8 UI app on the kit).

| Aspect | Finding | Status / source |
|---|---|---|
| Decode | Hardware: Intel Media SDK (`libmfxhw64.so`, API 1.24) over VA-API on the DRM render node; MSDK VPP scales on the GPU; `GPUCopy ON` to system memory; NV12 → I420 on CPU | VERIFIED `native/ytdec/README.md`; `src/decoder_msdk.h` header |
| Libraries | Links the unit's own `libmfxhw64.so`, `libva.so.1`, `libva-drm.so.1` at run time; nothing copied from the unit; built in Ubuntu 18.04 / glibc 2.27 image against stub `.symbols` | VERIFIED `native/ytdec/README.md` "Build" |
| Codecs | H.264 (Annex-B) and VP9 profile 0 (through the unit's MSDK VP9 plugin). No HEVC, no AV1 | VERIFIED `native/ytdec/README.md`; root `README.md` "Known limits" |
| Container | None in the decoder: the fetcher writes `video.h264` (Annex-B) + `index.bin` (MGYI frame index: offset, size, pts, keyframe flag). Demux from YouTube MP4 (`sidx`) / WebM (Cues) is done in Python | VERIFIED `native/ytdec/src/index.h`; `native/jap-ridetube-d/README.md` "Videos in RAM (WP8)" |
| Audio path | BMW MediaPlayer over SOME/IP (`/usr/lib/someip.node`), AudioManager `CommandControl` connect source 1046 → sink 1024, MediaPlayer instance `OapGenericMedia`, `playFile` on a complete local `audio.m4a` (AAC-LC preferred). `playFile` needs a complete file, so the fetcher first writes `audio.head.m4a` (first ≥60 s), then switches to the full file with `playFile` + `setTime` | VERIFIED `ytd.js` line 22 (`SOURCE_ID = 1046, SINK_ID = 1024`), lines 1034-1039 (`IFACES`), `ytfetch.py` line 51 (`AUDIO_FMT`), `native/jap-ridetube-d/README.md` "Audio (0.2.1)", "Head -> full" |
| Track info on the car | Title/artist/cover written as iTunes tags into the m4a (`©nam`, `©ART`, `covr`); MediaPlayer has no metadata setter | VERIFIED `native/jap-ridetube-d/README.md` "Track info" |
| Master clock | The car's MediaPlayer. `currentItemTime {elapsed,total}` events (subscribed) → daemon writes `clock <elapsed_ms> <mono_ms>` to ytdec stdin; ytdec extrapolates `pos = elapsed + (now − mono)` | VERIFIED `ytd.js` lines 1083, 1218, 3708-3751; `native/ytdec/README.md` stdin table |
| Video pacing rule | A frame is shown when `pts ≤ pos + 8 ms`, dropped when more than 2 frame durations late; late frames decoded without VPP | VERIFIED `native/ytdec/README.md` (after the stdin table) |
| Tick cadence / lip-sync error | Not stated; `tickGapMaxMs: 2000` treats >2 s without a tick as "the car holds our sound" | cadence UNKNOWN; `ytd.js` line 91 VERIFIED |
| Seek | `seek <ms>` restarts at the last keyframe ≤ ms with an SPS, decodes without VPP up to ms; MediaPlayer `setTime`. Far seeks restream the video window from the fragment holding the target | VERIFIED `native/ytdec/README.md`; `native/jap-ridetube-d/README.md` "Restream" |
| Pause | `sendButtonEvent PAUSE/PLAY` + ytdec `pause`/`resume`; after 60 s paused the MSDK session closes (an open session costs ~4 % of a core idle) | VERIFIED `native/jap-ridetube-d/README.md` ctl table; `native/ytdec/README.md` "Idle" |
| Memory bounds | Video window: 120 s ahead / 45 s behind, capped ~48 MiB, in a 256 MB tmpfs `/run/jap-ridetube-media` (only if `MemAvailable` ≥ 600 MB), hole-punched behind playback; else on flash. ytdec RSS 28-31 MB | VERIFIED `native/jap-ridetube-d/README.md` WP8; `systemd/jap-ridetube-d.service` `ExecStartPre`; ytdec README table |
| Measured cost | 720p30 Main: 30 fps, 0 drops, 17 % of a core, 28 MB RSS; 1080p25 High with B-frames scaled to 720p: 25 fps, 15 % of a core, 31 MB; whole-system extra ≈ 55 % of one core with decoding running. Without GPU copy: 65 % of a core at 720p | VERIFIED (their measurement, 2026-11-02) `native/ytdec/README.md` |
| Process / uid | Daemon `ytd.js` runs as **root** (needed for SOME/IP, `systemd/jap-ridetube-d.service` `User=root`). Internet only through a picked non-root fetch uid. ytdec is spawned by the root daemon without a uid switch (`ytd.js` line 3907), so it runs as root; its README also documents running it as `nobody` (`SupplementaryGroups=video` needed for `/dev/dri/renderD128`) | VERIFIED |
| Crash hygiene | `PR_SET_DUMPABLE 0`, `RLIMIT_CORE 0`, signal handler on sigaltstack → `_exit(70)`; unit `LimitCORE=1` | VERIFIED `native/ytdec/README.md` "Crash rules"; service file |
| IPC | Daemon ↔ app: JSON lines on `/run/jap-ridetube-d/ctl.sock` (`<app uid>:root 0600`); daemon ↔ ytdec: text lines on stdin, JSON lines on stdout (`ready`, `stats` every 2 s, `eof`, `error`) | VERIFIED `native/jap-ridetube-d/README.md` "Control socket"; `native/ytdec/README.md` "Interface" |
| Car-proven | Yes: BMW X5 G05, firmware `P18_23w44.2-1-3` (one car). Sound on 2021 firmware "not confirmed" | VERIFIED `README.md` line 103; `CHANGELOG.md` line ~276 |
| Firmware dependency | MediaPlayer/CommandControl SOME/IP descriptions taken from MainApp src-gen, else the catalog `/etc/oap/someip/someip-interfaces.json`, else a built-in description of `P18_23w44` | VERIFIED `native/jap-ridetube-d/README.md` lines 8-23 |
| License | GPL-3.0-or-later; ytdec decoder files are from Robert Nisipeanu's waze-on-cluster (GPL-3.0-or-later); Intel `mfx` headers MIT | VERIFIED `native/ytdec/README.md`; `docs/LICENSE_AUDIT.md` §2.3 → **study only** |

Takeaways for CINEDRIVE:

1. Hardware H.264 decode through the unit's MSDK is proven at 720p with low CPU. This is the single most
   valuable fact in the references.
2. "Car MediaPlayer = master clock, video slaved by extrapolated `clock` lines" is proven in daily use.
3. The MediaPlayer wants a local, complete file; RideTube works around that with a head file plus a
   switch (audible gap noted as unmeasured, root `README.md` "Known limits").

### 2.2 mgu-media-client (leschi): WASM h264bsd in Node 8, audio via MediaPlayer on a growing file

All playback code runs inside the OAP app process (Node 8). Optional root tool `tools/airplay` adds a
native receiver that can also play film sound to a SmartX ALSA sink.

| Aspect | Finding | Status / source |
|---|---|---|
| Source format | Jellyfin server-side transcode to HLS: H.264 **Baseline** + AAC in MPEG-TS, 480x270 default (640x360 "sharp") | VERIFIED `README.md` "How it works"; `apps/media/main.js` ~line 359-368 |
| Demux | `tsdemux.js`: PAT → PMT → H.264 PES access units with pts (90 kHz → s) and ADTS AAC bytes | VERIFIED `apps/media/tsdemux.js` lines 1-30 |
| Decode | Software, h264bsd compiled to WebAssembly (tinyh264 0.0.7, Apache-2.0), loaded directly in Node 8. **Baseline profile only**; Main/High gives an empty picture | VERIFIED `apps/media/h264dec.js` header; `README.md` "Known limits" |
| CPU scheduling | Decode on the Node main thread: a 15 ms tick, at most 25 ms of decoding per tick; SEI/AUD/filler NALs skipped (h264bsd refuses them) | VERIFIED `apps/media/clustervideo.js` lines 26-34 |
| Video output | Cluster/HUD via cluster-render (upload budget ~5.5 MB/s → 480x270) or MGU display via MGVF file `/dev/shm/mgu-video-media` written from Node (`shmvideo.js`, 3 slots, BT.709 limited) | VERIFIED `apps/media/clustervideo.js` lines 35-42; `apps/media/shmvideo.js` |
| Audio path | AudioManager `CommandControl`: connect the source whose name matches `OAPGenericMedia` to `MediaSink_Front`; then MediaPlayer instance `OapGenericMedia` `playFile` on a local `.aac` (ADTS) file in `/tmp` that the app keeps **appending to**. BMW's player "plays local files only; it rejects every URL" | VERIFIED `apps/media/oapmedia.js` lines 12-13, 35-90, 116-133; `apps/media/clustervideo.js` lines 403-440; `README.md` "Sound" |
| Growing-file limit | The player keeps the length it saw when opening the file; near that end the app rotates to a fresh file starting at the current segment (short audible gap). Sound runs up to 10 min ahead with the disk buffer | VERIFIED `apps/media/clustervideo.js` lines 28-33, 462-470; `README.md` "Known limits" |
| Master clock | MediaPlayer `currentItemTime` **polled every 2 s**; `_sync` moves the video clock only when drift > 250 ms | VERIFIED `apps/media/clustervideo.js` lines 304-311, 462-468 |
| Alternative audio ("own player") | `tools/airplay` native receiver `sound` mode: FFmpeg AAC decode → ALSA `smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`, 8 ch × 48 kHz S16, `libasound.so.2` dlopened from the unit; AudioManager connection made first by the app; BMW's MediaPlayer plays silence for title/cover; clock from `snd_pcm_delay` | VERIFIED `tools/airplay/src/receiver.c` lines 5-6, 58-59, 225-330, 1137-1194; `apps/media/ownsound.js` lines 1-40 |
| Seek | Restart the server transcode at the target segment (a few seconds) | VERIFIED `README.md` |
| Memory bounds | Segment ring on flash in the app data dir: 10 min default (~100 MB), max 600 MB, keeps 1 GB free, 1 segment behind; in-memory cache of 4 segments | VERIFIED `apps/media/buffer.js` header; `apps/media/hls.js` line 109 |
| Park gate | `parkgate.js`: parked = fresh speed < 1 km/h AND selector P; anything unknown = not parked; stale after 10 s | VERIFIED `apps/media/parkgate.js` header |
| Process / uid | App uid (OAP app). AirPlay tool: root `launch.js` starts the backend under the app's uid (read from `/var/opt/public/oap/oap_12201/security/uids.txt`); service `MemoryLimit=1G`, `NoNewPrivileges=yes` | VERIFIED `tools/airplay/launch.js` lines 6-33; `tools/airplay/mgu-media-airplay.service` |
| Car-proven | MediaPlayer route: "Works on the car since v0.2.35"; cluster video measured on a car (v0.2.40 comment). AirPlay receiver (incl. SmartX sound): "Not tried on a car yet". Firmware not named | VERIFIED `apps/media/oapmedia.js` header; `clustervideo.js` line 35-38 comment; `README.md` AirPlay bullet |
| License | MIT (own files); `h264.wasm` Apache-2.0; `cluster_render_client.js` MPL-2.0; `tools/airplay` GPL-3.0-or-later | VERIFIED `NOTICE.md` |

Takeaways:

1. An OAP app (no root) can own the AudioManager connection and drive the MediaPlayer itself.
2. A growing ADTS file works only up to the length it had when it was opened; it must be reopened before that end
   (a short gap). 0.1.3 did not do that and froze on the car; since 0.1.4 we open finished files (ADR-0004 revision 2).
3. h264bsd-in-WASM is only usable for Baseline, low resolution. It cannot play typical torrent H.264
   High profile (INFERRED: torrent encodes are overwhelmingly High profile; h264bsd has no CABAC/B-frame
   High-profile support per its "Baseline only" comment).

### 2.3 IterioDev drplay / camcluster: static FFmpeg (software) and MSDK (hardware)

Only prebuilt binaries and READMEs are in the repo. Inspected with `strings` / `objdump -p`; not run.

| Aspect | `mgu-drplay` (Drive Recorder player) | `mgu-camcluster` (Turn View camera) |
|---|---|---|
| Binary | ELF x86-64 PIE, 3.5 MB; NEEDED only `libpthread`, `libm`, `libc`, `ld-linux` (VERIFIED `objdump -p tools/iteriodev-drplay/mgu-drplay`) | ELF x86-64 PIE, 2.0 MB; NEEDED `libmfxhw64.so`, `libva.so.1`, `libva-drm.so.1`, `libias-media_transport-avb_ufipc_bridge.so.1`, `libstdc++` (VERIFIED `objdump -p`) |
| Decode | Software: statically linked FFmpeg libavcodec (h264 strings `libavcodec/h264_refs.c`); OpenH264 encoder (for MP4 export); libjpeg-turbo (VERIFIED strings + `LICENSE.*` files) | Hardware MSDK (`MFXVideoDECODE_*`, `MFXVideoVPP_*`) with FFmpeg software fallback: usage string `--decoder auto|msdk|ffmpeg`, `--dri DEVICE|sw` (VERIFIED strings) |
| Codec list in binary | Strings `h264 hevc eac3 mp3 opus vp9 mpegts mov,mp4,...` present | `h264 hevc aac dts eac3 mp3 opus vp9 mpegts` present |
| Meaning of those strings | INFERRED: libavcodec's codec descriptor table names every codec regardless of which decoders are compiled; presence does **not** prove an HEVC/EAC3 decoder is built in. | same |
| Output | MGVF `/dev/shm/mgu-video-drplay` (VERIFIED string) | cluster-render socket `/dev/shm/cluster-render/render.sock`; `--hu /dev/shm/mgu-video-NAME` for the head unit (VERIFIED strings) |
| Audio | None found (no `snd_pcm`/ALSA strings in `mgu-drplay`) | Camera only |
| Process / uid | Root at start, then drops to uid 3912, gid 929 `mgu_driverec`, groups 929 + 903 `mgu_persist`; no internet (VERIFIED `tools/iteriodev-drplay/iteriodev-drplay.service` comments; `README.md` line ~323) | Service runs as root (VERIFIED `README.md` Turn View section) |
| Car-proven | Drive Recorder 2.4.0 + player 1.2.3 on iDrive 8; 2.3.5-2.3.12 on iDrive 7 G20 (VERIFIED `README.md` "Drive Recorder" note) | iDrive 7 G20 camera in cluster at ~15 fps; head-unit Camera page "Not car-tested yet"; Night Vision 30 fps on G12 (VERIFIED `README.md` "Turn View") |
| FFmpeg license note | `LICENSE.ffmpeg` = LGPL-2.1 text; camcluster note: "libavcodec and libavutil 7.1 (LGPL-2.1-or-later, built without GPL parts ...) linked statically" | VERIFIED `tools/iteriodev-turnview/LICENSE.camcluster` |
| License | PolyForm Strict 1.0.0 → **no derivatives, study only** (`LICENSE.md`; `docs/LICENSE_AUDIT.md`) | GPL-3.0-or-later per its note, inside a PolyForm repo → study only |

Takeaways:

1. A statically linked LGPL FFmpeg (libavcodec/libavutil only, no system deps beyond glibc) runs on the
   MGU as a system service; this is the cleanest packaging precedent for CINEDRIVE's player.
2. "MSDK hardware first, FFmpeg software fallback" is an established pattern on this hardware
   (`--decoder auto|msdk|ffmpeg`).

### 2.4 mgu-lampa `native/audio_bridge.c` (ours, vendored from mgu-browser): PCM → SmartX ALSA

| Aspect | Finding | Status / source |
|---|---|---|
| Origin | Vendored unchanged from `pllanaio/mgu-browser` `fe5398a2...`, MIT, © Leon Pllana; sha256 pinned | VERIFIED mgu-lampa `native/VENDOR.json` |
| Function | Reads S16_LE 48 kHz stereo PCM from a private FIFO (Chromium's ALSA `file` sink writes it), writes to `plug:smartx:CarLifeMedia_CF_48_STEREO` via the unit's `libasound.so.2` (dlopen), 10 ms ticks, ≤ 60 ms queue, drops when `snd_pcm_delay` > 4320 frames (90 ms) | VERIFIED `native/audio_bridge.c` lines 54-57, `consume_tick()` |
| Privilege model | Refuses to run as root (`getuid()`/`geteuid()` = 0 → error, line 234); must run with egid = the SmartX lock's gid; checks `/run/smartx/smartx_CarLifeMedia_CF_48_STEREO_p.lock` is a regular, non-linked, `0660` file of that gid; never repairs foreign locks | VERIFIED `native/audio_bridge.c` `check_lock()`, `main()` |
| Control | stdin `1` open / `0` close / `q` quit; stdout `READY`, `OPEN`, `CLOSED`, `STATS w d e`, `ERROR <code>` | VERIFIED `native/audio_bridge.c` `main()` |
| AudioManager side | App connects source `CarLifeMedia` (sourceID 287) → sink 1024 through `CommandControl` before opening PCM; takes over only connections of that exact source | VERIFIED mgu-lampa `src/frontend/browser_vehicle_audio.js` line 7 and `source()` / `takeover()` |
| Clock | No media clock: the bridge only paces in real time; A/V sync was Chromium's own | VERIFIED (code has no pts) |
| Car-proven | **No.** mgu-lampa: "not yet verified on the car: ... sound through the speakers (CarLifeMedia)" (`docs/DEVELOPMENT.md` lines ~198-200, Russian). mgu-browser: AudioManager/SmartX implemented, audible test on the head unit open (`README.md` lines 10-12; `docs/AUDIO.md` line 17) | VERIFIED |
| License | MIT | VERIFIED |

Takeaways:

1. CINEDRIVE does not need a FIFO: a native player can call ALSA directly (as media-client's
   `receiver.c` does). The FIFO only existed because Chromium owned the decode.
2. The careful lock/gid handling in `audio_bridge.c` is reusable (MIT) and should be kept if we
   use SmartX.
3. Two different SmartX PCMs appear in the references, both **unproven** audibly:
   `plug:smartx:CarLifeMedia_CF_48_STEREO` (2 ch, mgu-browser/mgu-lampa) and
   `smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL` (8 ch, media-client airplay).

### 2.5 TorrServer as the media source

| Fact | Status / source |
|---|---|
| `GET/HEAD /stream/*fname?link=<hash|magnet>&index=<n>&play` streams one file of a torrent; `&preload`, `&stat`, `&m3u` variants exist | VERIFIED `server/web/api/stream.go` lines 31-55; `server/web/api/route.go` lines 32-36 |
| `GET/HEAD /play/:hash/:id` also streams | VERIFIED `server/web/api/route.go` lines 38-39 |
| Byte ranges: served with Go `http.ServeContent` over a 1 MiB buffered reader; `Accept-Ranges: bytes` set when a `Range` header is present; media MIME type from the file path | VERIFIED `server/torr/stream.go` lines 150-181 |
| Lampa builds `…/stream/<name>?link=<hash>&index=<id>&play` (or `&preload`) | VERIFIED Lampa `src/interaction/torserver.js` line 250 |
| `GET /ffp/:hash/:id` returns ffprobe output (needs an `ffprobe` binary on the server; BasicAuth) | VERIFIED `server/web/api/ffprobe.go` lines 40-60 |
| `-gst` builds only: `/gst/:hash/probe` (container + track list), `/gst/:hash/master.m3u8`, `video.m3u8`, `init.mp4`, `seg/*` — fMP4 HLS. H.264/H.265/AV1/VP9 video is passed through unless `TranscodeH264/H265/...` is set (then `x264enc` Main, `bframes=0`, or a hardware encoder); non-AAC audio is decoded and re-encoded to AAC (`avenc_aac`) | VERIFIED `server/gstreamer/handlers.go` lines 20-28; `server/gstreamer/pipeline_gst.go` lines 455-520, 584, 660-708; `server/gstreamer/config.go` lines 20-44; `server/web/api/gstreamer_doc.go` |
| Standard (non-gst) builds return `built_in: false` / 404 for gst endpoints | VERIFIED `server/web/api/gstreamer_doc.go` descriptions |
| Default server cache 64 MB, `PreloadCache` 50 % | VERIFIED `server/settings/btsets.go` lines 146-147, 202-203 |

CINEDRIVE ships no server URL; the user enters their TorrServer address (project rule).

---

## 3. Comparison matrix

| | RideTube | media-client | IterioDev drplay / camcluster | mgu-lampa bridge |
|---|---|---|---|---|
| Video decode | HW MSDK (H.264, VP9) | SW WASM h264bsd (Baseline only) | SW FFmpeg (drplay); HW MSDK + SW FFmpeg fallback (camcluster) | n/a (Chromium) |
| Container | none (Python pre-demux to Annex-B + index) | MPEG-TS (HLS) | camera RTP / recorder clips | n/a |
| Audio to speakers | BMW MediaPlayer `playFile` (m4a), via SOME/IP from root | BMW MediaPlayer `playFile` (growing ADTS), via OAP app signals; optional SmartX ALSA | none | SmartX ALSA `CarLifeMedia` |
| Master clock | MediaPlayer `currentItemTime` events → extrapolated | MediaPlayer `currentItemTime` poll 2 s, 250 ms threshold | n/a | none |
| Seek | keyframe-before + decode-to-target, `setTime` | restart server transcode | n/a | n/a |
| Memory | ≤ ~48 MiB window in 256 MB tmpfs; ytdec ~30 MB RSS | ≤ 600 MB on flash; 4 segments RAM | 220 MB ring (driverec-rx) | 60 ms PCM |
| Process / uid | root daemon; ytdec root (or nobody); fetch uid for internet | app uid; airplay backend as app uid | root → uid 3912 (drplay); root (camcluster) | unprivileged, SmartX lock gid |
| Car-proven | Yes (G05, P18_23w44) | MediaPlayer + cluster video yes; SmartX no | Yes (drplay iD7/iD8; camcluster iD7 cluster) | No |
| License for us | study only | MIT parts reusable | study only | MIT reusable |

---

## 4. What torrent MKV/MP4 really contains, and what each path can do

Typical torrent files (INFERRED from common release practice; no reference measures it): MKV with
H.264 High or HEVC Main/Main10 (often 10-bit, sometimes HDR), audio AAC, AC-3, E-AC-3, DTS (core or
DTS-HD MA), often several audio tracks, SRT/ASS/PGS subtitles. MP4 releases are mostly H.264 + AAC.

| Stream | SW FFmpeg in a native process | HW MSDK on the unit | WASM h264bsd in Node 8 | BMW MediaPlayer (`playFile`) | SmartX PCM |
|---|---|---|---|---|---|
| H.264 High 720p | INFERRED feasible (libavcodec, 2-4 threads on 4 Apollo Lake cores; cost UNKNOWN, measure) | **VERIFIED** 30 fps at ~17 % of a core (RideTube) | **No** (Baseline only, VERIFIED) | n/a | n/a |
| H.264 High 1080p | INFERRED marginal in SW | **VERIFIED** 1080p25 High+B → 720p, 15 % of a core | No | n/a | n/a |
| HEVC 8-bit 720p/1080p | INFERRED: 720p maybe, 1080p unlikely real-time in SW on Apollo Lake | **UNKNOWN**: needs an MSDK HEVC decode plugin in `plugins.cfg`, or VA-API HEVC profile via libva 1.x; neither is documented for this unit | No | n/a | n/a |
| HEVC 10-bit / HDR | INFERRED not real-time; tone-mapping out of scope | UNKNOWN (Main10 support depends on driver; MGVF takes 8-bit I420 only, VERIFIED PROTOCOL.md) | No | n/a | n/a |
| AAC-LC stereo | trivial | n/a | n/a | **VERIFIED** works (m4a: RideTube; ADTS growing file: media-client) | decode then PCM (receiver.c precedent, not car-proven) |
| AAC 5.1 | decode + downmix | n/a | n/a | UNKNOWN whether MediaPlayer plays multichannel AAC | downmix to 2 ch |
| AC-3 / E-AC-3 | FFmpeg `ac3`/`eac3` decoders (LGPL; patent status needs the legal review in `docs/LICENSE_AUDIT.md`) | n/a | n/a | UNKNOWN (never tested in refs) → plan: transcode to AAC on the car | decode + downmix → PCM |
| DTS / DTS-HD | FFmpeg `dca` decoder (core; HD extensions decoded to core quality) — legal review needed | n/a | n/a | UNKNOWN → transcode | decode + downmix → PCM |
| Opus/Vorbis/FLAC | FFmpeg decoders | n/a | n/a | UNKNOWN | decode → PCM |

Server-side escape hatch (optional, user's own server): a TorrServer `-gst` build can remux MKV to
fMP4 HLS and convert any audio to AAC; with `TranscodeH265` enabled it also converts HEVC to H.264
(VERIFIED code paths, §2.5). This depends on the user's server build and CPU and is not an MVP
requirement.

---

## 5. Recommendation for the CINEDRIVE MVP player

Scope of the MVP: H.264 (+ AAC) in MP4 or MKV, streamed over HTTP Range from the user's TorrServer,
up to 720p output on the 1920x720 display.

### 5.1 Decision summary

| # | Decision | Why |
|---|---|---|
| D1 | **Native C player process `cinedrive-playerd`** shipped as an mgu-deploy tool; the Node 8 UI app only controls it. No WASM decoder. | WASM h264bsd is Baseline-only (VERIFIED); a Node 8 WASM build of a High-profile decoder would run without SIMD/threads on the UI thread (INFERRED too slow, and it would starve the UI as media-client's 25 ms slicing shows). |
| D2 | **Demux + network + audio decode: FFmpeg (LGPL build, static, `--disable-everything` + an allow-list)**: demuxers `matroska`, `mov`; parsers `h264`, `hevc`, `aac`, `ac3`, `dca`; decoders `h264`, `aac`, `ac3`, `eac3`, `dca` (subject to legal review), `opus`; bsf `h264_mp4toannexb`, `hevc_mp4toannexb`; encoder `aac` (for the MediaPlayer fallback below); no FFmpeg network protocols (our own HTTP client feeds a custom `AVIOContext`). | Proven packaging precedent: media-client `tools/airplay/src/build.sh` lines 22-24 and IterioDev's LGPL static libavcodec (VERIFIED). Own AVIO gives us control of Range, timeouts, reconnect and RAM caps. |
| D3 | **Video decode: hybrid, hardware first.** Primary: Intel MSDK on the unit's `libmfxhw64.so` (dlopen; Intel `mfx` headers are MIT), written by us (RideTube's `decoder_msdk.*` is GPL-3.0 → study only). Fallback: libavcodec software H.264 (frame threads = 2) when MSDK init fails. HEVC: enabled only if the validation checklist (§9) finds an MSDK HEVC plugin or a usable VA-API HEVC profile; otherwise refused at preflight with a clear message. | MSDK H.264 is car-proven at low CPU (VERIFIED §2.1); "msdk/ffmpeg/auto" is an established pattern (VERIFIED §2.3). |
| D4 | **Video output: MGVF file `/dev/shm/mgu-video-cinedrive`, 3 slots, I420, BT.709 limited (read VUI; BT.601 for SD), frame size = picture size capped at 1280x720 (or 1920x720 for 1080p sources if CPU allows)**; the app draws op 19. | VERIFIED renderer protocol; 1280x720x3 = 2.6 MiB ≪ 12 MiB per-app limit. |
| D5 | **Audio, MVP primary: BMW MediaPlayer `OapGenericMedia` driven by the UI app** (AudioManager `CommandControl` connect `OAPGenericMedia` → `MediaSink_Front`, then `playFile`), fed with an **ADTS AAC file written by the player** in a tmpfs: AAC tracks are remuxed (no re-encode); AC-3/E-AC-3/DTS/other tracks are decoded, downmixed to stereo 48 kHz and re-encoded to AAC-LC 160-192 kbit/s by the player. | The only car-proven audio path (two independent projects, VERIFIED §2.1/§2.2). No root needed when the OAP app does the SOME/IP calls (media-client precedent). Gives the car's own volume, source label, cluster media display. |
| D6 | **Audio, experimental secondary: SmartX ALSA PCM written by the player** (`plug:smartx:CarLifeMedia_CF_48_STEREO`, AudioManager source 287 → sink 1024, reusing mgu-lampa's lock/gid logic), behind a setting, off by default until hardware validation passes. Promote to primary if validated, because it gives exact sync (`snd_pcm_delay`), instant seek and no file-reopen gaps. | Not car-proven anywhere (VERIFIED §2.4), so it cannot be the MVP default. |
| D6 (0.1.7) | **Promoted by the owner** (ADR-0004 revision 5): direct PCM is the **only** route for the film's sound, with two compiled-in devices: `media_sink` (`smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`, 8 ch, as media-client) first, `carlife` (the device above) second; no setting, no fallback to MediaPlayer. | Still not car-proven for us; owner's decision (no over-insurance). PLAYER.md §4.3b. |
| D7 | **Master clock = audio.** MediaPlayer route: `currentItemTime` subscription (event, as RideTube; fall back to 500 ms polling) → `clock <elapsed_ms> <mono_ms>` to the player, extrapolated on CLOCK_MONOTONIC, re-anchored when drift > 120 ms (RideTube style, not media-client's 250 ms/2 s polling). PCM route: player-internal clock = last written pts − `snd_pcm_delay`. Video shows a frame when `pts ≤ pos + 8 ms`, drops when > 2 frame durations late (RideTube rule). Add a user "A/V offset" setting (±500 ms, 20 ms steps) because MediaPlayer/AVB output latency is UNKNOWN. | VERIFIED patterns; offset needed because the MediaPlayer reports position, not presentation latency (INFERRED). |
| D7 (0.1.7) | **Implemented for PCM**: heard = written − `snd_pcm_delay`, the film clock slews to it by 1/8 and snaps after two readings over `max(80 ms, 2 periods)`; the free monotonic clock runs while nothing consumes. The user offset setting is **not** made: a compiled-in per-route offset (0 for both until a car report). | PLAYER.md §5 / §4.3b; desk: integration case `pcm_clock_follows_audio` (FAKE device at ±20000 ppm). |
| D8 | **Video gated by parking**, audio continues (podcast mode like RideTube; strict gate like media-client `parkgate.js`: speed < 1 km/h fresh and selector P, unknown = driving). Video off → player sends `video 0` (closes decoder session after 60 s like ytdec to save the ~4 % idle cost). | VERIFIED precedents; safety requirement. |
| D9 | **Process model:** one long-running systemd tool unit, non-root dedicated uid `cinedrive-player`, `SupplementaryGroups=video` (render node), plus the SmartX lock gid only when D6 is enabled; registered as an internet uid via `component.json` `"internet": true, "uids"`; `NoNewPrivileges=yes`, `MemoryMax=320M` (or `MemoryLimit=` on the unit's systemd), `LimitCORE=1`, `PR_SET_DUMPABLE 0`. MGVF ownership: see §5.5. | mgu-uplink only lets listed uids out (VERIFIED); `/dev/dri/renderD128` is `root:video 0660` (VERIFIED). |
| D9 (0.1.7) | The SmartX gid is conditional on the `mgu_alsa` group only (no setting): when `/etc/group` has one usable line it is the player's **primary** gid plus `--smartx-gid` (ADR-0024 revision 0.1.7). | Without it `carlife` cannot open and `media_sink` only on an existing lock. |
| D10 | **IPC:** UI app ↔ player over a unix socket `/run/cinedrive/player.sock` (`<app uid>:root 0600` like RideTube's `ctl.sock`), newline-delimited JSON, versioned (`hello` with `proto` and `caps`). Spec in §7. | VERIFIED RideTube pattern; JSON lines are trivial in Node 8. |

### 5.2 Why not the alternatives

- **Pure WASM in Node 8** (media-client style): Baseline only; torrent H.264 is High profile
  (INFERRED); decoding on the UI thread competes with the renderer protocol's 1 message/s liveness
  rule (VERIFIED §1). Rejected.
- **Pure software FFmpeg player** (drplay style): viable for 720p H.264 (INFERRED), but wastes CPU that
  RideTube shows MSDK saves (15-17 % vs an unmeasured but certainly higher SW cost) and leaves HEVC
  impossible at 1080p. Kept only as fallback.
- **Copying RideTube's ytdec**: GPL-3.0; `docs/LICENSE_AUDIT.md` decides study-only under MIT. We
  re-implement the MSDK decode loop from Intel's MIT headers and public MSDK API documentation.
- **MediaPlayer playing the HTTP URL directly**: rejected; media-client reports it "rejects every URL"
  (VERIFIED `README.md`).
- **TorrServer `-gst` HLS as the default source**: depends on a special server build and server CPU;
  keep as an optional Phase-2 source type ("server transcode") for HEVC/DTS files.

### 5.3 Pipeline (MVP)

```
TorrServer (user URL)
   │ HTTP/1.1 GET Range (own client, keep-alive, 1-2 MiB requests)
   ▼
[net] RAM ring cache (bounded) ──► custom AVIOContext (read/seek)
   ▼
[demux] libavformat matroska|mov ──► packet queues (bounded by time and bytes)
   ├── video pkts ──► h264_mp4toannexb ──► MSDK decode (+VPP scale) ─┐  or libavcodec SW
   │                                                              ▼
   │                              [render] pacing vs master clock ──► MGVF /dev/shm/mgu-video-cinedrive (3 slots)
   └── audio pkts (selected track)
        ├── AAC: ADTS framing (no re-encode) ─────────────┐
        └── AC3/EAC3/DTS/…: decode → downmix 2ch 48k → AAC encode ─┤
                                                         ▼
               tmpfs /run/cinedrive-media/<session>/a-<n>.aac  (rotating files)
                                                         ▼
     UI app (Node 8): AudioManager connect + MediaPlayer.playFile / setTime / PAUSE/PLAY
                    currentItemTime ──► "clock" to the player (master clock)
   (D6 experimental: decode → PCM → ALSA smartx directly in the player; clock = snd_pcm_delay)
```

### 5.4 Memory caps (MVP defaults; all configurable within bounds)

| Buffer | Cap | Rationale |
|---|---|---|
| Network RAM ring (compressed, ahead + behind) | 64 MiB (allowed 32-128); 75 % ahead / 25 % behind; never on flash in MVP | RideTube keeps ~48 MiB in a 256 MB tmpfs (VERIFIED). At 720p ~4-8 Mbit/s, 64 MiB ≈ 60-120 s ahead (INFERRED arithmetic) |
| Pause fetching when `MemAvailable` < 600 MB | hard rule | RideTube rule (VERIFIED) |
| Demux packet queues | video ≤ 6 s or 16 MiB; audio ≤ 10 s or 2 MiB | bounded queues; numbers are INFERRED defaults to tune |
| Decoder surfaces | MSDK `QueryIOSurf` suggestion + 4; SW: frame threads 2 | RideTube/ytdec approach (VERIFIED README "Idle"/decoder notes) |
| MGVF file | 64 + 3 × w×h×1.5 bytes (1280x720: ~3.96 MiB) | renderer protocol (VERIFIED) |
| Audio ADTS files in tmpfs | ≤ 15 min ahead, ≤ 32 MiB total (192 kbit/s ≈ 21 MiB per 15 min); old file deleted after rotation | media-client rotation pattern (VERIFIED) |
| Process RSS target | ≤ 160 MiB steady; cgroup hard limit 320 MiB | ytdec is ~30 MB (VERIFIED); FFmpeg demux/SW fallback adds (INFERRED) |
| tmpfs for audio | dedicated tmpfs `size=64m` mounted by `ExecStartPre` (RideTube pattern) | `/run`, `/dev/shm` have no per-app cap (VERIFIED RideTube README) |

### 5.5 Process, uid and file ownership

- `cinedrive-playerd` runs as its own uid (internet-enabled through mgu-uplink's uid list), groups
  `video` (+ SmartX lock gid only with D6).
- MGVF ownership constraint (VERIFIED PROTOCOL.md): owner must be the app's uid, root or `nobody`.
  A dedicated player uid is none of those. Options, to decide after the validation checklist:
  1. A root `ExecStartPre` creates `/dev/shm/mgu-video-cinedrive` owned by the **app's uid** (read from
     MainApp's `uids.txt`, as media-client's `launch.js` does), group = player gid, mode `0660`; the
     player opens it `O_RDWR|O_NOFOLLOW` without `O_CREAT` and never truncates the inode while
     the renderer reads (ytdec notes the renderer uses `pread`, never `mmap`, so a resize is safe —
     VERIFIED ytdec README "MGVF output"). Whether the renderer accepts mode `0660` is UNKNOWN (the
     doc only names owner rules).
  2. Run the player as the app's uid (media-client airplay model) if the app uid can be granted
     internet through mgu-uplink (UNKNOWN for our install path).
- The audio ADTS files must be readable by the MediaPlayer process (media-client writes them `0644`
  in `/tmp`, VERIFIED `clustervideo.js` line ~424); our tmpfs must be traversable (`0711` dir, `0644`
  files, RideTube uses `0711` for its media tmpfs).
- The UI app owns all SOME/IP (AudioManager + MediaPlayer) calls with the permissions declared in
  its `app.json` (media-client `apps/media/app.json` lines 10-29 declare both interfaces, VERIFIED),
  so no root daemon is needed for audio.

### 5.6 Seek, buffering and reconnect policy

- **Preflight** (state `Resolving`): `HEAD` then a first Range read; probe container and tracks with
  libavformat (`avformat_find_stream_info` bounded to 5 MiB / 3 s). Reject unsupported video codecs
  before any audio starts (error `unsupported_video_codec` with the codec name so the UI can suggest
  another release). Optionally ask TorrServer `/ffp/:hash/:id` when available (VERIFIED endpoint) to
  avoid downloading pieces for probing.
- **MP4 with `moov` at the end**: read the tail with a Range request first (TorrServer serves any range;
  piece fetch latency is swarm-dependent, UNKNOWN).
- **MKV seek**: use Cues (libavformat); if absent, libavformat falls back to scanning — cap it (10 s)
  and report `seek_slow`.
- **Seek execution**: flush queues → Range at the keyframe-before target → decode without display up
  to target (ytdec behaviour) → show target frame at once (also while paused) → MediaPlayer route:
  write a new ADTS file starting at the keyframe's audio pts and `playFile` + `setTime` (or
  `setTime` within the current file when the target is inside it) → resume clock.
- **Buffering thresholds**: start when ≥ 6 s of both tracks are demuxed (RideTube starts at 6 s,
  VERIFIED); enter `Buffering` when video queue < 1 s or audio file lead < 3 s; leave at ≥ 6 s.
- **Reconnect**: on socket error/timeout (connect 5 s, read stall 15 s) or HTTP 5xx: retry the same
  Range with backoff 1, 2, 4, 8 s then every 15 s (RideTube's schedule, VERIFIED) for up to 2 min,
  playing from the ring meanwhile; HTTP 404/410 → `Error(source_gone)`; 401 → `Error(auth)`.
- **MediaPlayer events**: `ITEM_UNPLAYABLE`, `ITEM_BUFFER_UNDERRUN` and the others in RideTube's
  `playbackErrorEvent` enum (VERIFIED `ytd.js` line 1086) map to `Buffering` / one retry / `Error`.

---

## 6. State machine

States (as requested): `Idle, Resolving, Connecting, Buffering, Ready, Playing, Paused, Seeking,
Reconnecting, Ended, Error, Suspended`.

| State | Meaning | Entered from | Exits to |
|---|---|---|---|
| Idle | No session. Decoder closed, MGVF kept (black or last frame), no audio connection | start, `stop`, Ended/Error after `stop` | Resolving (`open`) |
| Resolving | Validate URL, `HEAD`, probe container/tracks, pick tracks, decide decode + audio route | Idle | Connecting; Error (`unsupported_*`, `bad_url`, `auth`) |
| Connecting | Open the streaming Range connection at the start offset; UI acquires the audio route (AudioManager connect) | Resolving | Buffering; Reconnecting (network); Error (`audio_route_unavailable` after 2 tries) |
| Buffering | Filling queues until start threshold; clock frozen; MediaPlayer paused (or not yet started) | Connecting, Playing (underrun), Seeking, Reconnecting | Ready (first time) / Playing (`autoplay`) / Paused (if user paused); Reconnecting; Error |
| Ready | Threshold reached, first frame shown, audio file prepared, not yet started (only when `open` had `autoplay:false`) | Buffering | Playing (`play`), Seeking, Idle (`stop`) |
| Playing | Audio running and clock advancing; video shown if parked | Ready, Buffering, Paused, Seeking | Paused, Seeking, Buffering, Reconnecting, Ended, Error, Suspended |
| Paused | Clock frozen; MediaPlayer PAUSE (or PCM drained/paused); network keeps filling up to the cap; MSDK session closed after 60 s idle | Playing, Ready, Buffering (user pause) | Playing (`play`), Seeking, Suspended, Idle |
| Seeking | Flush, Range at target, decode to target, re-anchor audio | Playing, Paused, Ready | Buffering → previous play/pause intent; Error |
| Reconnecting | Network lost; backoff retries while the ring still plays (if data remains, playback continues and the state is reported as a flag; once the ring is empty it is the state) | Connecting, Buffering, Playing | Buffering (link back), Error (`network` after 2 min) |
| Ended | Demux EOF and both tracks drained (last audio pts reached) | Playing | Idle (`stop`), Seeking (seek back), Resolving (`open` next) |
| Error | Terminal for the session, with `code`, `retriable` | any | Idle (`stop`), Resolving (`open`/retry) |
| Suspended | App left the foreground in a way that requires releasing resources, head unit power state change, the car's audio management took the source away (connection not `CS_CONNECTED`), or a phone call/higher-priority source took the sink | Playing, Paused, Buffering | Paused (on return; never auto-resume audio without user action unless it was an interruption the AudioManager returns), Idle (timeout 10 min → release network and decoder) |

Orthogonal flags (not states): `videoGated` (not parked → video hidden, decoding stopped),
`reconnecting` (link down while ring still plays), `degraded` (SW fallback decoder in use).

Rules:

- Exactly one session at a time; `open` while not Idle implies `stop` first.
- Every transition emits one `state` event with a monotonically increasing `seq`.
- Commands invalid for the current state return `{"ev":"reply","ok":false,"err":"bad_state"}` and do not
  change the state.

---

## 7. IPC protocol (UI app ↔ cinedrive-playerd)

Transport: unix stream socket `/run/cinedrive/player.sock`, owner `<app uid>:root`, mode `0600`; one
client; UTF-8 JSON objects, one per line, max 64 KiB per line; every command may carry `"id"` echoed in
its `reply`. Version handshake first.

Commands (UI → player):

| Command | Fields | Notes |
|---|---|---|
| `hello` | `proto: 1`, `app: "<version>"` | → `hello` event with `proto`, `version`, `caps` (`["msdk","sw","hevc"?,"pcm"?,"mp_audio"]`) |
| `open` | `url` (http/https, user-entered TorrServer stream URL), `startMs`, `autoplay`, `audioTrack` (index or `"auto"` + `lang` preference), `rect: {w,h}`, `fill: bool`, `audioRoute: "mediaplayer"|"pcm"`, `title` (for ADTS/ID3 tag) | URL is never logged in full (host only) |
| `play` / `pause` | – | |
| `seek` | `ms` (absolute) or `deltaMs` | coalesced: only the newest pending seek is executed |
| `stop` | – | → Idle, releases decoder; MGVF kept |
| `selectAudio` | `track` | re-encode/remux restarts from the current pos |
| `video` | `on: bool` | parking gate; off closes the decoder after 60 s |
| `clock` | `elapsedMs`, `monoMs`, `fileId` | MediaPlayer route only: `currentItemTime` forwarded by the UI |
| `audioPlayer` | `state: "playing"|"paused"|"stopped"|"error"`, `err?` | MediaPlayer state/errors forwarded by the UI |
| `offset` | `ms` (−500..500) | A/V offset |
| `stats` | `on: bool` | periodic stats every 2 s |
| `quit` | – | |

Events (player → UI):

| Event | Fields |
|---|---|
| `hello` | `proto`, `version`, `caps` |
| `reply` | `id`, `ok`, `err?` |
| `state` | `seq`, `state`, `reason?`, `flags: {videoGated, reconnecting, degraded}` |
| `info` | `durationMs`, `container`, `video: {codec, profile, w, h, fps, decoder:"msdk"|"sw"}`, `audio: [{index, codec, channels, lang, title, default}]`, `subs: [...]` (listed, not rendered in MVP) |
| `audioFile` | `fileId`, `path`, `startMs` (media time of the file's first sample), `final: bool` | UI calls `playFile(path)` then `setTime(target - startMs)` |
| `audioAppend` | `fileId`, `untilMs` | lead info, lets the UI decide when to rotate (media-client "near the length it saw") |
| `time` | `posMs`, `durationMs`, `bufferedMs` (≤ 4/s, RideTube rate) |
| `buffer` | `pct`, `aheadMs`, `ringBytes`, `kbps` |
| `video` | `w`, `h`, `path` (MGVF), `matrix`, `fill` (UI then sends renderer VIDEO + op 19) |
| `stats` | `decoded`, `shown`, `dropped`, `lateMs`, `cpuPct`, `rssMb`, `netKbps` |
| `ended` | – |
| `error` | `code` (`bad_url`, `auth`, `source_gone`, `network`, `unsupported_video_codec`, `unsupported_audio_codec`, `decoder_init`, `audio_route_unavailable`, `out_of_memory`, `internal`), `retriable`, `detail` (no URLs, no titles) |

Ordering guarantees: `info` before the first `video`/`audioFile`; `state:Playing` only after the UI
confirmed `audioPlayer: playing` (MediaPlayer route) or PCM started.

---

## 8. Proposed minimal component layout (for the implementation plan)

- `native/playerd/` — C11, single binary; threads: net, demux, video decode, audio
  (remux/transcode or PCM), control. Static LGPL FFmpeg (pinned release tag; build script and
  `LICENSE.ffmpeg` shipped; relinkable object files or source offer per LGPL, see
  `docs/LICENSE_AUDIT.md`). MSDK and libva loaded with `dlopen` from the unit (no unit libraries
  redistributed). glibc symbol versions pinned to the unit's (mgu-lampa `audio_bridge.c` shows the
  `.symver` technique, MIT, VERIFIED).
- `units/cinedrive-playerd.service` — as D9; `ExecStartPre` mounts a 64 MB tmpfs
  `/run/cinedrive-media` (RideTube pattern) and prepares the MGVF file (§5.5).
- App side (Node 8): `player_client.js` (socket, JSON lines), `car_audio.js` (AudioManager +
  MediaPlayer; port media-client `oapmedia.js` logic, MIT with notice), `parkgate.js` (MIT, copy
  with notice).

---

## 9. Hardware validation checklist (target: P18_23w24.2-1-5, MGU High)

Run on the target car before committing to D3/D5/D6 defaults. Record results with firmware string
from `/etc/os-release`.

Platform / environment

- [ ] Record `/etc/os-release`, `/proc/cpuinfo` model, core count, `MemTotal`/`MemAvailable` idle.
- [ ] Confirm `mgu-render` 0.6.21 accepts an MGVF file per PROTOCOL.md "Video" (VIDEO + op 19) and
      draws 1280x720 at 30 fps on the 1920x720 screen; check the 1 message/s liveness rule.
- [ ] MGVF ownership: test owner = app uid with mode 0660 and a writer in the group (§5.5 option 1);
      test owner `nobody`.
- [ ] mgu-uplink: the player uid gets LAN + internet egress after install via `component.json`
      `internet`/`uids`; reach a TorrServer on home Wi-Fi and via phone hotspot.

Video decode

- [ ] List `/etc/mediasdk/plugins.cfg` entries (looking for an HEVC decoder plugin) and `/usr/lib/mediasdk/`.
- [ ] Query libva (our own tiny probe calling `vaInitialize`/`vaQueryConfigProfiles` on
      `/dev/dri/renderD128`): H.264 High, HEVC Main, HEVC Main10 present? Driver name/version.
- [ ] MSDK H.264 High 720p30 and 1080p24 (B-frames, CABAC) from MKV: fps, drops, CPU % per core,
      RSS, GPU copy on/off, 30-minute soak (thermal).
- [ ] MSDK HEVC Main 1080p (if a plugin/profile exists): same measurements.
- [ ] SW libavcodec H.264 High 720p (2 threads): fps, CPU, drops — decides whether SW fallback is
      acceptable or must be capped at 480p.
- [ ] SW HEVC 720p (diagnostic only).
- [ ] Decoder session idle cost when paused; close/reopen latency (RideTube: 0.3-1 s).

Audio — MediaPlayer route (D5)

- [ ] From the CINEDRIVE OAP app (non-root): `CommandControl` lists `OAPGenericMedia` and
      `MediaSink_Front`; `connect` succeeds; `MediaPlayer` instance `OapGenericMedia` is available on
      this firmware (RideTube's tested firmware is 23w44; ours is 23w24).
- [ ] `playFile` on a growing ADTS file in our tmpfs (permissions 0711 dir / 0644 file): plays; note
      when it stops (the "length it saw" effect) and the rotation gap duration.
- [ ] `setTime` accuracy and latency; `currentItemTime` event cadence and jitter (subscribe vs poll).
- [ ] End-to-end A/V offset: film a clap-board test clip (screen + speaker) and measure; set the default
      offset accordingly.
- [ ] Multichannel AAC 5.1 via `playFile`: plays? downmixed?
- [ ] AC-3 in an MKV-extracted elementary file via `playFile` (only to know; MVP transcodes anyway).
- [ ] Interruptions: navigation prompt (ducking), phone call, radio/other source selected, voice
      assistant; what `connectionState` / `playerState` do, and does the source come back.
- [ ] Steering wheel next/prev and the cluster media display with ID3/iTunes tags.
- [ ] Transcode cost: AC-3 5.1 / DTS 5.1 → stereo AAC 192k in the player (CPU %).

Audio — PCM route (D6, experimental)

- [ ] SmartX PCMs present: `plug:smartx:CarLifeMedia_CF_48_STEREO`,
      `smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`; which gid owns the
      `/run/smartx/*_p.lock` files.
- [ ] After AudioManager `connect` 287 → 1024 (CarLifeMedia), PCM written by the player is **audible**.
- [ ] `snd_pcm_delay` sanity vs a measured clap-board offset; underrun behaviour.
- [ ] Interruption handling (same list as above) and car volume control on this route.

Network / source

- [ ] TorrServer `/stream/...&play` Range seeks on a well-seeded and a poorly seeded torrent: time to
      first frame, seek latency (MP4 moov-at-end, MKV with and without Cues).
- [ ] Link loss (Wi-Fi off for 30 s, hotspot handover): Reconnecting → recovery without restart.

Lifecycle / safety

- [ ] Park gate: video hidden within 1 tick when speed ≥ 1 km/h or selector leaves P; audio continues.
- [ ] App to background, HMI screen switch, head-unit sleep/wake (Suspended handling), player crash →
      restart (systemd) and UI recovery.
- [ ] Memory: 2-hour playback soak; RSS flat; tmpfs usage bounded; `MemAvailable` stays > 600 MB.
- [ ] Uninstall removes the unit, tmpfs, MGVF file, and leaves no AudioManager connection behind.

---

## 10. Unknowns (to be resolved by §9 or further reading)

1. MediaPlayer/AudioManager availability and identifiers (source 1046 = `OAPGenericMedia`? sink 1024 =
   `MediaSink_Front`?) on firmware `P18_23w24.2-1-5`. Both RideTube (23w44) and media-client resolve by
   name or catalog, which is the approach we copy. (RideTube uses ids 1046/1024; media-client finds the
   source by name: whether these are the same entities is INFERRED, not verified.)
2. HEVC hardware decode on the unit (MSDK plugin or VA-API profile) and Main10 support.
3. Whether FFmpeg's VA-API hwaccel can be built against the unit's libva 1.x API (affects whether we can
   use FFmpeg's hwaccel instead of our own MSDK loop).
4. `currentItemTime` event cadence/jitter and the MediaPlayer → speaker latency (sets the A/V offset).
5. Whether BMW's MediaPlayer accepts multichannel AAC, AC-3 or other codecs in `playFile`.
6. Whether any SmartX PCM route is audible from a third-party process (no reference proves it).
7. Software decode cost of H.264 High 720p and HEVC on this CPU (only MSDK numbers exist).
8. Renderer acceptance of an MGVF file with mode `0660` written by a group member (§5.5).
9. Whether the app uid can be given internet egress (alternative process model §5.5 option 2).
10. TorrServer piece-fetch latency for random seeks (swarm-dependent; affects UX targets).
11. Patent/licensing status for shipping AC-3/E-AC-3/DTS decoders in the EU/other markets — defer to
    `docs/LICENSE_AUDIT.md` legal review.
12. Whether the Video section of PROTOCOL.md read from the kit copies is identical in MGU Render 0.6.21
    as installed on the target.
