# ADR-0017: Player PoC scope and protocol deltas

- Status: Proposed; decisions 1, 3, 3a and 7 superseded by [ADR-0023](0023-player-release-0-1-0.md)
  (MSDK path, sessions on `player-ctl.sock`, no URL or userinfo on `player.sock`, release build)
- Date: 2026-12-05
- Related: [PLAYER.md](../PLAYER.md); [ADR-0003](0003-player-decode-path.md),
  [ADR-0004](0004-audio-path.md), [ADR-0006](0006-license.md); [ARCHITECTURE.md](../ARCHITECTURE.md)
  §4.4, §7, §11; [PLAYER_RESEARCH.md](../PLAYER_RESEARCH.md) §6-7

## Context

- The first native player (`cinedrive-playerd`) is a proof of concept built and tested only in
  Docker on a laptop. It must exercise the state machine, IPC, MGVF output, ADTS remux, HTTP Range
  input and memory bounds before the MSDK path, the Core session flow and the release toolchain exist.
- ARCHITECTURE §4.4 says `open` on `player.sock` carries a Core-issued `session` and **no `url`**;
  the URL and credentials come from Core over `player-ctl.sock` (§5.3). Core does not exist yet.
- The team brief asks for `suspend` and `status` commands and a `Suspended` state; PLAYER_RESEARCH §7
  lists neither command and has no command to leave `Suspended`.
- PLAYER_RESEARCH §7 has no error code for a file that is not a readable MP4/MKV.
- ARCHITECTURE §11 / CLAUDE.md name the folder `native/playerd`; the brief assigned `native/player/`.

## Decision

1. **PoC scope**: software H.264 only (libavcodec), `degraded:true` always, `caps:["sw","mp_audio"]`.
   MSDK (ADR-0003 primary) is the next step and plugs in behind the same vout interface.
2. **Input**: own HTTP/1.1 Range client feeding a custom `AVIOContext` (ADR-0003 as written, no
   FFmpeg network protocols). `https://` is refused (`bad_url`, detail `https_unsupported`) until a
   TLS library is chosen (ARCHITECTURE §7.5).
3. **URL on the single socket, PoC only**: `open {url}` is accepted on the one control socket.
   `open {session}` returns `not_implemented`. When Core exists, the player gains the second socket
   (`player-ctl.sock`, peer = Core uid) for `{session, url, auth}` and `open {url}` on `player.sock`
   is removed. Logs and error details never contain the URL (host only), as required anyway.
3a. **Credentials in URL userinfo, PoC only**: ARCHITECTURE §9.4 says "no userinfo in URL
   (credentials go in their own fields)". Until `player-ctl.sock` carries `{url, auth}` as separate
   fields, the PoC takes HTTP Basic credentials from `http://user:pass@host/...` userinfo
   (percent-decoded, base64 only in the request header). Mitigations: never logged, never echoed in
   errors, the session's URL copy is wiped right after parsing, the base64 value and path are wiped
   when the source closes, the control thread wipes its input buffer and parsed JSON after each
   line; core dumps are disabled. Removed together with `open {url}`.
4. **Protocol additions** (to be folded into PLAYER_RESEARCH §7 / ARCHITECTURE §4.4 by the lead):
   - commands `suspend`, `resume` (Suspended → Paused, never auto-play), `status` (reply `data` =
     status object, PLAYER.md §7), `quit`;
   - event `flags` (when `videoGated`/`reconnecting` change without a state change); `state` events
     carry `from`; `audioAppend` may carry `closed` / `final`; `info.audio[]` carries `selected`;
     the `video` event carries `range` (`"full"` / `"limited"`);
   - reply fields `detail` (which field or reason) and `data` (only for `status`);
   - error codes: `bad_media` (unreadable / unsupported container), `bad_request` (bad field, or an
     unknown `audioTrack`), `bad_json` (parser reason in `detail`), `hello_required` (command before
     `hello`), `not_implemented`, `unknown_cmd`, and the `proto` error event before the connection
     is closed on a version mismatch.
4a. **Not implemented from the spec** (PoC; listed so the protocol docs are not read as done):
   events `ended` (the `state:Ended` event is the only end signal), `buffer` and `stats`; the
   `clock.fileId` field is accepted but ignored (the re-anchor does not check which audio file is
   playing); `open.rect` and `open.fill` are ignored (`video.fill` is always false, the UI places
   the picture); commands `selectAudio`, `audioPlayer`, `stats` reply `not_implemented`.
5. **State table additions**: `seek` is accepted in Buffering, Reconnecting and Ended; play/pause in
   Resolving/Connecting/Seeking/Reconnecting record the intent without a transition. `video
   {on:true}` in the middle of a session does an internal **video resync** (seek of the video only,
   audio untouched, no state event; PLAYER.md §4).
6. **Folder**: the player lives in `native/player/` (this ADR supersedes the `native/playerd` name in
   ARCHITECTURE §11 and CLAUDE.md; the binary is still `cinedrive-playerd`).
7. **PoC build** uses Debian 12's shared FFmpeg 5.1 and glibc 2.36 and is not deployable; the release
   build (glibc ≤ 2.27, static LGPL subset) is planned in PLAYER.md §11 and needs its own review.

## Consequences

- The UI team can integrate against a working player in Docker/emulator now; the open-with-URL path
  must be removed when Core sessions land (tracked in PLAYER.md §10).
- The protocol documents need the additions above, or the PoC must drop them.
- No hardware claim follows from the PoC: CPU, MSDK, renderer acceptance and MediaPlayer behaviour
  stay UNKNOWN until tests/hardware/PLAYER_CHECKLIST.md is run by the owner.

## Alternatives considered

- FFmpeg's `http` protocol for the PoC with a TODO: faster to write, but contradicts ADR-0003 and
  would have to be thrown away; the own client is ~400 lines and is what ships.
- Waiting for Core before any player work: blocks MGVF/state/IPC testing for no gain.
