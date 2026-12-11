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
| `player_osd.js`, `player_icons.js` | the player's panels: auto-hide, layout, dark edges; its own icons drawn with renderer ops |
| `player_seek.js` | seeking: absolute targets that add up, the progress line by touch and knob |
| `full_screen.js` | the film over the whole display (ADR-0030) |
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
  shown again. Without a title for the hero its box says why (loading, no TMDB key, no answer) with «Повторить». A library row Home does not have yet (the first «Продолжить» after the first watch, the
  first bookmark) is added by asking `catalog.home` again and inserting the new row where Core lists it;
  if Core is down then, Home asks again when Core is back (found by the desk E2E run, tests/e2e;
  `home_library_rows.test.js`).
- **Rows of 50** (`card_pager.js`; Home rows, the section grids and the posters of «Фильтр»): TMDB pages hold 20 cards. After the first pages
  of all rows are there, a list on screen (or half a screen away) whose end is less than 1.5 views away gets its
  next page, one page at a time in the whole app, up to 50 different titles; «Ещё» after the last card adds
  more (rows: 5 pages at most). New cards are put into the row on screen without a rebuild. A later page that
  fails shows nothing; it is asked again when the user scrolls the list or the connection state changes.
  Posters load for cards on screen; the next two per side are fetched ahead (one grid line in a section).
- **Фильмы / Сериалы / Мультфильмы**: `catalog.discover` grid with genre chips and a sort
  mode; cartoons = movie + animation genre. Browse
  and Search grids stop at 10 pages (200 cards, `kit.MAX_GRID_PAGES`) with a "narrow the filter" note.
- **Фильтр** (`screen_filter.js`, `filter_model.js`, `filter.test.js`; in place of «Аниме»). Always on top: a cell per
  choice (type, genres, years, rating, country, language, order; a narrowed one is tinted) and «Найдено: N». Below,
  scrolling: presets (Новинки года, Высокий рейтинг, Семейное, Аниме-сериалы), «Сбросить», the grid. A cell opens its list
  at the right, over the posters. One-of lists close with the choice; genres and the own year range (−10 −1 +1 +10)
  stay open. «Готово», Back, tilt left or a tap beside the list closes it and focus returns to the cell. Posters
  follow 0.3 s after the last choice; the old ones stay until then.
  Types: films and series, each plain, animated or anime (animation + original language `ja`; the language is then
  fixed). Genres: all of them or any of them; animated types always "all", because TMDB cannot mix both. Genres the
  other kind does not have are dropped when the type changes. Only released titles. By rating at least 200 votes
  (TV 100), with a country or language chosen 50 (20), newest first 10 (5). «Аниме-сериалы» is the old section:
  two presses from anywhere. Nothing found: up to four buttons that each give up one condition. The choices are kept
  in Core (`catalog.filter`), saved 1.5 s after the last one or on leaving.
- **Search**: field opens the keyboard, kind chips (all / movies / series / people), results grid,
  history (newest first, 10 entries, in memory only: see §7).
- **Details**: backdrop, poster (TMDB TV details may lack one: the poster/backdrop of the card it was opened
  from, else the title on a placeholder), meta, overview (2 lines), «Смотреть» / «Продолжить с …» /
  «В закладки» (focus starts on «Продолжить» when it is there; since 0.1.3 «Смотреть» is the only way to the sources), cast (opens a person), similar. Series: season chips, episodes with saved progress
  (paged by 40 as Core limits); one watched for 30 s or more and not to the end goes on from there.
