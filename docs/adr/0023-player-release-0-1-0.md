# ADR-0023: Player release 0.1.0 — release build, sessions, MSDK path, decode caps

- Status: Proposed
- Date: 2026-12-06
- Related: [PLAYER.md](../PLAYER.md) §1, §7, §11; [PLAYER_CLIENT.md](../PLAYER_CLIENT.md);
  [ADR-0003](0003-player-decode-path.md), [ADR-0004](0004-audio-path.md), [ADR-0006](0006-license.md),
  [ADR-0017](0017-player-poc-scope.md) (partly superseded), [ADR-0020](0020-driving-playback-setting.md),
  [ADR-0021](0021-core-api-contract-v1.md); [ARCHITECTURE.md](../ARCHITECTURE.md) §5.3, §7, §9.4

## Context

- Release 0.1.0 (experimental, MGU Store) needs a player binary that can run on the head unit:
  glibc ≤ 2.27 (MGU_COMPATIBILITY §1), LGPL-only FFmpeg, nothing but libc/libm/libpthread/libdl/librt
  as NEEDED, MSDK/libva loaded from the unit at run time.
- ADR-0017 accepted a URL (with userinfo credentials) on the UI socket for the PoC only, until Core
  sessions exist. ADR-0021 / PLAYER_CLIENT.md now define `player-ctl.sock` and `open {session}`.
- The Source Selection Engine in Core needs to know what this player can decode on this unit
  (H.264 / HEVC, hardware or software) before it ranks sources.
- Nothing can be measured on the car in this round. Everything car-specific must fail safe.

## Decision

1. **Release build** (`native/player/release/`): Docker, `ubuntu:18.04` pinned by digest (glibc
   2.27, gcc 7.5). Dynamic executable (PIE, BIND_NOW, RELRO, NX stack), interpreter
   `/lib/ld-linux-x86-64.so.2`, not fully static (dlopen of the unit's MSDK needs the dynamic
   loader). FFmpeg **5.1.11** from the ffmpeg.org release tarball, SHA-256 recorded in
   `release/ffmpeg.lock` (with a provenance note: signature check against FFmpeg's release key at
   pinning time; the build itself checks only the hash, on the host and in the image). One configure line (`release/ffmpeg_configure.sh`):
   `--disable-everything --disable-autodetect --disable-network`, demuxers `matroska,mov,mpegts`,
   parsers `h264,hevc,aac,ac3`, decoders `h264,hevc`, bsfs `h264_mp4toannexb,hevc_mp4toannexb,
   aac_adtstoasc`, no protocols, no encoders, no `--enable-gpl/nonfree/version3`.
   `release/audit_elf.sh` fails the build on GLIBC > 2.27, other NEEDED libs, RPATH, missing
   hardening, linked protocol/encoder/audio-decoder symbols, or CONFIG_GPL/NONFREE/VERSION3 ≠ 0.
2. **AC-3 / E-AC-3 decoders are not compiled** (superseded in 0.1.6 by ADR-0004 revision 3: audio decoders, the AAC encoder and libswresample are compiled, see PLAYER.md §11) (deviation from the task brief, following ADR-0004):
   release builds have no route for decoded audio (no PCM route, no AAC encoder until the legal
   gate), so a compiled decoder would be dead code with patent/licence surface. The `ac3` parser is
   kept so `info` names the codec and `unsupported_audio_codec` is precise. HEVC is compiled but
   **gated at run time** (decision 4).
3. **LGPL-2.1 obligations** (ADR-0006): every release ships, next to the binary, the exact FFmpeg
   source tarball, its configure line, `LICENSE.FFmpeg-LGPL-2.1.txt`, our object files
   (`cinedrive-playerd-objects.tar`) with the exact compile and link lines (`BUILDINFO.txt`) so a
   user can relink against a modified FFmpeg, the separate debug file and `SHA256SUMS`.
   `release/build_docker.sh OUTDIR` is the pipeline entry point (release.yml).
