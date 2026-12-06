<!-- SPDX-License-Identifier: MIT -->
# CINEDRIVE UI (apps/cinedrive + packages/ui)

Status: release 0.1.0 candidate, **desk only**. Everything below was run on a laptop against the FAKE
Core (`dev/fake_core.js`) and FAKE player (`dev/fake_player.js`) in tests and in the emulator. Nothing
here was run on a car; every car-dependent behaviour is marked **unverified on car**.

Related: ADR-0002 (renderer), ADR-0010 (flat bundle), ADR-0011 (UI runtime), ADR-0020 (driving mode),
ADR-0021 + [CORE_API.md](CORE_API.md) (Core contract), [PLAYER_CLIENT.md](PLAYER_CLIENT.md),
[PLATFORM.md](PLATFORM.md) (park gate, drive lock, car audio), `packages/ui/README.md` (scene, ops),
[DESIGN.md](DESIGN.md) (design system: tokens, type, spacing, components, states, contrast; review findings).

## 1. Structure

| File | Job |
|---|---|
| `apps/cinedrive/main.js` | kit glue only (`mgu.run`), never lets an exception escape |
| `cinedrive_app.js` | services for screens (`ctx.app`): Core link, player link, pictures, park gate + drive lock, strings, navigation, HMI buttons, FrontCCU |
| `core_link.js` | reconnecting wrapper over `packages/core_api/core_client.js` (`CINEDRIVE_CORE_SOCK`, default `/run/cinedrive/core.sock`) |
| `player_link.js` | `packages/player_client` on `CINEDRIVE_PLAYER_SOCK` (default `/run/cinedrive/player.sock`) |
| `picture_source.js` | ImageCache loader on Core `image.get` (RGBA files, ≤ 1024 px) |
| `drive_state.js` | park gate + drive lock from `packages/platform` → `decision() {video, audio, reason}` |
| `settings_model.js` | settings helpers (URL checks, cycles, entry ids, consent version) |
| `cd_strings.js` | RU (default) / EN strings, time and size formats |
| `screen_kit.js`, `screen_util.js` | shared building blocks: frame with rail, poster card, card row with skeleton / error / offline, message box, toast |
| `screens.js` | registry; screens navigate by name (`app.open(name, args)`), never require each other |
| `screen_*.js` | the screens of §2 |
| `packages/ui/osk.js` | on-screen keyboard model (RU / EN / digits / symbols, URL and secret modes) |
| `packages/ui/ui_widgets.js` | Skeleton, progress bar, badge |

## 2. Screens

- **Wizard** (first run = no parser, no TorrServer; the TMDB key is built in, ADR-0026): language →
  «Быстро: два адреса» (JacRed + TorrServer address, no keys) / «Пошагово» / «Позже» → parser (type, URL, key)
  → TorrServer (URL, login, password) → playback prefs → «Начать». Each step saves through
  `settings.set`; Back goes one step back, from the first step to Home. Nothing is preset.
- **Home**: hero strip (first TMDB card with a backdrop; title, meta, one line of overview, «Смотреть» /
  «Подробнее» on the same line; 27 % of the layer; a title too wide for the hero size takes the section
  size on up to two lines in place of the overview line) so that a full row and half of the next one are visible
  below it (test «Home balance»), then every
  `catalog.home` row loading on its own: skeleton while loading, an error with «Повторить» per row, the
  last good page (kept in memory) shown with an offline mark when Core/TMDB is unreachable. Library rows
  («Продолжить» with progress, bookmarks, history) are hidden when empty. Answers from an older load
  (e.g. before a language change) are dropped. Library changes (progress is saved every 10 s during
  playback) reload Home and Details only while they are on top; a covered screen reloads once when
  shown again. A library row Home does not have yet (the first «Продолжить» after the first watch, the
  first bookmark) is added by asking `catalog.home` again and inserting the new row where Core lists it;
  if Core is down then, Home asks again when Core is back (found by the desk E2E run, tests/e2e;
  `home_library_rows.test.js`).
- **Фильмы / Сериалы / Мультфильмы / Аниме**: `catalog.discover` grid with genre chips and a sort
  mode; cartoons = movie + animation genre, anime = TV + animation + original language `ja`. Browse
  and Search grids stop at 10 pages (200 cards, `kit.MAX_GRID_PAGES`) with a "narrow the filter" note.
- **Search**: field opens the keyboard, kind chips (all / movies / series / people), results grid,
  history (newest first, 10 entries, in memory only: see §7).
- **Details**: backdrop, poster (TMDB TV details may lack one: the poster/backdrop of the card it was opened
  from, else the title on a placeholder), meta, overview (2 lines), «Смотреть» / «Продолжить с …» / «Источники» /
  «В закладки», cast (opens a person), similar. Series: season chips, episodes with saved progress
  (paged by 40 as Core limits).
