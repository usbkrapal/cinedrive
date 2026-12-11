# Audio rig: film sound against a strict FAKE car

One command plays a generated film for minutes and measures what would be seen and heard. Laptop and
Docker only. **It says nothing about a real car**: the car side is a model built from the notes of other
projects (RideTube, media-client, Vizualyse), not from our own measurements.

| Real | FAKE |
|---|---|
| player binary (`--player`), player client, `media_audio_bridge.js`, `media_audio_mgu.js`, `app.json` (all from `--code`), Node 8.16.2, Ubuntu 18.04, 64 MB media tmpfs | AudioManager + MediaPlayer (`fake_car.js`), Core (only `session.open`), file server with a link speed, the user, software decoding (no GPU) |

The UI (`screen_player.js`) is not run; `rig.js` repeats its calls (open, video on, seek, play/pause,
new session for another audio track).

## Run

Needs Node on the host, Docker (`DOCKER_HOST`/`DOCKER_CONFIG` as in CLAUDE.md) and the image
`cinedrive-player-dev` (for FFmpeg; `sh native/player/test/run_docker.sh` builds it).

```sh
node tests/e2e/audio_rig/run.js                       # this checkout + dist/cinedrive-playerd-x86_64, all cases
node tests/e2e/audio_rig/run.js --player BIN --code DIR --film /some/cache --out /some/out
node tests/e2e/audio_rig/run.js --only play/normal,seek/slow-open     # exact names, any scenario/variant pair
node tests/e2e/audio_rig/run.js --only '^seek'        # regex over the default list; --list shows it
node tests/e2e/audio_rig/run.js --only long/normal --film-seconds 1230 --long 1200     # 20 minutes
node tests/e2e/audio_rig/selftest.js                  # checks the rig itself, 2 s, no Docker
```

| Option | Meaning |
|---|---|
| `--jobs N` | cases at the same time (3). A WARNING line says when the computer was too busy |
| `--film DIR` | keeps the film between runs (about 150 MB, 1 minute to make) |
| `--film-seconds N`, `--long S` | film length (360), length of the `long` scenario (300) |
| `--link MBIT` | link speed for every case (20; the film needs 3.4 on average) |
| `--car k=v,...` | any setting of `DEFAULTS` in `fake_car.js`, e.g. `openDelayMs=300,gapMs=500,tickMs=1000` |
| `--player-args "..."` | extra player options (the launcher passes none) |
| `--car-film DIR` | the car cases with the film of `carfilm.py` (below) |
| `--audio-tag on` | the FAKE Core sends a FIXTURE `audioTag` (title + 30 KB picture): every cut starts with an ID3 tag (Core always sends it since 0.1.7, PLAYER.md §4.3) |
| `--samples` | also writes `<case>.csv`: ms, picture film ms, sound film ms, position, should play, file |

Exit code: 0 all ok, 1 some case over a limit, 2 the rig could not run. Results: the table, `summary.json`,
and per case `<case>.json`, `.log` (car, app and player events on one time line), `.player.log`.

### The 0.1.3 freeze

```sh
git worktree add --detach /some/v0.1.3 v0.1.3
node tests/e2e/audio_rig/run.js --expect-freeze --code /some/v0.1.3 --player RELEASED_0.1.3_PLAYER
```

Exit code 0 means every case showed the freeze (verdict FREEZE: the picture stands still for 10 s or more,
the shown time keeps jumping back, and the MediaPlayer ran out of its file). The released player is
`cinedrive-playerd-x86_64` of v0.1.3, SHA-256 `c96f035f96be71e4760056dd8392453e0835bf514ddb4d1bc3538f7b0095f9ed`.

## The film

`film.py` makes it with FFmpeg (no third-party media): 640x360, 24 fps, uneven video bitrate (about 0.7 to
20 Mbit/s per second of film), keyframes up to 5 s apart, two variable-bitrate AAC tracks. Every picture carries its frame number
as a bar code; every second there is a beep and a white flash.

- **Picture**: the rig reads the bar code from the MGVF file, so it knows which frame is really shown.
- **Sound**: each AAC frame is unique. The FAKE MediaPlayer looks up the frames of the opened file in
  `film.json`, so it knows which moment of the film is heard. What the player claims (`startMs`) is not used.
- `film.py` decodes the beeps again and stops if they are more than 20 ms from their flashes.

The decoder delay of the car's own player and the display delay are not modelled.

## Car film: what a viewer does with a 75-minute film

`carfilm.py` makes a film like a typical release out of your own short camera clips (1280x536, 23.976 fps, H.264
High with B-frames, keyframes up to 10 s apart, 1.3 Mbit/s with peaks near 10, two AAC tracks, moov at the end; also
MKV, 1080p at 5 Mbit/s, a second film and one with AC-3 only). It carries the same kind of bar codes (18 bits) and
unique sound. **Keep the clips and the film outside the repository.** Host `python3` and FFmpeg, about 20 minutes,
the 1080p one 20 more (`--skip-1080`), 5 GB.

