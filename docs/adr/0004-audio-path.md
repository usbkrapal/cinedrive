# ADR-0004: Audio path — BMW MediaPlayer with AAC passthrough; other codecs turned into AAC (revision 3); PCM experimental

- Status: Proposed
- Date: 2026-12-05; revision 2: 2026-12-06 (0.1.4, after the first playback on the car); revision 3:
  2026-12-09 (0.1.6, the owner's decision on non-AAC sound)
- Related: [PLAYER_RESEARCH.md](../PLAYER_RESEARCH.md) D5-D7; [LICENSE_AUDIT.md](../LICENSE_AUDIT.md) §3.1

## Context

- The only car-proven audio path is BMW MediaPlayer (`OapGenericMedia`) `playFile` on a local file
  after an AudioManager connect; it rejects URLs and keeps the file length seen at open. VERIFIED
  (on-car, reported by RideTube and media-client), PLAYER_RESEARCH §2.1-2.2.
- media-client does the AudioManager/MediaPlayer calls from the OAP app without root (VERIFIED).
- SmartX PCM (`plug:smartx:CarLifeMedia_CF_48_STEREO`, source 287 → sink 1024): PllanaCast reports it audible
  on one car (reported, not checked by us); no other reference heard it, PLAYER_RESEARCH §2.4.
- PLAYER_RESEARCH D5 proposes re-encoding AC-3/E-AC-3/DTS to AAC with an FFmpeg AAC encoder;
  LICENSE_AUDIT §3.1 says "Do not ship an HEVC or AAC encoder" for patent reasons (INFERRED, not legal
  advice). Which codecs MediaPlayer accepts is UNKNOWN (U-A3).

## Decision

- **MVP route**: the UI app performs AudioManager connect and drives MediaPlayer (`playFile`, buttons) on
  finished ADTS AAC files cut by the player into a dedicated tmpfs (revision 2 below; no `setTime`).
  AAC tracks are **remuxed only**.
- **Clock** (revision 2): the player's monotonic clock is the timeline; `currentItemTime` may correct it only
  within limits. User A/V offset ±500 ms (PLAYER_RESEARCH D7).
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
- ~~No encoder ships until legal review; patent exposure is limited to decoders used.~~ Superseded by
  revision 3 and [ADR-0033](0033-non-aac-sound.md) (0.1.6): FFmpeg's native AAC encoder ships, the only encoder,
  with the audio decoders listed there; the patent position is the owner's, not legal advice.
- Rotation gaps of the MediaPlayer file model remain (media-client reports short gaps).

## Alternatives considered

- Ship the transcoder on by default (PLAYER_RESEARCH D5 as written): conflicts with the licence audit's
  encoder rule. Rejected pending review.
- PCM as default: reported audible on one car only. Rejected for MVP.

## Revision 2 (0.1.4): finished files, cut at the position; the picture never waits for the sound

**What happened.** First playback on the car (0.1.3, reported by the owner with a recording and a report): the
route connected, `playFile` was sent, no film sound is audible in the recording, the shown time alternated
0:02 → 0:03 → 0:02 and the picture stood still; the same after a seek. INFERRED cause: MediaPlayer keeps the
length a file had when it was opened. 0.1.3 opened each file when the player STARTED writing it, so it ended
after about 2 s, and the adapter kept re-stamping the frozen `elapsed` with a fresh time, which pulled the film
clock back each time. The emulated MediaPlayer with this rule reproduces it with the 0.1.3 code
(`packages/platform/test/sound_regression.test.js`: 2.3 → 3.1 → 2.3 s, 2 s of sound in 30 s).

**Decision.**

1. The player's clock is the timeline. Sound joins the picture.
2. MediaPlayer opens only finished files that never grow. Each starts at the film time to be heard
   (`audioCut`), so `setTime` is not used.
3. Two ways to start sound. COLD: disconnect, connect, cut, `playFile`, for the first start and after every
   seek, pause, buffering, stall or lost route (RideTube: a stopped player ignores `playFile`). ROTATE: 2.5 s
   before the end of a file, cut and `playFile` on the live connection.
4. A `currentItemTime` reading counts only when it is greater than the last one of that file; two such readings
   confirm a start. Without events the getter is asked quickly. Its value can be a whole tick old and a call can
   be slow, so each change only gives limits for the file's start time; several changes together narrow it down,
   and only a difference larger than what is left corrects the film clock. The player refuses repeated, far (> 1 s)
   and over-budget (> 1.5 s back or forward per file) ticks too; a clock that keeps needing corrections in two files: no ticks in that session.
5. No progress: COLD again after 0, 3 and 10 s with «Восстанавливаем звук…», then the route is released and
   «Без звука: плеер автомобиля не отвечает» stays until a seek, a resume or a new film. The film goes on.
6. A route lost while the sound advanced (another source) or held by the car (a call) pauses the film. A route
   lost while our sound had already failed does not. A call (a held route) counts in every phase of a film that is meant
   to play: the watch of point 7 reports it while the film buffers or seeks, and a new connection that stays
   `CS_SUSPENDED` for 0.75 s is a call too, not a fault to retry. The film player gets `pause` every second until it is
   paused, and the car stays silent meanwhile. A pause of the user is not turned into one of the call.
7. "Must be silent" is one state machine (`media_audio_mgu.js` `_silence`) for pause, driving, a lost route,
   leaving and shutdown. It starts with PAUSE and runs on its own timers.
   - **Watch** (pause of a sounding file): the route is kept, so that a pause does not start the radio, but only
     while silence is proven: the car's time stands still (0.6 s when `playerState` says PAUSE or STOP, 1.75 s when
     it tells nothing), `playerState` is not PLAY, our route is `CS_CONNECTED`. Time running: STOP, STOP, give up.
     No sign of silence after 1.5 s, or no proof after 2.4 s: give up. The watch goes on (every 2 s) until the next
     start; movement, a held route or no readings then: give up.
   - **Give up**: our connection goes, without asking for the list first, and that is repeated until the
     AudioManager confirms it, with STOP presses meanwhile. A file that has not started and a route the car holds
     (a call) go this way at once: after a call the film must not come back by itself.
   - These calls go to the SOME/IP proxy directly. The kit's `signals.call` sends one call at a time and waits for
     its answer, so an unanswered `playFile` would hold PAUSE back for seconds.
   - Times on the emulated car: at most 1.5 s plus the way of one call, so 2.5 s with calls of up to 2 s. Longer only
     for a car that ignores PAUSE, updates its time about every 2 s **and** has a `playerState` that tells nothing
     (2.6 s with 0.3 s calls) or claims PAUSE while playing (3.4 s, if it ignores STOP too).
