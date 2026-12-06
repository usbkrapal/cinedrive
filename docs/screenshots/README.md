<!-- SPDX-License-Identifier: MIT -->
# Screenshots (emulator on a laptop, 2026-12-06; not the car)

Taken in the kit emulator (`dev/emu.js`) with the REAL Core against the MOCK servers of `tests/e2e/serve.js`
(FIXTURE catalogue, pictures and sources; nothing real). The player in the emulator is the FAKE
`dev/fake_player.js` (colour bars): the real player cannot be reached from the Mac (see tests/e2e/README.md).
Each PNG is the screen as shown, 1920x720 (app layer 108,82 1790x638): the video canvas `#cdvideo` under the
WebGL `#screen`, read with `window.cinedriveVideo.composite()` inside `requestAnimationFrame` until the centre
pixel is not empty (`tests/e2e/shot/cap.js`, `shot.sh`; input with `tap.sh` = touch, and the emulator's keys:
arrows = controller tilt, Enter = press).

How they were made (design review of 2026-12-06, docs/DESIGN.md):

```sh
node tests/e2e/serve.js --media FIXTURE.mkv --configure --write-env ENV     # 02-10; without --configure: 01
env $(cat ENV) node dev/emu.js --no-open --port 8093 --dev-dir <tmp>/emudev
export AGENT_BROWSER_SESSION=cdshot                                         # own browser session
agent-browser open "http://localhost:8093/?panel=bottom"
sh tests/e2e/shot/tap.sh X Y [WAIT_MS]   # touch at renderer coordinates
agent-browser press ArrowDown            # controller tilt
sh tests/e2e/shot/shot.sh docs/screenshots/NN_name.png
```

`FIXTURE.mkv` is the synthetic clip of `tests/e2e/gen_media.sh`. Settings changed while shooting live only in
the temp state dir of that run.

