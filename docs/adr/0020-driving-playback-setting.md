<!-- SPDX-License-Identifier: MIT -->
# ADR-0020: "Playback while driving" setting

Status: accepted (owner decision, revision 3: RideTube model; revision 4: Search and Settings for passengers in mode 3; revision 5: full-screen film in motion in mode 3; revision 6: no off button in the player). Number 0020 was chosen so that the ADRs
written in parallel by the build agents (0010 and later) do not collide.

## Context

The owner wants a setting that decides what happens to playback when the car moves.

The first revision allowed no video at all while driving. The owner then pointed out:
- in the owner's country (Georgia) video while driving is not prohibited (the owner's statement; not verified by us);
- the owner's car itself allows video in motion;
- passengers watch while driving.

The owner asked for three things:
- an agreement stating that some countries prohibit this and that the driver understands and accepts the risks;
- that video plays in motion only if the car itself supports it.

Revision 3: the owner chose RideTube's model (JustAnotherPU/ridetube cad4a9b, `apps/jap_ridetube/yt.js`
`driveLock`, `main.js` RISK_MSG, CHANGELOG 0.3.7/0.4.2/0.6.3). RideTube does not read the car's coding.
The user states in the agreement that the car is coded for video in motion. The owner also expects that a
car which forbids video in motion will not show it anyway.

**That expectation is NOT confirmed for our layer.** mgu-render hides an app's layer only while a camera or
video surface (`yield_surfaces`) is visible (`.kit/kit/renderd/PROTOCOL.md` §Placement). Neither the
renderer docs nor MGU_COMPATIBILITY show a speed lock applied by the HMI to third-party layers. RideTube and
mgu-media-client run their own speed gates for this reason. So CINEDRIVE keeps its own gate for modes 1
and 2. For mode 3 the user's statement is the authority. Whether the HMI additionally blocks
our layer in motion on an uncoded car is unknown U-VIM, observed on the car only with the owner's
permission.

## Decision

The setting lives in Settings → Видеоплеер → **«Воспроизведение в движении»** and has three modes:

| Mode | When the car starts moving | When it is parked again |
|---|---|---|
| **Пауза** (default) | Video and sound pause. The position is saved. The player shows «Пауза: автомобиль в движении». | The picture comes back paused. One press of «Смотреть» resumes. |
| **Только звук** | The picture hides at once and the sound plays on. A "podcast" view shows the title, progress and pause/seek. | The picture comes back on its own. |
| **Видео в движении (для пассажиров)** | The picture keeps playing, only after the agreement was accepted and the mode was switched on **while parked** (drive lock below). | — |

### Drive lock (mode 3), as in RideTube

- Switching mode 3 on counts only once it is done while parked. Switched on while moving, the picture stays off until the next stop.
- Switching it off works at once, even while moving (since revision 6 in Settings, not with a button in the player).
- The parked "yes" is stored with the settings (`playback.vimArmed`), so a restart while moving does not take the passengers' picture away. An update or a head-unit restart are examples.
- The speed gate still runs. A reading older than 2 s counts as moving, which matters for modes 1 and 2 and for the lock.
- Optional later work (U-VIM): if a signal for the car's own video-in-motion coding is found and verified, mode 3 also follows it. A car that says "not allowed" then gets audio only. Until then a `vehicleAllowsVideoInMotion()` adapter returns `unknown`, and unknown does not block mode 3.
- CINEDRIVE makes no coding change to the car and does not suggest one.

### Consent (mode 3)

Choosing mode 3 opens a full-screen agreement, available only while parked. It is in Russian, with an English version. It says:
1. In many countries showing or watching video on a screen the driver can see while driving is prohibited by law. The user is responsible for checking and following the law where they drive.
2. The driver must not watch the video while driving. The mode is meant for passengers.
3. Video can distract the driver and lead to an accident. The user understands and accepts these risks and is responsible for using the mode.
4. The user confirms that their car is coded for video in motion and that using this mode is legal where they drive. The authors of CINEDRIVE are not responsible for misuse, accidents, fines or damage.
5. (revision 4) Search, the keyboard and settings while moving are available only in this mode and only for passengers. The driver must not operate the app while moving.
6. (revision 5) During a full-screen film the car's small status and warning icons at the top of the screen are covered. The driver must rely on the instrument cluster.

The mode turns on only after the user scrolls to the end and presses «Я понимаю риски и принимаю условия». «Отмена», or leaving the page, switches the mode back off. The agreement is never pre-accepted.

