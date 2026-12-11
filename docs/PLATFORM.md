<!-- SPDX-License-Identifier: MIT -->
# Platform Adapter (`packages/platform`)

The UI app's link to the car: vehicle signals (park gate), the driving-mode decision (drive lock),
car audio (AudioManager + MediaPlayer) and the `mgu` / `emu` choice. Base documents: ARCHITECTURE
§2, §5.3, §9.5, §10.1; [ADR-0004](adr/0004-audio-path.md), [ADR-0020](adr/0020-driving-playback-setting.md),
[ADR-0022](adr/0022-platform-adapter-details.md); facts in MGU_COMPATIBILITY §7-8 and PLAYER_RESEARCH §2.

> **Everything car-dependent here is UNVERIFIED ON CAR.** It was written to the documented platform
> facts and tested only on a laptop against FAKE signals, a FAKE AudioManager/MediaPlayer and the
> kit emulator's signal stub. Every rule fails safe: unknown means "driving" and "no sound".

## 1. Files

| File | What |
|---|---|
| `platform_adapter.js` | `createPlatform({signals, log, env})`: the only place that branches on the platform |
| `park_gate.js` | `start(signals, opts) -> {isParked(), reason(), onChange(cb), snapshot(), stop()}` |
| `drive_lock.js` | `create({values, persist, vim})`: drive lock + mode decision; pure `decide()` |
| `vehicle_vim.js` | `vehicleAllowsVideoInMotion()` -> `'unknown'` (U-VIM) |
| `media_audio_mgu.js` | BMW AudioManager + MediaPlayer over the kit's SOME/IP (`ctx.signals`) |
| `media_audio_emu.js` | same API, plays nothing, simulates the MediaPlayer clock |
| `media_audio_bridge.js` | `bindAudioToPlayer(audio, playerClient)`: `audioFile` -> `playFile`, `currentItemTime` -> `clock` |
| `emu_vehicle.js` | emulator vehicle signals: kit panel pass-through + simulated profile |
| `platform_clock.js` | `monoMs()` (CLOCK_MONOTONIC ms via `process.hrtime`) |
| `test/` | 68 tests; `fake_platform.js` = FAKE clock, signals and car audio |

`packages/` code never requires the kit (ADR-0010): `main.js` passes `ctx.signals` in.

## 2. Platform selection

| `CINEDRIVE_PLATFORM` | Result |
|---|---|
| unset, `mgu` | `mgu` (the car: no env var is set by MainApp) |
| `emu` | `emu`, **unless** `signals.hasNative()` is true (the native `someip` module = a head unit): then `mgu` + warning |
| anything else | `mgu` + warning |

So the emulator's simulated "parked" can never run on a car. `dev/emu.js` already sets
`CINEDRIVE_PLATFORM=emu` for the app process.

Emulator knobs (only with `emu`): `CINEDRIVE_EMU_VEHICLE=parked|driving|none` (default `parked`),
`CINEDRIVE_EMU_VIM=true|false` (the U-VIM answer, default unknown), `CINEDRIVE_EMU_AUDIO_LOG=1` (log
simulated audio calls).

## 3. Park gate (ARCHITECTURE §9.5, ADR-0020)

Inputs (names, scale and P codes are VERIFIED code facts from references, MGU_COMPATIBILITY §7):

| Signal | Field | Rule |
|---|---|---|
| `de.bmw.infotainment.vehicle.Vehicle2` `statusCarSpeed2` (`rs`) | `speedVehicleCentreOfGravity` | km/h = raw × 0.015625; raw must be a number 0..65534, 65535 = invalid; re-read every 1 s |
| `de.bmw.infrastructure.VehicleInformation` `statusGearboxDrive` (`s`) | `statusActualStageDrive` | P = `1` or `'P'` |
| same, `DataPowerTrain2` (`s`) | `statusGearSelectionDrive` | P = `3` or `'P'`; `4` / `'NP'` ("N or P") is **not** P |