4. **Decode caps**: at start the player probes once: H.264 = `hw` if an MSDK session opens and
   reports H.264, else `sw`; HEVC = `hw` only if MSDK reports HEVC (with the unit's HEVC plugin
   found through `/etc/mediasdk/plugins.cfg`), else `none` (`sw` only with `--sw-hevc`, the owner's
   U-V3 measurement). `hello` (both sockets) and `status` report `caps`, `codecs {h264, hevc}` and
   `hw {ok, reason, api}`. HEVC streams are refused with `unsupported_video_codec` when the caps say
   `none`, exactly as before.
5. **MSDK path**: own decode loop in `src/msdk.c` over the unit's `libmfxhw64.so`, `libva.so.1`,
   `libva-drm.so.1` (all `dlopen`, nothing linked or shipped), written from Intel's MIT Media SDK
   1.x headers (`third_party/mfx`, class A). System-memory NV12 surfaces converted to I420 right
   away. Any hardware failure mid-stream (`AVERROR_EXTERNAL`) reopens the software decoder and
   resyncs video from the previous keyframe; `flags.degraded` tells the UI (true only when the
   probe found hardware for the codec but software decodes: never on software-only machines).
   End of stream drains incrementally, so a full DPB (up to 16 frames) is not lost. After
   `--idle-close-ms` (60 s) with video off the decoder (and its MSDK session) is closed and reopened
   on `video {on:true}`. **Unverified on car**; tested only against `test/fake_msdk.c`.
6. **Sessions complete ADR-0017 §3/§3a**: `player-ctl.sock` (Core uid, `--ctl-peer-uid`) takes
   `session.open {session, url, auth?, title?, ttlMs?}`, `session.revoke`, `status`; ≤ 64 sessions,
   expiry, single use (`bad_session` otherwise). `open` on `player.sock` takes only `session`;
   `open {url}` is a `bad_request`. URL userinfo is refused everywhere (`bad_url` / `userinfo`);
   credentials come only as `auth` fields, are wiped after use and never logged.
   `https://` stays refused (`https_unsupported`): Core must hand out `http://` TorrServer URLs.
   Absolute file paths are accepted only with `--allow-local-files` (tests, emulator).
7. **Audio-master clock (ADR-0004)**: `clock {elapsedMs, monoMs, fileId?}`: with `fileId` the time
   is inside that ADTS file (media = file `startMs` + elapsed); a tick for a deleted file (an old
   MediaPlayer tick racing a seek) is ignored; reply `{applied}`. `audioPlayer {state}` records the
   MediaPlayer state for `status`. Re-anchor threshold 120 ms as before. `monoMs` must be
   CLOCK_MONOTONIC: a tick more than 50 ms ahead of or 2 s behind the player's clock is ignored.
8. **ADR-0020 modes**: the player stays mode-agnostic. The UI drives `video {on}` (park gate /
   armed drive lock), `pause` (mode pause) or `video {on:false}` while playing (audioOnly).
   Fail-safe unchanged: UI disconnect → video off + pause; no UI for 30 s → stop.
9. `mpegts` is added to the container allow-list (TS releases exist; the demuxer is small).

## Consequences

- The release binary is built and audited reproducibly from pinned inputs; whether it runs on the
  unit, whether MSDK opens there, and its CPU cost are UNKNOWN until the hardware checklist is run.
- Many HEVC-only releases are refused unless the unit has an HEVC hardware plugin (U-V1).
- AC-3/DTS-only releases have no sound in 0.1.0 (ADR-0004 unchanged).
- Core must speak `player-ctl.sock` and must not hand out `https://` or userinfo URLs.
- Toolchain images and FFmpeg must be refreshed deliberately (new lock entry, new audit run).

## Alternatives considered

- Fully static (musl or static glibc): cannot `dlopen` the unit's glibc-linked MSDK and libva.
- Cross toolchain with a glibc 2.27 sysroot: equivalent result, more moving parts than a pinned
  Ubuntu 18.04 image.
- FFmpeg 4.x (contemporary with glibc 2.27): older; 5.1 LTS matches the PoC's API and gets fixes.
- Compile AC-3/E-AC-3 decoders "for later": rejected (decision 2).