The acceptance is stored with its time and the agreement version. Acceptance is asked again in these cases:
- after a new agreement version;
- after an app reinstall;
- when settings are imported. Import never carries the acceptance.

How (0.1.0, `packages/core/settings.js`): Core records the UI app's uid (`CINEDRIVE_APP_UID`) next to
an accepted consent (`consentUid` in `config.json`). On start, a consent recorded under another uid,
or under none, is dropped with the arming, and mode 3 falls back to «Пауза». This relies on a
reinstalled app getting a new uid from MainApp, which is **INFERRED, not verified on a car**; if
MainApp reused the uid, a reinstall would not be noticed. An import revokes the consent and the
arming in the same write, and an imported mode 3 becomes «Пауза».

### «Пауза»: the sound does not wait for the player (0.1.5)

When the car starts moving, the UI silences the car itself in the same tick (`bridge.hold(true)`, ADR-0004 point 7), in
every phase: start, seek, file change, another track, a failed open. cinedrive-playerd gets `pause` at the same time, again
every second until it is paused. Parked again before that, the film still ends paused and silent until «Пуск».
Every session is opened through one function (`open()` in `screen_player.js`): a start, «Повторить», another track or
language, the recovery after a Core restart. It opens paused whatever driving in «Пауза» or a call has stopped, also when the
car started and stopped while the session was being prepared, or while the film stood in an error. Only «Пуск» or
«Повторить» pressed while parked lets it play. Tests: `apps/cinedrive/test/player_combined.test.js`.
The sources screen prepares a first start and the next episode, so it keeps the same watch and tells the player screen
(`movingPaused`): from the press, for an episode that starts by itself from the end of the one before. A source or file
picked while parked is a press like «Пуск». A «Пуск» the player has not carried out yet when the car starts is
taken back: `pause` is repeated until the player has answered both. Tests: also `review_015.test.js`.

### Common rules

- **Park gate.**
  - Parked means a fresh speed (≤ 2 s old) below 1 km/h (ARCHITECTURE §9.5), and P where the selector is reported.
  - Unknown speed counts as driving.
- **Mode 2 warning.** «Только звук» shows a short warning to confirm: listening can distract, and do not operate the app while moving.
- **Controls while moving** are limited: pause, seek ±, and volume. Search, keyboard and settings are not available while moving, except as in revision 4 below.
- **Storage.** The setting is kept in Core as `playback.drivingMode` (`"pause"` | `"audioOnly"` | `"videoForPassengers"`, default `"pause"`), plus `playback.vimConsent` (`{version, acceptedAt}`) and `playback.vimArmed`.

### Revision 4: Search and Settings for passengers (owner decision)

While moving, Search (with the on-screen keyboard) and Settings are available **only** when
`playback.drivingMode` is `videoForPassengers` **and** it is armed with a valid consent of the current
version, that is exactly when passengers may watch video (`decide()` → `passenger_video`; the UI asks
`drive_state.restricted()`). In «Пауза» and «Только звук», and in mode 3 not armed or with an old consent,
nothing changes: they are blocked while moving, with a toast.

Still blocked while moving in every mode (parked-only): switching mode 3 or «Только звук» on, the agreement
page, arming, the first-run wizard (including its keyboard), and «Сообщить разработчику» (ADR-0028).
Switching mode 3 off works at once, as before; after it Settings lock again at once and an open keyboard
closes. The off is local first: the UI locks in the same press, also when Core is down, saves it as soon as Core
answers, and treats mode 3 in Core's older values as «Пауза» until the agreement is accepted again (parked).

The off also survives a restart of the UI. Core's stored mode 3 is never enough on its own: the UI keeps
`driveVideo` (`{allowed, mode, consent}`) in the app's data (the kit's `data/settings.json`). `allowed` becomes true
when the agreement is accepted (parked) and false in the press that switches mode 3 off, before Core is asked;
`mode` / `consent` mark an off Core has not saved, which is sent again after the restart. A UI that starts without
`allowed: true` treats mode 3 as «Пауза» and saves «Пауза» in Core. If Core cannot write its config, the off still
counts in Core's memory (the call returns the error and the UI keeps retrying).

- Restart while moving, no off pressed (update, head-unit restart): `allowed` is still true, the picture stays.
- **Safety wins over that promise** when the app's data is lost: an unexpected app exit (MainApp wipes the folder),
  a damaged settings file. A lost "allowed" and an unsaved off look the same, so mode 3 is off until the agreement
  is accepted again while parked.
- Remaining gap: the off stays unknown only if neither store takes it, that is Core does not save it **and** the
  write of the app's file fails with the old file left intact (a read-only file system, or power cut before
  the data reached the disk), and then the UI restarts. No durable place is left in that case.

