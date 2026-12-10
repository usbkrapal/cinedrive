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
UI ◀── state / info / video / time / error events ── player
UI ──player.sock── audioCut / clock / rebuffer (the film's sound on the car's MediaPlayer, §2.3) ──▶ player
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
| `open` | `session` (32 hex), `startMs?` 0..864e6, `autoplay?` (true), `audioTrack?` 0..63, `audioLangs?` (0.1.5), `audioRoute?` `mediaplayer` | **no `url`**; `audioTrack` is the n-th audio stream (0-based position in `info.audio`), not `info.audio[].index`. `audioLangs`: wanted languages in order (≤ 8), sent without `audioTrack` when `hello.caps` has `audio_langs`; the player picks the track at open (PLAYER.md §4.3) |
| `play`, `pause`, `stop`, `suspend`, `resume`, `status`, `quit` | – | state table PLAYER.md §6 |
| `seek` | exactly one of `ms` / `deltaMs` | |
| `video` | `on` bool | the UI's park gate; default off (fail closed) |
| `clock` | `elapsedMs`, `monoMs`, `fileId?` | `elapsedMs`: raw MediaPlayer time inside the `audioCut` file, `monoMs`: when it was true. Reply `{applied, why?, driftMs?}`; `why` in check order: `state time file repeat far budget` (PLAYER.md §5) |
| `audioCut` | `aheadMs?` 0..5000 (200), `minMs?` 0..60000 (3000) | 0.1.4, see §2.3 |
| `rebuffer` | – | 0.1.4: the sound is about to run out. `{applied: true}`: state `Buffering`, reason `audio_low`; `false`: the picture has enough, or end of input |
| `offset` | `ms` −500..500 | A/V offset |

Events (validated by the client, malformed ones dropped with a `bad_event` 'error' only if the UI
listens): `state {state, from?, reason?, flags?}`, `flags {flags:{videoGated, reconnecting,
degraded}}`, `info {durationMs?, container?, video?, audio[], subs?}`, `video {w, h, path, matrix,
range?, fill?}`, `time {posMs, durationMs?, bufferedMs?}`, `error {code, retriable?, detail?}`
(re-emitted as `playerError`, never as EventEmitter `error`). Unknown events are ignored. `audioFile` and
`audioAppend` came from players up to 0.1.3; they still pass the contract and nothing uses them.
`durationMs` is left out when the container has no duration (the `status` reply has `null`); the
client also drops a `-1` from a 0.1.0 player instead of dropping the whole event.

Error codes: PLAYER.md §7 (`bad_json bad_request unknown_cmd not_implemented bad_state
hello_required bad_url auth source_refused source_gone network unsupported_video_codec
unsupported_audio_codec decoder_init out_of_memory internal bad_media`) plus **`bad_session`**, and for `audioCut`
`short_audio` and `no_audio` (detail `none` | `ahead` | `end`).
`source_refused` = HTTP 403 (TorrServer: file larger than its `MaxSize`); the UI names that limit.

**Event order and `Resolving` (0.1.3).** The real player writes the `open` reply straight to the
socket, while events wait in a ring and go out on the next loop, so events of an old session can arrive
after the reply of the new `open`. The only sure mark of the new session is its first `state`
`Resolving` (only an open leads there). The UI therefore ignores `error` / `Error` / `Ended` until the
reply, and clears an error, an ended phase or a wait left by the old session when `Resolving` comes.
An old error landing between the reply and `Resolving` can show briefly. `flags.reconnecting` clears at
the first body byte (or 416), not at response headers.

**Capabilities and hardware (0.1.3).** `hello`, `status` and `info` show the current state: after
hardware is disabled h264 is `sw`, HEVC `none` (`sw` with `--sw-hevc`), and `hw.ok` is false. New
`hw.reason` values: `probe_timeout`, `hw_timeout`; `hw.openTimeouts` can be 0 while hardware is off,
so use `hw.ok` / `codecs`. HEVC then fails with `unsupported_video_codec`; only the session that hit
the timeout gets `decoder_init` / `hw_timeout`. `cinedrive-playerd` exits with code 3 when two
abandoned sessions are still stuck (the supervisor restarts it; both clients are disconnected and open
session tokens are lost, so the UI must ask Core for a new session). Core's `warmup()` (every
`sources.find`) sends ctl `status` (1.5 s) on an open connection to refresh the capabilities. Details:
PLAYER.md.

**Non-AAC sound (0.1.6).** With `audio_transcode` in `hello.caps` the player turns AC-3, E-AC-3, DTS, TrueHD, MP3,
MP2, Opus, Vorbis, FLAC and PCM tracks into AAC itself (PLAYER.md §4.3a); `audioCut` files are AAC-LC stereo 48 kHz
ADTS as before. Each `info.audio[]` entry carries `playable` (copied or turned into AAC) and `transcode` (turned
into AAC); the UI decides "playable" from `playable` when it is present, else AAC only (`audio_tracks.js`), and
`player_schemas.js` keeps both fields. Core reads `audio_transcode` from the ctl hello for Source Selection (ADR-0033).
`unsupported_audio_codec` remains for any other codec.

