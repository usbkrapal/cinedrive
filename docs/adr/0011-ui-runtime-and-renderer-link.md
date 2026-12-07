# ADR-0011: UI runtime on the kit — our own renderer link, kit Display off, full-screen placement

- Status: Proposed
- Date: 2026-12-05
- Related: [ADR-0002](0002-renderer.md), [ADR-0010](0010-kit-pin-and-layout.md),
  [ARCHITECTURE.md](../ARCHITECTURE.md) §6, [MGU_COMPATIBILITY.md](../MGU_COMPATIBILITY.md) §4-5,
  `packages/ui/README.md`

## Context

- The kit runtime gives an app `ctx` (RHMI screens, settings, signals) and a `Display` that, for the
  first `canvas` screen in `app.json`, opens its own mgu-render connection, places a 1600x520 page scaled
  into a header/bar layout, claims touch, holds the controller and runs its own focus ring
  (`kit/runtime/display.js`, pin `9b5e9cf`). A second connection from the same app would compete with
  it (the kit emulator's daemon drops the older connection), and its controller handling
  (`Display._ccu`: tilt left with nothing there closes the screen) would act beside ours.
- mgu-lampa took over that Display by patching its prototypes at run time (`native_image_bridge.js`,
  `browser_layout.js`). That works but ties us to private method behaviour in many places.
- The kit's `RenderClient` (`kit/runtime/renderd.js`, MIT) speaks mgu-render/1, but has no native
  `IMAGE` (10) / `DROP_IMAGE` (11) / `FPS` (12), uploads atlases only from the kit's own font registry,
  and reads only the caps word of `X_READY` (not the app area). ADR-0002 asks to vendor this client and
  add what is missing in our own module.
- `test/app_manifest.test.js` expects `MAIN` to stay a `canvas` screen (proven HMI template).

## Decision

1. **The kit Display stays off the renderer**: at start the app sets the kit setting `renderer` to
   `software` (the kit's own switch, `Display._mode`). The app never calls `ui.image`, so the Display
   sends nothing; `MAIN` stays a canvas screen (the HMI's page under our surface).
   Limits: the kit builds the Display (and runs `_mode()`) before the app starts, so on a first run with
   `renderer` unset the Display may open its own connection for a moment, until our `settings.set` stops
   it. `MGU_RENDERER` in the environment overrides the setting (`display.js` `_mode`): with it set to
   anything but `software` the Display keeps a second connection beside ours. The app logs a warning in
   both cases (`MGU_RENDERER` set, or `ctx.display.gpu` still set after the switch); it does not fight it.
2. **One renderer connection, ours**: `packages/ui/render_link.js` subclasses the kit's `RenderClient`
   (passed in from `apps/cinedrive/main.js`; `packages/` never requires the kit). It adds our atlas and
   picture uploads tracked per connection, `DROP_IMAGE`, `FPS`, and keeps `X_READY` (app area). It relies
   on the kit internals `_write`, `_reset`, `_data` (the class factory checks these methods on the
   prototype) and the fields `ready`, `native`, `placement`, `visible`, `waiting` (checked on each new
   instance, after the kit constructor ran); the kit's `touch` field is not used.
   `packages/ui/test/render_link.test.js` runs it against the pinned kit and a fake renderer socket. A
   kit bump must re-run that test. Our `X_READY` scan stops (with a warning) on a message length over
   `LIMITS.maxMessage` instead of buffering without bound.
3. **Placement**: the whole screen from `READY` (1920x720 on ID7) at scale 1. Content goes in the safe
   area: `X_READY`'s app area when given, else the screen minus the HMI back column (x 0..84,
   ARCHITECTURE §6.6). Outside it the frame is see-through (`CLEAR 0`) and touch is claimed for the safe
   area only (exception: the player's full-screen film, ADR-0030). With an `X_READY` app area that keeps the HMI's status strip and back arrow free. The
   fallback safe area (x 84.., y 0..720) keeps only the back column free: it covers the status strip.
   That a layer surface's transparent pixels show the HMI through on the car is INFERRED from the
   renderer's layer mode and the emulator, not verified on a car.
   An older renderer without mgu-render/1 (upstream dialect, `link.native` false) reads op 18 in another
   layout and takes no native `IMAGE`: image nodes draw their placeholder there.
4. **Frames**: sent only when the retained scene is dirty (paced by `TICK`, 250 ms safety net), plus the
   last frame again after 1 s of quiet (renderer liveness rule). Atlases and pictures a frame uses are
   uploaded before it, once per connection; evicted pictures get `DROP_IMAGE` after the `FRAME` that no
   longer uses them. A picture the cache refused for lack of room is tried again on each frame drawn.
5. **Back**: controller long press, tilt left with nothing to the left, the HMI's `BTN_BACK` bar button and
   on-screen Back buttons pop the app's navigation stack; at its root the app closes `MAIN`. The HMI's own
   BACK arrow / hardware BACK and HOME close `MAIN` directly (the app cannot tell them apart); the app then
   hides its surface and keeps its stack, so reopening returns to the same screen and focus.
6. **Controller**: `X_GRAB` while shown; events from `X_CCU`. The `FrontCCU` signal drives the UI only
   when `X_READY` says the renderer has no controller gate (then the HMI also acts on the knob). Without
   the gate a knob press can reach our focus and the HMI's focused bar button (`BTN_BACK` / `BTN_HOME`)
   together; the app then holds a `BTN_*` click for 150 ms and ignores it when a `FrontCCU` press came
   within 400 ms of it. Unverified on a car (U-P10): the HMI's click timing relative to the signal is
   UNKNOWN. We keep no RHMI focus proxies (PROTOCOL's advice for apps without the gate).
7. **Fonts**: Inter (OFL-1.1) baked by our own dependency-free baker (`tools/bake_fonts.js`) into
   `packages/ui/fonts/*.js` (the app bundle carries only `*.js`, ADR-0010), Regular 400 and SemiBold 600
   from the variable font's `gvar`.
   The generated modules say `SPDX-License-Identifier: OFL-1.1` (a derivative of the font, OFL §5), not
   MIT; the OFL text must ship with them (`licenses/Inter-OFL.txt` in the release package). Source font
   provenance: `assets/fonts/README.md`.
8. **When the surface is up**: only while `MAIN` is visible, has the HMI focus (`ctx.ui.hasFocus`: no
   popup over it such as options, Check Control warnings or a call) and the kit's `SETTINGS` screen is
   not up, the same rule as the kit Display's `_shown()`. Otherwise `SHOW 0` and the grab is released, so
   an HMI popup is never covered and the knob reaches it. When the renderer reports `CLOSED` (the HMI was
   touched outside our claims; it hid us) the app releases the grab, draws nothing, ignores input, and
   after 700 ms shows again if this rule still holds (the kit Display re-syncs after the same 700 ms);
   otherwise it waits for the HMI's visibility / focus events.

## Consequences

- No prototype patching of the kit; one documented kit setting and one subclass of a vendored class.
- We lose the kit Display's extras: the HMI-image software fallback when no renderer runs, its
  "first frame after boot" workaround (`_softIfNoTick`) and its foreground-gate "blocked" detection. Without
  mgu-render the app shows only the HMI's empty canvas page. Re-adding a minimal fallback is a TODO.
- The settings file of the app records `renderer: software` (the app's own data dir).
- Safe-area values on the car are UNKNOWN until measured: the emulator reports app area 108,82 1790x638;
  mgu-render 0.6.21 may report something else (or nothing: then the fallback applies).
- Distinguishing HMI BACK from HOME is UNKNOWN (U-P10 area); both just hide the app today.
- The first-run moment where the kit Display may hold its own connection, and `MGU_RENDERER` overriding
  our setting, are only warned about (rule 1).
- Without the controller gate, the twin-press filter (rule 6) may drop a real `BTN_*` touch made within
  400 ms of a knob press, or miss a twin if the HMI's click comes later than 150 ms. Both are guesses
  until measured (U-P10).
- After `CLOSED`, if the touch outside our claims did not close `MAIN`, the HMI's empty canvas page shows
  for 700 ms before our surface returns.

## Alternatives considered

- Patch the kit Display (mgu-lampa style): more coupling to private behaviour. Rejected.
- Make `MAIN` a non-canvas screen so the Display stays inert: changes the proven HMI template and the
  manifest contract. Rejected for now.
- Our own renderer client from scratch: duplicates the kit client's socket order, reconnect and READY
  handling that ADR-0002 asks us to reuse. Rejected.