- **Sources**: `sources.find` with streamed `sources.partial`; rows with quality / codec / size /
  seeders badges, the engine verdict (ok / warn / unsupported / unknown) and its main reason; sort
  modes rank → seeders → size → quality; keyed tracker links ask for consent (ADR-0016); a release with
  several videos opens the file picker (videos first in natural order, «S01E02» before «S01E10», names
  without the release folder, «Назад»); autoplay (next episode): see «Dubbing in Sources». Provider chips sit on their
  own line below the buttons, wrapped to the column (`kit.chipRows`). Focus starts on the first source (the
  sort button until one is listed), never on the rail. A failed start keeps the note «Не удалось запустить: …»
  above the list with «Сообщить разработчику» beside the buttons (see «Отчёт разработчику»).
  When the prepare or consent dialog closes and after the film the focus is on the row that was pressed, found by its
  source, not its place. The source opened last is marked «Сейчас смотрели». After the film the next pick goes on from
  where it stood, and the note says so (with «Продолжать с места остановки» off: from the start).
  A search already possible from Details stays possible in motion here («Повторить»); only the player's
  «Найти другую озвучку» is locked. Whether this one should be too is an open owner decision (STATUS).
- **Player**: Core prepares the session (`playback.prepare`), the UI opens it on `player.sock` with the
  one-use token. The picture is op 19 (VIDEO / DROP_VIDEO, MGVF path from the player) drawn only while
  `drive.decision().video` is true; OSD drawn after op 19: the title, a message in the middle of the picture
  (buffering, reconnecting, errors), a thin progress line with the buffered part, position and duration, back,
  −30/−10/play-pause/+10/+30 s (`player.seekStepS`), the audio list («RUS 1/2»; from the first `info`, also with one track or none), subtitles (only when the player reports any), next episode
  (auto-next by setting). Without a picture: the podcast view (poster, title, controls). Progress is
  saved every 10 s, on pause, end and leaving. Error state: «Повторить» and «Сообщить разработчику» (while
  parked). In the error and stall states a card in the middle has the message and a short row: «Повторить»
  (focused), the report button or play/pause, then another track and the next episode while they fit; no seek buttons. While «Повторить» prepares a
  new session the status counts («Открываем снова… N с») and the button is disabled; leaving cancels it.
  `player_trouble.test.js` checks every control against the 1790 px layer. Trouble with the film's sound is one
  status line, never an error (0.1.7, ADR-0004 revision 5, PLAYER_CLIENT §2.3); shown only without an error, waiting
  or driving text, and in the podcast view. The film goes on:

  | Sound state / code | Line |
  |---|---|
  | `recovering` (`alsa_write`) | «Восстанавливаем звук…» |
  | `alsa_load`, `alsa_symbols`, `env`; a player whose `hello.pcm.ok` is false | «Нет звука: в системе нет звуковой библиотеки» |
  | `smartx_lock` | «Нет звука: нет доступа к звуковому выходу» |
  | `device_open` −16 | «Нет звука: звуковой выход занят» |
  | `device_open` (other), `params` | «Нет звука: звуковой выход не найден» |
  | `open_timeout`, `alsa_stuck` | «Нет звука: вывод завис, перезапустите фильм» |
  | route errors `audio_*` | «Нет звука: автомобиль не дал звуковой канал» |
  | `old_player` (no `pcm` in hello) | «Нет звука: обновите сервис CINEDRIVE до 0.1.7» |
  | anything else | «Нет звука: ошибка <code>» and, while parked (`kit.canReport`), «Сообщить разработчику» (`pl:soundReport`) |

  The sound line never takes the error / stall card: the seek buttons, the progress line and the subtitles stay, and
  `pl:soundReport` is a button beside the line (in the message over the film, or in the top bar of the podcast view).

  A call or the car taking the sound pauses the film with the «Пауза» toast; `lost stalled` too. `player.soundOff`
  («Без звука: плеер автомобиля не отвечает», the 0.1.6 route) stays in the strings, unused.
  `app.soundStats` keeps the facts of this and the previous session; a report carries them as its last UI lines
  (`player_sound.test.js`).
  Full screen (`full_screen.js`, ADR-0030): with the controls hidden the film covers the whole display, with them
  shown it is cut to the app area and BMW's strip and column are visible.