**After a Core restart** an https relay token is gone. The UI opens the same release again by itself
(`player_outage.js`, ADR-0029 «Core restart during a film»), and so does «Повторить». Only when that release is
gone (`expired`) `screen_player.js` closes the player (saving the position) and opens Sources for the same item,
without autoplay and with an explicit `startMs`.

**Relay token life (ADR-0029).** For an https TorrServer the `url` of `session.open` is a loopback
URL. The token of the previous session ends 90 s after the next session opens (or at the next prepare);
a failed `session.open` revokes only its own token. Timeouts: `session.open` 5 s with one reconnect;
the UI opening watchdog 16 s (above Core's 14 s hand-off).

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

### 2.3 Sound (`packages/platform/media_audio_bridge.js`, ADR-0004 revision 2)

`audioCut` replies `{fileId, path, startMs, untilMs, dueMonoMs, posMs, bytes, tagBytes?, final}` (`tagBytes`, 0.1.6: the ID3 tag
in front of the `bytes` of sound when the session has an `audioTag`): a closed ADTS file that
never changes, from the film position + `aheadMs` to the newest sound read. `startMs` / `untilMs` are film
times, `dueMonoMs` is when the film clock reaches `startMs`, `final` = it holds the film's last sound (`minMs`
does not apply there). The client checks the shape (`bad_reply`). Errors: `bad_state` (not Playing, or detail
`stale`), `short_audio`, `no_audio`, `internal` (detail `audio_write` | `audio_file`; the film goes on).

`bindAudioToPlayer(audio, player, {onError, onRouteLost, onSound, log, previous})` returns `{unbind, snapshot,
idle, summaryLines, sessionLines}`. Sound is wanted only in state `Playing`; every other state silences the car
at once. `onSound({state})`: `off starting playing recovering failed none`. `unbind()` always releases the
car's audio route. `summaryLines()`: up to 12 `snd a-N …` file lines and one `sound: …` line per session, the
previous session first; no paths.

Start time of a file: the adapter narrows it down from several readings (`clock {monoMs, errMs, sync}`). The bridge
learns `aheadMs` from it and sends only ticks whose difference is larger than the reading error. A third
correction in one file, or `budget` answers, mean that the car's clock runs wrong: no more ticks for that file and the
sound is cut again at the picture; after two such files no ticks in this session.

Short sound: `rebuffer`; when not applied the film goes on and the bridge asks for a cut again (at once, every
0.5 s for 2 s, then every 2 s). Old player
(`unknown_cmd`): the film plays with the «Без звука» notice.

## 3. `player-ctl.sock` (Core side)

Same framing; `hello {proto:1, app:"cinedrive-core"}` first (else `error proto` + close).

| Command | Args | Reply |
|---|---|---|
| `session.open` | `session`, `url` (the client checks http/https, the player accepts only http: Core passes its relay URL for an https TorrServer, ADR-0029; ≤ 2048, **no userinfo**), `auth? {user, password}` (HTTP Basic, in memory only), `title?` ≤ 512 UTF-8 bytes, `ttlMs?` 1000..600000, `audioTag?` (0.1.6, cap `audio_tag`: base64 of one ID3v2.3 tag ≤ 40960 bytes, PLAYER.md §4.3 "Car media display"; refused with `bad_request audioTag` unless it is v2.3.0 without flags, whole frames and no TPE1) | `{expiresInMs}` |
| `session.revoke` | `session` | `{revoked}` |
| `status` | – | `{state, sessions}` |

Neither side logs `url`, `auth` or `title` (host only, ADR-0012 §8); `player_ctl_client.js` puts
only the field name into `bad_args` details. `newSessionToken()` makes the token
(`crypto.randomBytes(16)`).

## 4. FAKE player (`dev/fake_player.js`)

- Implements §2 and §3 (it sends events after the `open` reply, unlike the real player's order in §2; to be aligned); states Idle → Resolving → Connecting → Buffering → Playing/Ready (each step
  `--step-ms`, default 60 ms), Paused, Seeking, Ended at `--duration-ms`, Suspended, `bad_state`
  where PLAYER.md §6 refuses.
- Writes the synthetic MGVF test pattern (`dev/mgvf` Pattern + Writer, the `fake_writer.js` logic)
  to `<shm-dir>/mgu-video-<name>` only while `video(true)`: frame counter = position x fps; one
  frame on a seek while paused. `video` event path `/dev/shm/mgu-video-<name>` (the emulator maps it
  to `.dev/shm`).
- No audio: `info.audio = []`, `audioCut` → `no_audio` / `none`, `rebuffer` → `applied: false`. `selectAudio`, `audioPlayer`, `stats` →
  `not_implemented` (as the PoC). It accepts and drops the session URL and credentials and never
  connects anywhere.

## 5. Unverified

- The 0.1.4 sound path (§2.3), clock corrections, uid/peer checks on the
  car: all UNKNOWN until checked by a human on the car (tests/hardware/PLAYER_CHECKLIST.md).