8. While playing, the route is checked every second. Gone: the film pauses within about 1 s. Held by the car: it must
   still be held 0.75 s later (a short tone is no call), so within about 2 s.

**Consequences.** About 0.5-1.5 s without sound at each start, seek and resume (estimate) and one short gap per
rotation (about every 85 s with a full buffer); neither was measured on a car. The player reads up to 90 s
ahead. Facts about every file go into the UI part of an error report (`snd …`, `sound: …`).

**Not guaranteed (calls):** a call that begins and ends while we have no connection (a session is opened, or a seek so
soon after another that no file had started) leaves no trace, and the film's sound starts after it. A car that refuses a new connection
during a call, or keeps it in `CS_CONNECTING`, looks like a fault: recovery after 0, 3 and 10 s, so the sound can come
back by itself. A short tone that suspends our connection while the film buffers or seeks pauses the film.

**Not guaranteed:** silence when the AudioManager refuses or ignores `disconnect` and the MediaPlayer ignores PAUSE and
STOP; silence after a SIGKILL or a crash of the UI process, when nobody is left to press PAUSE (the opened file can then
play to its end, up to 90 s, unless the car drops the route of a dead app, which is unknown). On MainApp's `shutdown`
and on SIGTERM, PAUSE and disconnect are sent at once; 200 ms (150 ms) must be enough for them to leave.

