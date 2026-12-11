<!-- SPDX-License-Identifier: MIT -->
# Real-chain desk test (laptop + Docker; nothing here is a car result)

The whole playback chain with real components, everything except the car: a **REAL TorrServer MatriX.152**
(the official image `ghcr.io/yourok/torrserver:MatriX.152`), **REAL BitTorrent** (FIXTURE torrents seeded by
aria2 through a FAKE local tracker), the **REAL Core** and **REAL UI app** on Node 8.16.2 (ubuntu:18.04), and
the **REAL release player** `dist/cinedrive-playerd-x86_64` (`--hw off`, SW decode). MOCK: TMDB (HTTPS) and the
parser (Jackett-shaped, returns the FIXTURE torrents' magnets). Private docker network created with
`--internal`: no internet, no public tracker, no DHT.

```sh
sh tests/e2e/real_chain/run_real_chain.sh          # phases "full slow https", about 5 minutes
CINEDRIVE_RC_OUT=DIR CINEDRIVE_RC_MEDIA=DIR CINEDRIVE_RC_PHASES="full" sh tests/e2e/real_chain/run_real_chain.sh
CINEDRIVE_RC_PHASES=slow CINEDRIVE_RC_SLOW_CPUS=0.3 CINEDRIVE_RC_SLOW_APP_CPUS=0.3 sh tests/e2e/real_chain/run_real_chain.sh
```

Needs `DOCKER_HOST`/`DOCKER_CONFIG` as in CLAUDE.md, the release player (`sh native/player/release/build.sh`),
host `node` and `openssl`. Images (internet only once, to pull/build): `ghcr.io/yourok/torrserver:MatriX.152`,
`node:8.16.2-slim`, `ubuntu:18.04`, `alpine:3.20` (the seeder image `cinedrive-realchain-seeder` = alpine + aria2,
built by the script), `cinedrive-player-dev` (ffmpeg for the media). Output folder: `<phase>/report.json`
(every step with its evidence and timings), `run.log`, `core.log`, `player.log`, `torrserver.log`,
`seeder.log`, `tracker.log`, `cpu_limits.txt` (the `--cpus` really applied), `frame_*.png` (MGVF frames).

## Containers

| Name | Image | Job |
|---|---|---|
| tracker | node:8.16.2-slim | `fake_tracker.js`: FAKE HTTP tracker (BEP 3/23), peers in memory |
| seeder | alpine + aria2 1.37 | checks the FIXTURE data (`-V`) and seeds the three torrents |
| ts | `ghcr.io/yourok/torrserver:MatriX.152` | default settings, HTTP Basic auth (FIXTURE account); phase https: TLS on 8091, no login |
| player | ubuntu:18.04 | the release player; `player.sock`, `player-ctl.sock` and the MGVF file on a shared volume `/run/cd` (Unix sockets work across containers on one VM kernel) |
| app | ubuntu:18.04 + Node 8.16.2 | `run_real.js`: MOCK TMDB + MOCK parser, REAL Core, `ctl_proxy.js`, REAL UI (headless, as `tests/e2e/run.js`) |

FIXTURE media (`gen_media_real.sh`, lavfi testsrc2 + tones, 1280x720 H.264 + AAC):
A = folder with **one MP4 whose moov atom is at the END** (like YTS) + a JPEG + a .txt; B = one MKV
(single-file torrent); C = folder with two equal MKVs (the file picker). `make_torrent.js` makes v1 torrents
(256 KiB pieces) announcing to the tracker.

`ctl_proxy.js` sits between Core and `player-ctl.sock` (Core's `CINEDRIVE_PLAYER_CTL_SOCK` points at it): it
forwards bytes unchanged and only times `session.open` (request out, player reply back); it never logs a line's
contents (URL, credentials). Test knobs: hold the player's reply N ms, drop Core's connection, send a private
`status` ping on the live connection (control-loop latency).

## Steps

Phase **full** (player unlimited): wizard on first run (Jackett MOCK and the REAL TorrServer address, login,
password typed on the on-screen keyboard) → `settings.test` (TorrServer answers `MatriX.152`) → Home → search
→ Details → «Смотреть» (only lists the sources: nothing starts within 1 s) → the first source (add → metadata → preload from the swarm → `opening` → `session.open` →
Playing, MGVF frame non-black, position advancing, decode fps from the player's counters) → pause/resume →
seek +30/−30 → stop at ~40 s (progress saved) → «Продолжить», the first source resumes at the saved position → seek near the end →
Ended → open twice in a row → the MKV (B) from the list → the two-file release (C) → file picker → Part 2 →
the MP4 with moov at the end (A), seek near the end → Ended → ctl connection made by the sources-screen
warmup (Core's 1.5 s budget) → ctl connection made by `playback.prepare` (3 s budget) → control-loop pings
while playing → Back + «Смотреть» at once → ARTIFICIAL reply delays (1.2/2.0 s on the warmup connection,
2.0/3.5 s on the prepare connection) → no secrets in the Core log → no UI error.

Phase **slow**: the same Core/TorrServer, the player container `--cpus 0.3` (optionally the app too):
both ctl paths, pings while playing, quick re-open, three «Смотреть» in a row.

Phase **https**: TorrServer at `https://<ip>:8091` without a login, as on the owner's server (the certificate is
a throw-away one that Core trusts). «Смотреть» plays through Core's loopback relay (ADR-0029): non-black frames,
the same bytes for Range reads through the relay and directly, seek ±30 s and near the end → Ended, the MP4 with
moov at the end. Negative check: no `session.open` ever carried an https URL or credentials. The app container
shares the player's network namespace, so both have one loopback, as on the car.

## Phase car: a 75-minute film over a bad mobile link (optional)

```sh
CINEDRIVE_RC_PHASES=car CINEDRIVE_RC_FILM=DIR [CINEDRIVE_RC_CASES=REGEX] [CINEDRIVE_RC_ROOT=SNAPSHOT] sh tests/e2e/real_chain/run_real_chain.sh
```

`DIR` is made by `tests/e2e/audio_rig/carfilm.py` from your own clips and stays outside the repository. All cases:
about an hour. `CINEDRIVE_RC_ROOT` tests the code and `dist/` player of another checkout. Files: `run_car_film.sh`,
`car_film.js` (cases), `car_film_measure.js`, `link_agent.sh`; extra image `cinedrive-realchain-net` (alpine + iproute2).

REAL: TorrServer MatriX.152 over https, the torrent (1 MiB pieces), Core with its relay, UI, audio bridge and adapter,
player. FAKE: the car's AudioManager and MediaPlayer (audio rig, variant `normal`). The app's clock runs in real time.
**0.1.7: MediaPlayer rig, kept.** The app's film sound is the player's PCM now (ADR-0004 rev 5); `car_film.js` gives the
app the PCM route on the FAKE car, but this rig has no PCM sink, so the film plays silent with the «Нет звука» notice:
the picture, stall and message measurements hold, the sound columns stay empty and the sound limits fail. The 0.1.7 sound
is measured with fake_asound by `tests/e2e/e2e_stack.js`.
TorrServer's cache is emptied before each case, so every jump goes to a part that is not downloaded.

- Link: the seeder and TorrServer -> car both send at 20, 6 or 2.5 Mbit/s (`tc netem`); the round trip car <-> TorrServer
  gets 60, 120 or 250 ms more. No jitter, no random loss.
- Tunnel: every packet of the car is dropped both ways, with no error to the programs.
- TorrServer restart: SIGKILL, 8 s down, same address. Its `trackers.txt` names the FAKE tracker, in place of DHT.
- Jumps: `direct` is one `seek` command; `press` is the 30 s button every 180 ms, as a viewer does it.
- `report.json`, per step: `pictureS` / `soundS` (first steady second of picture, first film sound), `pictureStoodS`,
  `soundMissingS`, `stoodNoTextMaxS` (picture stands and the screen says nothing), `soundMinusPictureMs`, `screen` (texts
  with their times). `<case>.csv`: the samples. Limits: 10/20/40 s for a jump at 20/6/2.5 Mbit/s, 30 s after the link is
  back, 45 s after a restart, 3 s of standing picture or silence without a text.

### Cases stutter-* and relay-restart (ADR-0034, 0.1.6)

```sh
CINEDRIVE_RC_FILM=DIR CINEDRIVE_RC_SLOW_FSYNC=1 CINEDRIVE_RC_CASES='^stutter-' [CINEDRIVE_RC_PLAY_S=300] \
  [CINEDRIVE_RC_ROOT=SNAPSHOT_OF_0.1.5] [CINEDRIVE_RC_CORE_RELAY=0] sh tests/e2e/real_chain/run_car_film.sh
```

The https film (`film.mp4`, 1.57 Mbit/s) over a 2 Mbit/s link (about 1.3x, +60 ms round trip) for `PLAY_S` seconds.
`slow_fsync.c` (built in `cinedrive-native-dev`, LD_PRELOAD on Core only) delays every fsync/fdatasync of Core by
a random 0.5-3 s in `stutter-fsync*` (0 in `stutter-plain` / `stutter-jpeg`); `*-jpeg` keeps two `image.get` of
ever new posters running on Core's loop. `report.json` → `stutter`: `playS`, `waitS`, `underruns` (Playing →
waiting), the play and wait stretches, and how often the shown picture stood still more than 1 s.
`relay-restart` (20 Mbit/s) kills Core's relay process (0.1.6) after 40 s of film and checks that the film goes
on by itself (the player reconnects to the same URL). `CINEDRIVE_RC_CORE_RELAY=0` runs 0.1.6 with the relay inside
Core (only the fsync fix).

## Results of the stutter cases (2026-12-09, branch https016; not a car)

Link 1.9 Mbit/s, `CINEDRIVE_RC_CAR_RMEM="4096 65536 262144"`, fsync 0.5-3 s, 300 s: 0.1.5 play 241.3 s / wait 58.7 s,
12 underruns; 0.1.5 without the slow fsync 300 / 0; 0.1.6 300 / 0, also with JPEG load and with the relay inside
Core. With the default receive buffers at 2 Mbit/s 0.1.5 did not stutter. relay-restart: back in 0.9 s, the film
went on by itself. Details: STATUS.md "0.1.6".

## Results after the 0.1.3 integration (2026-12-06, same setup; not a car)

`CINEDRIVE_RC_PHASES="full https"`: **full pass 22/0, https pass 9/0**. https: prepare 3.1 s, «Смотреть» → Playing
4.6 s, 30 fps, no drops. Release C (file smaller than the preload size): prepare 2.1 s instead of 16–17 s.
ARTIFICIAL reply delays of 1.2, 2.0 and 3.5 s all play now (`session.open` has its own 5 s). The slow phase was
not repeated.

## Results before the integration (2026-12-06, before the hand-off fixes; colima on Apple silicon, linux/amd64 under Rosetta; not a car)

`run_real_chain.sh` (full, slow 0.3, https): **full pass 22/0, slow pass 9/0, https pass 5/0**; extra run
`SLOW_CPUS=0.3 SLOW_APP_CPUS=0.3`: **pass 9/0**.

- First play from the swarm: prepare ≈ 3.0–3.5 s (adding 2–12 ms, metadata ≈ 10–50 ms, preloading from
  ≈ 2.0 s to 100 % at ≈ 3.0 s, 1 peer, ≈ 34 MB/s), «Смотреть» → Playing 3.1–5.0 s; cached torrent: prepare
  11–30 ms, → Playing ≈ 1.3 s (autoplay) or 40–50 ms after the press on a row.
- `opening` event → `session.open` reply (UI clock): **2–15 ms** in every run; the player's own reply time
  (proxy): **0–3 ms** unlimited, **0–2 ms** with the player at 0.3 CPU, **max 75 ms** with player and app at
  0.3 CPU. Control-loop `status` pings while playing: max 1 ms / 74 ms / 75 ms. No `player_down` without the
  artificial delay; never close to the 1.5 s budget.
- ARTIFICIAL delay: warmup connection: +1200 ms → ready, **+2000 ms → `player_down` after ≈ 1.5 s** (UI note
  «Не удалось запустить: Плеер не запущен»); prepare connection: +2000 ms → ready, +3500 ms → `player_down`
  after ≈ 3.0 s. Core starts and warms up the ctl connection itself (core_service.js start → warmup(1500)),
  so the 1.5 s budget is the normal case, not only after the sources screen.
- At 0.3 CPU the SW decoder drops frames (shown 6–31 fps, 25–30 decoded); the picture stays non-black.
- MP4 with moov at the end: plays, seek to ~12 s before the end, Ended.
- **https TorrServer**: catalogue, parser, `settings.test`, add/metadata/preload all work in Core; then the
  player refuses the stream URL (`bad_url`) 1–3 ms after `opening`; prepare ends as `upstream`, the sources
  screen shows «Не удалось запустить: Сервер ответил ошибкой». Same shape as the car report (dialog closes right
  after «Открытие…»), different error text.
- Two-file release C (15.7 MB files): MatriX.152 reports `preload_size` 33554432 (32 MiB) for a 15.7 MB file
  and stops at `preloaded_bytes` 8126464; Core waits for 95 % until its 15 s stall timeout, so «Смотреть» →
  Playing takes ≈ 18 s for files smaller than the server's preload size.

## Not covered

The car's CPU, network, MSDK decode, renderer, audio and park gate; a swarm with many slow peers; TorrServer
behind a reverse proxy or with `--force-https`.
