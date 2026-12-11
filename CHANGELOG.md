<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes. Versions follow semver; the `0.x` line is experimental. **No version is verified
on a car end to end; 0.1.5 has not been run on a car at all.** Car observations of 0.1.1 to 0.1.3 are
reported by a human and marked as such. Every test result below comes from a laptop (macOS, emulator)
or Docker (linux/amd64).

## 0.1.7

Release candidate, 2026-12-11. **Not run on a car:** every result is from a laptop (macOS) or Docker (linux/amd64); the
test results are in STATUS.md "0.1.7 release candidate". The owner's requests after testing 0.1.6 in the car (human
report). **Update `cinedrive-d` and CINEDRIVE together.** Nothing else is manual (docs/INSTALL.md).

### Плеер: без кнопки выключения, название и постер на приборах всегда

- **No off button in the player** (ADR-0020 revision 6). «Выключить видео» / «Не показывать в пути» (`pl:vimOff`) is
  gone from the player, moving and parked: it was in the way, and RideTube has none. Mode 3 is stopped with «Пауза» in
  the player or switched off in Settings → «Воспроизведение в движении» → «Пауза» / «Отозвать согласие» (open in motion
  in armed mode 3, never refused, at once and without Core). Park gate, drive lock, arming and agreement unchanged.
  The UI kit's `holdTap` touch rule (only that button used it) is removed.
- **Title and poster on the instrument cluster always on.** The Settings item «Название и постер на приборах
  (экспериментально)» is gone; Core always builds the car media tag for a player with the `audio_tag` cap.
  `player.carInfo` stays in the contract as a legacy key: accepted, stored, exported and imported, ignored (no API
  bump, docs/CORE_API.md). Still not verified on a car (CAR_TEST_PLAN K).

### Картинки без касаний

Car report (human, 0.1.6): some catalogue tiles stayed empty. Desk finding (not proven in the car): the UI asked Core
for every tile at once (20+ `image.get` on Home or a grid), Core answers `busy` above its 16 image jobs, and a failed
ask was asked again only on a frame drawn after its pause, which nothing drew while the user touched nothing.

- **At most 6 `image.get` calls at once**; further asks wait (the latest asked first, at most 64 waiting; prefetch only
  when a call is free).
- **`busy` is no failure of the picture:** it is asked again after 2 s without the growing pause (and without a log line).
- **A pause ending redraws:** when a retry pause ends the host is asked to draw again, so a tile on screen asks again by
  itself without any input.
- No Core or contract change. Test: `apps/cinedrive/test/picture_load.test.js`. Not verified on a car.

### Кнопка отчёта и неизвестные ошибки

Car report (human, 0.1.6): «Отправить отчёт» was not in Diagnostics. Desk finding: the 0.1.6 code and package
leave the button out without a word whenever `kit.canReport` is false (moving or the park gate unknown, Core
reconnecting, a Core without reports); the layout fits. Which of these happened in the car is not proven.

- **Diagnostics always shows «Отправить отчёт»** in the header row. When the report cannot be sent now, the
  button stays, its press says why in a toast (no preview while the gate does not read parked, ADR-0028), and a
  dim line under the header says it too: only parked, with the park gate's reason in words («нет свежего
  сигнала скорости от машины», «селектор не в положении P» …); the service does not answer; the service takes
  no reports. The line clears by itself when Core comes back.
