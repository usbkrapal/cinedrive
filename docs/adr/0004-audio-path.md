# ADR-0004: Audio path — BMW MediaPlayer with AAC passthrough; transcoding behind a legal gate; PCM experimental

- Status: Proposed
- Date: 2026-12-05
- Related: [PLAYER_RESEARCH.md](../PLAYER_RESEARCH.md) D5-D7; [LICENSE_AUDIT.md](../LICENSE_AUDIT.md) §3.1

## Context

- The only car-proven audio path is BMW MediaPlayer (`OapGenericMedia`) `playFile` on a local file
  after an AudioManager connect; it rejects URLs and keeps the file length seen at open. VERIFIED
  (on-car, reported by RideTube and media-client), PLAYER_RESEARCH §2.1-2.2.
- media-client does the AudioManager/MediaPlayer calls from the OAP app without root (VERIFIED).
- SmartX PCM (`plug:smartx:CarLifeMedia_CF_48_STEREO`, source 287 → sink 1024) was never heard on the
  speakers in any reference (VERIFIED absence), PLAYER_RESEARCH §2.4.
- PLAYER_RESEARCH D5 proposes re-encoding AC-3/E-AC-3/DTS to AAC with an FFmpeg AAC encoder;
  LICENSE_AUDIT §3.1 says "Do not ship an HEVC or AAC encoder" for patent reasons (INFERRED, not legal
  advice). Which codecs MediaPlayer accepts is UNKNOWN (U-A3).

## Decision

- **MVP route**: the UI app performs AudioManager connect and drives MediaPlayer (`playFile`,
  `setTime`, pause/play) on rotating ADTS AAC files written by the player into a dedicated tmpfs.
  AAC tracks are **remuxed only**.
- **Master clock = audio**: `currentItemTime` forwarded as `clock` lines, extrapolated on
  CLOCK_MONOTONIC, re-anchored above 120 ms drift; user A/V offset ±500 ms (PLAYER_RESEARCH D7).
- **Non-AAC audio** (AC-3, E-AC-3, DTS, TrueHD, …): in release builds reported as
  `unsupported_audio_codec` and the UI lists other audio tracks of the file if any. The decode +
  downmix + AAC-encode path is implemented behind the compile-time flag `CD_AUDIO_TRANSCODE`
  (default **off**) and enabled only after a recorded legal decision (Phase 10) and a car check of
  U-A3 (if MediaPlayer accepts AC-3 directly, passthrough of AC-3 replaces transcoding).
- **PCM route** (decode in the player → SmartX ALSA) is an experimental setting, off by default, and is
  promoted only if audible on the target car (U-A4). Note: it also needs decoders for non-AAC codecs,
  so the same legal gate applies to those decoders.

## Consequences

- Many torrent releases with only AC-3/DTS audio will not have sound in the MVP. This is stated in the
  UI (codec shown on the sources screen when known) and in release notes.
- No encoder ships until legal review; patent exposure is limited to decoders used.
- Rotation gaps of the MediaPlayer file model remain (media-client reports short gaps).

## Alternatives considered

- Ship the transcoder on by default (PLAYER_RESEARCH D5 as written): conflicts with the licence audit's
  encoder rule. Rejected pending review.
- PCM as default: unproven on any car. Rejected for MVP.
