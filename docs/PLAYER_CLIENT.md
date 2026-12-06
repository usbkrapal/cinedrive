<!-- SPDX-License-Identifier: MIT -->
# Player client: UI ↔ player (`player.sock`) and Core ↔ player (`player-ctl.sock`)

Code: [`packages/player_client/`](../packages/player_client/) — `player_schemas.js` (both command
tables, events, error codes), `player_client.js` (UI side), `player_ctl_client.js` (Core side).
FAKE player for tests and the emulator: [`dev/fake_player.js`](../dev/fake_player.js).
Protocol base: [PLAYER.md](PLAYER.md) §6-7 (PoC), ARCHITECTURE §4.4 and §5.3,
[ADR-0017](adr/0017-player-poc-scope.md) §3, decisions in [ADR-0021](adr/0021-core-api-contract-v1.md).

## 1. Decision: who opens what

**Core opens the session, the UI opens the player.** This is ARCHITECTURE §5.3 and ADR-0017 §3 as
the target, made concrete:

```
UI ──core.sock── playback.prepare {sourceId, item, fileIndex?} ──▶ Core
                                                                   │ TorrServer add / file pick
                                                                   │ stream URL /stream/<name>?link=<hash>&index=<n>&play
Core ──player-ctl.sock── session.open {session, url, auth?, title, ttlMs} ──▶ player   (URL + credentials only here)
Core ◀── reply ok ── player
UI ◀── {status:'ready', session, startMs, file} ── Core
UI ──player.sock── open {session, startMs, autoplay, audioRoute} ──▶ player
UI ◀── state / info / video / audioFile / time / error events ── player
```

- The UI never sees the stream URL, the infohash or the TorrServer credentials.
- A session token is 128 random bits (32 lowercase hex), valid `ttlMs` (60 s default, ≤ 600 s) and
  for **one** `open`. Unknown, expired, revoked or reused → reply `bad_session`.
- `open {url}` on `player.sock` is the PoC path only (ADR-0017 §3) and is **not** part of this
  client. Against a PoC player without sessions, `open {session}` answers `not_implemented`; the
  client turns that into `player_too_old` and the UI shows "player update required".

### Player side (done in 0.1.0)

The release `cinedrive-playerd` (ADR-0023, `native/player/src/main.c`) serves `player-ctl.sock`
(`--ctl-socket`, peer uid checked with `SO_PEERCRED`) with the commands in §3, keeps the session
table (expiry, one use) and accepts `open {session}` on `player.sock`; the desk E2E runs the UI
through the real release player in Docker. Nothing of this was run on a car.

## 2. `player.sock` (UI side)

Transport as PLAYER.md §7: Unix stream socket, JSON lines ≤ 64 KiB, one client (a second one is
closed), `hello {proto:1}` first (else reply `hello_required`), replies
`{ev:"reply", id, ok, err?, detail?, data?}`, every event carries `seq`.

| Command | Args | Notes |
|---|---|---|
| `open` | `session` (32 hex), `startMs?` 0..864e6, `autoplay?` (true), `audioTrack?` 0..63, `audioRoute?` `mediaplayer` | **no `url`** |
| `play`, `pause`, `stop`, `suspend`, `resume`, `status`, `quit` | – | state table PLAYER.md §6 |
| `seek` | exactly one of `ms` / `deltaMs` | |
| `video` | `on` bool | the UI's park gate; default off (fail closed) |
| `clock` | `elapsedMs`, `monoMs`, `fileId?` | car MediaPlayer master clock (ADR-0004). With `fileId` (sent by the media audio bridge when the adapter knows the file), `elapsedMs` is the time inside that audio file and a tick for a file the player deleted on a seek is ignored (PLAYER.md §5) |
| `offset` | `ms` −500..500 | A/V offset |