- **Sources**: `sources.find` with streamed `sources.partial`; rows with quality / codec / size /
  seeders badges, the engine verdict (ok / warn / unsupported / unknown) and its main reason; sort
  modes rank → seeders → size → quality; keyed tracker links ask for consent (ADR-0016); a release with
  several videos opens the file picker (videos first in natural order, «S01E02» before «S01E10», names
  without the release folder, «Назад»); autoplay picks the best "ok" source. Provider chips sit on their
  own line below the buttons, wrapped to the column (`kit.chipRows`). Focus starts on the first source (the
  sort button until one is listed), never on the rail.
- **Player**: Core prepares the session (`playback.prepare`), the UI opens it on `player.sock` with the
  one-use token. The picture is op 19 (VIDEO / DROP_VIDEO, MGVF path from the player) drawn only while
  `drive.decision().video` is true; OSD drawn after op 19: title, status (buffering, reconnecting,
  errors, driving message), progress and times, −30/−10/+10/+30 s (`player.seekStepS`), play/pause,
  audio track (only with > 1 track), subtitles (only when the player reports any), next episode
  (auto-next by setting). Without a picture: the podcast view (poster, title, controls). Progress is
  saved every 10 s, on pause, end and leaving.
- **Library**: tabs Продолжить / Закладки / История (remove per entry).
- **Settings** (two columns): profile/language, TMDB (built-in key note, bases, «Проверить»; no key entry, ADR-0026), parsers
  (list, add/edit/delete, enable, priority, test), TorrServers (list, primary, test), player (resume,
  auto-next, seek step, audio language, max resolution, HEVC, **«Воспроизведение в движении»**), network,
  cache (clear), diagnostics, about (versions, TMDB notice in RU and EN, no-content notice).
- **Consent page** (ADR-0020): opens only while parked, closes when the car moves; «Принимаю» only
  after scrolling to the end; saves `playback.vimConsent {version}` and the mode in one `settings.set`.
- **Diagnostics**: `diag.status` (no secrets, no URLs), renderer and picture budget, park gate state; two
  columns (this app, service runtime and the last error per service | Core and network), compact so that the
  worst case (lease, DNS error, clock behind, an error per service) fits the 638 px layer without scrolling
  (the page has no focusable lines; tested in RU and EN). Contract 1.1: names via the mgu-uplink lease (N DNS)
  or the system DNS, lease yes/no or its update time (`12-06 10:00:00 UTC`), Core clock with «(отстают)» and
  the build date only when behind, Node/OpenSSL of the service, the last error per service (kind unless the
  cause code says it, cause code, time; the date only when not today by Core's clock; «снова OK» time). «Проверить связь с TMDB» runs `diag.net` (DNS, then one HTTPS
  request without a key; HTTPS OK 401 is the good result); a 1.0 Core says it cannot.
- **Settings tests** («Проверить»): the result is on its own line under the row (2 lines max), with the cause
  in words (DNS, TLS, refused, reset, no route, certificate expired / not yet valid) and «код ENOTFOUND»;
  a certificate date error adds «проверьте дату и время в машине» (`settings_model.testResult`).
- **Banner** (`kit.netBannerText`): «Нет связи: показаны сохранённые данные» only when net.state says
  `cached: true`; otherwise «Нет связи с TMDB (DNS)» (reason from net.state) or «TMDB отвечает с перебоями»;
  the clock hint when `clockSuspect`. The state is also read from `diag.status` after every connect, because
  Core's first net.state can arrive before the link listens. Rows that failed name a network reason.
- **Editors** (parser / TorrServer): focus starts on the first field; Сохранить / Удалить / Отмена share the
  title row so nothing is under the 638 px edge.
- **Keyboard**: RU / EN / digits / symbols; URL mode (EN, quick keys `http://` `https://` `:` `/`), secret
  mode (masked, «Показать»), max length.

## 3. Input and focus rules

- Touch, iDrive controller (turn = next/previous focusable, tilt = spatial move, press = activate,
  long press / tilt left at the left edge = Back) and the HMI bar buttons BTN_BACK / BTN_HOME.
- **Focus never triggers an action** (tested by turning and tilting over every focusable of Home).
- Back restores the focus and scroll of the screen below (NavStack keeps them per entry).
- The focus ring of a poster wraps the poster only (`ringKey`), never the caption (TASKS U-18, test).
- Touch targets are ≥ 88 px tall (test on every snapshot screen), except the rail items: the eight sections
  share the layer height (77 px at 638, never below `touch.compactMin` 72) and touch each other, so all of
  them are visible without scrolling (DESIGN.md §5; **unverified on car**).
- The rail highlights the section the screen was opened from (`kit.sectionOf`: Details from Search keeps
  «Поиск»; `app.open` records it as `fromSection`, so a full stack that dropped the section screen keeps it);
  pressing that section returns to the section screen with its state. While moving, the sections locked by
  ADR-0020 (Поиск, Настройки) are drawn in `textDisabled`; a press shows the "moving" toast.
