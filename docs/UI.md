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
  from, else the title on a placeholder), meta, overview (2 lines), «Смотреть» / «Продолжить с …» /
  «В закладки» (since 0.1.3 «Смотреть» is the only way to the sources), cast (opens a person), similar. Series: season chips, episodes with saved progress
  (paged by 40 as Core limits).
- **Sources**: `sources.find` with streamed `sources.partial`; rows with quality / codec / size /
  seeders badges, the engine verdict (ok / warn / unsupported / unknown) and its main reason; sort
  modes rank → seeders → size → quality; keyed tracker links ask for consent (ADR-0016); a release with
  several videos opens the file picker (videos first in natural order, «S01E02» before «S01E10», names
  without the release folder, «Назад»); autoplay picks the best "ok" source. Provider chips sit on their
  own line below the buttons, wrapped to the column (`kit.chipRows`). Focus starts on the first source (the
  sort button until one is listed), never on the rail. A failed start keeps the note «Не удалось запустить: …»
  above the list with «Сообщить разработчику» beside the buttons (see «Отчёт разработчику»).
- **Player**: Core prepares the session (`playback.prepare`), the UI opens it on `player.sock` with the
  one-use token. The picture is op 19 (VIDEO / DROP_VIDEO, MGVF path from the player) drawn only while
  `drive.decision().video` is true; OSD drawn after op 19: title, status (buffering, reconnecting,
  errors, driving message), progress and times, −30/−10/+10/+30 s (`player.seekStepS`), play/pause,
  audio track (only with > 1 track), subtitles (only when the player reports any), next episode
  (auto-next by setting). Without a picture: the podcast view (poster, title, controls). Progress is
  saved every 10 s, on pause, end and leaving. Error state: «Повторить» and «Сообщить разработчику» (while
  parked). In the error and stall states the row is short: «Назад», «Повторить» (focused), the report button or
  play/pause, then another track and the next episode while they fit; no seek buttons. While «Повторить» prepares a
  new session the status counts («Открываем снова… N с») and the button is disabled; leaving cancels it. In
  mode 3 «Выключить видео в движении» sits in the top bar, so no set of buttons pushes it off the layer.
  `player_trouble.test.js` checks every control against the 1790 px layer.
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
- **Editors** (parser / TorrServer): focus starts on the first field; «← Назад», the title and Сохранить /
  Удалить / Отмена share the title row so nothing is under the 638 px edge.
- **Отчёт разработчику** (`screen_report.js`, ADR-0028, docs/CORE_API.md §9.2): «Сообщить разработчику» on
  persistent UI only (the Sources failure note, the player error state, a failed «Проверить» in Settings under
  its result, «Отправить отчёт» in Diagnostics; never on a toast). Offered only when Core announces `report`
  (API 1.2), Core is up and the car is parked (`kit.canReport`); `app.openReport` refuses while moving.
  The screen calls `report.preview` (kind error|manual, origin, the failure: code such as
  `sources.playFailed:<core code>` / `player.error:<code>` / `settings.test:<status>`, cause, operation,
  time, the item's title, the text the user saw; app version, screen, park state, driving mode; the last ≤ 80
  UI log lines, ≤ 24 KB) and shows the returned body exactly, as «key: value» lines in focusable blocks the
  knob steps through (focus starts on the first block, never on «Отправить»), with its size and log line
  counts. Nothing is ellipsized there (consent: every character sent is on screen): each line is wrapped
  with the text engine and every wrapped row is its own one-line text; a long line continues in the next
  block. The header row (`kit.header`) marks its text children `shrink: 1` (layout), so a long title
  (Sources) is ellipsized after «← Назад» instead of running past the row. Nothing is sent before «Отправить» (`report.send` with that `reportId`); results: «Отправлено, №
  id» / «Сохранено, отправится при появлении связи» (Core re-sends by itself; a short toast «Сохранённые
  отчёты отправлены: N» on `report.changed`) / «Сервер отчётов не принял этот отчёт». `expired` composes the
  report again and waits for a new press; a build without the relay shows «Отправка отчётов не настроена»
  and no «Отправить». While moving the screen shows only «Отчёт можно посмотреть и отправить только на
  стоянке». Diagnostics shows «Отчётов ждут отправки: N» from `diag.status.reportsPending`. No QR fallback
  in the UI (not built). The UI log tail (`ui_log.js`) lives in memory only, redacted by
  `packages/log/redact.js`, control characters removed; Core redacts it again.
