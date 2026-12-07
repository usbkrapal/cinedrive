<!-- SPDX-License-Identifier: MIT -->
# Desk end-to-end run (laptop + Docker; nothing here is a car result)

Everything below runs on a laptop or in Docker against **MOCK** servers with **FIXTURE** data. It shows that
the pieces work together; it says nothing about the head unit, its network, its renderer or its decoder.

## What is real and what is not

| Piece | In `run.js` (laptop) | In `run_docker.sh` | In the emulator (`serve.js`) |
|---|---|---|---|
| UI app `apps/cinedrive` | REAL, headless on a FAKE renderer link (`packages/ui/test/fake_link.js`), FAKE timers advanced by the run, FAKE park gate | same, Node 8.16.2 | REAL, kit emulator (`dev/emu.js`) |
| Core `services/cinedrive-core/main.js` | REAL process, `CINEDRIVE_PLATFORM=emu`, temp state dir | REAL, Node 8.16.2 | REAL |
| Player | FAKE `dev/fake_player.js` (colour bars, no stream read) | REAL release binary `dist/cinedrive-playerd-x86_64`, `--hw off` (SW decode, no GPU in Docker) | FAKE (frames into `.dev/shm`) |
| TMDB | MOCK over HTTPS (self-signed certificate made per run with openssl; Core trusts it through `NODE_EXTRA_CA_CERTS`) | same (certificate made on the host) | same |
| Jackett / JacRed / Prowlarr / TorrServer | MOCK `tests/contract/mock_servers.js`; TorrServer `/stream?play` serves a synthetic MKV with HTTP Range | same | same |
| OS | macOS | ubuntu:18.04 (glibc 2.27, as on the unit) under linux/amd64 emulation | macOS |

Why the real player only in Docker: the UI and Core talk to the player over Unix sockets, which do not cross
the colima VM boundary, so the whole stack runs in one container there.

One test-only shortcut: Core asks TMDB only at its official hosts (ADR-0031), so Core is started
with `node -r dev/tmdb_mock_preload.js`, which sends those requests to the HTTPS MOCK (desk only, not in a
release package). The TMDB key stands in for the build's built-in key (ADR-0026): the FIXTURE key is given to Core as
`CINEDRIVE_TMDB_KEY`, and nobody types it. Everything else (parser, TorrServer with login and password) is
typed in the first-run wizard on the on-screen keyboard, key by key.

## Commands

```sh
sh tests/e2e/gen_media.sh OUT                     # synthetic 60 s 1280x720 H.264 + AAC MKV (lavfi testsrc2), in Docker
node tests/e2e/run.js --media OUT/fixture_e2e_h264_aac_720p_60s.mkv [--report r.json] [--keep]
sh tests/e2e/run_docker.sh [MEDIA]                # REAL player; CINEDRIVE_E2E_OUT=DIR keeps report.json, logs, frame PNGs
node tests/e2e/serve.js --media FILE [--configure] --write-env ENV   # stack for the emulator
env $(cat ENV) node dev/emu.js --no-open --port 8092
```

`npm test` runs `test/e2e_harness.test.js`: the Range MOCK, and the whole `run.js` with the FAKE player
(skipped where no openssl binary exists; the node:8 images have one, so it runs under Node 8 too).

## Steps and what each asserts

1. First run opens the wizard (nothing configured).
2. Wizard: language, «Пошагово» goes straight to the parser step (no TMDB key step); `settings.get` shows no stored key,
   `diag.status` says `tmdbKeySource: builtin`, and no answer carries the key.
3. Wizard: Jackett (type, address, key), TorrServer (address, login, password), prefs, finish → Home.
4. `settings.test` for TMDB, the parser and TorrServer: all `ok`.
5. Home: TMDB rows with cards; pictures decoded by Core and uploaded to the renderer (IMAGE messages).
   5a. (0.1.5) Filter: posters without typing; preset «Аниме-сериалы» asks the MOCK for Japanese TV animation; Core keeps the choice.
6. Search: «General» typed on the keyboard (layout switched to EN as a user would); results grid; the TMDB MOCK saw the query.
7. Details: a movie card from the results opens Details with its title.
8. Sources: «Смотреть» lists and starts nothing; it runs the configured Jackett; rows with verdicts.
9. Play: TorrServer add/preload, `session.open` to the player, state Playing with the MGVF path, op 19 in
   the frame. REAL player: the TorrServer MOCK saw Range reads and the MGVF file has a non-black 1280x720 frame.
10. «Пауза» on the OSD: Paused, position held for 1.2 s.
11. Park gate: resumed, then the FAKE gate says moving in mode «Пауза»: op 19 gone at once, Paused, message.
12. +30 s, back: Core has the position (> 30 s, the «Продолжить» threshold).
13. Core restarted (SIGTERM, new process, same state dir): `library.continue.list` still has it; the UI
    reconnects and Home shows the «Продолжить» row.
14. That card → Details «Продолжить m:ss» → plays from the saved position and advances. REAL player: frame checked.
15. Series: TV Details with seasons and episodes.
16. Episode 1 plays; the stream request names the S01E01 file.
17. Waiting status (added in 0.1.3): the MOCK TorrServer answers the player 3 s late; the screen counts the seconds. With
    the REAL player its `progress` events must arrive and `status` must carry the 0.1.3 fields.
18. Settings: «Только звук» saved; «Видео в движении» opens the consent page; cancelling keeps «Только звук».
19. No TMDB key, Jackett key or TorrServer password in the Core or player logs.
20. The app logged no error.

## Results (2026-12-06)

- 0.1.5 integration (2026-12-07, before the sound-safety merge): `sh tests/e2e/run_docker.sh` (REAL player, Node 8.16.2) **pass 21, fail 0**.
- 0.1.3 integration (2026-12-06): `sh tests/e2e/run_docker.sh` (REAL player, Node 8.16.2) **pass 20, fail 0**.
- Before that step was added: `node tests/e2e/run.js` (FAKE player, node v23.7.0, macOS): **pass 19, fail 0**.
- `sh tests/e2e/run_docker.sh` (REAL release player, Node 8.16.2, ubuntu:18.04, linux/amd64 under
  emulation): **pass 19, fail 0**; the frame decoded by the player after the resume shows the clip's own
  timestamp 00:00:33.867 (saved at 32.7 s): `docs/screenshots/07b_real_player_frame_mgvf.png`.

Found and fixed by this run: Home never showed the «Продолжить» row after the first watch until the app
restarted (the row did not exist at Home's first load). See `apps/cinedrive/screen_home.js` and docs/UI.md.

## Not covered (needs the car or is out of the desk's reach)

- The real renderer, touch/controller hardware, MediaPlayer audio, the park-gate signals, MSDK decode,
  the car's network and uids: **unverified on car**.
- The real player is not shown in the emulator (sockets do not cross the VM): the emulator screenshots use
  the FAKE player; the real player's output is checked from its MGVF file in Docker.
- Audio (ADTS files and car audio) is not checked by these runs.
- Real TMDB, real parsers and a real TorrServer are never contacted (no network in tests; no preset hosts).