```sh
python3 tests/e2e/audio_rig/carfilm.py /outside/car-film CLIP1.mp4 CLIP2.mp4 --ffmpeg /usr/local/bin/ffmpeg
node tests/e2e/audio_rig/run.js --car-film /outside/car-film --jobs 2                 # all car cases, about an hour
node tests/e2e/audio_rig/run.js --car-film /outside/car-film --only car-jumps/normal,car-steps8/lte
```

The scenarios and their limits are in `carcases.js`: steady play (20 s, 5 and 20 minutes), jumps of 15 and 30
minutes both ways, the buttons once, 8 times and 30 times quickly (`car-press30x30` = 15 minutes with +30 s), the end, pauses of
10 s and 5 minutes, another track after a far jump, resume at 47 minutes, another film in the same process, a call
(also during a file change), the radio, mute, a popup, the three driving modes, a film without AAC. The limits are
what we think a viewer accepts: no stop over 1 s, one silence at most 0.6 s, sound within 200 ms of the picture 94 %
of the time, after a press the picture within 5 s (8 s on `lte`), the sound at most 3 s later, at most 2 s from the
asked place. Variants `lte` (8 Mbit/s, 500 ms before the first byte of every request) and `tunnel` (25 s without
network). Not run here: the UI itself (a popup only hides its surface; the gate's calls are repeated with the real
`decide()`). What the mute key does to the car's MediaPlayer is UNKNOWN, so both guesses are cases.

## FAKE car rules

- `playFile` reads the file after `openDelayMs`, starts after `gapMs`, and plays only what was in the file then.
  At that end: STOP, `elapsed` stays.
- After any STOP (end of file, STOP button, route gone) `playFile` and PLAY answer OK and do nothing until
  there is a new AudioManager connection. Also after a freeze.
- Polling only: no events unless `events=true`. `elapsed` moves in 250 ms steps.
- `setTime` 0 is ignored, dropped before the first tick of a new connection, and past the end it stops the
  player with ITEM_UNPLAYABLE.
- A connection with nothing played goes back to the radio after 10 s. A second connect is refused.
- Files need o+r, folders o+x, plain ADTS (an ID3v2 tag in front is skipped).
- A method, field or event that is not in `app.json` fails and is reported as a broken car rule.

Variants (`cases.js`): `normal`, `events`, `never-starts`, `freeze-play` / `freeze-stop` (mid-file, state
stays PLAY / becomes STOP), `total-0`, `total-1`, `total-long` / `total-short` (wrong estimate, 15 %),
`late-ticks`, `slow-open`, `slow-calls` / `slower-calls` (every call takes 60 / 120 ms and a file opens slowly),
`elapsed-fast` (elapsed runs 10 % fast, the sound does not), `settime-off` (the sound lands 400 ms from where `elapsed` says), `settime-land`,
`rejects-once`, `rejects`, `pause-ignored` (PAUSE does nothing, PLAY while playing stops); with `--car pauseIgnored=true,stopIgnored=true` STOP does nothing either, `busy-route`,
`slow-net` (2.6 Mbit/s, less than the film needs), `net-stalls`, and `growing` (a player that follows a
growing file; to compare, not in the default list).

Scenarios: `start`, `play` (90 s), `long`, `seek`, `quickseek`, `pause`, `track`, `end`, `resumeat`,
`audioonly` (video off), `route` (route loss and return, twice).

## What is measured

Sampled every 20 ms. "Play time" is the time the film should play, without the wait after a start, seek,
resume, track change or returned route (at most 15 s; a longer wait counts as frozen).

| Column | Field | Meaning |
|---|---|---|
| speed, pos | `pictureSpeed`, `positionSpeed` | new film time shown / position moved, per second of play time; 1 is right |
| back | `positionBack` | how often the position went back by more than 60 ms |
| frozen | `frozenS`, `frozenMaxS` | time without a new picture for over 500 ms. Repeating the same second counts as frozen |
| sound% | `soundPct` | sound coverage of the play time |
| sync% | `inSyncPct` | the same, but within 200 ms of a moving picture |
| gaps, max ms | `gaps`, `gapMaxMs`, `gapListMs` | silences of 60 ms or more. The silence before the first sound after an action is `actions[].soundMs` instead |
| opens, A/V | `reopens[]` | per opened file: `offsetMs` 0.3-1.8 s after its start (+ means the sound is ahead), `offsetEndMs`, `silenceMs` before it, `filmSkipMs` (film sound skipped +, repeated -) |
| tmpfs, RSS | `peak` | MB; tmpfs = files with a name (a deleted file still open is not counted), RSS = the player's `VmHWM`. On an Apple Silicon Mac RSS includes the x86 translation |

Also: `soundNoPictureS` (sound while the picture stands), `pausedSoundMaxS` (sound after pause),
`wrongTrackS`, `foreignSoundS`, `ended.soundLeftMs`, and the car's counters (`car.ignoredPlayFile`, `runOuts`, `setTime`, `buttons` ...).

The limits are in `cases.js`. They are our desk targets, looser where the variant makes a fault
unavoidable. Where the car gives no usable sound clock (`never-starts`, `rejects`, `total-0`, `total-1`)
only the picture is judged: it must go on.