- **Keyboard**: RU / EN / digits / symbols; URL mode (EN, quick keys `http://` `https://` `:` `/`), secret
  mode (masked, «Показать»), max length.

## 3. Input and focus rules

- Touch, iDrive controller (turn = next/previous focusable, tilt = spatial move, press = activate,
  long press / tilt left at the left edge = Back) and the HMI bar buttons BTN_BACK / BTN_HOME.
- **Focus never triggers an action** (tested by turning and tilting over every focusable of Home).
- Back restores the focus and scroll of the screen below (NavStack keeps them per entry).
- Nested screens (Details, Person, Sources, the file picker, the Settings editors, Diagnostics, the report
  preview) start with an on-screen «← Назад» in their header row (`kit.backButton` / `kit.header`, key
  `hdr:back`, 88 px tall, focusable; `host.back('button')`, the same as the HMI's back). Not on Home and the
  rail sections (their way back is the rail) and not in the player (its OSD has «Назад»). The arrow is «←»
  (U+2190, baked): «‹» is not in the atlases.
- The focus ring of a poster wraps the poster only (`ringKey`), never the caption (TASKS U-18, test).
- **Dialogs block touch.** With a dialog open (`ui.Dialog` / `kit.dialog`) hit tests and scrolling search only
  inside its focus trap (`Scene.activeTrap()`); a list that was being dragged stops. Back (HMI or long
  press) closes the dialog and does not leave the screen (`dialog_touch.test.js`).
- **Touch survives a rebuild** (`host.refresh()`, `touch_refresh.test.js`). A scroll view moved by the finger
  keeps its offset (`state.touched`) and a drag continues in the view with the same key. A tap survives
  only if the same key is under the finger with the same named nodes, texts and pictures and no dialog
  opened; it runs the handler captured at finger down, so handlers must read live state. A button needs a
  stable key. The scroll view is chosen when the drag passes 12 px: the first ancestor that scrolls in the
  main direction, so a vertical drag over a poster row moves the page.
- Touch targets are ≥ 88 px tall (test on every snapshot screen), except the rail items: the eight sections
  share the layer height (77 px at 638, never below `touch.compactMin` 72) and touch each other, so all of
  them are visible without scrolling (DESIGN.md §5; **unverified on car**).
- The rail highlights the section the screen was opened from (`kit.sectionOf`: Details from Search keeps
  «Поиск»; `app.open` records it as `fromSection`, so a full stack that dropped the section screen keeps it);
  pressing that section returns to the section screen with its state. While moving, the sections locked by
  ADR-0020 (Поиск, Настройки) are drawn in `textDisabled`; a press shows the "moving" toast. Since ADR-0020
  revision 4 they are open in motion when mode 3 is armed with a valid agreement (`drive.restricted()`).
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
  движении» (`pl:vimOff`): the UI switches to «Пауза» itself at once (`app.driveOff`, also without Core), op 19 goes
  in the next frame and the sound pauses; `playback.drivingMode = pause` is saved then, and again when Core is
  back if that failed (toast «Выключено. Сохранится, когда сервис ответит»). Mode 3 in Core's old values counts
  as «Пауза» until the user accepts the agreement again. The off survives a UI restart: the app's data keeps whether mode 3 is allowed (`driveVideo`, ADR-0020 rev 4); without it (wiped data)
  mode 3 counts as «Пауза». In Settings (if it was open when the car started) «Пауза» and «Отозвать согласие» are
  never refused; only the on direction («Только звук», mode 3) needs the car parked.
- **«Пауза» holds through transient player states.** If the gate closes while the player is in a
  state where `pause` is a no-op (Resolving, Connecting, Seeking, Reconnecting; docs/PLAYER.md state
  table), the UI remembers it and pauses as soon as the player is back in Playing/Buffering. Playback
  started in motion in «Пауза» (auto-next episode, «Смотреть») opens with `autoplay: false`.
- **Passengers (ADR-0020 revision 4).** `drive.restricted()` is false while parked and, in motion, only
  when the passengers' picture is allowed: mode 3, armed while parked, current agreement version
  (`decide()` → `passenger_video`). Then Search (with its keyboard), Settings, the parser/TorrServer
  editors and their keyboards work in motion. The agreement (point 5) says this is for passengers only and
  the driver must not operate the app while moving. In «Пауза», «Только звук», mode 3 not armed or with an
  old agreement, the rules below apply unchanged. When the lock goes (mode 3 switched off, disarmed), an
  open keyboard closes and Settings lock again at once.
- **No keyboard in motion** (unless `restricted()` is false). `app.open('keyboard')` refuses (toast), and
  an open keyboard closes without a change when the car starts. A keyboard asked with `parkedOnly` (the
  first-run wizard) never opens while moving, also in mode 3. Search and Settings do not open from the rail.
- **No settings changes in motion** (unless `restricted()` is false). Settings actions, the
  parser/TorrServer editors (note «Изменения недоступны в движении») and cache clearing refuse with a toast,
  and so do «Проверить», opening Diagnostics and the Diagnostics buttons. Categories still switch, so «Пауза» stays reachable.
- **Search left open when the car starts** (same condition): field, chips, history, «Повторить» and «Показать ещё»
  refuse with a toast and a note is shown; a card already listed still opens, like browsing from Home.
- **A keyboard covered by another screen** (the wizard on top) leaves the stack when the car starts and
  the keyboard is blocked (`NavStack.remove`, `UiHost.close`); it also asks the live gate when it comes on
  top (`onShow`, before any frame) and on every key press. The agreement page closes itself, not the
  screen above it. In armed mode 3 passengers keep the keyboard.
- **Persisted permission.** The app's data (kit `settings.json`, key `driveVideo`) holds
  `{allowed, mode, consent}`: `allowed` becomes true when the accepted agreement's save finishes and false at
  the off press, before Core is asked; an unsaved «Пауза» or revoke is stored and sent again after a
  restart. A UI that starts without `allowed: true` treats Core's mode 3 as «Пауза» and saves «Пауза»
  in Core. Any code that changes `playback.drivingMode` or `vimConsent` must use `app.driveOff` /
  `app.driveOn`: after an off a plain save of mode 3 is read as «Пауза». When Core cannot write
  `config.json` it still returns the error but counts the off in memory.
- **Every start of the car reaches the screens** (`drive_safety.test.js`): each gate flip is sent on, a live
  "parked" is never reported before the gate notified it, and arming asks the live gate, not a cached state.
- **Always parked-only, every mode:** switching «Только звук» or mode 3 on (the «Только звук» warning
  closes when the car starts; its «Понятно» checks parked), the agreement page, arming (drive lock), the
  first-run wizard (note «остановитесь», steps can be browsed, nothing is saved) and «Сообщить
  разработчику» (ADR-0028).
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

- Search history lives in UI memory only (Core has no API for it; the UI's only durable state is `driveVideo`, §4).
- The offline row cache is in memory: after an app restart without Core/TMDB, rows show errors.
- Remaining gap of the persisted off (§4): Core did not save the off and the app's own write failed with the
  old file left intact (read-only file system, power cut before the data reached the disk), then the UI
  restarts: Core's mode 3 applies again. After an unexpected app exit (the unit wipes the app's data) or a
  damaged settings file mode 3 is off until the agreement is accepted again while parked. The safety fuzz does
  not cover UI restarts.
- Player (§2): after a Core restart «Повторить» on an https or plain film searches the sources again from the
  current position (autoplay may pick another release; the audio track is not carried over). A late error of the
  old session can show briefly between the `open` reply and `Resolving`.
- The prepare dialog closes only when the cancelled `playback.prepare` settles; with a hung Core it stays up to the
  request timeout (suggested fix: clear `m.prep` right after `cancel()` in `screen_sources.js`).
- Settings parser and TorrServer row handlers capture their list: a tap across a rebuild that changed the list
  would write the older one.
- Old screenshots of the mode-3 player are out of date (the off button moved to the top bar).
- Subtitles: the button appears only when the player reports tracks; the PoC player reports none.
- Car audio through MediaPlayer (`packages/platform` MediaAudio) is wired but **unverified on car**.
- Playback through the real release player (sessions on `player-ctl.sock`) runs in the Docker E2E
  (`tests/e2e/run_docker.sh`); on the car it is unverified.
- A stream without a container duration plays with position but no progress bar and no saved
  progress (Core's progress needs a duration).
