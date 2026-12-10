# ADR-0006: Licence — MIT for CINEDRIVE, LGPL-2.1 FFmpeg build, clean-room for copyleft references

- Status: Proposed
- Date: 2026-12-05
- Related: [LICENSE_AUDIT.md](../LICENSE_AUDIT.md) §3-6

## Context

- Our prior app mgu-lampa and its upstreams (MGU Browser, idrive7-apps kit outside `kit/renderd`) are
  MIT. VERIFIED, LICENSE_AUDIT §1.
- Lampa is GPL-2.0 (treated as only), RideTube GPL-3.0-or-later, TorrServer/Prowlarr GPL-3.0, Jackett
  GPL-2.0, JacRed AGPL-3.0, IterioDev PolyForm Strict, `kit/renderd` GPL-3.0-or-later. VERIFIED.
- FFmpeg is LGPL-2.1-or-later unless GPL/nonfree/version3 parts are enabled (https://ffmpeg.org/legal.html).

## Decision

- CINEDRIVE is **MIT**. New files carry `SPDX-License-Identifier: MIT`.
- Copy only class A sources (LICENSE_AUDIT §5.1) with notices recorded in `THIRD_PARTY_NOTICES.md` and
  `VENDOR.json` hashes. Class D (Lampa, RideTube, TorrServer, Jackett, Prowlarr, JacRed, hexlay,
  `kit/renderd` code and docs) is study-only: we implement from protocol/API facts with a clean-room
  note per PR. Class E (IterioDev, BMW SDK/fonts/icons, yt-dlp code) is not used.
- FFmpeg: `--disable-everything` + allow-list; never `--enable-gpl`, `--enable-nonfree`; avoid
  `--enable-version3`. If linked statically into `playerd`, publish CINEDRIVE's full source and build
  scripts with each release so users can relink; ship FFmpeg source tarball, version, hash and
  configure line with each release.
- No encoders in release builds until legal review (ADR-0004). Revision (2026-12-09, ADR-0004 revision 3): the
  owner approved FFmpeg's native AAC encoder, libswresample and the LGPL decoders for AC-3, E-AC-3, DTS, TrueHD,
  MP3, MP2, Opus, Vorbis, FLAC, PCM and AAC; still LGPL-2.1 only, no other encoder, no protocols. Licence and patent
  basis: ADR-0033.
- The GPL emulator parts are dev tools, run as separate programs and never shipped in the app.
- Fonts (OFL) and icons (MIT/ISC) ship with their licence texts; generated atlases inherit the font
  licence.

## Consequences

- RideTube's car-proven MSDK decoder cannot be copied; we re-implement from Intel's MIT headers.
- If we later need RideTube code, the only route is a separate GPL-3.0 executable over IPC with its
  source shipped (LICENSE_AUDIT §4), decided in a new ADR.

## Alternatives considered

- GPL-3.0-or-later for the whole project: buys RideTube reuse, loses MIT reuse and still cannot take
  Lampa (GPL-2.0-only). Rejected.