Events (validated by the client, malformed ones dropped with a `bad_event` 'error' only if the UI
listens): `state {state, from?, reason?, flags?}`, `flags {flags:{videoGated, reconnecting,
degraded}}`, `info {durationMs?, container?, video?, audio[], subs?}`, `video {w, h, path, matrix,
range?, fill?}`, `audioFile {fileId, path, startMs, final?}`, `audioAppend {fileId, untilMs,
closed?, final?}`, `time {posMs, durationMs?, bufferedMs?}`, `error {code, retriable?, detail?}`
(re-emitted as `playerError`, never as EventEmitter `error`). Unknown events are ignored.
`durationMs` is left out when the container has no duration (the `status` reply has `null`); the
client also drops a `-1` from a 0.1.0 player instead of dropping the whole event.

Error codes: PLAYER.md §7 (`bad_json bad_request unknown_cmd not_implemented bad_state
hello_required bad_url auth source_refused source_gone network unsupported_video_codec
unsupported_audio_codec decoder_init out_of_memory internal bad_media`) plus **`bad_session`**.
`source_refused` = HTTP 403 (TorrServer: file larger than its `MaxSize`); the UI names that limit.

### 2.1 Client API (`player_client.js`)

```js
const p = await connectPlayer({ path, version });   // hello
await p.open({ session, startMs });                  // after core playback.prepare
p.on('state', ev => …); p.on('time', ev => …); p.on('video', ev => …); p.on('playerError', ev => …);
await p.video(gateOpen);                             // call on every park-gate change
await p.pause(); await p.seek({ deltaMs: 10000 }); await p.stop();
p.snapshot();   // {state, posMs, durationMs, videoOn, flags, video, info, lastError}
p.on('close', …) // player restarted: reconnect, ask Core for a NEW session (tokens are single-use)
```

Every command is validated before sending (`bad_args`); rejections carry `err.code`. The client
never throws into the UI loop.

### 2.2 Park gate and driving mode (UI work, ADR-0020)

The client only transports the gate. The UI decides: `video(true)` only with a fresh valid speed
< 1 km/h (and P), or in mode `videoForPassengers` when `playback.vimArmed` is true; mode `pause`
sends `pause` on leaving the parked state; mode `audioOnly` sends `video(false)` and keeps playing.
The UI also removes op 19 within one frame of the gate closing. **Unverified on car.**

## 3. `player-ctl.sock` (Core side)

Same framing; `hello {proto:1, app:"cinedrive-core"}` first (else `error proto` + close).

| Command | Args | Reply |
|---|---|---|
| `session.open` | `session`, `url` (http/https, ≤ 2048, **no userinfo**), `auth? {user, password}` (HTTP Basic, in memory only), `title?` ≤ 512, `ttlMs?` 1000..600000 | `{expiresInMs}` |
| `session.revoke` | `session` | `{revoked}` |
| `status` | – | `{state, sessions}` |

Neither side logs `url`, `auth` or `title` (host only, ADR-0012 §8); `player_ctl_client.js` puts
only the field name into `bad_args` details. `newSessionToken()` makes the token
(`crypto.randomBytes(16)`).

## 4. FAKE player (`dev/fake_player.js`)

- Implements §2 and §3; states Idle → Resolving → Connecting → Buffering → Playing/Ready (each step
  `--step-ms`, default 60 ms), Paused, Seeking, Ended at `--duration-ms`, Suspended, `bad_state`
  where PLAYER.md §6 refuses.
- Writes the synthetic MGVF test pattern (`dev/mgvf` Pattern + Writer, the `fake_writer.js` logic)
  to `<shm-dir>/mgu-video-<name>` only while `video(true)`: frame counter = position x fps; one
  frame on a seek while paused. `video` event path `/dev/shm/mgu-video-<name>` (the emulator maps it
  to `.dev/shm`).
- No audio: `info.audio = []`, no `audioFile` events. `selectAudio`, `audioPlayer`, `stats` →
  `not_implemented` (as the PoC). It accepts and drops the session URL and credentials and never
  connects anywhere.

## 5. Unverified

- MediaPlayer audio route, clock re-anchoring, MGVF on the car's renderer, uid/peer checks on the
  car: all UNKNOWN until checked by a human on the car (tests/hardware/PLAYER_CHECKLIST.md).
