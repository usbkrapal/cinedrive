<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes. Versions follow semver; the `0.x` line is experimental. **No version is verified
on a car end to end; 0.1.3 has not been run on a car at all.** Car observations of 0.1.1 and 0.1.2 are
reported by a human and marked as such. Every test result below comes from a laptop (macOS, emulator)
or Docker (linux/amd64).

## 0.1.3 (experimental, not yet tagged)

Fix round after the car test of 0.1.2 (BMW iDrive 7 MGU, reported by a human). **0.1.3 has not been run
on a car.** Every result below comes from a laptop (macOS, emulator) or Docker (linux/amd64); the exact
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

## 0.1.2 (experimental, not yet tagged)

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
