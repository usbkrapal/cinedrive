<!-- SPDX-License-Identifier: MIT -->
# ADR-0022: Platform Adapter details (park gate, drive lock, car audio, emu)

- Status: accepted (platform area, release 0.1.0 round). Everything here is unverified on car.
- Related: ARCHITECTURE §9.5, §10.1; ADR-0004; ADR-0020; [PLATFORM.md](../PLATFORM.md).

## Context

ARCHITECTURE §9.5 and ADR-0020 fix the park gate's inputs and rule but leave details open that code
must decide: freshness (§9.5 says 5 s, ADR-0020 says 2 s), the "NP" selector value, what "the
selector exists" means at run time, what mode 3 does while moving before it is armed, and how the
emulator gets a parked car without weakening the gate.

## Decision

1. **Freshness 2 s** (ADR-0020 wins over §9.5's 5 s). The speed getter is re-read every 1 s, the gate
   re-evaluates every 250 ms.
2. **`DataPowerTrain2` value 4 / `'NP'` ("N or P") is not P.** Fail closed.
3. **Selector presence = the field has sent a value.** Fields that never sent one are ignored; every
   field that did must say P. With no selector value at all the gate waits 5 s after start, then
   follows the speed alone. Values are kept until the next notification (notify-only fields), but a
   provider that becomes unavailable turns every reported selector `unknown` until it reports again.
   Gate options can only tighten the rule (`maxKmh` ≤ 1, `maxAgeMs` ≤ 2000, grace ≥ 5 s); ages use
   the monotonic clock.
4. **Mode 3 not armed while moving: picture off, sound on** (like «Только звук»). Mode 3 without a
   valid consent behaves like «Пауза».
5. **Arming is decided in the UI** (only it knows the gate); Core only enforces the preconditions.
   The stored `vimArmed` is trusted on the first update carrying all three driving keys (the
   settings snapshot) only; a later `vimArmed: true` while not parked is refused and written back
   `false`. An explicit `disarm()` holds until the mode or the consent changes (in memory only).
6. **Platform choice fails safe:** unset or unknown `CINEDRIVE_PLATFORM` = `mgu`; `emu` is refused
   when the native SOME/IP module is present. The emu vehicle simulation (default "parked") runs
   under the unchanged gate and yields to the kit emulator's signal panel while that feeds.
7. **Car audio route:** only our own source's connection on the chosen sink is removed before
   connecting and on release; other sources are never touched and the previous source is not
   re-connected by us (the HMI decides). MediaPlayer paths are restricted to the media tmpfs (the
   emulator applies the same check against its configurable media folder). After a route loss the
   bridge re-connects and re-opens the last file at the last position instead of pressing PLAY;
   the adapters' `resume()` refuses without a route.

## Consequences

- A car that reports only "NP" in P never shows video while the selector is reported (accepted:
  fail closed; to be checked on the car).
- A car that sends no selector at all shows video 5 s after start at the earliest, and then treats
  **every stop** (also a red light in D) as parked, which can arm mode 3. ADR-0020 allows it; users
  and testers must know it.
- A selector provider restart while in P keeps the gate closed until the selector notifies again.
- The emulator shows video by default (`CINEDRIVE_EMU_VEHICLE=parked`); `driving`/`none` test the gate.
- ARCHITECTURE §9.5 should say 2 s and point to this ADR (lead's file).

## Revision (0.1.7): `createPcmRoute`; `createMediaAudio` kept, not called

- The adapter gains `createPcmRoute(opts)`: `pcm_route_mgu.js` (car) / `pcm_route_emu.js` (emulator). It connects the
  AudioManager route of one of the two PCM devices the player writes into (`media_sink`, `carlife`) and plays the
  player's silent card on MediaPlayer for the cluster (docs/PLATFORM.md §5.0, ADR-0004 revision 5).
- `createMediaAudio` stays (cheap, keeps `platform_adapter.test.js` and the cut route's tests green); the 0.1.7 UI
  never calls it. A later release can switch back in `screen_player.js` alone.
- `app.json` adds the optional `org.genivi.am.routinginterface.RoutingControlObserver` method
  `hookSourceAvailablityStatusChange` (only the `carlife` device needs it). **Unverified on car.**