Parked = speed reading valid **and** ≤ 2 s old **and** < 1 km/h **and** every selector field that
has reported says P. Details (ADR-0022):
- Invalid replaces an earlier valid reading. A reading from the future (clock jump) is stale.
- Selector values are kept until the next notification (the fields are notify-only), but only while
  their provider is available: when the VehicleInformation watch result says `available: false` (250 ms
  tick) or the kit's `onAvailable(proxy)` reports false, every selector that has reported becomes
  `unknown` (= driving) until it notifies again. A provider restart while in P therefore keeps the gate
  closed until a new selector value arrives. While the provider stays available, a P is trusted until
  the next notification (no age check is possible for notify-only fields).
- A selector field that never reported is ignored, so a car that sends only one of the two works.
- With no selector value at all, the gate stays closed for 5 s after start, then follows the speed
  alone (ADR-0020: "P where the selector is reported"). A late selector value counts at once.
- No speed signal (watch error) = never parked. Exceptions in the signal layer never open the gate.
- A 250 ms tick re-evaluates, so a reading going stale closes the gate without a new notification.
- Ages use the monotonic clock (`platform_clock.monoMs`), so a wall-clock sync cannot age or
  rejuvenate a reading.
- Options can only tighten the rule: `maxKmh` ≤ 1, `maxAgeMs` ≤ 2000, `selectorGraceMs` ≥ 5000,
  `tickMs` 50..250, `pollMs` 50..1000 (`park_gate.LIMITS`); out-of-range values are clamped.
  `platform.startParkGate(gopts)` passes only these numbers; the clock and timers come from
  `createPlatform` alone, so a caller cannot freeze the clock to keep a reading fresh.
