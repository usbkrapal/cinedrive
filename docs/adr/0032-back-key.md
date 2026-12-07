<!-- SPDX-License-Identifier: MIT -->
# ADR-0032: BMW's BACK as one step back, and coming back after an accidental exit

Status: **proposed, not in any release.** The prototype described here was removed before 0.1.5 (code, settings, page STEP in
`app.json`, tests); it is in the git history, commit 2cc7ec7. Desk only: nothing here was run on a car.

## Question

The iDrive BACK key and BMW's «‹» close our only HMI page at once. Can one press go one step back inside the app?

## What is known

- The HMI goes from a second page back to the first one on BACK: Doom (idrive7-apps) plays on page GAME over MAIN and
  says «BACK returns to the menu». The kit's `build.py` gives every later page `ParentState` = MAIN. Documented.
- The buttons are never held by the controller gate, so BACK itself cannot be caught (MGU_COMPATIBILITY §5.2).
- RideTube's kit notes: the HMI can keep a covered page in the app's stack, and behind HOME it keeps `ROOT_APP` there;
  only the page's own `visible` event says it went. So the kit's flags cannot tell BACK from HOME.
- Touch: the Store renderer lets an app claim the whole display since 0.6.25; RideTube draws its rail in the column.

## Prototype (removed; was `apps/cinedrive/back_key.js`)

Settings → Видеоплеер → «Проверка на машине»; the values stay in the app's own data.

1. **Arrow.** While parked with a step to go back, we claim the arrow's box (x 0..84, y 76..530). A tap is our Back; the
   HMI does not see it, so no page changes and nothing flickers. During a film with hidden controls the tap only shows
   them. BMW's home icon (y < 76) is never claimed. A renderer that ignores the claim behaves as today.
2. **Key.** While parked with a step to go back, an empty page STEP lies over MAIN. BACK closes it, we step back and open
   it again if a step is left. BACK is recognised only by MAIN's own `visible` event within 400 ms of STEP going.
3. **Pause on leaving.** A film with a picture pauses when the user leaves the app (not for a popup) and goes on when
   they return, if it was playing and the park gate allows it. Sound-only playback goes on.

| Case | Behaviour |
|---|---|
| Home | STEP closed, arrow not claimed: BACK and «‹» are BMW's alone and close the app |
| HOME / MENU | always leaves; no page is opened until MAIN reports itself again. Our layer may stay up to 400 ms longer |
| Two quick BACKs | the second can arrive before STEP is up again and then leaves the app |
| Popup, call | hides our layer at once (focus of STEP), except during a page change of at most 400 ms |
| «‹» with `key` only | the renderer hides us at the touch (CLOSED); we are back with the step, not after 700 ms |
| Film | BACK leaves the film to the screen before it (position saved), also from full screen |
| Moving or speed unknown | nothing is claimed or opened; BACK leaves the app, also with a STEP left from the stop |
| The app hangs | the renderer hides it after 3 s and its claims end; BACK closes STEP, the next one MAIN |
| STEP does not open twice; 12 opens in 10 s | the key part is off until the app restarts |

`arrow` changes ADR-0030 rule 4 («the column is never claimed»); accepting it needs the owner's decision.

## After an accidental exit

- **Same screen:** already so while the app process lives (the stack, focus and scroll stay in memory).
- **Same second:** not so in 0.1.4: the film plays on behind BMW's screens. Part 3 fixes it. After HOME with STEP up the
  pause comes up to 400 ms late; the film goes on from where it stopped.
- **After a restart of the app process** (not built): keep in Core, not in the app's data (an unexpected exit wipes it),
  one small record `ui.place {v, at, section, item, season, episode, player: bool}` written on leaving. At the start,
  if it is under 30 minutes old, open section → Details and offer «Продолжить с …» with the focus on it. Never start a
  film by itself: the owner's rule for «Смотреть», the park gate, and the old session token and source list are gone
  anyway. The position comes from the library (saved every 10 s, on pause and on leaving).

## Recommendation

1. Pause on leaving: take it into the next version (after the owner agrees that HOME pauses the film).
2. Arrow: next, after a short car check. No second page, no flicker, small risk.
3. Key: keep off until the car test passes; its timing and flicker depend on the HMI alone.

## What only a car can tell (parked, P)

1. Does the app install and open as before with the second canvas page in the manifest (all settings off)?
2. `key`: the order and delay of the `visible` / `focus` events of MAIN and STEP for BACK, «‹», HOME, MENU, OPTION and a call
   (the app logs them as «back key: HMI …»). Does MAIN report `visible` after BACK at all? If not, our layer goes away
   and BMW's empty page shows; the next BACK leaves.
3. Does the HMI's page change show (strip, column, sound), and does the renderer's front gate drop us during it?
4. BACK and then HOME at once: can our late request to open STEP bring the app back over BMW's Home? **If it can, the
   key part must not ship.**
5. How long does our layer stay over BMW's Home after HOME?
6. A long press of BACK or HOME; the tile and the widget after HOME with STEP up: which page opens?
7. `arrow`: does this renderer give us the claim, and does the box match the real arrow?
8. Does MainApp stop the app's process some time after the user left it?

Tests and the emulator patch went with the prototype.
