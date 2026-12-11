# ADR-0004: Audio path — direct PCM into the car's sound system (revision 5, 0.1.7); MediaPlayer cuts (revisions 1-4) kept in the tree, unused

- Status: Proposed
- Date: 2026-12-05; revision 2: 2026-12-06 (0.1.4, after the first playback on the car); revision 3:
  2026-12-09 (0.1.6, the owner's decision on non-AAC sound); revision 4: 2026-12-11 (after 0.1.6, the switch
  dropout: fewer switches, each at a quiet place); revision 5: 2026-12-11 (0.1.7, the owner's decision: film sound
  only as direct PCM into SmartX)
- **Current: revision 5** (at the end). The context, decision and revisions 2-4 below describe the MediaPlayer cut
  route of 0.1.0-0.1.6. Its code (player `audioCut`, the AAC store, the quiet switch, `media_audio_*.js`) and its
  tests stay in the tree and keep working, but the 0.1.7 UI never uses it.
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

## Revision 4 (after 0.1.6): the switch between files falls where the film is quiet

**What happened.** On the car (0.1.6, reported by the owner): sound plays and is in sync for every codec, but there is
a dropout of about half a second "when the downloaded track ends", i.e. at every rotation.

**Why it cannot be removed.** Sound reaches the car only as finished files played by BMW's one MediaPlayer
(revision 2). `playFile` stops the old file at once and the new one sounds only after the MediaPlayer's own switch
time; the bridge measures it as `gap` and learns it as `ahead.rot`, so the new file starts in sync, but the silence
stays. There is no second MediaPlayer, no queue, no gapless or crossfade call, it plays local files only (no
stream we could keep growing; a growing file was the 0.1.3 freeze), and PCM is unproven (U-A4). RideTube has no such
gap only because YouTube gives it the whole sound as one separate file, which a torrent being downloaded cannot. So
the switch time is a fact; what can change is how often it comes and where it falls.

**Decision.**

1. **Fewer switches.** A cut holds the sound from the position to the newest packet read, so its length is how far
   the demuxer is ahead, set by the video queue caps. They grow from 90 s / 64 MiB to 300 s / 192 MiB (24000
   packets), with 64 MiB below 1500 MB `MemAvailable` and 16 MiB below 600 MB as before (larger steps 100 MB above
   their thresholds); the AAC store from 16 to 32 MiB. One cut's sound is capped at 24 MiB, so two files and their
   tags always fit the 64 MiB media tmpfs (`capped`, not an error). A 10-25 Mbit/s film now switches every 60-150 s
   instead of every 20-90 s (estimate from the caps, not measured on a car).
2. **Switch at a quiet moment.** Once per file, about 15 s before its end, the bridge asks `audioCut` with
   `quietFromMs` (now + 1.5 s), `quietToMs` (end − 3 s) and `holeMs` (= `ahead.rot`). The player decodes the stored
   AAC of that range (FFmpeg's `aac` decoder, in the release build since 0.1.6; at most 20 s, without the session
   lock), takes the quietest window of `holeMs` + 100 ms (RMS over all channels; within 1 dB, the latest: a seek or pause before it then saves the switch) and
   returns a cut starting `holeMs` after the switch with `switchMs` / `switchDueMonoMs`. The bridge calls `playFile`
   on a timer at `switchDueMonoMs`; every check of ROTATE (session generation, state, the same current file) holds
   again when the timer fires, so a seek, pause, buffering or unbind in the wait cancels it. Learning is unchanged:
   the new file's `dueMonoMs` and the time of the call are measured as for ROTATE. Cap `audio_quiet`.
3. **Fallbacks.** No quiet window, a decoder failure, a stale or late search: the player gives the plain cut at the
   position (`quietWhy`), the bridge plays it at once (a switch at an ordinary moment, as before). The quiet ask
   refused (`short_audio`: the new file would hold less than 30 s, a short lead; …), or a player without the cap: ROTATE at 2.5 s / 1.2 s exactly as before. Never two
   switches for one file. The `snd` record of a quiet file says `quiet=<dB against the decoded range> move=<ms the
   switch moved from the ROTATE point>`; `sound:` says `quiet=<done>/<fallbacks>`.

**Consequences.** More RAM in the player on a machine with memory to spare (up to about 192 + 32 MiB of queue and
store plus the decoders); a video resync re-reads up to the larger window from TorrServer; one decode of up to 20 s of
AAC per file on the control thread (12-18 ms for 13 s in Docker on the laptop, PLAYER.md §4.3); the next file is up
to ~13 s shorter than it could be (the cut is made at the ask). The dropout is still there; in a film with
dialogue pauses it should fall between lines; in continuous music or noise it falls at the quietest place there is.

**Unverified on car:** everything in this revision: that the switch time is steady enough (it is learned per session,
±50 ms of it stays inside the window), that a quiet half second hides it, the RAM on the MGU with the larger queue,
the CPU of the decode on the Apollo Lake, the timer's accuracy in MainApp's Node 8.

## Revision 5 (0.1.7): direct PCM into the car's sound system; MediaPlayer cuts kept in the tree, unused

