<!-- SPDX-License-Identifier: MIT -->
# ADR-0030: the film over the whole display

Status: accepted (owner decision, 2026-12-06). Desk only: nothing here has been run on a car.

## Context

The player drew in the app area (108,82 1790x638). The owner wants the film on all 1920x720 pixels, parked **and in
motion**, as RideTube does. The owner decided this after being told that icons BMW shows only in its status strip
(small warning icon, call icon, clock) are not visible then. Our layer is above the HMI: what the HMI draws under
it shows only when we leave those pixels see-through or hide.

RideTube (JustAnotherPU/ridetube): since 0.4.0 it reports all 1920x720 pixels with touch working as before, and says
that a tap in the left column goes to the car and closes the app. It hides by the same rule as we do (screen visible,
HMI focus, settings not over it). It has no other rule for the strip and none that depends on motion: with «Video while
driving» armed the player is the same as parked. Its controls do not give the strip back; ours do.

## Decision

1. **When.** Only the player, only while its picture is drawn. The picture is decided by ADR-0020 alone: parked, or
   armed mode 3 while moving. «Пауза» and «Только звук» in motion, and every other screen, use the app area.
2. **Controls hidden:** film fitted (never cropped) in 0,0 1920x720 on black. The strip and the left column are covered.
3. **Controls shown** (also paused, waiting, errors): the film keeps its size and place but is clipped to the app area,
   so BMW's strip and column show. One tap or knob move gives the driver the car's icons.
4. **Touch.** While the strip is covered we claim 84,0 1836x720, else the app area. The claim is sent before the first
   covering frame, and the smaller one after the first frame that no longer covers. The column (x 0..84) is never
   claimed: a tap there is BMW's, also while it is black.
5. **No new PLACE, no mode change.** The surface is already 1920x720; a new size would drop all resources.
6. **What hides us is unchanged:** focus loss (popups, calls), camera `yield_surfaces`, another screen in front, `CLOSED`,
   the 3 s rule. Coming back from any of them, and on a new renderer connection, the controls are shown first. A hide
   done by the renderer itself (camera, its own popup rule) is known from `X_STATE`: the next frame covers nothing, and
   nothing is covered until the renderer reports us on screen again. After our own SHOW 0 the current frame is sent before SHOW 1.
7. **In motion** the small «Выключить видео» control stays on screen at all times. *Superseded in 0.1.7 by ADR-0020
   revision 6: the player has no off button; with the controls hidden the film is bare in motion too.*
8. **Setting** `player.fullScreen` («Видео на весь экран»), default on. A Core without the key counts as off.
9. **Fallbacks** to the app area:
   - always, when the renderer is not native, lacks touch, video or the front gate, reports no app area, or the
     display is not 1920x720;
   - until the app restarts, after two `CLOSED` within 60 s while covering with `MAIN` still up (the renderer does not give
     us the strip; ignored claims send no error), a renderer `ERROR` or lost connection within 5 s of covering, or an
     exception while building or drawing the layout. Diagnostics (player line) shows the state.
   - A frame that cannot be drawn is replaced by an empty one, on every screen: no old picture is repeated.
   - **Limit:** a `CLOSED` after which `MAIN` goes away is not counted, because BMW's back button in the column does the
     same. So on a renderer that refuses the strip (`touch_area` 84,76 1836x644: Store before 0.6.11, the pinned kit's
     built-in default) a tap on the film's top edge presses an invisible BMW icon, and if that opens a BMW page, the
     fallback never comes. Remedy: switch «Видео на весь экран» off (CAR_TEST_PLAN 25 е).

The agreement names the covered icons: ADR-0020 revision 5.

## Consequences

- +27% picture area, no extra decode or upload. 16:9 is 1280x720 (1:1), 2.39:1 about 1720x720.
- While covering, a warning shown **only** as a strip icon is not visible on this display. The app has no signal for it.
  The driver must rely on the instrument cluster; that it repeats those warnings is expected, not verified.
- While the controls are shown the film's top 82 px are behind BMW's strip.
- The renderer draws a frame sent while we are hidden, unless the compositor still owes it the callback of the frame
  before (read in mgu-render 0.6.32 and the pinned kit's renderer). Then the old frame may show for about one screen
  refresh on return. Not measured on a car; the same could happen before full screen.
- Two column taps within 60 s that do not close `MAIN` also trigger the fallback; the two cases look the same.
- Code: `apps/cinedrive/full_screen.js`, `packages/ui/ui_host.js` (`fullAreaFor`, root `props.claim`, `areaHooks`).
  Tests: `apps/cinedrive/test/full_screen.test.js`. Car checks: CAR_TEST_PLAN «Full-screen film».