| File | Screen |
|---|---|
| 01_wizard.png | first-run wizard, step 3 (TMDB key) |
| 01a_wizard_language.png | first-run wizard, step 1: the language choice with the baked «●» mark |
| 02_home.png | Home: hero strip, a full row and half of the next one; all eight rail items fit the layer; the selected «Главная» with the 3:1 selection fill and a white bold label (re-shot 0.1.2 work) |
| 02b_home_focus_row.png | Home with focus on a poster: the ring wraps the poster only, the caption stays outside (U-18) (re-shot 0.1.2 work) |
| 03_search_keyboard.png | on-screen keyboard (EN) with «General» typed |
| 03b_search_results.png | Search results (rail: «Поиск») |
| 04_details_movie.png | movie Details opened from Search: the rail keeps «Поиск» |
| 05_details_series_episodes.png | series Details opened from «Сериалы»: seasons and episodes; the FIXTURE TV details have no poster, the card's poster is shown |
| 06_sources_verdicts.png | sources from Jackett + JacRed + Prowlarr with verdicts; provider chips on their own wrapped line; focus on the first source |
| 06b_file_picker.png | file picker of a multi-file release: videos first in natural order, file names without the folder, focus on the first video |
| 07_player_fake_frames.png | player with the FAKE player's frames (op 19) and the OSD |
| 07b_real_player_frame_mgvf.png | NOT an emulator screenshot: a 1280x720 frame the REAL release player decoded from the synthetic clip, read from its MGVF file in Docker (`tests/e2e/run_docker.sh`); not re-shot in the design review |
| 08_settings_driving_mode.png | Settings → Видеоплеер: «Воспроизведение в движении» with drawn radio marks (ring, ring with dot) instead of the «○» glyph; the «Настройки» title stays above the scrolled category list (re-shot 0.1.2 work) |
| 09_consent.png | consent page for «Видео в движении (для пассажиров)» |
| 10_diagnostics.png | Diagnostics in two columns (UI, park gate, player, service runtime Node/OpenSSL | Core, network: name resolution, lease, Core clock vs build date, last error per service with its cause) after «Проверить связь с TMDB» (DNS literal here: the MOCK TMDB is 127.0.0.1) (re-shot 0.1.2 work) |
| 11_settings_parsers_test.png | Settings → Парсеры: «Проверить» on a FIXTURE parser at `http://nonexistent.invalid` → «Не найден адрес сервера (DNS) · код ENOTFOUND» on its own line inside the box (REAL Core, contract 1.1), a working parser in green; «Выше» of the first parser in the disabled look |
| 12_editor_parser.png | parser editor: focus on «Тип» (not the rail), Сохранить / Удалить / Отмена in the title row, all five fields inside the 638 px layer |
| 13_editor_torrserver.png | TorrServer editor: focus on «Название», buttons in the title row |
| 14_offline_banner_dns.png | FAKE Core with `CINEDRIVE_FAKE_NET=dns` (`node dev/emu.js --fake-core`): banner «Нет связи с TMDB (DNS)» (no claim of saved data: nothing was cached), rows name the DNS reason |
| 04b_details_back.png | 0.1.3 work: movie Details with «← Назад» in the header row (FAKE Core); no «Источники» button any more («Смотреть» is the way to the sources) |
| 10b_diagnostics_report.png | 0.1.3 work: Diagnostics (FAKE Core) with «← Назад» and «Отправить отчёт» in the header row, narrower button padding so all five fit the 1510 px column |
| 12b_editor_parser_back.png | 0.1.3 work: parser editor with «← Назад» before the title; Сохранить / Удалить / Отмена still in the title row, all fields inside the layer with the offline banner shown |
| 15_sources_failed_report.png | 0.1.3 work: Sources after a failed start (FAKE Core without a player: «Плеер не запущен»): the note stays above the list, «Сообщить разработчику» beside «Повторить» |
| 16_report_preview.png | 0.1.3 work: «Отчёт разработчику» (FAKE Core, relay configured): the exact body as «key: value» lines in focusable blocks, size and log line counts, focus on the first block (not on «Отправить») |
| 16b_report_preview_error.png | the same preview after two knob steps: the `error` block (code `sources.playFailed:player_down`, the text the user saw, operation, time) |
| 16c_report_sent.png | after «Отправить»: «Отправлено, № FAKE-…» (the FAKE Core's relay id; nothing left the laptop), «Готово» focused |
| 16d_report_not_configured.png | FAKE Core `--report-relay none --net-fault dns`: «Отправка отчётов не настроена», no «Отправить», the body still shown |
| 17_settings_test_report.png | FAKE Core `--net-fault dns`: a failed «Проверить» of a FIXTURE parser with «Сообщить разработчику» under its result |

Fixed since the 0.1.0 capture: the rail ran off the 638 px layer («Настройки» invisible); Home showed one row
under a tall hero; the radio marks were not baked (placeholder box); the rail showed «Главная» on screens
opened from Search or a section; Sources and the file picker put focus on the rail; provider chips ran into
the right edge; TV Details without a poster showed an empty box.

Fixed in the 0.1.2 work (after the first car test of 0.1.1): settings.test lines name the real cause (DNS, TLS,
refused, ...) with the code and wrap inside the box instead of running off the pane's right edge; the banner
says «показаны сохранённые данные» only when Core served cached answers; Diagnostics shows the network
details of contract 1.1; the editors focus their first field and show their buttons in the title row; a drawn
radio mark; the Settings title no longer scrolls away; rail and category selection fill ≥ 3:1 (non-text);
disabled buttons look disabled. 02, 02b, 08 and 10-14 were shot on 2026-12-06 on port 8095 (agent-browser
session `cd012`); 11-13 with the REAL Core of `tests/e2e/serve.js --configure` plus a FIXTURE parser at
`http://nonexistent.invalid` added through settings.set, 14 with the FAKE Core.

Not re-shot: 03b, 04, 05, 06 and 06b still show the earlier rail selection tint (dark blue `#14294A` with a
blue label); the app now draws `#3166B5` with a white bold label there. Their layout is unchanged.

Still visible: `07_player_fake_frames.png` shows the FAKE frame counter «84» under the title bar (part of the
FAKE pattern, not the UI).

0.1.3 work (2026-12-06, port 8096, agent-browser session `cd013`): 04b, 10b, 12b and 15-17 were shot with the
FAKE Core started by hand (`node dev/fake_core.js --sock S --img-dir D --latency-ms 120 [--report-relay none
--net-fault dns]`) and the emulator pointed at it (`CINEDRIVE_CORE_SOCK=S node dev/emu.js --no-open --port
8096`), without a player, so every start fails with `player_down`. The FAKE Core's report body is a stand-in
of relay schema 1 (two FAKE log lines, `node`/`openssl` = `FAKE`); the REAL Core composes the real one
(`packages/core/report_compose.js`). The player's error state with «Сообщить разработчику» is not shot (it
needs a player that fails after opening); it is covered by `apps/cinedrive/test/report.test.js`. The arrow
of «← Назад» is U+2190: «‹» is not in the baked atlases.