- **Outages** (`player_outage.js`, `player_outage.test.js`): while the film plays from its buffer (or is paused) a
  reconnect in the background shows nothing: no message, no card, the panels hide, the progress line works. Only when less
  than 15 s are left one toast says «Нет связи с TorrServer, в запасе N с фильма». The seconds of a wait count from where
  the film stopped and do not start again within one wait (a jump, a reconnect in it). After 45 s the card «TorrServer не
  отдаёт данные N с» comes with «Повторить»; if the link had already been away for 45 s when the film stopped, the card
  with «Повторить» is there at once. After a Core restart an https film goes on by itself: the same release and file, at
  the current position (ADR-0029); a paused film stays paused, and one stopped by the driving rules, also in an error, waits for «Пуск» or «Повторить». If
  the release is gone, «Повторить» opens the sources and nothing starts by itself; the source picked goes on from the
  same position. In motion this follows `drive.restricted()`, like «Найти другую озвучку».
- **Audio list** (`player_tracks.js`, `audio_tracks.js`, `player_tracks.test.js`): the audio button opens a panel at the
  right, the film plays on. A row per track: language, the track's title if the player sends one (since 0.1.5;
  one line, a long one ends in «…»), number, codec, channels («Дорожка 2 · AC3 · 5.1»); the sounding one is marked. Whether a
  track plays comes from the player's `info.audio[].playable` (0.1.6, ADR-0033: AC3, E-AC3, DTS, TrueHD, MP3, FLAC … are
  turned into AAC and are not greyed); a player without that field plays AAC only. A track it cannot play is greyed
  («пока не поддерживается») and a press says so («Звук WMA пока не поддерживается»). A file refused for its sound names
  the codec on the error card («Ошибка воспроизведения: плеер не умеет воспроизводить звук WMA»). Choosing one re-opens the file at the same position. Back, a long press, a tilt to
  the left, the cross and a tap outside close it. It is a focus trap: the panels do not hide, the next episode waits. In
  motion it works where the audio button did. «Найти другую озвучку» stands under the list, always in sight; a list that scrolls ends
  inside a row. It goes back to the film's sources, the next pick goes on from here (after the end: from the start); in motion only when `drive.restricted()` is false (looking for sources counts as a search).
  A 0.1.5 player (cap `audio_langs`) gets the language of «Язык озвучки» with `open` and picks the track itself, so the file
  is opened once. It never takes a commentary by itself: if nothing else can be played, the list opens and says so.
  With an older player, after the first `info`, once the player has accepted the file (Buffering or later; a refused video codec comes before
  that): a playable track in the language of «Язык озвучки» replaces the player's own pick (a second `playback.prepare`;
  if it fails the film goes on). A language **chosen in the list** goes along to the next episode that starts by itself;
  one that only played because the wanted track could not does not, nor does any after a source picked by hand. A track
  the player refuses goes back to the one before it, once. A re-opened film stays paused if it was paused. If the file's default track or every
  track cannot be played, a message says so and the list opens; while moving only a toast, and once per series.
