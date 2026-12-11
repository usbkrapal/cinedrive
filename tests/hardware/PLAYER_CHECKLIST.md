# Hardware validation checklist: cinedrive-playerd

**Run only with the car owner's explicit permission, by a person at the car.** Nothing in this
repository connects to a head unit; no tool here runs these steps automatically. The player (dev
build and the release 0.1.0 binary) was only built and tested in Docker on a laptop ([docs/PLAYER.md](../../docs/PLAYER.md)); every item
below is **UNKNOWN until a human runs it on the target car and records the result**.

Target: BMW iDrive 7 MGU High, firmware `P18_23w24.2-1-5` (record the real string). Background and
sources: [PLAYER_RESEARCH.md](../../docs/PLAYER_RESEARCH.md) §9-10,
[MGU_COMPATIBILITY.md](../../docs/MGU_COMPATIBILITY.md), [ARCHITECTURE.md](../../docs/ARCHITECTURE.md) §3, §7.

## 0. Safety and ground rules

- [ ] Owner has agreed to this session, in writing or message, naming the date and what is tested.
- [ ] Car parked, selector in P, parking brake on, outdoors or ventilated if the engine runs; no
      driving during or between steps. Video steps only while parked (park gate, ARCHITECTURE §9.5).
- [ ] Battery: engine running or a charger connected for sessions over 15 min (head unit stays awake).
- [ ] A recovery plan exists: how to uninstall CINEDRIVE and restore the unit (MGU_COMPATIBILITY:
      an app that exits unexpectedly twice is uninstalled; a stopping service can make the lifecycle
      manager reboot the head unit).
- [ ] Only read-only inspection commands until §2; no edits to system files, no remounts, no
      changes to other apps or BMW services. Do not copy BMW libraries off the unit.
- [ ] Use only synthetic test clips (`native/player/test/gen_media.sh`) or media the owner has the
      right to play. No content sources are preset anywhere.
- [ ] Logs captured from the unit must be checked for URLs, credentials and personal data before
      they leave the car owner's hands.

Record for every session:

| Field | Value |
|---|---|
| Date, place, who ran it | |
| Car model / build year | |
| `/etc/os-release` (firmware string) | |
| `mgu-render` version | |
| CINEDRIVE commit and player build id (`cinedrive-playerd --version`, SHA-256 of the binary) | |
| Release-build toolchain id (`cinedrive-playerd-BUILDINFO.txt`: base image digest, FFmpeg version + configure line) and the binary's line in `cinedrive-playerd-SHA256SUMS` | |
| `hello` of the player on the unit (`caps`, `codecs`, `hw.reason`, `hw.api`), via Core's `status` / diag | |

## 1. Platform and ABI (read-only)

- [ ] `uname -a`; `/proc/cpuinfo` model name and core count; `MemTotal` / `MemAvailable` at idle.
- [ ] glibc on the unit: `ldd --version` (expect 2.27, MGU_COMPATIBILITY).
- [ ] On the **laptop**, for the release binary (`dist/cinedrive-playerd-x86_64`, built by
      `native/player/release/build.sh`): `sh native/player/release/audit_elf.sh dist/cinedrive-playerd-x86_64`
      passes (max `GLIBC_2.27` since 0.1.6 — libm's `expf`/`logf`/`powf`/`log2f`/`exp2f` of the audio code;
      0.1.5 needed 2.17; ≤ 2.27 required; NEEDED libc, libdl, libm,
      libpthread only; MSDK/libva are dlopened). The Debian dev binary (`build/docker/`) is expected
      to **fail** this (glibc 2.36): never install it on the car.
