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
UI ──player.sock── audioOut / carCard (0.1.7 PCM, §2.0, §2.3); audioCut / clock / rebuffer (kept, unused, §2.4) ──▶ player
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
| `open` | `session` (32 hex), `startMs?` 0..864e6, `autoplay?` (true), `audioTrack?` 0..63, `audioLangs?` (0.1.5), `audioRoute?` `mediaplayer` (default) \| `pcm` (0.1.7, §2.0) | **no `url`**; `audioTrack` is the n-th audio stream (0-based position in `info.audio`), not `info.audio[].index`. `audioLangs`: wanted languages in order (≤ 8), sent without `audioTrack` when `hello.caps` has `audio_langs`; the player picks the track at open (PLAYER.md §4.3) |
| `play`, `pause`, `stop`, `suspend`, `resume`, `status`, `quit` | – | state table PLAYER.md §6 |
| `seek` | exactly one of `ms` / `deltaMs` | |
| `video` | `on` bool | the UI's park gate; default off (fail closed) |
| `clock` | `elapsedMs`, `monoMs`, `fileId?` | `elapsedMs`: raw MediaPlayer time inside the `audioCut` file, `monoMs`: when it was true. Reply `{applied, why?, driftMs?}`; `why` in check order: `state time file repeat far budget` (PLAYER.md §5) |
| `audioCut` | `aheadMs?` 0..5000 (200), `minMs?` 0..60000 (3000); `quietFromMs?`, `quietToMs?`, `holeMs?` (all or none, cap `audio_quiet`) | 0.1.4, see §2.4 (kept, unused by the 0.1.7 UI) |
| `rebuffer` | – | 0.1.4: the sound is about to run out. `{applied: true}`: state `Buffering`, reason `audio_low`; `false`: the picture has enough, or end of input |
| `offset` | `ms` −500..500 | A/V offset |
| `audioOut` | `on` bool, `route` `media_sink` \| `carlife` (required with `on:true`) | 0.1.7, cap `pcm_out`: the PCM gate, §2.0 |
| `carCard` | `fromMs` 0..864e6 | 0.1.7, cap `car_card`: the silent card file for the cluster, §2.0 |

### 2.0 PCM film sound: the frozen contract (0.1.7)

Owner's decision for 0.1.7: the film's sound goes **only** through one continuous S16 / 48 kHz PCM stream that
`cinedrive-playerd` writes into SmartX (libasound, loaded with `dlopen`). There is no MediaPlayer cut route for
film sound, no automatic fallback and no setting; when PCM cannot work the film plays silent and the screen names
the reason. The `audioCut` / `clock` / `rebuffer` path of §2.4 stays in the player and its tests (protocol default
`audioRoute:"mediaplayer"` when the field is missing), but the 0.1.7 UI always opens with `audioRoute:"pcm"` and never
calls `audioCut`. This table is the single list of names; nobody changes it after Part 1.

**Names.** Route enum `media_sink | carlife`. Caps `pcm_out`, `car_card`. Commands `audioOut`, `carCard`. Event
`audioOut`. Launcher option `--smartx-gid N`. Test seam `--pcm-test --pcm-lib <fake libasound>` (also
`--pcm-test-device NAME`; both refused with exit 2 without `--pcm-test`). Retired, never used: `sink`, `pcmOut`,
`pcmOff`, event `pcm`, `audioCard`, `--pcm-gid`, `--pcm-fake`, `--pcm-idle-ms`.

**`hello`.** `caps` gains `pcm_out` when libasound was loaded at start (`dlopen` + `dlsym` only, nothing is opened)
and `car_card` when the player can make the silent ADTS frame. New member
`"pcm":{"ok":bool,"reason":str|null,"routes":["media_sink","carlife"],"smartxGid":N|null}` (`reason`
`alsa_load` | `alsa_symbols` | `env` | `open_timeout` | `alsa_stuck`, the last two once PCM was switched off for the
process). `proto` stays 1; version `0.1.7`.

**`open {…, audioRoute:"pcm"}`.** Accepted even when libasound is missing (`audioOut` then reports `failed
alsa_load`). Every playable track (AAC included) is decoded to PCM; no audio files, no AAC store. In a pcm session
`audioCut` and `rebuffer` reply `bad_state` detail `route`, and `clock` replies `{applied:false, why:"route"}`.