- **The error rule** (docs/UI.md «Errors», ADR-0028 revision 2): a known error shows its message; an unknown one
  (internal faults, unexpected codes, exceptions) shows «Неизвестная ошибка: <code>» and «Сообщить разработчику»
  on every persistent error surface (Home, rows, Browse, Filter, Search, Library, Details, Person, episodes,
  Sources, the player, Settings «Проверить», a screen that failed to build). Known errors in Sources, the player
  and Settings no longer offer the button. Unknown errors shown only by a toast are kept for Diagnostics, whose
  «Отправить отчёт» carries them (for 30 minutes, with their age; a sent report drops it). The screen error
  frame no longer shows raw exception text. Provider chips in Sources name the error; an unknown provider error
  adds the button. `upstream` is known only with the remote HTTP status (a fault inside CINEDRIVE's own client
  code is unknown); `player_down` (CINEDRIVE's own player gone) is unknown. Long toasts wrap inside the screen.
- No Core or contract change.

### Звук: реже переключения файлов и тихое место (MediaPlayer-маршрут, фильмом больше не используется)

Car report (human, 0.1.6): sound in sync for every codec, but about 0.5 s of silence at the end of each downloaded sound
file (ADR-0004 revision 4). BMW's MediaPlayer stops the old file at once on `playFile` and starts the next after its own
switch time; that cannot be removed. The same owner decision led to the PCM route below, which replaces this route for
the film. What was done first is kept in the code; the cut route and the quiet switch are no longer used by the UI
(the larger video queue is a player setting and stays):

- **Fewer switches:** video queue 300 s / 192 MiB / 24000 packets while `MemAvailable` ≥ 1500 MB (64 MiB below, 16 MiB
  below 600 MB, 100 MB hysteresis upwards), AAC store 32 MiB, one cut ≤ 24 MiB of sound; flags `--mid-mem-mb`,
  `--cut-max-bytes`.
- **Switch at a quiet place:** cap `audio_quiet`, `audioCut {quietFromMs, quietToMs, holeMs}`; the player decodes the stored
  AAC (≤ 20 s), picks the quietest window and replies `switchMs`, `switchDueMonoMs`, `quietDb` (`src/quiet.c`); a plain cut
  with `quietWhy` on any failure; `short_audio` when the next file would be shorter than 30 s.
- Desk only; the 192 MiB queue on the MGU's RAM was never measured on a car (STATUS.md "aud017").

### Звук фильма напрямую (PCM)

(ADR-0004 revision 5, the owner's decision.) Car report (human, 0.1.6): about half a second of silence at every change
of the sound file; BMW's MediaPlayer cannot change files without it (revision 4).

- **The film's sound goes only as one continuous S16 / 48 kHz PCM stream** from `cinedrive-playerd` into SmartX.
  No MediaPlayer route for the film's sound, no automatic fallback, no setting. Two compiled-in devices, tried in
  this order at the start of a film: `media_sink` (`smartx:MediaSink_AudioOut_Front_…`, 8 channels with L/R in every
  pair) and `carlife` (`plug:smartx:CarLifeMedia_CF_48_STEREO`, with the CarLife source marked available while we use
  it and restored after). The UI names a route; the player alone knows device strings (docs/PLAYER_CLIENT.md §2.0).
- **If PCM cannot work the film plays silent and the screen says why** («Нет звука: звуковой выход не найден», «…
  занят», «… нет доступа к звуковому выходу», «… в системе нет звуковой библиотеки», «… вывод завис, перезапустите
  фильм», «… автомобиль не дал звуковой канал», «… обновите сервис CINEDRIVE до 0.1.7»; anything else «Нет звука:
  ошибка <code>» with «Сообщить разработчику»). The report has `pcm:` / `pcm try:` / `carlife spoof=` lines.
- **Player:** libasound loaded with `dlopen` (not linked; the release audit checks it), every playable track decoded to
  stereo 48 kHz into a 3 s ring, a writer thread, the film clock follows the heard position (audio master; the free
  clock runs while nothing consumes), a watchdog on every ALSA call, the SmartX lock-file rule from mgu-lampa (MIT,
  ours; THIRD_PARTY_NOTICES). New commands `audioOut`, `carCard`, caps `pcm_out`, `car_card`, hello `pcm`.
- **Title and poster on the cluster** come from a silent card file the player makes with its own encoder call and the
  UI plays on MediaPlayer, on `media_sink` only, 3 s after the sound started.
- **Calls and the car taking the sound:** the film's sound goes off at once; a call pauses the film with «Пауза»
  (as before). «Пауза» while driving also releases the car's route when the player does not confirm within 0.5 s.
- **Launcher:** the player gets the `mgu_alsa` group as its primary group when the unit has one, and
  `--smartx-gid` (ADR-0024); a missing group is a warning, not an error.
- **Kept, unused:** the MediaPlayer cut route of 0.1.4-0.1.6 (player `audioCut`, the quiet switch, `createMediaAudio`,
  their tests).
- **Update `cinedrive-d` and CINEDRIVE together:** an old app with a new service (or the reverse) is silent.
- Desk only: the real release player wrote into a FAKE libasound in Docker (STATUS.md "0.1.7 PCM"). **Not run on a
  car: whether either device is audible, the lock files, the latency, the card are all unknown** (CAR_TEST_PLAN
  "0.1.7 звук PCM").

## 0.1.6

Released 2026-12-10. **Not run on a car.** All results come from a laptop or Docker (STATUS.md "0.1.6").

### https без остановок

Car report (human, 0.1.5): a film from an https TorrServer plays 5-8 s, then waits, again and again; the same film
over plain http plays smoothly. Desk diagnosis (ADR-0034, not proven in the car): Core's single event loop stops
for as long as a synchronous fsync takes, and with it the https relay; the position is saved every 10 s while the
film plays, so the stops repeat. **Not run on a car.**

- **No fsync on Core's loop while a film plays.** The save every 10 s goes to the page cache only
  (`library.progress.save {durable: false}`, API 1.4); pause, stop, end, leaving the player and Core's stop still
  write to the flash at once. Compactions of the position files wait while a film plays or is relayed. A power cut
  while playing may resume the film up to about 40-50 s earlier than where it stopped (Linux defaults, not
  measured on the car). Compactions put off during a film run once it has ended.
- **The https relay runs in its own small process** (`relay_main.js`, forked by Core with the same node and user),
  so nothing Core does (saving, decoding pictures, JSON, settings, reports) can stop a film. It listens on
  127.0.0.1 only, gets the TorrServer's login only over a private channel, is started again on the same address if
  it dies (the player's own reconnect then continues the film) and ends with Core. If it cannot run, Core relays
  as before.
- **Setting «TLS 1.2 для TorrServer»** (Settings → TorrServer, off): for an https TorrServer whose film keeps
  stopping; the relay then uses TLS 1.2 only.
- **Diagnostics**: `loop stall` lines when Core's or the relay's event loop is blocked for more than 0.5 s,
  `progress.save slow` above 0.2 s, and per relay the TLS version, cipher, session reuse, the longest gap between
  data and the average rate. The same in «Сообщить разработчику» and on the Diagnostics screen (no addresses or keys).
- Desk proof (real TorrServer, Core, relay and player; Core's fsync slowed to 0.5-3 s, link 2 Mbit/s for a 1.57
  Mbit/s film): see STATUS.md "0.1.6: https film without stops".

### Звук AC3, E-AC3, DTS и другие

(ADR-0033, owner's decision.)

What the car showed with 0.1.5 (sound, owner's report): a film whose only sound was AC-3 did not start,
`player.error:unsupported_audio_codec [ac3]`.

- **The player turns the sound into AAC itself**: AC-3, E-AC-3, DTS (the core, also of DTS-HD), TrueHD, MP3, MP2,
  Opus, Vorbis, FLAC and PCM are decoded, mixed to stereo and encoded as AAC-LC 160 kbit/s 48 kHz. AAC tracks are
  copied as before. The way to the car does not change: finished AAC files played by BMW MediaPlayer, with every
  silence rule for driving, calls and pauses as in 0.1.5 (ADR-0004 revision 3, docs/PLAYER.md §4.3a).
- **Stereo only**, and quieter than the original front channels: centre and surrounds at −3 dB, no LFE, never
  clipped. AC-3 and E-AC-3 use the mix levels the film carries.
- **Track choice: the language first, then the codec.** A Russian AC-3 beats an English AAC; within one language a
  dubbing first, then AAC.
- **The audio list** («Звук» in the film): AC3, E-AC3 and DTS tracks are no longer grey; every row says number,
  codec and channels («Дорожка 2 · AC3 · 5.1»), and any of them can be chosen. «Язык озвучки» picks them too.
  «Найти другую озвучку» is unchanged.
- **Sources**: «Звук AC3» instead of «Звук AC3 не играет»; such releases are no longer ranked down, so a Russian
  dubbing in AC-3 comes first like one in AAC. Among otherwise equal releases AAC stays a little ahead (no CPU for
  its sound). Dubbing detection is unchanged.
- **A codec the player still cannot play is named**: «Ошибка воспроизведения: плеер не умеет воспроизводить звук
  WMA» / "the player cannot play WMA sound"; such a track stays grey in the list.
- With a player that cannot turn sound into AAC (0.1.5, no cap `audio_transcode`) the app and Core keep the 0.1.5
  rules.

**Release player and licences**

- The release FFmpeg gains the LGPL decoders above, FFmpeg's own AAC encoder and libswresample. Still LGPL-2.1 only:
  no GPL, nonfree or version3 parts, no network protocols, no muxers, no other encoder. The release audit checks the
  exact component list. THIRD_PARTY_NOTICES.md and LICENSE_AUDIT §3.1 updated; the patent position is the owner's
  decision recorded in ADR-0033 (not legal advice).
- The stripped player grows from 3.7 to 4.9 MiB.
- The GitHub release notes (`release/publish.py`) state the new decoders, the AAC encoder and the owner's patent
  position (they still said "No encoder of any kind is shipped").
- The component audit checks hwaccels and filters too and has a negative test (`test_audit.sh`) in the build.
- **The release player needs exactly glibc 2.27** (0.1.5: 2.17): libm float functions of the audio code. The unit
  has 2.27; "the player starts at all" is the first car check of 0.1.6 (CAR_TEST_PLAN Z0).

**Fixed after review (desk)**

- A start, seek or track switch on an AC-3/DTS track waits for 5 s of made AAC, not 10 s (desk: AC-3 about 0.29 s
  instead of 0.48 s to Playing).
- Ambisonic Opus (and any layout libswresample refuses) plays instead of being silent with a log line per packet.
- A track that never gives sound ends in «плеер не умеет воспроизводить звук …» (the app goes back to the track
  before) instead of a silent film.
- A damaged Vorbis packet no longer silences the rest of the film: the decoder is opened again after errors and at
  every seek.
- Garbage packet times no longer overflow (the sanitizer build aborted; a release build made sound at absurd times).
- The glibc 2.27 release test measures the sync of its AAC too (it was skipped there).

**Known limits (desk only)**

- Not checked on a car: CPU and heat of the sound thread on the Apollo Lake, how the made AAC sounds through
  MediaPlayer, the loudness after the downmix, sync in the cabin. On the desk the sound thread used 86-106 CPU-s per
  film hour in a tight loop (up to 167 for silent AC-3, the worst case) and about 270 in real-time play under
  emulation.
- DTS-HD was tested only with its core (FFmpeg cannot write DTS-HD); Atmos and DTS-HD extensions are not decoded.
- A 6-channel track without a channel layout is taken as 5.1: its fourth channel is dropped as LFE.

**For developers**

- `info.audio[]` carries `playable` and `transcode`, `hello.caps` `audio_transcode`, `status` a `transcode` block
  (PLAYER_CLIENT.md). The UI client keeps the new fields (`player_schemas.js`; it dropped unknown ones).
- Core: `caps().audioTranscode`; Source Selection returns `audio_ac3` … with severity `info` and detail `transcode`
  (no new reason code, contract v1 unchanged).
- `dev/fake_player.js` plays by the 0.1.6 rules (new set `ac3-only`; `unplayable` is now WMA and RealAudio;
  `--legacy-audio` / `CINEDRIVE_FAKE_LEGACY_AUDIO=1` for a 0.1.5 player); the FAKE Core rates such releases
  playable. The simulator's test film has a Russian AC-3 5.1 track (default) and an English AAC one.

### Постеры (progressive JPEG)

What the car showed with 0.1.5 (pictures): Core logged `picture not usable` with `why: "JPEG: unsupported progressive JPEG"`,
and some TMDB posters and backdrops stayed placeholders.

- **Progressive JPEG pictures are shown.** Core's own JPEG decoder now reads progressive JPEG (spectral selection
  and successive approximation, as TMDB and libjpeg write it). TMDB serves some sizes of some pictures as progressive
  and other sizes of the same picture as baseline, with no rule per size, so asking for other sizes could not fix
  this. The decode still runs in short slices between which Core answers the UI and relays the film; progressive
  pictures are capped at 4 Mpx and 64 scans (the largest size the app asks for, a w1280 poster, is 2.5 Mpx).
- **A picture size that cannot be used is tried once at the next smaller size** (a format the decoder does not read,
  too many pixels, more than 2 MiB, or a refusal by TMDB), so such a picture is shown a little softer instead of not at
  all.
- **No retry storm for broken pictures.** A picture Core cannot use at any size it tried stays a placeholder for the
  session, and Core does not download it again for an hour (before, a picture over 2 MiB or refused by TMDB was
  downloaded again every 15 s while it was on screen). Temporary failures are asked again after 15 s, 30 s, 60 s ...
  at most every 5 minutes per picture.
- The JPEG colour conversion works in smaller steps, so a decode blocks Core's event loop for shorter times (also for
  baseline pictures).

### Название и постер на приборах (экспериментально, выключено)

- Setting «Название и постер на приборах (экспериментально)» (`player.carInfo`, off). On: every sound file the player
  cuts starts with an ID3v2.3 tag: the film's title («S1E2 Сериал» for an episode), its TMDB poster (small JPEG) and
  «start / length» of the film as the artist line. Off: the files are byte for byte as before.
- **Not checked on a car.** The car's own bar and times still show the cut file, not the film: a file that claims the
  film's length would bring back the 0.1.3 freeze (docs/PLAYER.md §4.3 "Car media display"). Car checks: CAR_TEST_PLAN K.

### Known limits

- Not run on a car (STATUS.md "Release test results").
- The sound clock can misjudge sync when the car's `currentItemTime` events are old or its getter answers are late (audio rig
  cases `play/events` and `play/late-ticks`). Present since 0.1.5, not new in 0.1.6; a fix is planned for 0.1.7 after a car report.
- One e2e assertion («the player takes the clock», AC-3 5.1 fixture) fails in some runs; the cause is the test, not the player.
- Whether the car's media display shows the title and poster is unknown (setting off by default).

## 0.1.5 (experimental)

The first release after 0.1.3: it also contains everything prepared as 0.1.4, which was never published (other
documents that say "0.1.4" mean this code). **0.1.5 has not been run on a car.** All results come from a laptop or
Docker (STATUS.md).

**After the update:** «Видео в движении (для пассажиров)» is off until the new agreement (version 3) is accepted while
parked.

What the car showed with 0.1.3: an https TorrServer film (720p H.264 + AAC) opens through Core's relay and a
picture appears. Then the picture stands still, the shown time alternates 0:02 / 0:03 about every 1.2 s, and no
film sound is audible. After +10 s the picture changes and the same happens at 0:11 / 0:12. No error was
logged. Cause (INFERRED, ADR-0004 revision 2): the car's MediaPlayer keeps the length a file had when it was
opened, and our film clock followed its stopped time.

### Fixed: film picture and sound

- **The picture no longer depends on the sound.** The player's own clock is the timeline. MediaPlayer readings
  may correct it only within limits: repeated values never, one audio file at most 1.5 s back and 1.5 s forward.
  A car clock that runs wrong in two files is ignored for the rest of the film.
- **Sound from finished files** cut at the film position (`audioCut`), a new one before the old one ends;
  no growing files and no `setTime`. A stopped MediaPlayer gets a fresh audio route (after 0, 3 and 10 s), then
  «Без звука: плеер автомобиля не отвечает»; the film goes on.
- **Sound and picture stay together when the car answers slowly.** The start of each file is worked out from
  several readings, also with calls of 60-300 ms, and the next cut is placed accordingly.
- **AAC at 32 kHz and below (also HE-AAC) and every MPEG-TS film**: the release player has no AAC decoder, so
  FFmpeg gives it no frame length, and in TS a time only for the first frame of each group. The player now works
  both out itself. Without this, such films had no sound, or lost most of it.
- **Quick +10 s / -10 s presses add up**; before, a press during a running seek started from the old place.
- **Silence is proven, not assumed**, when the film pauses: PAUSE, STOP, STOP, then our audio connection goes. On the
  emulated cars within 2.5 s also with slow calls or slow time updates; the exceptions are in ADR-0004 point 7.
- **After a phone call the film never comes back by itself**: a route held by the car is given up. A failed disconnect
  is repeated until the car confirms it.
- **Driving in «Пауза» silences the car at once**, without waiting for the player, also during a seek, another track or
  a failed open.
- **When the car shuts the app down**, PAUSE and disconnect are sent at once. After a crash or kill of the app the
  opened sound file (up to 90 s) may still play on.
- When another source or a call takes the sound, the film pauses after about 1 s or 2 s (was 3 to 3.5 s).
- **A film that is opened again (another track or language, «Повторить», after a Core restart) keeps these rules**: what
  driving in «Пауза» or a call stopped stays paused until «Пуск» or «Повторить», also when the car started and stopped meanwhile.
- **The same for a start and for the next episode**: driving in «Пауза» while the film is being prepared opens it paused.
  A «Пуск» the player was slow to carry out is taken back when the car starts.
- **A call is also noticed while the film buffers, jumps or its sound only starts**; before, the film ran on
  silently and its sound came back after the call. The limits are in ADR-0004.
- A short hole in a film's sound no longer causes several seconds of silence.
- Audio track choice sends the right track; leaving the player always releases the car's audio route.
- Reports: a short password or one-word host given as the error detail or cause is masked.
- After a call the paused film says «Нажмите «Пуск», чтобы продолжить».
- Equal sources no longer change places in long lists (Node 8 sorts them in no fixed order).
- «Только звук» keeps the focus on its row; Home without a TMDB key or an answer says why it is empty.

### Fixed: the watched place and the knob

- **Back from a film and another source: the film goes on where it stood** (before: from 0:00, and the saved place was lost).
- **A half-watched episode chosen in the list goes on from its place**, and «Смотреть» on Home does the same for a film.
  «Продолжить» stays with it when another episode was opened for a few seconds.
- The knob: after the film the focus is on the source that was played, not on «Порядок»; tilting up or down no longer
  jumps into the left menu; Search leads to its results; sections, error pages and Home after the setup start in the content.
- A pack of several seasons never gives the episode of another season as the next one.
- Releases with a Russian track beside a Ukrainian one («Dub + Dub (Ukr)»), or «2xRus», are recognised as Russian.
- The English interface is complete, with the agreement and the setup; the setup's language also sets the catalogue's.

### Fixed: lost connection during a film

- While the film plays from its buffer, a lost link shows no message or card and blocks no controls; one short notice when
  less than 15 s are left. The 45 s count starts when the film really stops, and «Повторить» is there with the card.
- **After a Core crash or restart an https film goes on by itself**: the same release and file, from the current position. A
  paused film stays paused.
- «Повторить» after a Core restart opens the same release too. If it is gone, the source list opens and nothing starts by
  itself; the position is kept.
- The waiting message keeps its seconds during one jump.

### Added: choosing what to watch

- **New section «Фильтр» in place of «Аниме»**: type (films, series, cartoons, anime), genres, years, rating, country,
  original language and order, without typing; results and their number follow each choice. Presets, among them
  «Аниме-сериалы» (the old section). The last choices are kept. In motion it follows the rule of Search.
- **Up to 50 cards per row, section and filter result without pressing «Ещё»**, loaded in the background;
  «Продолжить просмотр» up to 50.
- **«Другой DNS для TMDB»** in Settings → TMDB: the addresses of the TMDB hosts are asked at Quad9 (encrypted, else plain
  DNS). Off by default. When TMDB does not load for a reason this may fix, Home and the TMDB settings offer it.

### Added: dubbing

- **Every source shows its dubbing**, «Озвучка не указана» when nothing states it; filter «Русские» with the hidden
  count. Releases of Russian films that name no dubbing count as Russian.
- **The audio button opens a list of the file's tracks**; AC3, DTS and others are greyed. «Найти другую озвучку» leads to
  the film's sources and the film goes on from the same place. A track the player refuses goes back to the one before
  it; a paused film stays paused when the track changes.
- **«Язык озвучки»** (Русский, Любой, Оригинал) orders the sources and picks the track. The player picks it when it opens
  the file (`open {audioLangs}`), so the file is not opened twice. A dubbing goes before other tracks of the language. A
  commentary is never started by itself: a file whose only AAC track is one opens the audio list.
- The audio list shows track titles from the file (MKV title, MP4 handler name).
- The next episode starts by itself only with the same release or the same language and kind of dubbing (and the same
  studio when both name one). The file just watched is never started as the next episode.

### Added: player

- **Film on the whole display** (ADR-0030, owner decision), parked and, in «Видео в движении (для пассажиров)», while
  moving. With the controls hidden the film covers BMW's status strip and left column; with the controls shown both
  are visible. Icons the car shows only in the strip are **not visible** during a full-screen film. Setting
  «Видео на весь экран» (on by default); falls back to the old area by itself on renderers that cannot do it.
- **Far seeking**: tap or drag on the progress line, or press the line with the knob and turn (10 s to 5 min per step).

### Changed

- **«Смотреть», «Продолжить» and an episode open the list of sources and start nothing by themselves** (owner decision).
  The next episode still starts by itself.
- **The agreement is now version 3** (ADR-0020 revision 5), see above.
- The player reads up to 90 s / 64 MiB ahead (16 MiB when memory is short) and starts with 10 s of picture and
  sound. Every start, seek and resume has a short time without sound, and there is one short gap per audio file.
- Reports end with facts about the sound (`snd …`, `sound: …` lines). The Sources screen is fully translated into English.
- Core API 1.3.0 (docs/CORE_API.md §2.1).

### Known limits

- BMW's BACK key or arrow during a film leaves the app's screen, but the film and its sound go on until the app is opened
  again (seen in the simulator, not checked on a car; ADR-0032 is a proposal).
- More: STATUS.md, «Release review».

### Security

- **TMDB is asked only at its official hosts (ADR-0031).** The fields for an own TMDB address are gone; a stored
  address is removed and never used; redirects to another host are refused. The built-in key can no longer be sent to
  another server through the app. It is still readable in the public release package.

### For developers

- Desktop simulator (`dev/simulator/`, one command, in the browser): real UI, Core and release player, emulated BMW
  sound player, a small "car" panel. Desk test `tests/e2e/audio_rig` (real player and sound code, FAKE car).

## 0.1.3 (experimental)

Fix round after the car test of 0.1.2 (BMW iDrive 7 MGU, reported by a human). **What 0.1.3 did on the car:
see 0.1.5.** Every result below comes from a laptop (macOS, emulator) or Docker (linux/amd64); the exact
test counts are in the release run (see STATUS.md).

What the car showed with 0.1.2 (reported by a human, not re-measured here): the catalogue, the parser
and the TorrServer preload work. The service runs Node 8.16.2 with OpenSSL 1.1.1t. Core found no
mgu-uplink lease file while names resolved through the system DNS (one earlier ETIMEOUT). player-ctl was
connected and the park state read as parked. The owner also confirmed that the TorrServer address is
`https`, and that the player, which speaks only http, cannot open it. This was reproduced on the desk
with a real TorrServer. So the 0.1.2 DNS explanation was **not confirmed** for this car, and why 0.1.1
failed is **unknown**.

### Fixed

- **https TorrServer plays through a loopback relay in Core** (ADR-0029). `cinedrive-playerd` opens only
  plain http (`https_unsupported`, then `bad_url`, and the UI showed «Сервер ответил ошибкой» right after
  «Открытие…»). For an https TorrServer Core now listens on `127.0.0.1` and gives the player a local
  http URL with a random per-playback token and no credentials; TLS, trust, lease DNS and the TorrServer
  `Authorization` header stay in Core. Plain-http TorrServers are unchanged. Only `GET`/`HEAD` and
  `bytes=N-` ranges are forwarded; tokens expire and are limited in number; logs carry no URLs, paths,
  tokens or headers. Desk-tested with the real TorrServer and the real player; **not tested on a car**.
- **Launch errors stay visible** on the screen.
- **Relay hardening** (ADR-0029, desk only). The relay token follows the monotonic clock, so a wall-clock
  jump no longer ends a playing film. The token of the previous session lives 90 s after the next
  `playback.prepare` succeeds (or until one more prepare), so the old session can still be read; a
  TorrServer change or Core closing ends all tokens at once. Connections without a valid request are
  closed after 10 s, at most 16 wait at a time. A response without `Content-Length` never goes out
  chunked (the player refuses that): a 206 gets its length from `Content-Range`, other responses end
  with the connection.
- **Player hardening** (`native/player`, docs/PLAYER.md; desk and Docker with a FAKE MSDK only). A 206 that
  closes before any body byte counts as a failed attempt and backs off (1/2/4/8/15 s); `reconnecting`
  clears at the first body byte; the retry budget also bounds an attempt already started. The start-up
  hardware probe has a 10 s watchdog (software caps, `hw.reason` `probe_timeout`; with a wedged driver
  the sockets appear about 10 s after start). `hello`, `status` and the codec preflight show the current
  capabilities: after hardware is disabled HEVC is refused as `unsupported_video_codec` and Core asks
  `status` again on `sources.find`. An abandoned hardware session disables hardware (`hw_timeout`); with
  two abandoned sessions still stuck, `playerd` exits with code 3 so that the supervisor restarts it.
  A stop during a hardware open returns quietly. No data race on the info buffer.
- **Drive safety** (ADR-0020 rev 4, `drive_safety.test.js`). Every parked-to-moving change reaches the
  screens (the dedupe is reset on each gate flip, `park_gate.recheck()`, one throwing listener no longer
  stops the others). Switching mode 3 off works at once and without Core (`app.driveOff`), and is sent
  again when Core is back. Arming asks the live gate, not a stale reading. Search, Settings and
  Diagnostics that were open when the car started refuse their actions. The player's off button moved
  to the top bar.
- **Dialogs block touch.** A tap beside a dialog (prepare, keyed-link consent, «Только звук» warning) no
  longer presses what is behind it; the list behind stops scrolling.
- **Touch across a screen rebuild.** A drag or tap in progress survives `host.refresh()` (the list no longer
  snaps back to the focused row; a tap runs the handler captured at finger down). A vertical drag that
  starts on a horizontal poster row scrolls the page.
- **Player screen.** Error, `Error` and `Ended` events of the old session no longer stick on the new one
  after an audio-track change or «Повторить» (the real player can send them after the `open` reply);
  «Повторить» counts «Открываем снова… N с» and cancels on leaving; the stall and error states have a
  short button row that fits the 1790 px layer; the opening watchdog is 16 s (above Core's 14 s
  hand-off); after a Core restart an `expired` on «Повторить» searches the sources again from the
  current position (the release may differ, the audio track is not carried over). The report screen
  returns to idle on `expired`. The host error frame follows the language.
- Fixes for **title length**, **a login containing a colon** and **preload of small files**.

### Added

- **Error reports with preview and consent** (ADR-0028, contract API 1.2.0, additive). «Сообщить
  разработчику» composes a report in Core, shows its exact text, and sends it only after «Отправить».
  The report goes through the owner's relay to Telegram; secrets, addresses, magnets and info-hashes are
  masked (Core, then again in the relay). Reports that cannot be sent are kept and retried. The relay
  address comes from the release build; a build without it has no reports. Only while parked. Not
  tested on a car.
- **Search and Settings while moving, for passengers only** (ADR-0020 revision 4). Search, the keyboard
  and Settings open in motion only in «Видео в движении (для пассажиров)» when it is armed with a valid
  consent. In «Пауза» and «Только звук» they stay blocked. The agreement gained point 5 and its version
  went from 1 to 2: **a consent given in 0.1.2 is no longer valid; accept the agreement again** (parked).
  Core repairs mode 3 to «Пауза» on load until then. Arming, the agreement and the first-run wizard stay
  parked-only.
- **Off stays off** (ADR-0020 revision 4). Switching mode 3 off survives a restart of the UI even when the
  service could not save it: the app's data keeps a positive permission (`driveVideo`: allowed, mode,
  consent), so lost data fails closed. Core also counts an off in memory when `config.json` cannot be
  written, and still returns the error. After an unexpected app exit (the unit wipes the app's data) mode 3 is off until
  the agreement is accepted again, parked. A keyboard covered by another screen closes when the car starts.
- **One «Смотреть» button** on the details screen, with «Выбрать вручную» for the source list.
- **Player waits, watchdogs and progress**: waiting for the player is bounded by timeouts and
  watchdogs, and the new player `progress` event drives the progress display (details in docs/PLAYER.md).
- **«‹ Назад»** button on screens; smoother lists.
- Core `session.open` has a 5 s timeout and one reconnect.

### Not changed or still open

- **Known limits of the fixes above** (desk only): a UI restart after an off that neither Core nor the
  app's own write could save (read-only file system, power cut) still brings Core's mode 3 back; the
  safety fuzz does not cover UI restarts. A Core restart during an https film ends it (ADR-0029). If a
  Core hangs while the prepare dialog is open, the dialog stays until the request times out. The Settings
  parser and TorrServer row handlers capture their list, so a tap across a rebuild that changed the list
  would write the older one. Two successful prepares in quick succession still end a session being read.
- `dev/fake_player.js` sends the `open` reply before the events, while the real player's events of an old
  session can arrive after the reply; it has not been aligned (TASKS REL-25).

- The DNS path of 0.1.2 (ADR-0027) stays as a fallback: lease DNS when a lease exists, system DNS
  otherwise. Whether the lease is readable by the service uids on the car is still unknown.
- Why 0.1.1 failed on the car is unknown.

### Versions and release notes

- The version numbers in `package.json`, `app.json` and `mgu-repo.json` are still 0.1.2 in this tree;
  the bump to 0.1.3 happens after the integration work finishes.
- `BUILD_FLOOR` in `packages/core/clock_floor.js` must be moved to the release date (TASKS.md REL-13).

## 0.1.2 (experimental)

> **Update after the car test of 0.1.2:** the DNS explanation below was not confirmed for this car
> (Core found no lease file and names resolved through the system DNS). See 0.1.3.

Fix round after the first car test of 0.1.1 (BMW iDrive 7 MGU, reported by a human): TorrServer by IP
address passed «Проверить», but TMDB (`api.themoviedb.org`) and a Jackett/JacRed parser by host name
both showed «Сервер недоступен». The cause below is INFERRED from mgu-uplink's documentation and
peer projects; **it has not been observed or confirmed on a car, and 0.1.2 has not been run on a car.**
Every result comes from a laptop (macOS, emulator) or Docker (linux/amd64).

### Fixed

- **Names are resolved through the mgu-uplink lease DNS** (ADR-0027). mgu-uplink routes the service
  uids but provides no resolver; the head unit's system resolver does not answer internet names.
  Core now resolves host names itself through the `dns` servers of `/run/mgu-uplink/lease.json`
  (IPv4, `ip` or `ip:port`, one resolver per server, TTL cache, re-read when the lease changes), and
  falls back to the system resolver when there is no lease. IP literals and `localhost` skip it.
  Expected effect: TMDB and parsers by host name work when mgu-uplink is online. Not verified on a car.
- **The player resolves TorrServer host names the same way** (`native/player/src/dns.c`, option
  `--dns-lease`; system resolver as fallback). A TorrServer given by IP address was never affected.
- **JacRed probe**: a classic JacRed whose `/api/v1.0/conf` answers only `{"apikey": true|false}`
  (for example `jac.black`) is accepted; before, «Проверить» reported `bad_response`.
- **Retries** skip TLS failures and `ENOTFOUND`; the TLS-versus-other classification no longer looks
  at the host name in the error text (it could match); Node 8 TLS offers the full curve list
  (`ecdhCurve: 'auto'`).
- **Banner**: «Нет связи: показаны сохранённые данные» appears only when TMDB answers were really
  served from the cache (`net.state.cached`). Otherwise it reads «Нет связи с TMDB (DNS)» (or another
  reason), or «TMDB отвечает с перебоями» when degraded.
- UI: editors start with focus on the first field (not on the rail); Save / Delete / Cancel moved into
  the title row, so nothing is clipped at the 638 px edge; a drawn radio mark replaces the «○» glyph;
  the Settings title stays fixed above the category list; the rail and Settings selection has a
  stronger fill with a white label (contrast checked by tests); disabled buttons have an outline and
  grey text instead of a fill; the test result line has its own wrapped line under the buttons.

### Added

- **Real error causes in «Проверить»** (contract API 1.1.0, additive, `PROTO` stays 1): new status
  `dns`, TLS failures of TMDB and parsers reported as `tls` (0.1.1 said `unreachable`), plus `cause`
  (for example `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `CERT_NOT_YET_VALID`) and `clockSuspect`
  (certificate date error while the clock is behind the build date). The UI shows the cause and a
  hint to check the date and time. A 1.0 UI cannot read the `dns` status (`bad_reply`), so app and
  Core are released together (see CORE_API.md §2.1).
- **Diagnostics**: name resolution (via mgu-uplink with N DNS / system DNS), lease yes/no and its
  update time, the last DNS error, Core clock («отстают» when behind) and build date, Node and
  OpenSSL of the service, the last transport error per service (TMDB, images, parser, TorrServer),
  and a button «Проверить связь с TMDB» (new method `diag.net`: DNS and one HTTPS request without the
  key; HTTPS 401 is the normal good result). Core logs one «name lookup» line at start.
  `net.state` and `diag.status.net` carry `cached`, `reason`, `cause`, `clockSuspect`.
- Dev: fake Core option `--net-fault none|dns|cached|tls|clock|refused`; env `CINEDRIVE_UPLINK_LEASE`
  points Core at a FIXTURE lease on the desk or in Docker.

### Tests (desk)

`npm test` (Node 23.7.0): pass 1977, fail 0. `sh test/node8.sh` (Node 8.16.2, Docker): pass 1949,
fail 0, skip 28. Player (Docker, Ubuntu 18.04 and Debian 12): ctest 6/6, integration pass 34, fail 0;
e2e with the real player pass 19, fail 0. In Docker with the system resolver deliberately broken
(`--dns 127.0.0.1`) and a FIXTURE lease, TMDB answered 401 and a parser answered `ok`; without a
lease the result was `dns`. These do not prove anything about the head unit.

### Versions and release notes

- Versions 0.1.2 (`package.json`, `app.json`, `mgu-repo.json`, app fallback version, Core default).
- `BUILD_FLOOR` in `packages/core/clock_floor.js` (2026-12-06) must be moved to the release date at
  each release; it is not yet in the release checklist (open item in TASKS.md).

## 0.1.1 (experimental)

- **Built-in TMDB key** (ADR-0026): the release build writes the owner's TMDB v3 key from the GitHub
  secret `TMDB_API_KEY` into the `cinedrive-d` package only (`services/cinedrive-core/tmdb_builtin_key.json`);
  a release without the secret fails. Core prefers it over a key stored by 0.1.0, registers it with the
  log redactor (masked anywhere in a log line, also in URL paths) and reports `tmdbKeySource`
  (`builtin` / `user` / `none`) in `diag.status`. Desk and e2e runs use `CINEDRIVE_TMDB_KEY` with a FIXTURE key.
- Settings → TMDB and the first-run wizard no longer ask for a TMDB key (no wizard step, no "TMDB key
  later" hint); the wizard opens when no parser and no TorrServer are configured. Diagnostics shows
  whether the build has a key, and a damaged key file (`tmdbKeyError`) as such. The Settings → TMDB note
  follows the real key source; a key stored by 0.1.0 can be removed there.
- Store texts (`app.json`, `cinedrive-d` description), README, INSTALL, UI and CAR_TEST_PLAN no longer
  tell the user to get or type a TMDB key.
- Release: the player binary is built with the tag's version (`CD_RELEASE_VERSION`; `build.sh` defaults
  to `package.json`, no longer a fixed 0.1.0); the keyed hand-over artifact is kept 1 day.
- Log redaction of registered literals is case-insensitive.
- Versions 0.1.1 (`package.json`, `app.json`, `mgu-repo.json`, app fallback version, Core default).

## 0.1.0 (experimental)

Tag only after a green merged tree, a player rebuilt from the current `native/player/src`, and the
first run of `release.yml` (REL-3).

First installable build for the MGU Store (source `usbkrapal/cinedrive`, mode Releases). It works end
to end on the desk against mock servers. Nothing in it has been verified on a head unit; car-specific
paths are written from the documented platform facts and fail safe (no picture, software decode,
error shown, UI process stays up).

### Added

- **App `cinedrive`** (UI, Node 8 on the kit, no browser): first-run wizard; Home with hero, TMDB rows
  and library rows («Продолжить», bookmarks, history); Фильмы / Сериалы / Мультфильмы / Аниме grids
  with genre chips and sort; Search (movies / series / people) with an on-screen keyboard (RU / EN /
  digits / symbols, URL and secret modes); Details (cast, similar, seasons and episodes with progress);
  Person; Sources with streamed results, verdicts, sort and a multi-file picker; Player screen (op 19
  video, OSD, seek steps, audio track, next episode, podcast view without a picture); Library;
  Settings (TMDB, parsers, TorrServers, player, driving mode, network, cache, diagnostics, About with
  the TMDB notice); consent page; Diagnostics.
- **Driving modes** (ADR-0020, ADR-0022): «Пауза» (default) / «Только звук» / «Видео в движении (для
  пассажиров)». The third needs a recorded consent and is armed only while parked (RideTube-style drive
  lock). The park gate fails closed: unknown speed or selector = driving.
- **Core `cinedrive-core`** (ADR-0021, ADR-0025): contract v1 on `core.sock`; settings with
  write-only secrets; TMDB catalogue with the user's own key, rate limit and a ≤ 7-day disk cache;
  image fetch and decode in Core (own JPEG/PNG decoders, caps before allocation); source search over
  the user's Jackett / JacRed / Prowlarr with merge and the Source Selection Engine (docs/SELECTION.md);
  TorrServer add / metadata / preload with torrent ownership; player session hand-off; library
  (bookmarks, history, progress, continue watching); diagnostics.
- **Player `cinedrive-playerd` 0.1.0** (ADR-0023): release build in Ubuntu 18.04 (glibc 2.27, max
  symbol GLIBC_2.17 by the audit), static LGPL FFmpeg 5.1.11 subset; sessions on `player-ctl.sock` /
  `player.sock`; HTTP Range client with Basic auth from session fields; MSDK hardware path via dlopen
  (unverified on car) with libavcodec software fallback; MGVF I420 frames; ADTS audio files.
- **Supervisor `cinedrive-d`** (ADR-0024): root supervisor, static privilege-drop launcher,
  `peer_uid.node` (`SO_PEERCRED`, from our MIT mgu-lampa), fixed service uids 3941 (Core) / 3942
  (player), Store packaging (`release/build.py`, `tools/build_store.py`, `mgu-repo.json`), deterministic
  archives, `release/publish.py` and `.github/workflows/release.yml` (draft → verify → publish).
- **Platform Adapter** `packages/platform` (`mgu` / `emu`): park gate, drive lock, car audio through
  BMW MediaPlayer (unverified on car).
- **Desk E2E** `tests/e2e/`: 19 steps from the wizard to resume after a Core restart, with the fake
  player on the laptop and with the real release player in ubuntu:18.04.
- **Release licences and LGPL files**: `licenses/` and `THIRD_PARTY_NOTICES.md` now cover FFmpeg 5.1.11
  (LGPL-2.1, source link and SHA-256, configure line, relink steps), the vendored Intel Media SDK
  headers (MIT) and Inter (OFL-1.1); both packages carry the texts. `release.yml` publishes the
  player's LGPL files (FFmpeg source tarball, configure line, licence text, relink objects, build
  info, audit, checksums) as release assets; `release/publish.py prepare --player-compliance` checks
  them against their checksums, the FFmpeg pin and the packaged player and refuses a release without
  them.
- Docs: CAR_TEST_PLAN.md (what a car owner checks, in Russian), INSTALL.md, UI.md, CORE.md, CORE_API.md, PLATFORM.md, PLAYER_CLIENT.md, SELECTION.md,
  ADR-0021…0025, emulator screenshots in docs/screenshots/.

### Fixed

- Home did not show the first «Продолжить» / bookmark / history row until the app restarted (found by
  the desk E2E run).
- Final review fixes: a stream without a container duration no longer loses every `info`/`time`
  event (the player omits `durationMs`); `playback.prepare`/`files` end their metadata wait and
  preload before Core's 100 s timeout; a revoked mode-3 agreement leaves the UI and the drive lock at
  once; Core drops a mode-3 agreement given under another app install and on import (ADR-0020); a
  late `playback.prepare` answer after Back no longer opens the player; subtitle pairing of crafted
  torrents is bounded; `image.get` work is bounded and aborted with its last waiter; `clock` carries
  `fileId`; `source_refused` (TorrServer MaxSize) has its own text; release notes state codecs, patent
  position and LGPL assets; THIRD_PARTY_NOTICES lists every file taken from mgu-lampa / MGU Browser.

### Known limitations

- Unverified on car: renderer and input, park-gate signals, MediaPlayer audio, MSDK decode, file and
  socket permissions, tmpfs, uids and network, Store install / update / uninstall.
- Audio is not checked by any automatic run.
- The English UI is partial: strings missing from the English table are shown in Russian.
- No collections row, «Мои торренты», timetable or "recommended for you" row; search history is kept
  in memory only.
- Known UI defects U-20…U-25 (TASKS.md) are fixed; HMI Back on Sources in the emulator (U-19) is open.
- Not yet done: `release.yml` and `ci.yml` have never run on GitHub (first run on a test tag in
  `usbkrapal/cinedrive`); the Inter font file's upstream origin is unverified (TASKS U-5a).

## 0.0.1

Scaffold and proofs of concept (UI framework, player PoC, Core libraries, provider clients). Never
released.