- Every screen's initial focus is in its content (Sources: first source; file picker: first video), never
  the rail. Only an automatic pick moves: once «Порядок» on Sources is pressed, focus stays on it when the
  first results arrive.
- Every character in the UI strings, keyboard layouts and string literals is in the baked atlases
  (`glyph_coverage.test.js`); new characters go into `CHARSET` of `tools/bake_fonts.js`.
- Without the renderer's controller gate, a BTN_* click within 400 ms of a FrontCCU press is the same
  knob press and is ignored (**unverified on car**, U-P10).

## 4. Driving (ADR-0020, ARCHITECTURE §9.5)

`drive_state.js` combines `platform.startParkGate()` (fail-closed: unknown = moving) and
`platform.createDriveLock()`:

| Mode | Moving: picture | Moving: sound |
|---|---|---|
| Пауза (default) | off (op 19 removed in the next frame, `video {on:false}`) | paused, message |
| Только звук | off, podcast view | plays on |
| Видео в движении (для пассажиров) | on only after consent **and** arming while parked | plays |

Rules while moving (all tested by pressing the real buttons, `test/drive_moving.test.js`):

- **Off works at once, also while moving.** In mode 3 the player OSD shows «Выключить видео в
  движении» (`pl:vimOff`): it saves `playback.drivingMode = pause`, op 19 goes in the next frame and the
  sound pauses. In Settings (if it was open when the car started) «Пауза» and «Отозвать согласие» are
  never refused; only the on direction («Только звук», mode 3) needs the car parked.
- **«Пауза» holds through transient player states.** If the gate closes while the player is in a
  state where `pause` is a no-op (Resolving, Connecting, Seeking, Reconnecting; docs/PLAYER.md state
  table), the UI remembers it and pauses as soon as the player is back in Playing/Buffering. Playback
  started in motion in «Пауза» (auto-next episode, «Смотреть») opens with `autoplay: false`.
- **No keyboard in motion.** `app.open('keyboard')` refuses while moving (toast), and an open keyboard
  closes without a change when the car starts. Search and Settings do not open from the rail.
- **No settings changes in motion.** Settings actions, the parser/TorrServer editors (note «Изменения
  недоступны в движении»), the «Только звук» warning (closes when the car starts), cache clearing and the
  first-run wizard (note «остановитесь», steps can be browsed, nothing is saved) refuse with a toast.
- Mode 3 without the agreement: sound paused, status «соглашение не принято».
- A broken platform (park gate or drive lock throwing) fails closed: moving, no picture.

Browsing stays available while moving. The real speed / gear signals and the HMI's own behaviour in
motion are **unverified on car**.

## 5. Pictures

Core decodes and scales (`image.get`), the UI reads the RGBA file at once. `ImageCache` budget:
24 MiB and 56 slots (renderer: 32 MiB / 64), no side above 1024 px; LRU eviction never drops a picture
the current frame uses. A test visits Home, sections, search, details and library and checks the peaks.
Real decode cost and memory on the MGU are **unverified on car**.

## 6. Running and testing

```sh
npm run emu -- --fake-core            # emulator + FAKE Core + FAKE player → http://localhost:8077/
node test/run.js apps/cinedrive/test/*.test.js packages/ui/test/*.test.js
CINEDRIVE_UPDATE_SNAPSHOTS=1 node test/run.js apps/cinedrive/test/screens_snapshot.test.js apps/cinedrive/test/screens_more.test.js
```

Tests: `app.test.js` (kit glue, HMI popups, FrontCCU, wizard fast path, version), `flows.test.js`
(focus never acts, moving rules, keyboard, playback with all three modes, consent, progress, keyed
link, file picker, settings editors keep secrets), `drive_moving.test.js` (ADR-0020 rules in §4 via
the real buttons, covered screens, grid cap, stale Home answers, broken platform), `screens_snapshot.test.js` + `screens_more.test.js`
(op-stream snapshots in `test/snapshots/`, safe area, touch targets, U-18, wizard step by step, row
errors and offline rows, search history, sort modes, bookmarks, player OSD / podcast, diagnostics,
picture budget, rail labels fit), `design_review.test.js` (rail fits the layer, section highlight, Home
balance, Sources / file picker focus, file order, provider chips, TV poster fallback, contrast of the theme's
text pairs), `glyph_coverage.test.js` (no unbaked glyph in any UI string).

## 7. Known gaps (0.1.0)

- Search history lives in UI memory only (Core has no API for it; the UI keeps no durable state).
- The offline row cache is in memory: after an app restart without Core/TMDB, rows show errors.
- Subtitles: the button appears only when the player reports tracks; the PoC player reports none.
- Car audio through MediaPlayer (`packages/platform` MediaAudio) is wired but **unverified on car**.
- Playback through the real release player (sessions on `player-ctl.sock`) runs in the Docker E2E
  (`tests/e2e/run_docker.sh`); on the car it is unverified.
- A stream without a container duration plays with position but no progress bar and no saved
  progress (Core's progress needs a duration).