**`audioOut {on:true, route}` / `audioOut {on:false}`.** `route` is required with `on:true`; anything outside the enum
is `bad_request route` (the UI never sends an ALSA device string). The reply comes at once, `{state}`; the outcome
comes as `audioOut` events. Not a pcm session: `bad_state route`. `on:true` while the film is Ended, Error or
Suspended (no device is opened there): `bad_state state`. No audio track: reply and event `state:"none"`.
`on:false` is idempotent: it drops and closes the device and replies `{state:"off", writtenMs, xruns}`. Every
`ready` / `failed` names the route that was actually tried; an open whose gate went off, or to the other route, while
it ran reports nothing (gate off: event `off`). A stop with an open device ends with event `off`.

**Event `audioOut`:** `{ev:"audioOut", state, route, device, reason?, err?, bufferMs?, periodMs?,
lock?:{state,uid,gid,mode,detail?}}`. `lock.mode` is the lock file's permission bits as an octal string
(`"0660"`), here and in `status`; `uid`/`gid`/`mode` are `null` when there is no lock file.

| state | Meaning |
|---|---|
| `opening` | The open is in progress. |
| `ready` | Open and params OK, device prepared, nothing written yet; the film is not Playing. |
| `playing` | The first prefill was consumed (the heard position moved): proof that the device takes data. |
| `paused` | Dropped and prepared; the device stays open. |
| `failed` | See the reasons below. |
| `lost` | reason `stalled`: the heard position stood still for `--pcm-stall-ms` while Playing; the device is closed. |
| `ended` | The sound reached its end (the device stays open). |
| `off` | The device is closed. |
| `none` | The session has no audio track. |

Failure reasons and what the UI does with them (one table: `player_schemas.js`, the bridge and the strings key on it):

| reason (+err) | Bridge action | UI string key |
|---|---|---|
| `alsa_load`, `alsa_symbols`, `env` | Failed for all routes; stop trying. | `soundNoLib` |
| `smartx_lock` (`lock.detail` `gid` / `foreign` / `symlink` / `missing_gid`) | Next route. | `soundNoAccess` |
| `device_open` err −16 | Next route. | `soundBusy` |
| `device_open` other err | Next route. | `soundNoDevice` |
| `params` | Next route. | `soundNoDevice` |
| `open_timeout`, `alsa_stuck` | PCM is off for the whole process; failed for all routes. | `soundStuck` («Нет звука: вывод завис, перезапустите фильм») |
| `alsa_write` | The player retries by itself (after 5 s); the bridge shows `recovering`. | `soundRestoring` |
| `lost` `stalled` | `onRouteLost('sound_stalled')`: pause plus toast («Звук прерван — запустите видео снова»). | – |

`lock.state`: `missing` (no lock file), `ok`, `made` (our new lock, given mode 0660), `foreign` (an existing lock
of another owner: recorded, never touched).