- **Dubbing in Sources** (`dub_text.js`, `sources_dubbing.test.js`): the first badge of every source is its dubbing
  («Русский · Дубляж», «Оригинал · Английский», «Озвучка не указана»; SELECTION.md §5), then the sound format when the
  title states it: «Звук AAC», «Звук AC3» (0.1.6: AC3, E-AC3, DTS, TrueHD, MP3, FLAC play, ADR-0033), «Звук AC3 не играет»
  only when Core's verdict says the player cannot take it (a 0.1.5 player) or for an unknown codec. Where the row shows the
  verdict's reason for such sound (only the engine's `compat` mode makes it a `minus`): «Звук AC3: плеер переводит в AAC». «Русские: N» hides sources without stated Russian sound (kept until the app restarts); the status
  line (up to 3 lines) always says how many are hidden, also beyond 120 rows. Badges that do not fit go to a second line, a
  long studio name is cut; the seeders stand in the last line. The next episode starts by itself only from the same
  torrent, the same release (an episode's name does not matter), or an "ok" source with the same language and kind, and
  the same studio when both name one (`pickLike`); else the list stays open. The file just watched never starts again.
- **Library**: tabs Продолжить / Закладки / История (remove per entry).
- **Player panels, auto-hide** (`player_osd.js`, `player_osd.test.js`): both panels go 4 s after the last input, or
  after playback (re)started, only while Playing with a picture. They never hide while paused, waiting, in an error or
  stall, at the end, with a dialog open or in the podcast view; such a state brings hidden panels back. A new status
  text during playback that is no wait or error (`notice`, for example trouble with the car's sound) shows them for 4
  s. So does coming back to the app or from another screen; off the screen no time runs. A finger or the knob held
  down keeps them. The input that finds them hidden (touch, turn, tilt, short press) only shows them, focus on
  play/pause; the next one acts. HMI Back and the long press leave at once. A tap on the empty picture hides them.
  Hidden panels draw nothing, take no hits and no focus, and time updates do not touch them, also in mode 3 while
  moving: the player has no off button (ADR-0020 revision 6, 0.1.7). The offline
  banner is not shown over the picture. Play/pause shows the wish (`wantPlay`), so a seek or a re-open does not flip
  it; a seek back from the end goes on playing (the next episode is not started); a buffering message appears after 1
  s.
- **Seeking** (`player_seek.js`, `player_seek.test.js`). Every seek goes to the player as an absolute `seek {ms}`. Until
  the player has arrived the screen keeps the target and the next −10 / +10 counts from it, so quick presses add up; a
  refused seek goes back to the film's place. While a session opens (start, another audio track) the player takes no
  seek: the target waits until it does. At the end of an episode the next one waits while a place is chosen.
  The last place a seek reaches is 5 s before the end. Together with the sound: `player_combined.test.js`.
  Touch: the progress line has an 88 px band. Tap or drag: the knob grows, a bubble shows the target, the film plays on;
  lifting sends one seek; 120 px away from the line gives up. Knob: the line is a focus stop; a press starts the seek
  mode (blue bubble, a hint in place of the buttons); turning moves the target 10 s per step, and 30 s, 1, 2, 5 min when
  turned quickly or for long (never more than 1/24 of the film; a pause of 0.5 s or the other direction starts at 10 s
  again); a press goes there. Back, a long press, a tilt, a touch or 8 s without input give up. No known duration, an
  error or a stall: the line takes no input. In motion it works where the −10 / +10 buttons do.
- **Settings** (two columns): profile/language, TMDB (built-in key note, «Проверить», «Другой DNS для TMDB»; no key or address entry, ADR-0026, ADR-0031), parsers
  (list, add/edit/delete, enable, priority, test), TorrServers (list, primary, test), player (resume,
  auto-next, seek step, «Язык озвучки» (Русский / Любой / Оригинал; English interface: English first), max resolution, HEVC,
  «Видео на весь экран», **«Воспроизведение в движении»**; no item for the car's media display: since 0.1.7 the title and
  poster are always sent, `player.carInfo` is a legacy key Core ignores), network,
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
- **«Другой DNS для TMDB»** (ADR-0031): a switch with a short text. When TMDB fails for a reason it may fix
  (`settings_model.dnsMayHelp`) and it is off, the TMDB row and Home (no TMDB row loaded, also after the wizard)
  show «Попробовать другой DNS», which turns it on and tries again. It never switches by itself. The test row and
  Diagnostics name the DNS used and, when Quad9 failed, the code.
- **Settings tests** («Проверить»): the result is on its own line under the row (2 lines max), with the cause
  in words (DNS, TLS, refused, reset, no route, certificate expired / not yet valid) and «код ENOTFOUND»;
  a certificate date error adds «проверьте дату и время в машине» (`settings_model.testResult`).
- **Banner** (`kit.netBannerText`): «Нет связи: показаны сохранённые данные» only when net.state says
  `cached: true`; otherwise «Нет связи с TMDB (DNS)» (reason from net.state) or «TMDB отвечает с перебоями»;
  the clock hint when `clockSuspect`. The state is also read from `diag.status` after every connect, because
  Core's first net.state can arrive before the link listens. Rows that failed name a network reason.
- **Editors** (parser / TorrServer): focus starts on the first field; «← Назад», the title and Сохранить /
  Удалить / Отмена share the title row so nothing is under the 638 px edge.
- **Errors: the error rule** (owner, 0.1.6 car report; ADR-0028 revision 2; `screen_kit.js`). Every error the
  UI shows in a window, panel or note is KNOWN or UNKNOWN, decided by one helper, `kit.errorInfo(app, e)` →
  `{code, known, text}`, over one table (the `err.*` strings of `cd_strings.js`, RU and EN):
  - KNOWN (a mapped code: `not_configured` with its detail, `auth`, `unreachable`, `timeout`, `tls`, `dns`,
    `rate_limited`, `not_found`, `expired`, `no_video`, `busy`, `bad_session`, `source_refused`,
    `ECLOSED`, `ETIMEDOUT`, the player's `network` / `source_gone` / `bad_media` / `unsupported_*_codec`;
    `upstream` only when the detail has the remote HTTP status, e.g. `parser:<id> HTTP 502`): the message, with
    what to do where obvious. No report button.
  - UNKNOWN (`internal`, `player_down` (CINEDRIVE's own player gone or crashed), `bad_args`, `bad_state`, `unknown_cmd`, `too_large`, `read_only`, `too_long`,
    `ECONFIG`, `ui_build`, `player_timeout`, the player's `bad_url` / `decoder_init` / `out_of_memory` /
    `bad_json` / `bad_request` / `not_implemented` / `hello_required` / `short_audio` / `no_audio`;
    `upstream` without an HTTP status: Core's catch-all for an exception in its own client code or an answer it
    could not read, even when it names the service (`tmdb`, `torrserver:<id>`, `parser:<id>`, `relay`); any code without a string, a
    missing or malformed code): «Неизвестная ошибка: <code>» plus «Сообщить разработчику», which opens the
    report preview (`kit.errorReport` builds its arguments: kind `error`, the origin the contract has for the
    screen, else `diagnostics` with the screen in `error.screen`, code `<screen>.error:<code>`, the operation,
    the text shown, the detail). When the button cannot be offered (moving or the park gate unknown, Core not
    up, a Core without `report`) a short dim line says why (`kit.reportControl`, key `<key>:why`) and the
    reason goes to the UI log once; the button is never just missing.
  - Where: whole-screen load failures (Home, Browse, Filter, Search, Library, Details, Person:
    `kit.errorBox`), failed rows (`kit.cardRow`, beside «Повторить»; the Home hero), the episode list, the
    Sources status and failure note (`src:report`), the player error state (`pl:report`, parked only; no dim
    line there: the status line names the error and, when the button cannot be offered, why), a failed «Проверить» in Settings, the host's error frame of a
    screen whose build threw (beside «Назад», `host.errorExtra`; no raw exception text on screen, the message
    goes to the log and to the report's detail, which Core redacts). Provider chips in Sources name the
    provider's error instead of a bare «ошибка»; an UNKNOWN one adds `src:report` (`sources.providerFailed:<code>`).
  - Toasts stay short. An UNKNOWN error that only a toast shows (a failed save, cache clear, bookmark, history
    removal, a pager page, a player command; `kit.toastError`) adds «· сообщить: Настройки → Диагностика» and
    is kept as `app.lastError` for 30 minutes (`kit.lastError`): Diagnostics shows it with its age («Последняя
    неизвестная ошибка … (N мин назад)») and its «Отправить отчёт» carries it; a sent or queued report drops it.
    A toast too long for the screen wraps to two lines inside the safe area.
  - Diagnostics: «Отправить отчёт» is ALWAYS in the header row (fits the 1790x638 layer with about 47 px to
    spare). When the report cannot be sent now its press shows the reason in a toast (no preview) and the dim
    line below the header says it («Отчёт можно отправить только на стоянке: <the gate's reason in words>»,
    «служба CINEDRIVE не отвечает», «Эта версия службы не принимает отчёты»); Core's 'up' rebuilds the screen. UNVERIFIED ON CAR: why the button was missing on the owner's 0.1.6 car (most likely
    the park gate read not parked; not proven).
- **Отчёт разработчику** (`screen_report.js`, ADR-0028, docs/CORE_API.md §9.2): «Сообщить разработчику» on
  persistent UI only, for UNKNOWN errors (the error rule above), and «Отправить отчёт» in Diagnostics; never on
  a toast. Offered only when Core announces `report` (API 1.2), Core is up and the car is parked
  (`kit.canReport`); `app.openReport` refuses while moving.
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
- The rail is a side column (`focusSide`): only a tilt left or right enters it, never up or down, and focus does not
  start there while the content has anything to focus. A section opened from the rail focuses its content; pressing
  the section on screen scrolls it to the top. The root scope is no group for tilts: from a control above a grid the way down
  leads through the grid. After a search the focus goes to the first result (`review_015.test.js`).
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
  ADR-0020 (Поиск, Фильтр, Настройки) are drawn in `textDisabled`; a press shows the "moving" toast. Since ADR-0020
  revision 4 they are open in motion when mode 3 is armed with a valid agreement (`drive.restricted()`).
- Every screen's initial focus is in its content (Sources: first source; file picker: first video), never
  the rail. Only an automatic pick moves: once «Порядок» on Sources is pressed, focus stays on it when the
  first results arrive.
- A node with `onDrag` owns the finger that goes down on it (`ui_host.js`; the player's line): no tap, no scrolling, also
  across a rebuild; a dialog, another screen, CLOSED, the camera or a hidden app cancel it.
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

- **Off works at once, also while moving.** The player has **no off button** (ADR-0020 revision 6, 0.1.7: the owner
  removed «Выключить видео» / «Не показывать в пути», as RideTube has none). While moving the ways to stop the film are
  «Пауза» in the player and, in Settings → «Воспроизведение в движении» (open in motion in armed mode 3, revision 4),
  «Пауза» or «Отозвать согласие». Either of these Settings rows switches the UI to «Пауза» itself at once (`app.driveOff`,
  also without Core), op 19 goes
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
- **Фильтр** follows Search exactly: locked on the rail in motion unless `restricted()` is false; left open when the car
  starts, its list closes, cells, presets, «Сбросить», «Повторить» and «Показать ещё» refuse with a toast, and nothing is
  searched by itself either (a choice made just before the start is searched for after the stop).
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
- Player (§2): a late error of the old session can show briefly between the `open` reply and `Resolving`.
- The prepare dialog closes only when the cancelled `playback.prepare` settles; with a hung Core it stays up to the
  request timeout (suggested fix: clear `m.prep` right after `cancel()` in `screen_sources.js`).
- Settings parser and TorrServer row handlers capture their list: a tap across a rebuild that changed the list
  would write the older one.
- Old screenshots of the player (07) are out of date: they show the 0.1.x text buttons.
- Subtitles: the button appears only when the player reports tracks; the PoC player reports none.
- Car audio: 0.1.3 froze on the car after 2 s of film (ADR-0004 revision 2); the 0.1.4 sound path is **unverified on car**.
- Playback through the real release player (sessions on `player-ctl.sock`) runs in the Docker E2E
  (`tests/e2e/run_docker.sh`); on the car it is unverified.
- A stream without a container duration plays with position but no progress bar and no saved
  progress (Core's progress needs a duration).
