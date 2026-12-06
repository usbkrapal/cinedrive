<!-- SPDX-License-Identifier: MIT -->
# ADR-0020: "Playback while driving" setting

Status: accepted (owner decision, revision 3: RideTube model). Number 0020 was chosen so that the ADRs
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
- Switching it off works at once, even while moving.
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

### Common rules

- **Park gate.**
  - Parked means a fresh speed (≤ 2 s old) below 1 km/h (ARCHITECTURE §9.5), and P where the selector is reported.
  - Unknown speed counts as driving.
- **Mode 2 warning.** «Только звук» shows a short warning to confirm: listening can distract, and do not operate the app while moving.
- **Controls while moving** are limited in every mode: pause, seek ±, and volume. Search, keyboard and settings are not available while moving.
- **Storage.** The setting is kept in Core as `playback.drivingMode` (`"pause"` | `"audioOnly"` | `"videoForPassengers"`, default `"pause"`), plus `playback.vimConsent` (`{version, acceptedAt}`) and `playback.vimArmed`.

## Consequences

**Tests:**
- park gate: stale, invalid and boundary values;
- the three modes in the state machine;
- the drive lock: switched on while moving gives no picture until a stop, off works at once, the armed state survives a restart while moving;
- the vehicle adapter: unknown does not block, false gives audio only (for when U-VIM is solved);
- the consent flow: not accepted, version bump, import drops consent, a new app uid (reinstall) drops consent and arming;
- the UI removes op 19 within one frame of the gate closing.

**Research task (U-VIM):** find the ID7 signal or HMI state for the stock video-in-motion permission. Start from MGU_COMPATIBILITY signals and the stock media player. Verify it on the car only with the owner's permission, parked and then on a closed area.

CLAUDE.md's safety rule changes from "no setting enables video while driving" to: "video while driving only in mode 3, after recorded consent and arming while parked; the speed gate fails closed for modes 1 and 2 and for arming".