**`carCard {fromMs}`** (cap `car_card`). Reply `{path, lenMs, bytes, tagBytes, capped}`: `<session dir>/card-<n>.aac`,
mode 0644, ID3 tag (the session's `audioTag`, if any) then `ceil(lenMs·48/1024)` copies of one silent AAC-LC frame;
`lenMs = clamp(duration − fromMs, 60 s, 60 min)`, 60 min when the duration is unknown; `capped` = the 60 min cap
applied. A new card replaces the old one. At stop, orphan stop, teardown and SIGTERM the card is truncated to 0
bytes and then removed (a MediaPlayer that still has it open reaches its end). Errors `bad_state` and `internal`
detail `audio_file` | `audio_write`.

**`status`** adds `"route":"pcm"|"mediaplayer"` and `"pcm":{on, route, device, state, reason, err,
clock:"pcm"|"mono", opens, writtenFrames, silenceFrames, lateFrames, delayMs, bufferMs, periodMs, ringMs, xruns,
recoverFails, starves, starveMs, stalls, snaps, driftMs, lock:{state,gid,mode}}`, or `null` outside a pcm session.

**UI disconnect** (`close_conn` of the UI socket): as before `video 0` and `pause`, plus `audioOut off`. The orphan
stop after 30 s is unchanged and also truncates and removes the card.

Player behaviour behind it (PLAYER.md §4.3b, §5): the audio-master clock follows the heard position of the device
while the device plays; otherwise the free monotonic clock of 0.1.6 runs, so the picture never waits for the sound.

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

### 2.3 Sound (0.1.7): PCM (`packages/platform/pcm_bridge.js`, ADR-0004 revision 5)

The 0.1.7 UI always opens with `audioRoute:"pcm"` when `hello.caps` has `pcm_out` and never sends `audioCut`. A player
without `pcm_out`: the film plays silent with «Нет звука: обновите сервис CINEDRIVE до 0.1.7» (no `pcm` hello member:
`old_player`) or «… нет звуковой библиотеки» (`pcm.ok:false`). `bindPcmToPlayer(route, player, {onError, onRouteLost,
onSound, wishes, log, previous, preferred, proc, offsets})` returns `{hold, unbind, snapshot, idle, summaryLines,
sessionLines}` (the shape of the 0.1.6 bridge, so `app.soundStats` and the report keep working); it keeps a generation
counter at every async step and never throws.

- **Acquire early:** in Ready, Buffering, Playing or Paused while the film is meant to play (`wishes()`), so the
  player's start hold (1.5 s) lets the first frame and the first sample start together.
- **Device order:** the last good device of this UI process, `media_sink`, `carlife` (no duplicates). Per device:
  `route.connect(dev)` (AudioManager; `car_holds_sound` stops the order, other route errors go to the next device),
  `audioOut {on:true, route}`, then up to 6 s for an `audioOut` event: `ready | playing | paused` = success (the
  compiled-in route offset `PCM_OFFSET_MS` is sent with `offset`, 0 for both in 0.1.7); a §2.0 "next route" reason →
  `audioOut off`, release, next device; a process-wide reason (`alsa_load|alsa_symbols|env|open_timeout|alsa_stuck`)
  ends the order; `none` → no sound track; no event → off, release, next device.
- **All failed:** `onSound failed {code}`, the most telling first: `smartx_lock` > `alsa_*|env` >
  `open_timeout|alsa_stuck` > `device_open` (−16 last) > route errors > others. The notice keys are in §2.0; an
  unknown code shows «Нет звука: ошибка <code>» and «Сообщить разработчику» (docs/UI.md). No new try until a user
  action (seek, pause and play, a new film or track). The film always goes on.
- **States:** Paused, Buffering, Seeking: nothing (the player drops and keeps the device; route and card stay).
  600 s without Playing: off, card stop, release. Idle, Ended, Error, the player closing: off and release.
- **The car's route** (`pcm_route_mgu.js`, watch every 250 ms while the sound is on, else 1 s): `suspended` or `gone`
  → `audioOut off` at once, outside the acquire queue; a suspend that clears within 750 ms while Playing → on again; a
  call (`car_holds_sound`), or a lost route while the sound was written → `onRouteLost(reason)`: the film pauses with
  the «Пауза» toast. AudioManager restart → acquire again. Player `lost stalled` → `onRouteLost('sound_stalled')`;
  `failed alsa_write` → `recovering`; three of them in 30 s → off, release, one fresh acquire.
- **hold(true)** («Пауза» while driving): `audioOut off` at once; no confirmation within 500 ms, or
  `status.pcm.writtenFrames` still growing → the route is released on the car side and the card stops.
  `hold(false)`: acquire again when Playing.
- **The card** (`media_sink` only, cap `car_card`): after `playing` plus 3 s of advancing film, `carCard {fromMs: pos}`
  and `route.card.play(path)` on MediaPlayer, in the background (a failure is only recorded). A busy device or a write
  failure within 5 s of the card's start → the card stops for this UI process (`card=off(conflict)`) and the sound is
  switched on once more. At the card's end while the film is wanted: a new card (at most once per 60 s).
- **CarLife spoof** (`carlife` only): source 287 is marked `A_AVAILABLE` while we use it, restored when no 287
  connection is left and, back to back without waiting, at `shutdown()` (the app's SIGTERM and MainApp shutdown).
- **unbind():** `audioOut off`, card stop, release. Always.
- **Report** (no paths): `pcm: dev=media_sink state=playing tries=media_sink:ok route=12ms open=85ms first=190ms
  written=3412s xruns=2 starves=0 snaps=1 delay=162ms drift=3ms ring=640ms lock=ok gid=2023 offset=0 card=shown lost=0`,
  one `pcm try: <dev> <reason>/<err|detail>` per failed device, `carlife spoof=on|off`.

**Unverified on car:** all of it (CAR_TEST_PLAN "0.1.7 звук PCM").

### 2.4 MediaPlayer cuts (kept, unused) (`packages/platform/media_audio_bridge.js`, ADR-0004 revisions 2-4)

The 0.1.4-0.1.6 sound route. Its player side (`audioCut`, `rebuffer`, `clock`, the quiet switch), the adapter's
`createMediaAudio` and the bridge stay in the tree with their tests; the 0.1.7 UI never calls them. In a pcm session
the player refuses `audioCut` and `rebuffer` (`bad_state route`) and `clock` (`{applied:false, why:"route"}`).

`audioCut` replies `{fileId, path, startMs, untilMs, dueMonoMs, posMs, bytes, tagBytes?, final}` (`tagBytes`, 0.1.6: the ID3 tag
in front of the `bytes` of sound when the session has an `audioTag`): a closed ADTS file that
never changes, from the film position + `aheadMs` to the newest sound read. `startMs` / `untilMs` are film
times, `dueMonoMs` is when the film clock reaches `startMs`, `final` = it holds the film's last sound (`minMs`
does not apply there). The client checks the shape (`bad_reply`). Errors: `bad_state` (not Playing, or detail
`stale`), `short_audio`, `no_audio`, `internal` (detail `audio_write` | `audio_file`; the film goes on).
`capped: true`: the cut ended at the player's size cap (24 MiB of sound, so two files fit the media tmpfs); the next
cut goes on from there.

**Quiet switch** (cap `audio_quiet` in `hello.caps`; ADR-0004 revision 4; not verified on a car). The MediaPlayer is
silent for its switch time (about 0.5 s, the learned `ahead.rot`) every time it changes files; that cannot be removed,
so it is put where the film is quiet. `audioCut` args `quietFromMs`, `quietToMs` (film times: where the switch may
begin) and `holeMs` (the switch time, clamped 50..3000) ask the player for the quietest window of `holeMs` + 100 ms
there (PLAYER.md §4.3). Reply as above plus `switchMs` (film time to call `playFile`; `startMs − holeMs`),
`switchDueMonoMs` (`dueMonoMs − holeMs`) and `quietDb` (the window against the decoded range's average); or, when no
window was found or the decode failed, the plain cut at position + `aheadMs` with `quietWhy` (`range` | `decode` |
`late` | `stale`), never an error for that; `short_audio` when even the earliest switch leaves less than `minMs`. The client refuses a reply whose `switchMs`/`switchDueMonoMs` come one
without the other or after `startMs`/`dueMonoMs` (`bad_reply`).

The bridge, once per file, when ≤ 15 s are left (`QUIET_BEFORE_MS`) and more than 2.5 s: asks with `quietFromMs` = now
+ 1.5 s, `quietToMs` = the file's end − 3 s, `holeMs` = `aheadMs` = `ahead.rot`, `minMs` 30000 (`QUIET_MIN_MS`: on a
short lead the player answers `short_audio` and ROTATE comes later with a longer file); then calls `playFile`
on a timer at `switchDueMonoMs`. When it fires, the same checks as ROTATE hold (session generation, state `playing`,
the same current file); a seek, pause, buffering, a lost route or `unbind()` before that cancels it, and that file is
never played. The new file is measured and learned like a ROTATE file (`gap` from the call, `sync` from its
`dueMonoMs`). Fallbacks: a reply without `switchMs` is played at once; a refused ask (or a range shorter than zero, or
a player without the cap) leaves ROTATE at 2.5 s / 1.2 s as before. Never two switches for one file. Report:
`snd a-N rot … quiet=<dB> move=<ms>` (`move`: how far the switch moved from the ROTATE point, negative = earlier) and
`sound: … quiet=<switches>/<fallbacks>`.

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
- No audio by default: `info.audio = []`, `audioCut` → `no_audio` / `none`, `rebuffer` → `applied: false`
  (`--audio` / `$CINEDRIVE_FAKE_AUDIO` gives tracks). `selectAudio`, `audioPlayer`, `stats` → `not_implemented` (as the PoC).
- PCM (0.1.7): caps `pcm_out`, `car_card` and the `pcm` hello member (`--no-pcm`: none); `open {audioRoute:"pcm"}`;
  `audioOut` with the §2.0 events and simulated `status.pcm` counters (nothing is written anywhere); failures per
  route with the §2.0 reasons: `--pcm-fail media_sink=device_open:-2,carlife=device_open:-16`, `$CINEDRIVE_FAKE_PCM_FAIL`,
  or the file `$CINEDRIVE_FAKE_PCM_FAIL_FILE` read again at every `audioOut on`; `carCard` writes a real silent card
  (`dev/lib/silent_adts.js`, our own 14-byte AAC-LC frame) to `<media-dir>/fake/card-<n>.aac`.
- The REAL player's PCM is tested against the FAKE libasound `native/player/test/fake_asound.c` (`--pcm-test
  --pcm-lib`; integration.py and the desk e2e `tests/e2e/run_docker.sh`). It accepts and drops the session URL and credentials and never
  connects anywhere.

## 5. Unverified

- The 0.1.7 PCM route (§2.0, §2.3: whether either device is audible, the locks, the card, the latency), the kept
  0.1.4 sound path (§2.4), clock corrections, uid/peer checks on the car: all UNKNOWN until checked by a human on
  the car (tests/hardware/PLAYER_CHECKLIST.md, CAR_TEST_PLAN).