- **A car that sends no selector signal at all treats every stop as parked after the 5 s grace
  time** — also a red light in D — and that stop can arm mode 3. ADR-0020 allows this ("P where the
  selector is reported"); it is stated here so users and testers know it.
- `reason()`: `no_speed`, `no_speed_signal`, `invalid_speed`, `stale_speed`, `moving`,
  `selector_not_p`, `selector_unknown`, `selector_wait`, `parked`, `parked_speed_only`, `stopped`.

**Unverified on car:** notification cadence of the speed while standing (we poll the getter every
1 s; the kit polls only fields with a getter), whether the selector fields notify on subscribe,
which of the two selector fields this car sends, numeric vs. name enums, whether the selector fields
notify again after the provider comes back (if not, the gate stays closed until the gear changes),
and whether the kit's `onAvailable` on the watch proxy coexists with the kit's own availability
subscription in the native binding (the 250 ms tick on `res.available` is the fallback).
Kit note: the kit's `watch(..., {pollMs})` interval is never cleared by `shutdown()`; start the gate
once per process (a stop/start leaks one harmless poll timer per restart).

## 4. Drive lock and modes (ADR-0020)

`decide(state, moving)` -> `{video, audio: 'play'|'pause', reason}`:

| Situation | video | audio | reason |
|---|---|---|---|
| parked (any mode) | on | play | `parked` |
| moving, `pause` (or unknown mode) | off | pause | `moving_pause` |
| moving, `audioOnly` | off | play | `moving_audio_only` |
| moving, `videoForPassengers`, no valid consent | off | pause | `consent_required` |
| moving, mode 3, not armed | off | play | `not_armed` |
| moving, mode 3, armed, vehicle says false | off | play | `vehicle_disallows` |
| moving, mode 3, armed, vehicle true/unknown | **on** | play | `passenger_video` |

Lock rules (clean-room re-implementation of RideTube's documented behaviour; no code used):
- Arming happens only while the gate says parked: mode 3 + current consent + parked -> armed,
  persisted as `playback.vimArmed = true` through `persist(patch)` (Core `settings.set`).
- Switched on while moving: no picture until the next stop, where it arms itself.
- Mode off, consent revoked, consent version != `CONSENT_VERSION` (shared with
  `core_api_settings.js`): disarmed at once, also while moving.
- The stored `vimArmed` is trusted only on the first `update()` that carries all three keys
  (`playback.drivingMode`, `playback.vimConsent`, `playback.vimArmed`: the `settings.get` snapshot), so a
  restart while moving keeps the passengers' picture even if partial `settings.changed` events come
  first. Before that snapshot a stored `true` is neither trusted nor written back. After it, a
  `vimArmed = true` while not parked that the lock did not make is refused and written back false.
- `disarm()` (explicit off) disarms at once, persists `false`, and **holds**: neither the next stop
  nor Core's echo re-arms it, and a stored `true` is refused, until the user changes the mode or the
  consent. The hold is in memory only: after an app restart the lock arms again at the next stop if
  mode 3 and the consent are still set (switch the mode off to stop that for good).
- Persist failures are logged (no values) and never throw; an arm that could not be stored is lost
  on restart (safe side).
- Core's public settings view leaves out keys whose value is null (a revoked `playback.vimConsent`).
  The UI therefore treats a key named in `settings.set`'s `changed` / `settings.changed`'s `keys` but
  missing from `values` as null, and fills every absent key with null in the `settings.get` snapshot
  (`settings_model.withCleared`), so the lock and the settings screen drop a revoked consent at once.
- Reinstall and import (ADR-0020): Core drops a consent recorded under another app uid on start, and
  an import revokes it (`packages/core/settings.js`); the lock then sees no consent and stays off.

`vehicleAllowsVideoInMotion()` returns `'unknown'` (U-VIM open); `'unknown'` does not block mode 3,
`false` gives audio only. Tests cover all of it with the `false` answer injected.

## 5. Car audio (ADR-0004)

### 5.0 PCM route (0.1.7, ADR-0004 revision 5): `createPcmRoute()`

`platform.createPcmRoute()` gives `pcm_route_mgu.js` on the car and `pcm_route_emu.js` in the emulator (the same
route over the EMULATED AudioManager and MediaPlayer of `emu_media_player.js`: our source 901 and CarLifeMedia 287,
sink 1024, CarLife availability, calls; test knobs `simulateRouteLost`, `simulateSuspend`, `failConnect`). The samples
never pass the adapter: the player writes them into SmartX. The route only connects the AudioManager side of one
device and plays the silent card:

- `connect('media_sink' | 'carlife')`: our `OAPGenericMedia` source → MediaSink_Front, or source 287 `CarLifeMedia`
  (name checked) → sink 1024 with the availability «spoof» (287 marked `A_AVAILABLE`, restored when no 287 connection
  is left). Takeover of our own stale connections, retries 500/1000/2000 ms, `CS_CONNECTED` within 8 s; a
  `CS_SUSPENDED` held 750 ms → `car_holds_sound`. Rejects only with `err.code` (`audio_unavailable no_source no_sink
  takeover_refused availability_refused connect_refused connect_timeout aborted car_holds_sound`).
- Watch every 250 ms while the sound is on (else 1 s): `routeState {state: suspended | gone | connected | am_restart}`
  at once on each change, `routeLost {reason}` (held 750 ms, gone, AudioManager restart); any loss starts `release()`.
- `card.play(path)` / `card.stop()` (`media_sink` only): `playFile` of the player's silent `card-<n>.aac`, `shown` when
  its time advances within 3.5 s; no `setTime`, no mirroring of the film's play/pause.
- `release()` never rejects; `shutdown()` sends PAUSE, disconnect and the CarLife restore back to back in one tick.
- The app's `cinedrive_app.js` keys its SIGTERM delay (150 ms) and MainApp `shutdown` on `app.pcmRoute`.

`pcm_bridge.js` joins it to the player client: PLAYER_CLIENT §2.3. **Unverified on car: all of it.**

### 5.1 MediaPlayer cuts (0.1.4-0.1.6; kept, unused since 0.1.7): `createMediaAudio()`

`createMediaAudio` stays in the adapter and keeps its tests; the 0.1.7 app no longer calls it.

Interfaces (VERIFIED as names/shapes used by media-client and RideTube on cars, PLAYER_RESEARCH §2.1-2.2;
**U-A1: not verified from our app uid on 23w24**):
- AudioManager `org.genivi.am.commandinterface.CommandControl` instance `1`: `getListMainSources`,
  `getListMainSinks`, `getListMainConnections`, `connect {sourceID, sinkID}`, `disconnect {mainConnectionID}`.
- MediaPlayer `de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer` instance `OapGenericMedia`:
  `playFile {path, languageCode: 0}`, `setTime {newTimeElapsed (ms)}`,
  `sendButtonEvent {button: PLAY|PAUSE, action: PRESS|RELEASE}`, fields `currentItemTime {elapsed, total}` (ms),
  `playerState`.

`media_audio_mgu.js` (0.1.4; `setTime` is declared but not used):
- `reconnect()`: finds exactly one source matching `/oap.?generic.?media/i` and a sink matching
  `/mediasink.?front/i`; our connection and leftovers of **that source on that sink** go first, then connect
  (retries after 0.5, 1 and 2 s), then wait for `CS_CONNECTED` (≤ 8 s). Other sources' connections are never touched.
- `playFile(path, {fileId, startMs, lenMs, final})`: a finished file inside `/run/cinedrive-media/`, no `..`,
  `.aac`/`.m4a`. Started = two advancing readings. At 2 s without them one `PLAY` press if `playerState` is known and
  not PLAY; at 3.5 s `stalled {start: true}`. The answer to `playFile` is only recorded.
- Clock: `currentItemTime` events, or polls when none come. A value counts only if it is greater than the last one of
  this file. `clock {fileElapsedMs, monoMs, errMs, sync}`: when the value was true, and how exactly that is known.
- `quiet()`, `release()`, `shutdown()` and a lost route: the "must be silent" machine of ADR-0004 point 7 (times and
  limits there). `quiet()` keeps the route while silence is proven; the others disconnect until it is confirmed.
  Calling them again does not stop this. None waits for the answer of an earlier call.
- Every second, and at a stall, the connection is checked: gone, or not `CS_CONNECTED` twice 0.75 s apart ->
  `routeLost {reason, healthy}`, and our connection is given up; `healthy` = the sound advanced within the last 3 s, so
  another source was chosen. After an AudioManager restart our old connection goes only if the list still shows it as
  ours; a MediaPlayer restart drops the proxy.
- Errors reject with `audio_*` codes; nothing throws into the UI loop; logs carry the file basename only.

`media_audio_bridge.js` joins it to the player client: PLAYER_CLIENT §2.4, ADR-0004 revision 2 (kept, unused since 0.1.7; the PCM bridge is PLAYER_CLIENT §2.3).

**Unverified on car:** U-A1 (names/permissions from a non-root app on 23w24), U-A2 (tick cadence,
latency: the A/V offset setting covers it), U-A3 (codecs), that a new
file on a live connection plays without `setTime`, whether a PLAY press is needed, the sink name on this car.

## 6. Emulator implementation

- Vehicle: `emu_vehicle.js` passes the kit emulator panel's values through (manual signal mode feeds
  speed and `statusActualStageDrive`); when the panel is quiet for 2 s it feeds the profile every
  500 ms (`parked` = raw 0 + `'P'`, `driving` = 50 km/h + `'D'`, `none` = nothing). The real
  `park_gate.js` runs on top, unchanged.
- Audio: `media_audio_emu.js` is the real adapter on an emulated AudioManager and MediaPlayer
  (`emu_media_player.js`: keeps the length seen at open, a stopped player needs a new connection). Nothing is audible.
  Paths are checked against `CINEDRIVE_MEDIA_DIR` (default `/run/cinedrive-media/`).
- The FAKE player (`dev/fake_player.js`) has no sound (`audioCut`: `no_audio`), so in the emulator video timing comes
  from the player's own clock.

## 7. Not in this package

- FrontCCU decoding lives in `packages/ui` (`rotary.js`, `ui_host.controller`) and
  `apps/cinedrive/cinedrive_app.js`; no extra helper was needed.
- Lifecycle (visible/focus/shutdown) stays with the kit `ctx.ui` in the app.
- The A/V offset setting (`player.offset`) and `playerState`-based error mapping are UI/player work.