- [ ] The SHA-256 of the binary on the unit equals the line in `cinedrive-playerd-SHA256SUMS`.
- [ ] On the unit: `/lib/ld-linux-x86-64.so.2` exists (the binary's interpreter); `ldd
      /path/to/cinedrive-playerd` resolves everything, no "not found", no "version `GLIBC_2.xx' not found".
- [ ] `cinedrive-playerd --version` runs as the player uid and exits 0.

## 2. Video decode probes

- [ ] `cat /etc/mediasdk/plugins.cfg`; `ls -l /usr/lib/mediasdk/` — is there an HEVC decode plugin
      (only a VP9 one is documented, PLAYER_RESEARCH §1)?
- [ ] `ls -l /dev/dri/`; owner/mode of `renderD128` (documented `root:video 0660`); the player uid's
      groups include `video`.
- [ ] Present libraries: `ls -l /usr/lib*/libmfxhw64.so* /usr/lib*/libva.so* /usr/lib*/libva-drm.so*`.
- [ ] VA-API profiles via our own probe (TODO: a small `vaInitialize` + `vaQueryConfigProfiles` tool,
      not written yet): H.264 High, HEVC Main, HEVC Main10 present? driver name/version.
- [ ] Player start-up probe (docs/PLAYER.md §4.4), from the player's `hello` / `status` and its log
      line `decoders: h264 …, hevc …, hw …`: `hw.ok` true? if not, which `hw.reason`
      (`no_library`, `missing_symbol`, `no_device`, `va_display`, `va_init`, `mfx_init`,
      `set_handle`)? `hw.api` (expected 1.24 per RideTube)? `codecs.h264` = `hw`?
- [ ] MSDK H.264 playback of a synthetic 720p30 clip: `info.video.decoder` `hw`,
      `flags.degraded:false`, picture correct (no green frames, no colour shift: NV12 → I420 copy),
      `status.frames.shown` ≈ 30/s, no `decoder_init` error, no fallback during 10 min.
- [ ] Seek and pause/resume on the MSDK path (decoder `Reset`): correct frame after seek, no hang.
- [ ] End of stream on the MSDK path with video on: the last frames are shown and `Ended` comes
      (incremental drain; also try a clip whose SPS has no VUI `max_dec_frame_buffering`, e.g. a
      camera or phone recording, where the decoder may hold a full DPB).
- [ ] `--hw off` run: `flags.degraded:false` (software is expected there).
- [ ] Forced fallback: start the player with `--hw off` and compare CPU (§5); a hardware failure
      mid-stream (if one can be provoked safely, e.g. a clip that changes resolution) continues in
      software with `flags.degraded:true`.
- [ ] Idle close: with video off for > 60 s, `status.decoderOpen` false and the player's CPU drops;
      video on again shows the current frame within about one GOP.
- [ ] HEVC: `codecs.hevc` reported by the probe (`hw` only if the unit's `plugins.cfg` lists the
      HEVC decoder plugin and MSDK accepts it). HEVC gate decision recorded (ADR-0003): hardware
      path yes/no; if no, optionally measure SW HEVC 720p with `--sw-hevc` (U-V3) in a test build.

## 3. Renderer acceptance of the MGVF frame file

The renderer accepts a regular file owned by the app's uid, root or `nobody` (VERIFIED in the kit's
PROTOCOL.md); whether it accepts group-writable 0660 written by another uid is **UNKNOWN (U-V4)**.

- [ ] File created by the supervisor: owner = app uid, group = player gid, mode 0660; player started
      with `--no-create-mgvf`. The app sends VIDEO + op 19: picture shows? renderer log errors?
- [ ] Same with owner `nobody`, mode 0644, written by a `nobody` process (ARCHITECTURE §7.6 fallback).
- [ ] Negative check: owner = player uid → renderer refuses (expected ERROR, app stays connected).
- [ ] 1280x720 at 30 fps on the 1920x720 screen: smooth? tearing? (3 slots, write order slot → seq.)
- [ ] BT.709 limited vs BT.601 clips look right (no crushed blacks or washed-out colours).
- [ ] App keeps the 1 message/s liveness rule while video runs (no 3 s hide).
- [ ] Video memory limits: one 1280x720 video counts 2.6 MiB of the 12 MiB per app.

## 4.0 Film sound as PCM into SmartX (0.1.7, ADR-0004 revision 5)

Only a human in the car can say whether anything is **audible**; the lines below say what the player did.

- [ ] Player log `pcm: open route=<media_sink|carlife> device=<…> ch=<8|2> buffer_ms=.. period_ms=.. lock=<missing|ok|made|foreign> gid=..`
      once per open; note the route the car took, the lock state and the gid.
- [ ] Player log `pcm: stats written= silence= late= xruns= starves= stalls= snaps= delay_ms= drift_ms=` every 10 s
      while the film plays: `written` grows by about 480000 per 10 s; xruns/starves/stalls stay 0 in steady play; note
      `delay_ms` (the device delay) and `drift_ms`.
- [ ] On pause, seek and the end: the device is dropped (no `written` growth while paused) and kept open (no new
      `pcm: open` after a resume).
- [ ] Any `audioOut failed <reason> err=<n> lock=<…>` event / `pcm try: <dev> <reason>/<err|detail>` report line: the
      reason, for each route tried.
- [ ] Launcher: `cinedrive-launch --check` `smartxGid` / `smartxWhy`; status.json `audio {group, gid, smartxPlugin}`;
      `id` of the running player (`/proc/<pid>/status` `Gid:` and `Groups:`): primary gid = `mgu_alsa` when present.
- [ ] `ls -ln /run/smartx` before and after the first film: which lock files exist, their owner, group and mode
      (`smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock` is an INFERRED name).