**Unverified on car:** method calls sent beside the kit's queue; that the length at open is the only cause; reopening on a live connection without
`setTime`; ADTS `total`/`elapsed` accuracy; HE-AAC and multichannel; the real gaps. The emulated MediaPlayer
copies what references report, not BMW's code.

## Revision 3 (0.1.6): non-AAC sound is turned into AAC in the player

The decision with its licence and patent basis and the app's side (track list, Source Selection, error texts):
[ADR-0033](0033-non-aac-sound.md).

**What happened.** On the car (0.1.5, reported by the owner) films whose only sound is AC-3 were refused with
`player.error:unsupported_audio_codec [ac3]`. Many releases carry only AC-3, E-AC-3 or DTS.

**Owner's decision (2026-12-09).** Films with AC-3, E-AC-3, DTS and the other common non-AAC codecs must play in
the next release. Approved: the FFmpeg decoders that need, FFmpeg's native AAC encoder and libswresample, all
LGPL-2.1 parts of the FFmpeg already shipped. No GPL, nonfree or version3 parts, still no network protocols and
no other encoder. Patents: the owner's note is that AC-3 and DTS (core) patents have expired; this is the owner's
call, recorded here, not legal advice (LICENSE_AUDIT §3.1 is superseded for these components).

**Decision.**

1. The path to the car does not change: finished ADTS AAC files played by BMW MediaPlayer, cut by `audioCut`,
   rotated as in revision 2; every rule of revision 2 (silence state machine, calls, driving, ADR-0020) stays as
   it is. The UI does not know whether a file was copied or made.
2. AAC tracks are copied as before. A track in AC-3, E-AC-3, DTS (the core, also of DTS-HD MA/HRA), TrueHD, MP3,
   MP2, Opus, Vorbis, FLAC or PCM (and AAC that ADTS cannot carry) is decoded in the player, mixed to stereo,
   resampled to 48 kHz and encoded as AAC-LC at 160 kbit/s by its own thread; the AAC packets go into the
   same store as copied ones, with the film time of their first sound, so cuts, rotation, the clock and seeks
   work unchanged (docs/PLAYER.md §4.3a). The compile-time flag `CD_AUDIO_TRANSCODE` of revision 1 is dropped.
3. Stereo: the decoder's own downmix where it has one (AC-3/E-AC-3 with the mix levels the stream carries),
   else libswresample with centre and surrounds at -3 dB, no LFE (ITU-R BS.775,
   A/52 Lo/Ro) and the matrix scaled so that no sum exceeds full scale: no clipping, at the cost of a lower level
   than the front channels had.
4. 160 kbit/s fixed: FFmpeg's encoder needs more bits than the best AAC encoders for the same quality; 128 kbit/s
   is its usual stereo setting, 160 leaves room for dense film sound; more buys nothing audible in a car and
   costs tmpfs and RAM (1.2 MB per minute; the 16 MiB store holds about 14 minutes). The encoder's CPU barely
   depends on the bitrate.
5. Track choice by language first, codec second: a Russian AC-3 beats an English AAC; within one language a
   dubbing first, then AAC (copied) before a track that is turned into AAC.
6. `info.audio[]` gets `playable` and `transcode`; `hello.caps` gets `audio_transcode`. A codec outside the list
   is still refused with `unsupported_audio_codec`.

**Consequences.** Some CPU for the sound (measured on the desk, docs/PLAYER.md §4.3a; not measured on the car),
more code in the release binary, two more FFmpeg libraries' worth of patent surface (owner's decision). The
picture never waits for the sound thread. **Unverified on car:** the CPU on the Apollo Lake, the sound of the
made AAC through MediaPlayer, the level after the downmix in the cabin.
