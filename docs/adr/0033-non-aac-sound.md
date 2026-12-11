<!-- SPDX-License-Identifier: MIT -->
# ADR-0033: Films with AC-3, E-AC-3, DTS and other non-AAC sound play (0.1.6)

- Status: Accepted (owner's decision, 2026-12-09). **Desk only: nothing here was run on a car.**
- Related: [ADR-0004](0004-audio-path.md) revision 3 (the player side), [ADR-0006](0006-license.md),
  [ADR-0023](0023-player-release-0-1-0.md), [LICENSE_AUDIT.md](../LICENSE_AUDIT.md) §3.1,
  [PLAYER.md](../PLAYER.md) §4.3a and §11, [PLAYER_CLIENT.md](../PLAYER_CLIENT.md), [SELECTION.md](../SELECTION.md) §2

## Context

- On the car, 0.1.5 refused a film whose only sound was AC-3: `player.error:unsupported_audio_codec [ac3]`
  (reported by the owner). Many releases, Russian dubbings above all, carry only AC-3, E-AC-3 or DTS.
- The only sound path known to work in the car is BMW MediaPlayer playing finished AAC (ADTS) files
  (ADR-0004 revision 2). Whether MediaPlayer takes AC-3 or DTS itself is UNKNOWN (U-A3), and the direct-sound
  route (PCM) is a separate prototype for a later release.
- Until now the release FFmpeg had no audio decoder and no encoder: LICENSE_AUDIT §3.1 said "do not ship an
  AAC encoder" for patent reasons, and ADR-0004 kept the transcode path behind a legal gate.

## Decision

1. **Owner's decision.** Films whose sound is AC-3, E-AC-3, DTS or another common non-AAC codec must play in the
   next release (0.1.6). The player decodes such a track, mixes it to stereo, resamples it to 48 kHz and encodes
   AAC-LC with FFmpeg's own AAC encoder (ADR-0004 revision 3, PLAYER.md §4.3a). AAC tracks are still copied.
2. **The sound path to the car does not change.** Finished ADTS AAC files played by BMW MediaPlayer, cut and
   rotated as before; every silence rule (ADR-0004 point 7, ADR-0020, the must-be-silent state machine) applies
   unchanged. The app does not know whether a file was copied or made.
3. **What the release FFmpeg gains** (exact list in THIRD_PARTY_NOTICES.md and `ffmpeg_configure.sh`, checked
   by the release audit in the binary and in FFmpeg's build config): the decoders `ac3`, `eac3`, `dca` (DTS core,
   also the core of DTS-HD), `truehd`, `mp3float`, `mp2float`, `opus`, `vorbis`, `flac`, `aac`, eleven `pcm_*`
   decoders; their parsers; the encoder `aac` (FFmpeg's native one); `libswresample`. Nothing else.
4. **Licence basis.** All of it is LGPL-2.1-or-later code of the FFmpeg 5.1.11 already shipped. The build stays
   **LGPL only**: no `--enable-gpl`, no `--enable-nonfree`, no `--enable-version3`, no external libraries (no
   libfdk-aac, which is nonfree), no network protocols, no muxers, no other encoder. The LGPL duties are the ones
   already met for 0.1.x: unmodified source tarball, configure line, object files and link line for relinking
   (ADR-0023, PLAYER.md §11), full licence text in `licenses/FFmpeg-LGPL-2.1.txt`, notice in
   THIRD_PARTY_NOTICES.md.
5. **Patent basis (the owner's call, recorded here; not legal advice).** The owner's note: the AC-3 and DTS
   (core) patents have expired. MP3 patents expired in 2017; Opus, Vorbis and FLAC are royalty-free by their
   makers' terms; PCM needs no licence. Not verified by us and not claimed: whether every patent on E-AC-3,
   TrueHD (MLP) and the AAC encoder has expired. AAC (decoding and now encoding) and H.264 stay under the
   patent-pool caveats of LICENSE_AUDIT §3.1, whose rule "do not ship an AAC encoder" this ADR replaces for
   FFmpeg's native encoder only. CINEDRIVE stays free and non-commercial.
6. **Telling the app.** The player says `audio_transcode` in `hello.caps` and gives every `info.audio[]` entry
   `playable` and `transcode` (PLAYER_CLIENT.md). The client keeps both fields (`player_schemas.js`).
   - The audio list decides "playable" from `playable` when the player sends it, else AAC only (a 0.1.5 player).
     AC3, E-AC3, DTS tracks are no longer greyed; each row says number, codec and channels («Дорожка 2 · AC3 ·
     5.1»). «Язык озвучки» and the app's own track choice use the same rule.
   - Core learns `audioTranscode` from the player-ctl hello (true until the first hello: the player of the same
     package). The Source Selection Engine then ranks AC-3, E-AC-3, DTS and TrueHD releases as playable: the same
     contract-v1 codes `audio_ac3` … with severity `info` (a `minus` in `compat`) and detail `transcode`, a small
     score cost (10 to 40 points: CPU, bigger files) so that AAC stays first among otherwise equal releases, and the
     wanted dubbing in AC-3 is in the first tier. No new reason code, so contract v1 is unchanged. A player without
     the cap brings back the 0.1.5 rules.
   - The sources list shows «Звук AC3» (no «не играет») and, where the reason line shows it, «Звук AC3: плеер
     переводит в AAC». Dubbing detection is unchanged.
   - A codec that is still refused is named: «Ошибка воспроизведения: плеер не умеет воспроизводить звук WMA» /
     "the player cannot play WMA sound".

## Consequences

- Releases with only AC-3, E-AC-3 or DTS sound play with sound, as stereo AAC 160 kbit/s. The downmix is quieter than
  the original front channels (no clipping by design, ADR-0004 revision 3 point 3).
- Some CPU for the sound thread: 86-106 CPU-s per film hour on one desk thread for loud content, up to 167 for silent
  or quiet AC-3 (the worst case: its decoder's dither noise is what the encoder codes), about three times that in a
  real-time run under emulation (PLAYER.md §4.3a). **Not measured on the Apollo Lake; heat and CPU are a car check.**
- A start, seek or track switch on such a track waits for 5 s of made AAC (desk: about 0.3 s for AC-3), not 10 s.
- The release player needs exactly `GLIBC_2.27` (libm float functions of the audio code; 0.1.5 needed 2.17):
  within the unit's 2.27, with no margin; "the player starts on the unit" is the first car check.
- The stripped release player grows from 3.7 to 4.9 MiB.
- Surround is lost (stereo only); Atmos and DTS-HD extensions are not decoded (the core is).

## Not verified

On the car: CPU and heat, how the made AAC sounds through MediaPlayer, the level after the downmix, sync in the
cabin. Legal: the patent status of E-AC-3, TrueHD and the AAC encoder (owner's decision above).

## Alternatives considered

- **AC-3 passthrough to MediaPlayer**: unknown whether the car accepts it (U-A3); no way to check without the car.
- **Direct PCM to the car's sound** (0.1.6 prototype): a different route with its own open questions; kept apart.
  **0.1.7 (ADR-0004 revision 5):** PCM is now the only route for the film's sound. The decoders, the downmix and the
  resampler of this ADR feed the PCM ring (S16 / 48 kHz stereo, docs/PLAYER.md §4.3b); the AAC encoder is not used in a
  pcm session except for the one silent frame of the cluster card. The AAC making for cuts stays in the code, unused by
  the 0.1.7 UI.
- **libfdk-aac**: better quality per bit, but nonfree: incompatible with an LGPL-only release.
- **Keep refusing**: rejected by the owner.