- [ ] The card: `card-<n>.aac` in `/run/cinedrive-media/<session>/` while playing on `media_sink`; gone after stop.
- [ ] CarLife spoof (`carlife` only): report `carlife spoof=on`; after leaving the player the source 287 availability
      is back to what it was (the car's CarLife menu unchanged).

## 4. Audio through BMW MediaPlayer (ADR-0004; 0.1.4-0.1.6, kept in the code, unused by the 0.1.7 UI)

- [ ] From the CINEDRIVE app (non-root): AudioManager `CommandControl` lists `OAPGenericMedia` and
      `MediaSink_Front`; `connect` succeeds; MediaPlayer `OapGenericMedia` exists on this firmware.
- [ ] Player media dir on a tmpfs (`/run/cinedrive-media`, dir 0711, files 0644): `playFile` on an
      ADTS file written by the player plays audibly.
- [ ] Growing file: the player keeps appending; note when playback stops (the "length seen at open"
      effect) and measure the rotation gap at a 60 s chunk.
- [ ] `setTime` accuracy/latency after a seek (`audioFile.startMs` + target).
- [ ] `currentItemTime` cadence and jitter (event vs 500 ms poll); forwarded as `clock {elapsedMs,
      monoMs, fileId}`; the player re-anchors only above 120 ms (check `status.posMs` and
      `status.clock {applied, ignored}`; `ignored` should only grow right after a seek; if it grows
      all the time the UI's `monoMs` is not CLOCK_MONOTONIC or the ticks arrive > 2 s late).
- [ ] End-to-end A/V offset with a clap-board clip (screen + speaker filmed); set the default `offset`.
- [ ] AAC 5.1 file: plays? downmixed? (decides whether multichannel AAC needs handling).
- [ ] Interruptions: navigation prompt, phone call, radio selected, voice assistant: what happens to
      the connection; the UI sends `suspend` / `resume`; no auto-resume of sound without the user.
- [ ] Steering-wheel next/prev and the cluster media display (title tags are not written yet).

## 5. CPU, memory and thermal (software decoder PoC, then MSDK)

Measure with the player's own stats and `/proc` only (`top -b -d 2 -p <pid>`, or sample
`/proc/<pid>/stat` utime+stime and `/proc/<pid>/status` VmRSS/VmHWM every 2 s).

- [ ] SW H.264 High 720p30 (synthetic clip, 2 frame threads): % of one core, frames shown vs dropped
      (`status.frames`), RSS. Decides whether the SW fallback is acceptable or must be capped at 480p.
- [ ] SW H.264 1080p25 scaled to 720p: same.
- [ ] MSDK H.264 720p30 / 1080p25 (release binary, `codecs.h264:"hw"`): same, plus the NV12 → I420
      copy cost (perf top or CPU with video on vs off).
- [ ] Whole-system load with the UI app and renderer running (`% of 400`).
- [ ] 30-minute soak: RSS flat, no growth of `/run/cinedrive-media`, no thermal throttling.
- [ ] 2-hour soak: `MemAvailable` stays above 600 MB.
- [ ] Idle cost while paused and with video off (decoder idle).

## 6. Network and source

- [ ] The player uid reaches the user's TorrServer on home Wi-Fi and via a phone hotspot after the
      `component.json` `internet` + `uids` registration (mgu-uplink); root and other uids do not.
- [ ] `/stream/...&play` Range playback: time to first frame; seek latency for MP4 with moov at the
      end, MKV with and without Cues, on a well-seeded and a poorly seeded torrent.
- [ ] Link loss (Wi-Fi off 30 s, hotspot handover): `flags.reconnecting`, recovery without restart,
      `network` error after 2 minutes.
- [ ] Logs on the unit show the host only (no path, query, userinfo, headers).

## 7. Lifecycle and safety

- [ ] Park gate: video off within one tick when speed ≥ 1 km/h or the selector leaves P; audio
      continues only per the setting (ADR-0020); unknown signals = driving.
- [ ] ADR-0020 modes with the real player (parked, simulated by the UI's test switch only if one
      exists; never by driving for the test): «Пауза» → frames stop and sound pauses; «Только звук» →
      no frames, sound and `time` continue, decoder closed after 60 s; back to parked → current
      frame, no audio gap. «Видео в движении» is tested only by the owner per ADR-0020.
- [ ] Sessions: Core opens a session on `player-ctl.sock`, the UI plays it; a reused or expired
      token gets `bad_session`; `player-ctl.sock` refuses the app uid and `player.sock` the Core
      uid (peer checks with the real uids).
- [ ] App to background / HMI screen switch / head-unit sleep and wake: player suspended or stopped,
      UI recovers, no crash of the UI app (two crashes uninstall the app).
- [ ] UI disconnects: player turns video off and pauses; stops after 30 s without a client.
- [ ] Player crash (kill -SEGV in a test build): supervisor restarts it, no core file is written,
      UI shows an error and recovers.
- [ ] Uninstall removes the unit files, the tmpfs, the MGVF file and leaves no AudioManager
      connection behind.

## 8. Result log

| Item | Result (pass / fail / n.a.) | Measured value | Notes, log excerpt (redacted) |
|---|---|---|---|
| | | | |

Results go into `docs/PLAYER.md` §10 and the relevant ADRs as **VERIFIED (on-car, <date>, <car>)**,
written by the person who ran them.
