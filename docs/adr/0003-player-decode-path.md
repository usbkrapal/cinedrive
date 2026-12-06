# ADR-0003: Player decode path — MSDK hardware first, libavcodec software fallback, HEVC gated

- Status: Proposed
- Date: 2026-12-05
- Related: [PLAYER_RESEARCH.md](../PLAYER_RESEARCH.md) D1-D4, §9; [ARCHITECTURE.md](../ARCHITECTURE.md) §7

## Context

- RideTube decodes H.264/VP9 on the unit's Intel MSDK (`libmfxhw64.so`, API 1.24, over `libva.so.1`
  on `/dev/dri/renderD128`) at about 17 % of a core for 720p30. VERIFIED (on-car, reported),
  `CD/JustAnotherPU_ridetube/native/ytdec/README.md`. Its code is GPL-3.0 (study only).
- WASM h264bsd (media-client) is Baseline-only; torrent H.264 is typically High profile (INFERRED).
- Only a VP9 MSDK plugin is seen in `plugins.cfg`; HEVC hardware decode is UNKNOWN (U-V1).
- Torrent containers are MKV/MP4 served over HTTP Range by TorrServer `/stream` (VERIFIED,
  API_COMPATIBILITY §1.4).

## Decision

- Native C11 process `cinedrive-playerd` (no WASM).
- Demux with a static LGPL FFmpeg subset (`matroska`, `mov` demuxers; `h264`/`hevc`/`aac` parsers;
  `h264_mp4toannexb`, `hevc_mp4toannexb` bsfs) over a custom `AVIOContext` fed by our own HTTP client.
  No FFmpeg network protocols.
- Video decode order: **MSDK** via `dlopen` (own loop from Intel's MIT headers) → **libavcodec SW
  H.264** fallback with the `degraded` flag.
- **HEVC** is enabled only if the Phase 0/2 probes find a hardware path (MSDK plugin or VA-API HEVC
  profile) or SW HEVC measures acceptable; otherwise preflight returns `unsupported_video_codec` with
  the codec name and the UI suggests another release (sources screen can sort H.264 first using
  probe/title codec info, API_COMPATIBILITY §5).
- AV1, 10-bit, HDR: refused at preflight in v1.
- Output: MGVF 3 slots, I420, BT.709 limited (BT.601 SD), ≤ 1280x720.

## Consequences

- Many HEVC releases will be refused if no hardware path exists: a product risk stated in release notes.
- We write and maintain an MSDK decode loop (clean-room from Intel docs/headers).
- Static FFmpeg imposes the LGPL relink duty (ADR-0006).

## Alternatives considered

- Copy RideTube `ytdec` (GPL-3.0): would force GPL or a separate GPL helper. Rejected for v1; the
  separate-executable route stays possible (LICENSE_AUDIT §4).
- Pure SW FFmpeg: simpler, but CPU cost unknown (U-V3) and HEVC 1080p unlikely. Kept as fallback.
- TorrServer `-gst` HLS transcoding as default: needs a special server build. Deferred to post-MVP as an
  optional "server transcode" source.
