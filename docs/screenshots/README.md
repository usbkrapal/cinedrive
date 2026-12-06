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
| 02_home.png | Home: hero strip, a full row and half of the next one; all eight rail items fit the layer |
| 02b_home_focus_row.png | Home with focus on a poster: the ring wraps the poster only, the caption stays outside (U-18) |
| 03_search_keyboard.png | on-screen keyboard (EN) with «General» typed |
| 03b_search_results.png | Search results (rail: «Поиск») |
| 04_details_movie.png | movie Details opened from Search: the rail keeps «Поиск» |
| 05_details_series_episodes.png | series Details opened from «Сериалы»: seasons and episodes; the FIXTURE TV details have no poster, the card's poster is shown |
| 06_sources_verdicts.png | sources from Jackett + JacRed + Prowlarr with verdicts; provider chips on their own wrapped line; focus on the first source |
| 06b_file_picker.png | file picker of a multi-file release: videos first in natural order, file names without the folder, focus on the first video |
| 07_player_fake_frames.png | player with the FAKE player's frames (op 19) and the OSD |
| 07b_real_player_frame_mgvf.png | NOT an emulator screenshot: a 1280x720 frame the REAL release player decoded from the synthetic clip, read from its MGVF file in Docker (`tests/e2e/run_docker.sh`); not re-shot in the design review |
| 08_settings_driving_mode.png | Settings → Видеоплеер: «Воспроизведение в движении» with the baked «●/○» marks |
| 09_consent.png | consent page for «Видео в движении (для пассажиров)» |
| 10_diagnostics.png | Diagnostics (UI, park gate, Core, player-ctl) |

Fixed since the 0.1.0 capture: the rail ran off the 638 px layer («Настройки» invisible); Home showed one row
under a tall hero; the radio marks were not baked (placeholder box); the rail showed «Главная» on screens
opened from Search or a section; Sources and the file picker put focus on the rail; provider chips ran into
the right edge; TV Details without a poster showed an empty box.

Still visible: `07_player_fake_frames.png` shows the FAKE frame counter «84» under the title bar (part of the
FAKE pattern, not the UI).