**What happened.** Revision 4 cannot remove the switch time of BMW's MediaPlayer: every file change is a dropout
(the owner's car report on 0.1.6). Two references write PCM into SmartX themselves: mgu-lampa (our own MIT code,
`plug:smartx:CarLifeMedia_CF_48_STEREO`) and media-client (`smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`,
facts only, GPL-3.0, nothing copied). Both are REPORTED audible by their authors; neither was checked by us.

**Owner's decision (2026-12-11).** In 0.1.7 the film's sound goes **only** through one continuous S16 / 48 kHz PCM
stream that cinedrive-playerd writes into SmartX. No MediaPlayer route for the film's sound, no automatic
fallback, no setting. If PCM cannot work the film plays silent and the screen names the reason.

**Decision.**

1. **The player writes PCM** (docs/PLAYER.md §4.3b): libasound by `dlopen` (never linked), every playable track
   decoded, mixed to stereo and resampled to 48 kHz (ADR-0033's chain without the encoder) into a 3 s ring, one
   writer thread per session, NONBLOCK writes with a watchdog on every call.
2. **Devices are compiled in.** The protocol names a route from the enum `media_sink | carlife`; the player maps it
   to a fixed device string, channel count and SmartX lock file (`media_sink`: 8 channels with L/R copied into every
   pair, lock rule ADOPT; `carlife`: 2 channels through `plug:`, lock rule STRICT, the mgu-lampa rule). The UI
   never sends a device string; anything outside the enum is `bad_request`. The contract is frozen in
   docs/PLAYER_CLIENT.md §2.0.
3. **Device order at acquire:** the last device that worked in this UI process, then `media_sink`, then
   `carlife`. This is a choice between two PCM devices, not a fallback to another kind of route. `carlife` needs
   the AudioManager source 287 marked available while we use it (the CarLife "spoof"); it is restored when we
   release it and at the app's shutdown.
4. **The car card.** The cluster's title and poster come from a silent AAC file (`carCard`) that the player makes
   with our own encoder call and the UI plays on MediaPlayer over the same `OAPGenericMedia` connection, on
   `media_sink` only and only after the sound played for 3 s. Its sound is digital silence; it carries the session's
   ID3 tag.
5. **The audio-master clock.** While the device consumes, the film clock follows the heard position (the
   written frames minus the device delay), slewed by 1/8 of the difference, snapped only after two readings over
   `max(80 ms, 2 periods)`. While nothing consumes the free monotonic clock of 0.1.6 runs: the picture never waits
   for the sound. A per-route A/V offset is compiled in (`PCM_OFFSET_MS`, 0 for both until a car report); there is
   no user control.
6. **No fallback, no setting.** Every failure ends in silence with a named reason (docs/PLAYER_CLIENT.md §2.0
   table: «Нет звука: звуковой выход не найден», «… занят», «… нет доступа …», «… нет звуковой библиотеки», «… вывод
   завис …», «… автомобиль не дал звуковой канал», «… обновите сервис CINEDRIVE до 0.1.7», else «Нет звука: ошибка
   <code>» with «Сообщить разработчику»). The film goes on.
7. **Calls, the car taking the sound, «Пауза» in motion:** the route watch (250 ms while the film's sound is on)
   turns `audioOut` off at once when our connection is suspended or gone; a hold longer than 750 ms pauses the film
   with the «Пауза» toast (as in revision 2). «Пауза» while driving turns the sound off and, when the player does not
   confirm within 500 ms, also releases the route on the car side.
8. **Kept, unused.** Revisions 2-4 (cuts, rotation, the quiet switch) and ADR-0033's AAC making stay in the player,
   the platform adapter (`createMediaAudio`) and their tests; the protocol default when `audioRoute` is missing stays
   `mediaplayer`. A later release can switch back in `screen_player.js` only.

**Consequences.**

- No rotation gaps: one stream for the whole film; the dropout of revision 4 is gone by construction (desk).
- Silence if neither device works on a car; the screen and the report say why (the `pcm:` and `pcm try:` lines).
- No card (title and poster) on `carlife`.
- On `carlife` the CarLife source is shown available to the car while we use it; a UI crash on that route can
  leave it set until the car's next start (accepted, visible as `carlife spoof=on` in the report).
- The launcher gives the player the `mgu_alsa` group as its primary group when the unit has one (ADR-0024), so
  SmartX can create its lock files with the right group.
- The player does more work (decode of every track to PCM, a real-time writer thread) and no longer cuts files.

**Unverified on car: everything in this revision.** Whether either device is audible; whether the MediaSink lock
exists, its name (INFERRED) and owner; whether BMW's MediaPlayer card and our PCM on the same MediaSink conflict
(detected: the card is turned off); whether the 8-channel copy is right for the cabin; the cabin latency behind
SmartX (the offset table starts at 0); whether the AudioManager connect for `carlife` needs HMI focus; the CPU of the
writer on the Apollo Lake. The `pcm:` report line and the player's `pcm: open` / `pcm: stats` log lines are the
evidence for 0.1.8.

**Alternatives considered.** MediaPlayer cuts as an automatic fallback, or a setting to choose: rejected by the
owner (no over-insurance; one route to test and report). A PCM device string from the UI: rejected (the player
alone decides what it opens). A test tone in Diagnostics: not in 0.1.7.
