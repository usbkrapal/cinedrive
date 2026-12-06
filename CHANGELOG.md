<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes. Versions follow semver; the `0.x` line is experimental. **No version has been
run on a car.** Every result below comes from a laptop (macOS, emulator) or Docker (linux/amd64).

## 0.1.1 (experimental, not yet tagged)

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

## 0.1.0 (experimental, release tooling ready, not yet tagged)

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