The on-screen keyboard and the agreement page leave the screen stack when the car starts, also while another screen
covers them. The keyboard asks the live gate again when it comes on top and on every key.

Screens already open when the car starts lose their actions under the same condition: in Search the field, kind
chips, history, retry and "load more"; in Settings every change, «Проверить» and Diagnostics (and its buttons).
Settings categories still switch, so «Пауза» and revoking stay reachable, and a result card already listed still
opens, because browsing is allowed while moving. Arming asks the live park gate: a cached or stale "parked" never arms.

The section «Фильтр» (0.1.5) is a search without typing and follows the rule of Search in every point, also when it is
already open. The agreement's word "search" covers it; its version does not change.
Tests: `apps/cinedrive/test/filter.test.js`.

No settings import is reachable from the UI or the Core API; `Settings.importDoc()` keeps revoking the consent.

The agreement gains point 5 (above, Russian and English) and its version goes from 1 to 2
(`CONSENT_VERSION`, `packages/core_api/core_api_settings.js`). A consent of version 1 is no longer valid:
on load Core repairs mode 3 to «Пауза» and arming to off, the drive lock treats it as no consent, and choosing
mode 3 again (parked) opens the agreement. Tests: `apps/cinedrive/test/drive_moving.test.js`
(«ADR-0020 rev 4»), `apps/cinedrive/test/drive_safety.test.js`.

### Revision 5: full-screen film (owner decision)

The film fills the whole display, parked and, in armed mode 3, also while moving (ADR-0030). The gate does not change:
in motion a picture exists only in mode 3, armed while parked, with the current consent. In «Пауза» and «Только звук»
in motion the app area is used and BMW's status strip is visible. The owner decided this after being told that icons
shown only in that strip are covered. «Выключить видео» stays on screen while moving (removed in revision 6); showing
the controls uncovers the strip.

The agreement gains point 6 (Russian and English): during a full-screen film the car's small status and warning icons at
the top of the screen are covered, and the driver must rely on the instrument cluster. Its version goes from 2 to 3.
As with version 1 before, a consent of version 2 is no longer valid: mode 3 falls back to «Пауза» and disarmed until the
new agreement is accepted while parked. Tests: `apps/cinedrive/test/full_screen.test.js`.

### Revision 6: no off button in the player (owner decision, 0.1.7)

The owner tested 0.1.6 in the car and asked to remove «Выключить видео» (parked: «Не показывать в пути», `pl:vimOff`)
from the player, moving and parked: it is in the way over the film, and RideTube, whose drive lock this ADR follows,
has no such button. It is gone from the player's panels, from the audio list and from the full-screen film; nothing
takes its place, and the hidden panels now leave the film bare in motion too.

What stays, unchanged:
- Pause in the player stops the film at any time, also while moving.
- Settings → «Воспроизведение в движении» → «Пауза» or «Отозвать согласие» switch mode 3 off at once, also while
  moving and without Core (`app.driveOff`, local first, saved when Core answers). In armed mode 3 Settings are open
  in motion (revision 4), so this is always reachable while the passengers' picture runs; in every other mode there is
  no picture in motion to switch off. These two rows are never refused.
- The drive lock, the park gate (fail-closed), arming only while parked, the agreement and its version (3) do not
  change. The agreement text does not name the button, so its version stays.

Tests: `apps/cinedrive/test/drive_moving.test.js` (no off button parked or moving; «Пауза» in Settings while moving
over the playing film removes the picture at once and pauses it), `player_osd.test.js`, `full_screen.test.js`.

## Consequences

**Tests:**
- park gate: stale, invalid and boundary values;
- the three modes in the state machine;
- the drive lock: switched on while moving gives no picture until a stop, off works at once, the armed state survives a restart while moving;
- the vehicle adapter: unknown does not block, false gives audio only (for when U-VIM is solved);
- the consent flow: not accepted, version bump, import drops consent, a new app uid (reinstall) drops consent and arming;
- the UI removes op 19 within one frame of the gate closing.

**Research task (U-VIM):** find the ID7 signal or HMI state for the stock video-in-motion permission. Start from MGU_COMPATIBILITY signals and the stock media player. Verify it on the car only with the owner's permission, parked and then on a closed area.

CLAUDE.md's safety rule changes from "no setting enables video while driving" to: "video while driving only in mode 3, after recorded consent and arming while parked; the speed gate fails closed for modes 1 and 2 and for arming". Revision 4 adds: Search, the keyboard and Settings in motion only under that same condition.
