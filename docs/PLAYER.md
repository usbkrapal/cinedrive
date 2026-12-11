# cinedrive-playerd: native player (release 0.1.0, experimental)

Status: **experimental release 0.1.0**, updated 2026-12-06 (PoC written 2026-12-05). Everything below
ran on a laptop in Docker (linux/amd64 under Rosetta on an arm64 Mac). **Nothing here ran on a
car.** Car facts are taken from [PLAYER_RESEARCH.md](PLAYER_RESEARCH.md) and
[MGU_COMPATIBILITY.md](MGU_COMPATIBILITY.md) with their VERIFIED / INFERRED / UNKNOWN labels; open car
questions are in [tests/hardware/PLAYER_CHECKLIST.md](../tests/hardware/PLAYER_CHECKLIST.md). Every
car-specific path (MSDK, glibc 2.27 loader, MediaPlayer clock) is **unverified on car** and falls
back safely (software decode, refusal with an error code, video off).

Normative inputs: [ADR-0003](adr/0003-player-decode-path.md) (decode path),
[ADR-0004](adr/0004-audio-path.md) (audio), [ADR-0006](adr/0006-license.md) (licences),
[ADR-0020](adr/0020-driving-playback-setting.md) (driving modes), [ADR-0021](adr/0021-core-api-contract-v1.md)
and [PLAYER_CLIENT.md](PLAYER_CLIENT.md) (sockets), [ARCHITECTURE.md](ARCHITECTURE.md) §4, §5.3 and §7,
[PLAYER_RESEARCH.md](PLAYER_RESEARCH.md) §5-7. Deviations: [ADR-0017](adr/0017-player-poc-scope.md)
(PoC; §1, §3, §3a, §7 superseded) and [ADR-0023](adr/0023-player-release-0-1-0.md) (release 0.1.0).

## 1. What the player does

- Sessions: Core opens a session on **`player-ctl.sock`** (`session.open {session, url, auth?}`); the
  UI opens it on **`player.sock`** with `open {session}` only. Tokens are single use, expire
  (60 s default, ≤ 600 s), ≤ 64 live (§7). The UI never sees the URL or the credentials.
- Input: an **`http://` URL** read with our own small HTTP/1.1 Range client (no FFmpeg network
  protocols, ADR-0003), HTTP Basic credentials from the session's `auth` fields only (URL userinfo
  is refused). `https://` is refused with `bad_url` / `https_unsupported` (no TLS library chosen,
  ARCHITECTURE §7.5). Absolute local paths only with `--allow-local-files` (tests, emulator).
- Demux: libavformat over a custom `AVIOContext`; containers limited to Matroska/WebM, MP4/MOV and
  MPEG-TS by `format_whitelist` (the same set the release build compiles in).
- Video: decoder chosen per stream (§4.4): **MSDK hardware** (dlopen of the unit's
  `libmfxhw64.so`, unverified on car) when the start-up probe found it, else libavcodec
  **software** H.264 (2 frame threads). HEVC only with a hardware path (or `--sw-hevc` for the
  owner's measurement). Output I420 into an **MGVF** frame file, 3 slots, colour matrix and range
  taken from the stream, picture capped at 1280x720.
- Pacing: frames are shown against a CLOCK_MONOTONIC media clock: shown when `pts ≤ pos + 8 ms`,
  dropped when more than 2 frame durations late (RideTube rule, PLAYER_RESEARCH D7). This clock is the
  timeline; the car's MediaPlayer time (`clock`, §5) may only correct it within strict limits (0.1.4).
- Audio: the selected AAC track is **remuxed** (never re-encoded) into packets kept in RAM; the UI asks
  for finished ADTS files with `audioCut` (§4.3, 0.1.4). AC-3, E-AC-3, DTS, TrueHD, MP3, MP2, Opus, Vorbis,
  FLAC and PCM tracks (0.1.6) are decoded, mixed to stereo and encoded as AAC-LC by an audio thread into the
  same RAM store (§4.3a); any other audio codec is refused with `unsupported_audio_codec`.
- Film sound in 0.1.7 (`open {audioRoute:"pcm"}`, §4.3b): every playable track (AAC included) is decoded to
  S16 / 48 kHz stereo into a RAM ring and written by a writer thread as **one continuous PCM stream** into the
  car's SmartX sound system (libasound loaded with `dlopen`; route `media_sink` or `carlife`, chosen by the UI
  with `audioOut`). While the device plays, the clock follows the heard position (§5). The 0.1.7 UI uses only
  this route; the `audioCut` route above stays in the player and its tests (default without `audioRoute`).
  No fallback: when PCM cannot work the film plays silent on the free clock and the `audioOut` event names why.
- Driving modes (ADR-0020) are decided by the UI; the player offers what they need: `video {on}`
  (park gate / armed drive lock), `pause`, `suspend` / `resume`, and closes the decoder after 60 s
  of video off (§4).
- Control: JSON lines on two Unix sockets (§7) with an explicit state machine (§6).
- Memory: bounded video packet queue (time, bytes, count; smaller when the machine is short of
  memory), bounded AAC store, at most two audio files, bounded MSDK surface pool (§8).
- Network loss: reconnect with backoff and a Range request from the byte where the link dropped
  (`flags.reconnecting`, state `Reconnecting` when the queue runs dry, `network` error after 120 s);
  seeks are new Range requests (§4.1).
- Caps for the Source Selection Engine: `hello` and `status` report `codecs {h264, hevc}` as
  `hw` / `sw` / `none` (§7).

Not done (§10): the RAM ring cache, `selectAudio`, `stats`, TLS, MKV `seek_slow` capping, any car
measurement (the PCM route of 0.1.7 ran only against a FAKE libasound and alsa-lib's file plugin).

## 2. Files

| Path | What |
|---|---|
| `native/player/CMakeLists.txt` | dev build: `cdcore` (pure parts) + `cinedrive-playerd` + unit tests + test-only fakes |
| `native/player/src/state.[ch]` | state enum, event enum, transition table (pure) |
| `native/player/src/json.[ch]` | bounded strict JSON reader (UTF-8, depth 8, 32 members, 64 KiB, raw text of nested values) + writer |
| `native/player/src/http.[ch]` | HTTP/1.1 Range client (URL parse without userinfo, Basic auth from fields, timeouts, abort) |
| `native/player/src/dns.[ch]` | host names through the mgu-uplink lease's DNS servers (lease parse, UDP A query/answer, timeout, abort, small cache) |
| `native/player/src/source.[ch]` | file / HTTP byte source with reconnect + backoff, used by the AVIO callbacks |
| `native/player/src/mgvf.[ch]` | MGVF writer (header, slot/seq order, no symlinks, monotonic seq) |
| `native/player/src/adts.[ch]` | AudioSpecificConfig parser, ADTS header builder |
| `native/player/src/atrans.[ch]` | non-AAC sound → AAC-LC stereo 48 kHz ADTS packets with film times: decoder, libswresample, FFmpeg's AAC encoder, gaps and jumps (§4.3a) |
| `native/player/src/tracks.[ch]` | audio tracks: title cleaning, language codes, `audioLangs` choice (pure) |
| `native/player/src/quiet.[ch]` | quiet switch: the quietest window of energy blocks, dB against the average (pure, §4.3) |
| `native/player/src/vdec.[ch]` | decoder front: probe → caps, MSDK first, libavcodec fallback, one send/receive API |
| `native/player/src/msdk.[ch]` | own MSDK 1.x decode loop over dlopened `libmfxhw64.so` / `libva.so.1` / `libva-drm.so.1` (unverified on car) |
| `native/player/third_party/mfx/` | Intel Media SDK API headers (MIT, class A, verbatim; provenance in its README) |
| `native/player/src/pcm.[ch]` | 0.1.7: libasound by `dlopen`, the two fixed routes, the SmartX lock rule (derived from mgu-lampa `check_lock`, MIT), 2→8 channel expansion, the process switch (§4.3b) |
| `native/player/src/aring.[ch]` | 0.1.7: the decoded-sound ring (S16 stereo blocks with film times; holes, late, align, floor, release; pure) |
| `native/player/src/card.[ch]` | 0.1.7: the silent car card file (ID3 tag + silent AAC-LC frames; truncate then unlink) |
| `native/player/src/player.[ch]` | session: demux thread, vout thread, audio thread, PCM writer thread (`cd-pcm`), clock, queue, audio files, events |
| `native/player/src/main.c` | options, the two control sockets, session table, command validation, event ring, fail-safes |
| `native/player/docker/Dockerfile` | dev build/test image (Debian 12, shared FFmpeg 5.1; ffmpeg CLI only for test clips) |
| `native/player/test/test_*.c`, `check.h` | C unit tests (ctest; also run by the release build with gcc 7.5) |
| `native/player/test/integration.py` | integration tests against a real binary (Python stdlib); `--bin` takes the dev or the release binary |
| `native/player/test/gen_media.sh` | synthetic fixture clips (testsrc2 + sine) generated in Docker |
| `native/player/test/run_docker.sh`, `in_container.sh` | one command: dev build + unit + integration in Docker |
| `native/player/test/fake_slow_dns.c` | TEST ONLY LD_PRELOAD shim: `getaddrinfo` hangs for `*.fixture-slow-dns.invalid`; `pread` hangs while `FAKE_PREAD_HANG_ARM` exists |
| `native/player/test/fake_asound.c` | TEST ONLY FAKE `libasound.so.2` (real-time device on CLOCK_MONOTONIC; open/params/write/close faults and hangs, stalls, xruns, PPM, lock files; `FAKE_ASOUND_KNOBS`: open faults from a file read at every open, for a long-running player; records the consumed sound) for `--pcm-test --pcm-lib` |
| `native/player/test/fake_msdk.c` | TEST ONLY FAKE libmfxhw64 + libva + HEVC plugin (decodes with libavcodec, hands out NV12 surfaces; can hang an open, a close or a decode call: `FAKE_MSDK_HANG`) |
| `native/player/release/ffmpeg.lock` | pinned FFmpeg version, URL, SHA-256, release-key fingerprint, base image digest |
| `native/player/release/ffmpeg_configure.sh` | the one FFmpeg configure line of the release |
| `native/player/release/Dockerfile` | release toolchain image: Ubuntu 18.04 (glibc 2.27, gcc 7.5) + static FFmpeg subset |
| `native/player/release/build.sh` | reproducible release build → `dist/` (§11) |
| `native/player/release/build_docker.sh` | `build.sh` into a given dir + `cinedrive-playerd` (release.yml entry point) |
| `native/player/release/in_container.sh` | compile, unit tests, audit, strip, package (inside the release image) |
| `native/player/release/audit_elf.sh` | ELF audit (GLIBC ≤ 2.27, NEEDED, hardening, exact FFmpeg component allow-list of every kind incl. hwaccels and filters: one encoder `aac`, no protocols; LGPL config) |
| `native/player/release/test_audit.sh` | negative test of the audit: one extra component of each kind must fail it (run by the release build) |
| `native/player/release/test_release.sh` | whole integration suite against the release binary (Debian 12 + Ubuntu 18.04) |

## 3. Build and test

```sh
export DOCKER_HOST=... DOCKER_CONFIG=...          # as in CLAUDE.md
sh native/player/test/run_docker.sh               # dev: image (first time), build, ctest, clips, integration
CD_PLAYER_SANITIZE=1 sh native/player/test/run_docker.sh   # same with ASan + UBSan (RSS limits skipped)
sh native/player/test/run_docker.sh -k http       # only integration tests whose name contains "http"
CD_PLAYER_REBUILD=1 sh native/player/test/run_docker.sh    # rebuild the image
sh native/player/release/build.sh                 # release: dist/cinedrive-playerd-x86_64 + LGPL files (§11)
sh native/player/release/test_release.sh          # integration suite against dist/cinedrive-playerd-x86_64
sh native/player/release/build_docker.sh OUTDIR   # what release.yml runs (OUTDIR/cinedrive-playerd)
```

The dev image is `cinedrive-player-dev` (linux/amd64). The scripts copy `native/player` into a
throwaway container (`docker cp`, no bind mounts), and copy binaries and logs back to
`native/player/build/` (git-ignored). Compiler warnings fail both builds. CI runs the dev suite with
and without sanitizers and the release build + release test (`.github/workflows/ci.yml`, jobs
`player` and `player-release`).

Running by hand (inside the image):

```sh
cinedrive-playerd --socket /tmp/p.sock --ctl-socket /tmp/pc.sock --mgvf /dev/shm/mgu-video-cinedrive \
    --media-dir /tmp/media
# options: --peer-uid N --ctl-peer-uid N --socket-mode 0600|0660 --ctl-socket-mode 0600|0660
#          --no-create-mgvf --allow-local-files --max-size WxH --hw auto|off --sw-hevc
#          --mfx-lib P --va-lib P --va-drm-lib P --dri-node P --msdk-plugins-cfg P
#          --vq-max-ms N --vq-max-bytes N --buffer-ms N --audio-max-bytes N
#          --buffer-soft-wait-ms N (8000) --buffer-soft-ms N (5000) --low-mem-mb N (600, 0 = off)
#          --mid-mem-mb N (1500, 0 = no middle step) --cut-max-bytes N (24 MiB)
#          --meminfo PATH (tests only)
#          --net-retry-ms N --suspend-timeout-ms N --orphan-ms N --threads N --idle-close-ms N
#          --dns-lease PATH (default /run/mgu-uplink/lease.json; "" = system resolver only)
#          --open-timeout-ms N (120000) --http-connect-ms N (5000) --http-header-ms N (60000)
#          --http-idle-ms N (15000) --hw-open-timeout-ms N (10000) --stop-timeout-ms N (3000)
#          --progress-ms N (500)   (§4.1, §4.4, §4.5; the tests shorten them)
#          0.1.7 PCM (§4.3b): --smartx-gid N (none) --pcm-ring-ms N (3000, 500..10000)
#          --pcm-latency-ms N (160, 40..500) --pcm-start-hold-ms N (1500, 0..5000)
#          --pcm-open-timeout-ms N (5000) --pcm-stall-ms N (2000) --pcm-rawq-max-bytes N (32 MiB)
#          tests only, each refused with exit 2 without --pcm-test: --pcm-lib PATH (a FAKE libasound)
#          --pcm-test-device NAME (mgu-lampa's device name rule); --pcm-test also takes the lock directory
#          from FAKE_ASOUND_LOCKDIR and keeps the ALSA_* environment
# numbers are parsed strictly (whole value, range-checked: e.g. --peer-uid 0..2^31-2, --threads 1..8,
# --orphan-ms / --suspend-timeout-ms 0..86400000); a bad value exits 2 (no atol: "abc" is not uid 0)
```

## 4. Process design

```
            control thread (main.c)                 demux thread                       vout thread
 player-ctl.sock ─► session table (url, auth) ─┐
 player.sock ─► JSON line ─► validate ─► cd_player_* ─► source (file | HTTP Range) ─► AVIO ─► libavformat
            ◄── event ring (256, time coalesced) ◄─┤   video pkts ─► queue (≤300 s, ≤192 MiB)─► vdec: MSDK | SW
                                                   │   audio pkts (AAC) ─► RAM store ─► audioCut: a-<n>.aac │
                                                   │   pcm: audio pkts ─► audio thread ─► ring ─► cd-pcm ─► libasound (SmartX)
                                                   │                                    heard position ─► clock (§5)│
                                                   └─ state machine (mutex) ◄──────── pacing vs clock ◄┘
                                                                                          ▼
                                                                         MGVF /dev/shm/mgu-video-<name>
```

- One mutex + one condition variable (CLOCK_MONOTONIC) guard state, clock, queue and audio-file
  list. FFmpeg calls run without the lock. Events are posted to a bounded ring and written by the
  control thread only.
- **Seek**: the control thread bumps `seek_gen` and sets the target. Demux flushes the queue,
  `av_seek_frame(BACKWARD)` to the keyframe at or before the target. The seek command itself empties
  the AAC store and makes the files cut before it stale (§4.3). Vout flushes the
  decoder, decodes without showing up to the target, shows the target frame at once (also when
  paused), sets the clock to the target and fires `seek_done`. Queue entries carry the generation, so
  stale packets are never shown. Seeks coalesce (newest wins).
- **Video gate**: every session starts with video **off** (ARCHITECTURE §7.7). While off, vout does
  not decode; it drops due packets so the queue follows the clock. `video {on:true}`:
  - if no packet of the current position has left the queue yet (session start), vout decodes from
    the queue head (a keyframe) and shows the first frame at or after the position at once;
  - otherwise (parked after driving, or video toggled off and on) a **video resync**: the control
    thread bumps `seek_gen` with a `resync` mark and the clock position as target, without a state
    change. Demux flushes the queue and seeks to the keyframe at or before the position; the AAC
    store stays and packets already in it are skipped (files and sound are not touched). Vout decodes from that keyframe without showing; while Playing the target follows
    the clock, so the first frame shown is the current one. An empty queue during the resync is not
    an underrun (audio plays on from its files), so there is no Buffering; a lost link still gives
    Reconnecting. While Playing a frame more than one frame ahead of the clock is never shown at
    once; it is paced like any other frame.
- **Idle decoder close**: after `--idle-close-ms` (60 s) with video off (mode «Только звук», or
  parked with the picture hidden) vout closes the decoder and with it an MSDK session (RideTube
  reports about 4 % of a core for an idle MSDK session, unverified here); `video {on:true}` reopens
  it and does a video resync. `status.decoderOpen` shows it.
- **Bounded stop (0.1.3)**: stop joins the session threads and tears the session down in a reaper
  thread; the control thread waits at most `--stop-timeout-ms` (3 s). If a thread is stuck (a driver
  or decoder call, e.g. a hung `MFXClose`), the player reports `state Idle` at once, logs
  `player: session threads did not stop within N ms: abandoned to the reaper`, mutes the old player
  and main.c puts a fresh player in its place; the reaper frees the old one if its threads ever end.
  Session dirs are numbered process-wide, so the fresh player never collides with the old one. So
  `session.open` on player-ctl.sock and every UI command keep answering. An abandoned session's video
  queue and audio files are freed at once. If it had a hardware decoder, hardware is switched off for
  the process (§4.4), so the next session does not go back to the same driver. With **2** abandoned
  sessions still stuck, playerd logs it and exits with code **3**; the supervisor starts a clean
  process (both clients reconnect, open session tokens are lost). A thread in uninterruptible kernel
  sleep can delay that exit. Quit with a thread still stuck uses `_exit(0)`: exit handlers could wait
  for it.
- A wedged stop whose PCM writer is inside a libasound call (an open or a close that never returns; the
  tick's watchdog cannot fire while the stop waits) switches PCM off for the process as well
  (`open_timeout` / `alsa_stuck`, §4.3b): the next session does not open that device again.
- **Fail-safes**: UI disconnect → video off + pause (+ `audioOut off` in a pcm session); no UI client for `--orphan-ms` (30 s) → stop.
  `PR_SET_DUMPABLE 0`, `RLIMIT_CORE 0`, `SIGPIPE` ignored. Logs carry the host only (never path,
  query, userinfo or headers); tests check this.

### 4.1 Input: own HTTP client (decision)

ADR-0003 says "custom AVIOContext fed by our own HTTP client, no FFmpeg network protocols", so the
player does exactly that instead of FFmpeg's `http` protocol (no ADR deviation needed):

- `GET` with `Range: bytes=<off>-`, `Connection: close`, `Accept-Encoding: identity`. One open-ended
  request per position; a forward seek of ≤ 256 KiB reads through, anything else reconnects.
- 206 must echo the requested start; 200 is accepted only at offset 0; 416 = end of file;
  401 → `auth`; 403 → `source_refused` (TorrServer: file larger than its `MaxSize`, API_COMPATIBILITY
  §1.4; the credentials are fine); 404/410 → `source_gone`; 5xx, connect/read failure, 15 s read
  stall → retry.
- **Timeouts (0.1.3)**: connect 5 s (`--http-connect-ms`); **first response header 60 s**
  (`--http-header-ms`): a real TorrServer (MatriX.152) sends no header at all until the piece at the
  requested offset is downloaded, e.g. a cold mp4 tail while its Preload is still busy; once header
  bytes arrive, and between body bytes, the idle timeout is 15 s (`--http-idle-ms`). Before 0.1.3 the
  15 s idle timeout also applied to the first header byte, so a cold piece looked like a dead link
  and retried for minutes.
- **One budget per outage, one cap per open (0.1.3)**: the retry budget (`--net-retry-ms`, 120 s)
  belongs to the outage, not to a single read: FFmpeg reads again after a failed read (another
  offset, the next probe step) and every such read continues the same outage; the outage ends only
  when body bytes flow again. Once the budget is spent the source gives up for good and every
  further read fails at once. The budget also ends a wait already running (a header wait started at
  110 s gets 10 s, not 60 s). Resolving + Connecting together are capped at `--open-timeout-ms`
  (120 s): no connect, header wait or backoff goes past that deadline; then `error {code:"network",
  detail:"<reason> <head|tail> <offset>"}` with reason `no_headers` (no response header in time),
  `stalled` (no body byte for 15 s), `connect`, `dns`, `closed` (connection closed early),
  `http_status` (5xx), `send`, `recv`; `tail` = the offset lies in the second half of a known size
  (e.g. the mp4 `moov` at the end), else `head`. Example: `"no_headers tail 3641267"`. A control
  thread safety net fails a session still Resolving/Connecting 15 s after the cap
  (`detail:"open_timeout"`).
- **Per-attempt log lines**: `net: attempt N to <host> at <offset> (<head|tail>) failed: <reason>,
  http <status>, <ms> ms (outage <ms> ms)`, then `net: link back to <host> (attempt N)` or
  `net: giving up on <host> after N attempts, <ms> ms: <reason> <head|tail> <offset>` (host only). URL schemes are case-insensitive (`HTTP://` works, `HTTPS://` → `https_unsupported`).
- A 206 may cover less than the open-ended range asked for: at its end, if the resource size is
  known and not reached (or unknown), the client asks again from there (416 then means the end).
  A connection closed before the end of a 206 or of a 200 with `Content-Length` is a dropped link
  (retry). A 200 **without** `Content-Length` that closes early cannot be told from the end of the
  file and is taken as the end (gap; TorrServer sends `Content-Length`, API_COMPATIBILITY §1.4).
- DNS (lease DNS added after 0.1.1): the stream URL carries the user's TorrServer address as Core
  has it, so a TorrServer set by **host name** is looked up by the player itself (uid 3942). On the
  head unit the system resolver (`/etc/resolv.conf` → 127.0.0.1) answers no internet names;
  mgu-uplink routes our uid but leaves name lookup to each process, through the `dns` servers of
  `/run/mgu-uplink/lease.json` (mgu-uplink README; same model as Core, ADR-0027). So, for a name
  that is not an IP literal or `localhost`/`*.localhost`:
  1. `src/dns.c` reads the lease file again on every lookup (it changes with every Wi-Fi/phone
     switch; at most 16 KiB): `dns` entries `"a.b.c.d"` or `"a.b.c.d:port"`, up to 4, IPv4 only
     (the uplink lets only IPv4 out; IPv6 entries are skipped).
  2. With servers: an A query over UDP (RFC 1035, RD, random id, connected socket so only the
     server's answers arrive; a reply with another id or question is ignored), each server in turn
     (1.5 s, then a second round at 3 s), within 3/4 of the 10 s DNS budget, abort checked every
     100 ms. CNAME chains inside the answer are followed (up to 8). NXDOMAIN or no A record is an
     answer. The addresses are tried in order (connect timeout each); the request keeps the name in
     `Host`. The answer is cached (one entry, TTL clamped to 5..300 s, dropped when the lease's
     servers change), so a seek's reconnect does not ask again.
  3. Lease servers give no address: logged (host only) and the system resolver gets the rest of the
     budget. No lease file, or no usable server in it (desk, Docker, `--dns-lease ""`): the system
     resolver as before.
  The system resolver: `getaddrinfo` runs in a detached helper thread with a 10 s timeout; the
  caller waits in 100 ms slices and gives up on abort (stop, new open, suspend timeout, orphan stop)
  or timeout (retriable `network` path). At most 4 lookups may be outstanding; a stuck one is
  abandoned and frees itself when it returns. So a hung resolver never blocks the control socket.
  Nothing else in the player resolves names or fetches anything: no subtitles, no https, no
  redirects (see "Not done" below).
- After a drop that followed real data one retry is immediate. A response that brings no body byte
  (206 header, then close) counts as a failed attempt: the schedule below applies, and
  `flags.reconnecting` clears only when body bytes (or a 416 = end) arrive, not on headers.
- Retry schedule 1, 2, 4, 8 s, then every 15 s within `--net-retry-ms` (120 s default, PLAYER_RESEARCH
  §5.6); then `network` (retriable). While retrying, the `flags.reconnecting` bit is set; if the
  queue runs dry the state becomes `Reconnecting`.
- HTTP Basic credentials only from the session's `auth {user, password}` fields (ARCHITECTURE §9.4,
  ADR-0023); URL userinfo is refused (`bad_url` / `userinfo`, also in `session.open`). The header
  is never logged. The session table entry is wiped when `open` consumes it, the player's copies of
  user and password right after the source has built the header; the URL copy is wiped once the
  source has parsed it; the base64 credentials and path are wiped when the source closes; the
  control thread wipes its input buffer and parsed JSON after each command line.
- Not done: redirects (refused as an error), chunked bodies (refused), keep-alive, TLS, the RAM ring
  cache (ARCHITECTURE §7.1) — the decoder queue is the only read-ahead.

### 4.2 Output: MGVF

Header words as in the kit's renderd PROTOCOL.md "Video": magic `MGVF`, version 1, w, h, seq, slot,
nslot = 3, matrix (0 BT.601, 1 BT.709), range (0 limited, 1 full), words 9-15 zero. Per frame: write
slot `(slot+1) % 3` in one `pwrite`, then store `slot`, then `seq + 1`. Matrix: the frame's
`colorspace` (BT.709 → 1; BT.470BG / SMPTE 170M / FCC → 0; unspecified → 1 for height ≥ 720, else 0).
Range: full for `AVCOL_RANGE_JPEG` / `yuvj420p`, and it survives scaling (yuvj420p goes to swscale
as yuv420p with equal ranges, so values are scaled, never squeezed to 16..235). Size: picture
size, scaled down to fit 1280x720, even. The file is opened `O_NOFOLLOW`, must be a regular file
with one link, **no permission bits for "other"** and no set-id bits, and **owned by the player's
euid or by `--peer-uid`** (the app uid that owns the supervisor-created file), so another user
cannot plant it to receive the frames (`internal` / `mgvf_open` otherwise). It is grown but never
shrunk while open, keeps `seq` monotonic across sessions, and is **kept** after `stop` (its fd is
closed). Without `--no-create-mgvf` (dev, tests) the player creates it when missing, with `O_EXCL` and mode 0660; `--no-create-mgvf` gives the
production behaviour (supervisor creates it owned by the app uid, group player gid, 0660,
ARCHITECTURE §3).

### 4.3 Audio files (ADR-0004)

- Track choice: `audioTrack` (n-th audio stream); else, when `open` has `audioLangs` (0.1.5), the rule below; else the
  first AAC stream, else (0.1.6) the first track that can be turned into AAC.
  **`audioLangs`** (up to 8 codes in order; `rus`, `ru` and `ru-RU` are one language): for each language in turn the best
  playable track of that language: one whose title says dubbing («дубл…», a word starting with «dub») before any other,
  and within the same kind an AAC track (copied) before one that is turned into AAC (§4.3a), else the first. The language
  always counts more than the codec: a Russian AC-3 beats an English AAC. No match: the first AAC track of any language,
  else the first track that can be turned into AAC. Playable: AAC with a configuration ADTS can carry, or a codec of §4.3a.
  A commentary or audio
  description (container flag, or a title with «комментар», «коментар», «тифло», «аудиодескрип», "commentary", "comments",
  "audio descri") is never taken by itself, not even when nothing else plays: then nothing is `selected` and the file
  is refused with `unsupported_audio_codec`; `audioTrack` still opens it. Exception: a file that has no other audio
  track. `[]`: no language, the same commentary rule. Languages are never guessed from titles; a Matroska track without
  a Language element is English (the format's default).
- `info.audio[]` (0.1.6): `playable` (`true`: copied or turned into AAC) and `transcode` (`true`: turned into AAC,
  §4.3a) next to `codec` and `channels`; `hello.caps` has `audio_transcode`.
- Track titles (`info.audio[].title`, 0.1.5): the track's `title`, else its `handler_name` unless a muxer wrote it
  («SoundHandler», GPAC, «Stereo», …). Valid UTF-8, no control or invisible characters, invalid bytes dropped (a CP1251
  title loses its letters), white space joined, at most 120 bytes cut between characters. If the event would not fit into
  its 16 KiB, titles are cut to 40 bytes, then left out; the tracks stay. Streams with an index above 63 are not listed.
- If the file has audio but no playable track (or the chosen track cannot be played) → `unsupported_audio_codec`
  with the codec name, before any audio is written. Files without audio play video only.
- ADTS header built from the AudioSpecificConfig (object types 1-4; HE-AAC maps to its AAC-LC core
  with implicit SBR). Packets that already carry ADTS sync are copied as they are.
- **Store (0.1.4)**: every AAC packet goes, with its ADTS header, into a list in RAM. Packets that ended
  more than 5 s behind the position are dropped. A user seek empties the store; a video resync does not.
  Cap `--audio-max-bytes` (32 MiB since the quiet switch, 16 MiB before): the demuxer waits, but only while enough picture is queued (the start
  threshold). With less picture it reads on and drops sound, so a file whose sound lies far ahead of its
  picture never stops the film.
- **Frame length and times come from us.** The release FFmpeg has no AAC decoder: packets have no duration, and
  in MPEG-TS only the first AAC frame of a PES has a time. The length is 1024 samples per raw data block at the
  core rate (AudioSpecificConfig or ADTS header); a packet without a time follows the one before it.
- **Why not growing files**: up to 0.1.3 the player wrote 60 s files that the UI opened while they grew.
  INFERRED from the first car playback and two other projects: MediaPlayer keeps the file length it saw
  when it opened the file, so it stopped after about 2 s. Files are now complete before anyone opens them.
- **`audioCut {aheadMs, minMs}`**: writes the stored sound from `position + aheadMs` (first packet at or
  after that point − 10 ms) to the newest packet into a new file `<media-dir>/s<pid>-<n>/a-<id>.aac`, closes
  it and replies. The file never changes. Directory 0711, file 0644 (readable by the MediaPlayer,
  PLAYER_RESEARCH §5.5), ids only go up. The write runs without the lock.
- **Size cap of one cut** (`--cut-max-bytes`, 24 MiB): the sound of one file ends early at this size (reply
  `capped: true`, never `final`; not an error), so the two files on disk and their ID3 tags always fit the 64 MiB media
  tmpfs (`services/supervisor/identity.json` `mediaTmpfsMB`). With the 32 MiB store this matters only for rich
  multichannel AAC (24 MiB is 300 s at 640 kbit/s).
- **Quiet switch** (`audioCut {…, quietFromMs, quietToMs, holeMs}`, cap `audio_quiet`; not verified on a car).
  Why: the car's MediaPlayer stops the old file at once on `playFile` and starts the new one only after its own switch
  time, about 0.5 s (the UI measures it as `gap` and learns it as `ahead.rot`, §2.4 of PLAYER_CLIENT.md). That
  silence cannot be removed (one MediaPlayer, local files only, no gapless or queue API; ADR-0004 revision 4), so it is
  placed where the film is quiet. With the three arguments (all or none, else `bad_request`; `holeMs` clamped to
  50..3000) the player copies the stored AAC packets from `quietFromMs` − 100 ms to `quietToMs` + `holeMs` + 100 ms
  under the lock (at most 20 s of sound), and without the lock decodes them with FFmpeg's `aac` decoder (in the release
  build: `ffmpeg_configure.sh` enables it; one energy block per packet: the mean square over all channels). It takes
  the quietest window of `holeMs` + 100 ms that starts in [max(`quietFromMs`, position + 400 ms), `quietToMs`], leaves
  `minMs` after it and crosses no hole or refused packet (`src/quiet.c`; windows within 1 dB of the quietest, or
  all below −100 dBFS, are a tie and the latest wins: the next file is cut at the ask and ends at the same film time
  whenever the switch comes, so a later switch costs nothing, and a seek or pause before it makes it unneeded; with
  the earliest, the audio rig's `seek/slow-calls` case lost about 2.5 % more sound than 0.1.6). The switch begins 50 ms
  into the window and the cut starts `holeMs` after the switch: `startMs = switchMs + holeMs`, so a switch time off
  by up to 50 ms either way still falls in the window, and the new file starts in sync exactly as a plain cut with
  `aheadMs = holeMs` would. The reply adds `switchMs` (film time to call `playFile` at), `switchDueMonoMs` (when the
  film clock reaches it; `dueMonoMs − holeMs`) and `quietDb` (the window's level against the average of the decoded
  range, dB, −120..60). Copied AAC and AAC made from other sound (§4.3a) alike: both are ADTS in the same store.
  If even the earliest switch would leave less than `minMs` of the sound read so far (and that is not the end of the
  film's sound), the answer is `short_audio`, as for a plain cut: the UI then rotates later, when the file it gets is
  longer (a quiet cut is made at the ask, so on a short lead it would mean more switches, not fewer).
  **Fallback, never an error**: no such window (`quietWhy: "range"`), the decoder refuses more than a quarter of the
  packets or cannot be opened (`"decode"`), a seek in the meantime (`"stale"`), or the decode took so long that the
  switch has passed (`"late"`): the plain cut at position + `aheadMs`, no `switch*` fields. Without the arguments
  the reply is exactly as before. Measured in Docker (laptop, not the car): the reply for a 13 s range comes after
  12 ms (copied AAC) and 18 ms (AC-3 turned into AAC); the synthetic clips with 1.5 s of digital silence at 8.0-9.5 s
  put the switch time of 0.5 s at 8.950-9.450 s (−120 dB) and 8.972-9.472 s (−95 dB).
- **Holes**: a cut ends where the packet times leave the sound by more than 200 ms in total (differences up to
  5 ms per packet are rounding). MediaPlayer would play straight across a hole, and everything after it
  would be heard too early. If the next sound starts more than 500 ms after the asked point, the answer is
  `no_audio` / `ahead`.
- **Files on disk**: the newest two; the older one goes at the next cut. A seek keeps only the newest
  (MediaPlayer may still read it) and makes it stale: its clock ticks are ignored. Stop removes
  everything and the directory.
- **Errors** (the film goes on in every case):

| `err` | `detail` | When |
|---|---|---|
| `bad_state` | – | not Playing |
| `bad_state` | `stale` | a seek or a state change while the file was written; the file is removed |
| `short_audio` | – | less than `minMs` of sound and not the end of the film (or a hole comes first) |
| `no_audio` | `none` / `ahead` / `end` | no audio track / no sound here yet (not read, or a hole) / the sound has ended |
| `internal` | `audio_file` / `audio_write` | the file (or the session dir) could not be made / written (e.g. tmpfs full) |

- `startMs` is the film time of the first sample; `dueMonoMs` the CLOCK_MONOTONIC ms at which the film clock
  reaches it; `final` = the file holds the last sound of the film.

### Car media display (0.1.6; always on since 0.1.7)

What the car's instrument cluster and «Сейчас играет» show comes from BMW's MediaPlayer, which is given only a file
(`playFile` has no title argument; RideTube `native/jap-ridetube-d/README.md` "Track info"). Its time and length are
those of the file it plays: for us one cut of a few seconds to 300 s, not the film. (0.1.7: Core always builds
the tag for a player with the cap `audio_tag`; the film's sound is PCM (§4.3b) and the tag goes in front of the silent
car card instead of the cuts.)

- Core makes one ID3v2.3 tag per session (`packages/core/car_media_tag.js`): `TIT2` the title («Фильм», «S1E2 Сериал»,
  UTF-16 with BOM), `APIC` the TMDB poster as it is (w154 JPEG, w92 when that is over 32 KiB; none on any failure; at most
  4.5 s of fetching, during the preload). It goes to the player as `session.open audioTag` (base64, ≤ 40960 bytes, only
  to a player with the cap `audio_tag`).
- The player checks it (`src/id3tag.c`) and writes it in front of the ADTS frames of every cut, its padding dropped,
  with one frame of its own: `TPE1` «start / length» of the film (`0:42 / 2:10`; M:SS under an hour), where the cut
  starts. Copied AAC and AAC made from other sound (§4.3a) alike: both are in the same store the cut reads. The sound bytes are the same as without a tag (integration test `audio_tag_in_front_of_every_file`).
  `audioCut` says `tagBytes`. The adapter's rotation and silence rules use our own length (`lenMs`), not the car's
  `total`, so they do not change.
- **Not verified on a car (all of it):** that MediaPlayer skips an ID3v2 tag in front of ADTS and starts at once
  (media-client writes ID3v2.3 the same way and says its player shows title and picture: reported, not checked by us;
  its code plays the file again without the tag when it does not start); that `elapsed` does not count the tag's bytes
  (a player that estimates time from bytes would be early by the tag: 30 KiB at 128 kbit/s is about 1.9 s, and the
  player then refuses those ticks as `far`/`budget`); that the cluster shows `APIC` at all and how big; that
  `currentItemTime.total` stays the cut's length.
- **What it cannot do:** the cluster's own bar and times stay those of the cut. MediaPlayer keeps the length it saw at
  open (ADR-0004 revision 2): a file that declares the film's length (an MP4 `mvhd`/`mdhd` duration or an edit list
  longer than its samples, an ID3 `TLEN`) would make it wait for, or seek into, sound that is not there, the 0.1.3
  freeze again. The `TPE1` text is the film's place when the cut starts (up to about 85 s old at the next rotation).
- Cost: one memcpy of ≤ 40 KiB per cut and that much more on the tmpfs per file (two files: ≤ 80 KiB of 64 MiB);
  one poster download per film start. A player without `audio_tag`: nothing changes (no tag, no `audioTag`, the same bytes).

### 4.3a Non-AAC sound turned into AAC (0.1.6, ADR-0004 revision 3)

- **Codecs**: AC-3, E-AC-3 (also with Atmos: its 5.1 bed), DTS (the core; for DTS-HD MA/HRA only the core is
  decoded, `core_only`), TrueHD (all channels: its decoder's own stereo fails in FFmpeg 5.1.11), MP3, MP2, Opus, Vorbis, FLAC, PCM (s16/s24/s32 LE/BE,
  f32 LE/BE, f64 LE, u8, Blu-ray LPCM), and AAC that ADTS cannot carry (a program config element, an object
  type outside 1-4, an explicit rate). Anything else: `unsupported_audio_codec`.
- **Chain** (`src/atrans.c`, one instance per session, its own **audio thread**): FFmpeg decoder (one thread;
  AC-3/E-AC-3 asked for their own stereo downmix, which uses the stream's mix levels and skips work) →
  libswresample: the rest of the downmix (centre and surrounds −3 dB, **no LFE**, ITU-R BS.775 / A/52 Lo/Ro),
  the matrix scaled so that no sum of full-scale inputs exceeds full scale (`rematrix_maxval` 1: no clipping,
  but quieter than the front channels were), any rate → 48 kHz, float planar → FFmpeg's native AAC encoder:
  **AAC-LC, stereo, 48 kHz, 160 kbit/s** (why 160: ADR-0004 revision 3 point 4), 1024 samples per frame, one ADTS
  header per packet. A change of layout or rate in the middle of a track sets the resampler up again; the
  timeline goes on.
- **Times**: the first decoded frame after a start or seek is the origin; every AAC packet's time is the origin
  plus its encoder pts, so the encoder's **priming** (1024 samples) comes out as a first packet 21.3 ms before
  the origin and is cut away by `audioCut` like any packet before the asked point. A cut that starts at packet k
  is heard at packet k's time (MediaPlayer, like FFmpeg, decodes ADTS without skipping anything). Gaps in the
  source up to 2 s are filled with silence, overlaps up to 2 s cut, jitter up to 30 ms ignored; a larger jump
  drains the chain and starts a new one at the new time (a hole in the store: `audioCut` stops there, §4.3).
  A user seek resets decoder, resampler and encoder; a video resync does not touch the sound (the compressed
  packets already handed over are skipped, as for AAC).
- **Off the picture's path**: the demuxer hands compressed packets to a queue (≤ 8 MiB or 20 s); the audio
  thread turns them into AAC and puts them into the store. The demuxer waits on that queue only while at least
  the start threshold of picture is queued (like the store cap, §4.3); with less picture it drops sound
  (`status.transcode.dropped`). The audio thread waits while the store is full. Starting (and Buffering) waits
  for the made sound like for copied sound (`lead_ms`), with the 8 s soft rule unchanged, except that once
  **5 s of made AAC** is ahead (`ATR_START_MS`: the UI's first cut takes ≥ 3 s from up to 2 s ahead), the
  compressed sound already queued for the audio thread counts too: it turns into AAC far faster than the film
  plays, and a start, seek or track switch no longer waits for 10 s of encoding (measured below).
  `status.audio.leadMs` stays the made AAC only. `audioCut`'s `final` and `no_audio`/`end` count only once the
  audio thread has drained the encoder at the end of the input.
- **Layouts libswresample refuses**: an ambisonic track (Opus mapping family 2/3) is played as its W channel (the
  omnidirectional one) on both sides; any other refused layout is taken as the default layout of as many channels,
  then as its first channel alone.
- **A track that cannot play is reported, not silent**: if a track has given no AAC at all in the session and
  either 8 transcoder chain errors come in a row or 8 s of its film time is sent with at least half of the packets
  refused by the decoder, the session ends in `unsupported_audio_codec` with the codec's name as detail (the UI goes
  back to the track before, as for any refused track, and names the codec). Damage later in a track that played never ends the film.
  The transcoder error log line is rate-limited (the first three, then every 100th).
- **A decoder whose state broke** is opened again from a copy of the stream's parameters at every seek and after
  16 decoder errors in a row (a Vorbis decoder that took a damaged packet for its identification header refused
  every packet after it, even after a seek). Packet times whose rescale overflows or lies beyond 10^13 µs count as
  no time (`cd_at_film_us`); a garbage packet duration as none.
- **The app and Core** (ADR-0033): the audio list takes `info.audio[].playable` (a player without it: AAC only), so
  AC-3, E-AC-3 and DTS rows are not greyed and say «Дорожка N · AC3 · 5.1»; Core reads `audio_transcode` from the ctl
  hello and Source Selection ranks such releases as playable (`audio_ac3` … with detail `transcode`). A codec that
  is still refused is named in the error («плеер не умеет воспроизводить звук WMA»). `player_schemas.js` keeps both
  fields (the client drops fields it does not know). `dev/fake_player.js` plays by these rules (`--legacy-audio`:
  a 0.1.5 player).
- **`status.transcode`** (`null` for copied AAC): `{codec, frames, errors, gaps, gapMs, overlaps, restarts,
  packets, queued, queuedBytes, dropped, failures, done}`. A decoder error skips the packet; an encoder error
  resets the chain (`failures`); out of memory ends the session (`out_of_memory`/`audio`).
- **Measured** (2026-12-09, desk: Docker linux/amd64 under Rosetta on an arm64 Mac, Debian 12's FFmpeg 5.1.9, image
  `cinedrive-player-dev:df-568f532d9561`; the runs overlapped with other workflows' containers in the same VM;
  **not the car**):

  | Track (10 min of 5.1 pink noise, `bench_audio.sh`) | CPU of the audio chain, s per hour of film, one thread | peak RSS of the tool |
  |---|---|---|
  | AC-3 5.1 448 kbit/s | 86 (2.4 % of one core) | 43 MB |
  | E-AC-3 5.1 640 kbit/s | 86 | 43 MB |
  | DTS 5.1 1509 kbit/s | 92 | 44 MB |
  | TrueHD 5.1 (all channels decoded) | 106 | 44 MB |
  | Opus 5.1 256 kbit/s | 100 | 45 MB |
  | **AC-3 5.1 448 kbit/s, digital silence** | **167** (the worst case measured) | 43 MB |
  | E-AC-3 5.1 640 kbit/s, digital silence | 117 | 43 MB |
  | DTS 5.1 1509 kbit/s, digital silence | 25 | 44 MB |
  | AC-3 / E-AC-3 / DTS 5.1, pink noise at −66 dBFS | 91 / 91 / 100 | 43-44 MB |

  Quiet AC-3 and E-AC-3 cost the most (2026-12-09, 120 s tracks, `CD_BENCH_SECS=120`; the pink-noise rows agree
  with the 10-minute runs): their decoders fill zero mantissas with dither (INFERRED cause, not measured), so
  silence decodes to a low noise floor the AAC encoder has to code (AC-3 silence also made 6 times the AAC bytes
  of DTS silence). Films with long quiet passages in AC-3 therefore cost up to about **twice** the pink-noise
  figure; that is the number to hold against the car's CPU and heat (CAR_TEST_PLAN Z4).

  Most of it is the encoder: FFmpeg's default `twoloop` coder alone took 87 s per hour for stereo, its `fast`
  coder 37 s (kept `twoloop`: better quality, and the Apollo Lake budget is not known yet). The whole player
  with the picture off, 1170 s of real-time play of the 20-minute AC-3 5.1 fixture (59 files cut as the UI rotates
  them, 511 bursts all at +4.7 … +5.4 ms): 287 CPU-s per hour of film, 270 of them in the audio thread (`cd-audio`),
  peak RSS 52 MB (19 MB for the release binary in its 40 s run); with 10 minutes of picture and sound read ahead
  65 MB (release binary 32 MB). The same work spread over real time cost about three times the CPU time of the
  tight loop of `bench_audio.sh` (INFERRED: the host runs a lightly loaded VM on slower cores and clocks; not
  measured). Either way the figures are the desk's. The Apollo Lake is slower
  per clock than this desk: **unverified on car**.

  Sync (`integration.py`, bursts in the source, cut files decoded by FFmpeg's AAC decoder): every codec within
  −0.6 … +22.4 ms of the burst's film time; the remainder is the source encoder's own delay that every player
  hears (AC-3 +5.1 ms = 256 samples, MP3 from LAME +22.4 ms, DTS +10.1 ms; PCM, FLAC, TrueHD −0.6 ms). The same
  after five seeks, three track switches (AC-3 ↔ DTS ↔ copied AAC), a slow link with soft start and a
  `rebuffer`, a filled 1 s hole, a 5 s hole (new chain), AC-3 2.0 → 5.1 in the middle of an MPEG-TS, and over
  20 minutes of AC-3 (58 bursts read ahead in one 10-minute cut: +5.1 ms each, no drift; the last minute
  +4.8 ms). The unit test (`test_atrans`, PCM in) puts a burst at +0.08 ms of its time, also after a hole,
  an overlap, a jump, a reset and 44.1 kHz mono resampled (+0.15 ms). The ambisonic Opus fixture (W channel)
  +6.4 ms. The release binary's cuts made on Ubuntu 18.04 (glibc 2.27) are measured as well since 0.1.6 (§11).

  **Time to Playing** (`transcode_start_time`, the 30 s three-track fixture over a local file, median of open and
  seek, 3 each, CLOCK_MONOTONIC; desk, dev build): copied AAC 13 ms; DTS 60 ms; AC-3 289 ms (before the 5 s rule:
  about 480 ms, as the review measured). The release binary: AAC 5, DTS 66, AC-3 273 ms. The AC-3 fixture is silence
  with bursts, the costliest content for the encoder (above). On the car the encoder is slower: **unverified**
  (CAR_TEST_PLAN Z1/Z2 time it).

### 4.3b PCM output into SmartX (0.1.7, ADR-0004 revision 5)

Owner's decision for 0.1.7: the film's sound goes **only** through one continuous S16 / 48 kHz PCM stream from
the player into SmartX. No MediaPlayer route for film sound, no automatic fallback, no setting. The protocol is the
frozen contract in [PLAYER_CLIENT.md](PLAYER_CLIENT.md) §2.0. **Unverified on car**: whether either device is
audible, the media_sink lock name (INFERRED) and its owner, and every number below on the Apollo Lake.

- **libasound** (`src/pcm.c`): loaded once at start with `dlopen("libasound.so.2", RTLD_NOW|RTLD_LOCAL)` (never
  linked: the release binary's NEEDED list is unchanged, `audit_elf.sh` checks it) and `dlsym` of open,
  set_params, writei, delay, avail_update, recover, drop, prepare, close (get_params and snd_strerror optional).
  Nothing is opened at start. Failure → `hello.pcm {ok:false, reason:"alsa_load"|"alsa_symbols"}`, no `pcm_out`
  cap. Without `--pcm-test`, `ALSA_CONFIG_PATH`, `ALSA_PLUGIN_DIR` and `ALSA_CONFIG_DIR` are removed before any
  thread starts, and a set `LD_PRELOAD` or `LD_LIBRARY_PATH` switches PCM off (reason `env`).
- **Routes** (fixed table; the UI names a route, never a device string):

  | route | device | channels | lock file under `/run/smartx/` | rule |
  |---|---|---|---|---|
  | `media_sink` | `smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL` | 8 (L/R copied into every pair) | `smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock` (INFERRED) | ADOPT |
  | `carlife` | `plug:smartx:CarLifeMedia_CF_48_STEREO` (soft resample) | 2 | `smartx_CarLifeMedia_CF_48_STEREO_p.lock` | STRICT |

- **Lock rule** (`cd_pcm_lock_check`, derived from mgu-lampa `check_lock`, MIT): opened `O_RDONLY|O_NOFOLLOW`,
  must be a regular file with one link; a lock of another owner is never changed; only our own new lock (mode
  0640) gets 0660. STRICT: `--smartx-gid` must be our effective gid and an existing lock must have that gid and
  mode 0660. ADOPT: an existing lock is used as it is (recorded); a missing one only with `--smartx-gid` = our
  effective gid, else `smartx_lock` / `missing_gid`. Checked before and after every open (also a failed one).
- **Decode**: in a pcm session every playable track goes through `cd_at_open2(PCM)` (§4.3a's chain without the
  encoder: 1024-frame S16 stereo blocks, no priming) into the **ring** (`src/aring.c`, `--pcm-ring-ms` 3000 +
  300 ms kept behind, about 630 KB). The audio thread trims everything older than the clock − 300 ms before each
  block (so a seek's pre-roll never fills it) and waits when it is full. Compressed sound waits in its own queue
  (`--pcm-rawq-max-bytes` 32 MiB or the video queue's time cap). No ADTS files, no AAC store.
- **Writer thread `cd-pcm`**: opens when the gate is on (`audioOut {on:true, route}`) in any state where a device
  may be open (not Ended, Error, Suspended or Idle; there `audioOut on` is `bad_state` / `state`), emits
  `opening`, then `ready` (`pcm: open route=.. device=.. ch=.. buffer_ms=.. period_ms=.. lock=.. gid=..`) or
  `failed`. An open whose gate went off or to the other route while it ran reports nothing (off: event `off`).
  While Playing it prefills one buffer from the clock (holes are silence), then writes what the device can take
  (`--pcm-latency-ms` 160: buffer 160 ms, period 40 ms on the fake), reads the delay and so the heard position,
  and emits `playing` when that position first moves. Pause, Buffering and Seeking drop the device (it stays open
  and prepared, event `paused`); a seek also drops what a prefill already wrote. An xrun is recovered and filled
  again from where the sound was heard (the clock follows: the picture holds briefly, the sound does not skip); a
  failed recover is `failed alsa_write` and a new open after 5 s. A heard position that stands still for
  `--pcm-stall-ms` (2 s) while Playing is `lost stalled` (closed; re-armed by `audioOut on`). At the end of the
  sound: `ended`, the device stays open. `audioOut off`, stop and a closing state close it (event `off`). There is
  no idle close. Stats every 10 s: `pcm: stats written= silence= late= xruns= starves= stalls= snaps= delay_ms= drift_ms=`.
- **Buffering**: the ring's 300 ms ahead count only while a device is open (nothing consuming never holds the
  film). **Start hold**: while an open is in progress, Buffering waits up to `--pcm-start-hold-ms` (1.5 s) after
  the rest was ready, so the first frame and the first sample start together.
- **Hangs**: every libasound call is timed. The tick's watchdog (250 ms) fires after `--pcm-open-timeout-ms`
  (5 s) for an open and 2 s for any other call: `failed open_timeout` / `alsa_stuck`, PCM off for the process
  (`hello` without `pcm_out`), the picture goes on the free clock, a late return never moves the clock. A stop
  while the writer is still in such a call is a wedged stop (§4): the session is abandoned to the reaper and PCM
  is switched off for the process there too. Quit with a call in progress leaves with `_exit(0)`.
- **Car card** (`carCard {fromMs}`, cap `car_card`): `card-<n>.aac` in the session dir, ID3 tag (the session's
  `audioTag`) and then `ceil(lenMs·48/1024)` copies of one silent AAC-LC frame made by our own encoder call;
  length `clamp(duration − fromMs, 60 s, 60 min)`. Stop, orphan stop, teardown and SIGTERM truncate it to 0 bytes
  and then remove it. The UI plays it on MediaPlayer only for the cluster's title and poster.
- **Tested** against `test/fake_asound.c` (real-time FAKE device: PPM, granule, faults, hangs, xruns, stalls; it
  records what it consumed) and once against the real alsa-lib with its `file` plugin (ABI only). The desk e2e
  (`sh tests/e2e/run_docker.sh`: the REAL release player with the release-toolchain FAKE libasound, the REAL UI, PCM
  bridge and route on the EMULATED AudioManager, Node 8.16.2, ubuntu:18.04) checks the whole chain: written frames at
  48000/s ±5 %, no xrun in steady play, `status.pcm.clock` = `pcm`, the 440 Hz tone's level in what the device
  consumed, +10 s without a gap, `media_sink` refused → `carlife`, both refused → the notice. **Nothing ran on
  a car.**

### 4.4 Video decoders and caps (ADR-0003, ADR-0023)

- **Probe once at start** (`cd_vdec_probe`, before any client): `dlopen` `libmfxhw64.so`,
  `libva.so.1`, `libva-drm.so.1` (paths overridable: `--mfx-lib`, `--va-lib`, `--va-drm-lib`), open
  `--dri-node` (`/dev/dri/renderD128`), `vaGetDisplayDRM` + `vaInitialize`, `MFXInitEx` (hardware,
  VA-API, GPU copy), `SetHandle`, `MFXQueryVersion`, then `MFXVideoDECODE_Query` for AVC and, if
  `/etc/mediasdk/plugins.cfg` (`--msdk-plugins-cfg`) lists the HEVC hardware decoder plugin
  (UID `33a61c0b…`), for HEVC through that plugin. The session is closed again. Any failure leaves
  `hw.ok:false` with a reason (`no_library`, `missing_symbol`, `no_device`, `va_display`, `va_init`, `mfx_init`,
  `set_handle`; `off` with `--hw off`) and software
  decode. `--hw off` skips the probe. The probe runs under the same watchdog as an open (below): if it
  does not return within `--hw-open-timeout-ms`, the sockets come up with software caps,
  `hw.reason:"probe_timeout"` and `hw.openTimeouts:1`.
- **Caps**: `h264` = `hw` if MSDK reported it, else `sw`; `hevc` = `hw` if MSDK + plugin reported
  it, `sw` only with `--sw-hevc` (the owner's U-V3 measurement), else `none`. A stream whose codec
  is `none` is refused at preflight with `unsupported_video_codec` (after `info`). 10-bit and
  non-4:2:0 are refused as before.
- **Decode loop** (`src/msdk.c`, own code from Intel's MIT API headers): packets go through
  `h264_mp4toannexb` / `hevc_mp4toannexb`, `DecodeHeader` → `QueryIOSurf` → NV12 system-memory
  surfaces (suggested + 4, ≤ 96 MiB) → `Init` → `DecodeFrameAsync` / `SyncOperation`
  (`MORE_DATA`, `MORE_SURFACE`, `DEVICE_BUSY` handled); each output surface is copied to an I420
  frame at once, so surfaces are never held. Seek = `Reset`. End of stream drains incrementally:
  MSDK may hold a whole DPB (up to 16 frames when the stream has no VUI
  `max_dec_frame_buffering`), more than the 8-frame output FIFO, so the drain stops when the FIFO
  is full and `cd_msdk_receive` fetches the next batch once it is empty, until `MORE_DATA`.
- **Fallback**: hardware open failure → software at once; a hardware error mid-stream
  (`AVERROR_EXTERNAL`) closes MSDK, opens software and resyncs video from the previous keyframe.
  `flags.degraded` is `true` only when the start-up probe found a hardware path for the codec but
  software is decoding (hardware open failed, or the mid-stream fallback). It is `false` before
  the decoder opens and on machines or codecs with only software decoding (emulator, laptop,
  `--sw-hevc`). `info.video.decoder` (the decoder tried first) and `status.decoder` (the one in
  use) say which one.
- **Open watchdog (0.1.3)**: `cd_msdk_open` (dlopened libva + MSDK init) has no timeout of its own;
  it runs in a detached helper thread with copies of its inputs and the caller waits at most
  `--hw-open-timeout-ms` (10 s). On timeout the session decodes in software, `flags.degraded` is
  `true` and `status.degradedReason` / ctl `status.degradedReason` is `hw_timeout` (other reasons:
  `hw_open` = the open failed, `hw_failed` = mid-stream fallback). A late open is closed when it
  returns. After one timeout the process uses software only (the stuck call may still hold the
  device); `hw.openTimeouts` in `hello` / `status` counts them (probe included). At most one helper
  exists: if a session was stopped while opening, the next open waits for that helper, but not past
  the timeout counted from its start. A stop during the open opens no software decoder.
- **Caps after hardware was switched off** (open timeout, or an abandoned hardware session, §4):
  `hello`, `status`, `info` and the preflight then report `h264:"sw"`, `hevc:"none"` (`"sw"` with
  `--sw-hevc`), no `msdk` / `hevc` in `caps`, `hw.ok:false`, `hw.reason:"hw_timeout"`. HEVC is refused
  with `unsupported_video_codec`; only the session that hit the timeout ends with `decoder_init` /
  `hw_timeout`. `degradedReason` is `hw_timeout` in both cases. `hello` comes once per connection, so
  Core asks ctl `status` again at every `sources.find`.
- **Tested** only in Docker against `test/fake_msdk.c` (FAKE library: decodes with libavcodec
  behind the MSDK API, can fail on init, VA init or after N frames, with or without an HEVC
  plugin, and can hold N frames back like a full DPB: `FAKE_MSDK_DPB`). Whether the unit's real library behaves the same is **unverified on car**.

## 5. Clock (ADR-0004, changed in 0.1.4)

The media clock is `pos = media_anchor + (now_mono − mono_anchor)` while `Playing`, frozen otherwise. It is
the timeline: the sound joins the picture. The UI still forwards MediaPlayer's `currentItemTime` as `clock
{elapsedMs, monoMs, fileId?}`, but a reading can only correct the clock within these limits. Up to 0.1.3
every reading was trusted: a stopped MediaPlayer kept answering with the same time, the UI stamped it with
a fresh `monoMs`, and the picture jumped back once a second.

With `fileId`, `elapsedMs` is the raw time inside that file (audio position = `startMs + elapsedMs`);
without it, film time. `monoMs` is the CLOCK_MONOTONIC ms at which `elapsedMs` was true. Checks run in this
order; the first that fails is the reply's `why`:

| `why` | Ignored because |
|---|---|
| `state` | not Playing |
| `time` | `monoMs` more than 50 ms ahead of or 2000 ms behind the player's clock (another clock, or a tick stuck in a queue) |
| `file` | unknown `fileId`, or a file from before the last seek |
| `repeat` | `elapsedMs` not greater than the last accepted reading of that file |
| `far` | drift over ±1000 ms |
| `budget` | the corrections of this file in that direction (back or forward) would exceed 1500 ms in total |

- Accepted and drift ≤ 120 ms: nothing moves. 120-1000 ms: the clock is re-anchored. A reading that passes
  `repeat` is remembered even if it is then `far` or `budget`.
- So one file can hold the picture back, or pull it ahead, by at most 1.5 s in total, whatever MediaPlayer reports.
- Ticks without `fileId` follow the same rules under one record of their own, reset by open and seek.
- Reply `data {applied, why?, driftMs?}` (`driftMs` = audio position − player clock before any correction,
  once the file is known). `status.clock {applied, ignored, state, time, file, repeat, far, budget, backMs}`.
- `rebuffer`: the UI's sound is about to run out. Playing → Buffering with reason `audio_low` if the
  video lead is below the start threshold, the queue is not full and the input has not ended; otherwise
  `applied:false` and the film goes on.
- `audioPlayer {state: playing|paused|stopped|error}` records what the MediaPlayer reports
  (`status.audioPlayer`). It does not change the player state: the UI maps MediaPlayer errors and
  interruptions to `pause` / `suspend` (ADR-0020, PLAYER_CLIENT §2.2).
- `offset {ms}` (±500) shifts video against the clock (positive = video later).
- That Node 8 `process.hrtime()` reads the same clock on Linux is INFERRED. The gap when MediaPlayer opens
  the next file is **unverified on car**.

**pcm session (0.1.7, §4.3b): audio-master clock.** While the writer plays a device (`status.pcm.clock:"pcm"`),
every delay reading gives the heard film position `heard = w_end − delay` at the CLOCK_MONOTONIC time read right
after the call. The clock follows it: a difference above `max(80 ms, 2 periods)` on **two readings in a row**
moves the clock there at once (a snap, `snaps`), a smaller one moves it 1/8 per reading (`driftMs` is the last
difference). Otherwise (no device, paused, failed, stuck, stalled, after the sound's end, or a device that takes
sound faster than real time) the free monotonic clock of 0.1.6 runs (`clock:"mono"`), so the picture never
waits for the sound. In a pcm session `clock` replies `{applied:false, why:"route"}` and `rebuffer` is
`bad_state` / `route`. `offset {ms}` is unchanged.

### 5.1 Driving modes (ADR-0020)

The player has no notion of speed or gear; the UI's park gate decides and the player follows:

| Mode | UI sends when leaving the parked state | Player behaviour |
|---|---|---|
| Пауза (default) | `video {on:false}`, `pause` | frames stop at once, clock frozen, sound stays in the store |
| Только звук | `video {on:false}` | clock runs on and `audioCut` works, no decoding; decoder closed after 60 s; `video {on:true}` when parked again shows the current frame (resync, no audio gap) |
| Видео в движении (armed while parked) | nothing | video continues; arming and consent live in Core/UI |

Video starts **off** for every session and goes off on UI disconnect (fail closed).

## 6. State machine

States: Idle, Resolving, Connecting, Buffering, Ready, Playing, Paused, Seeking, Reconnecting, Ended,
Error, Suspended. Orthogonal flags (in `state` and `flags` events): `videoGated` (video off),
`reconnecting` (link down, retrying), `degraded` (hardware expected but software decoding, §4.4).

Transition table (`src/state.c`; `test/test_state.c` checks every state × event pair; "=" means
accepted without a state change, e.g. `play` while buffering only records the intent; any pair not
listed is refused with `bad_state` and changes nothing):

| From | Event → To |
|---|---|
| Idle | open → Resolving; stop = |
| Resolving | resolved → Connecting; fail → Error; stop → Idle; play/pause = |
| Connecting | connected → Buffering; net_lost → Reconnecting; fail → Error; stop → Idle; play/pause = |
| Buffering | buffered_ready → Ready; buffered_play → Playing; buffered_pause → Paused; pause → Paused; play =; seek → Seeking; net_lost → Reconnecting; suspend → Suspended; fail → Error; stop → Idle |
| Ready | play → Playing; pause → Paused; seek → Seeking; suspend → Suspended; fail → Error; stop → Idle |
| Playing | pause → Paused; play =; seek → Seeking; underrun → Buffering; net_lost → Reconnecting; eos → Ended; suspend → Suspended; fail → Error; stop → Idle |
| Paused | play → Playing; pause =; seek → Seeking; suspend → Suspended; fail → Error; stop → Idle |
| Seeking | seek = (coalesced); seek_done → Buffering; play/pause =; fail → Error; stop → Idle |
| Reconnecting | net_back → Buffering; seek → Seeking; play/pause =; fail → Error; stop → Idle |
| Ended | seek → Seeking; stop → Idle |
| Error | stop → Idle |
| Suspended | resume → Paused; suspend =; timeout → Idle; fail → Error; stop → Idle |

Who fires what: ctl (`open`, `play`, `pause`, `seek`, `stop`, `suspend`, `resume`; `timeout` from
the 10-min suspend timer), demux (`resolved`, `connected`, `buffered_*`: picture **and** sound ahead ≥ `--buffer-ms`
(10 s, capped at ¾ of the queue time cap) or EOF or queue full; after `--buffer-soft-wait-ms` (8 s) in
Buffering, `--buffer-soft-ms` (5 s) of picture is enough (slow link, sound with a hole or an early end; also
checked by the control thread while the demuxer waits for the network);
the first one is `buffered_ready`
when `autoplay:false`), `underrun` with reason `audio_low` from `rebuffer`, vout (`seek_done`, `underrun`, `net_lost`, `eos`), source (`net_back`), any
thread (`fail`, always preceded by an `error` event). `open` in a non-Idle state stops the session
first. Additions to PLAYER_RESEARCH §6: seek is also accepted in Buffering, Reconnecting and Ended;
`resume` is a new command (Suspended → Paused, never straight to Playing).

## 7. Control protocol (proto 1)

Two Unix stream sockets, JSON lines (UTF-8, one object per line, ≤ 64 KiB; longer closes the
connection), one client each (a second one is closed), every outgoing line carries a
per-connection `seq`, unknown fields are ignored. Client contract: [PLAYER_CLIENT.md](PLAYER_CLIENT.md).

| Socket | Option (default) | Peer | Mode |
|---|---|---|---|
| `player.sock` | `--socket` (`/run/cinedrive/player.sock`) | `--peer-uid` (app uid; default own euid) | `--socket-mode` 0600 / 0660 |
| `player-ctl.sock` | `--ctl-socket` (`/run/cinedrive/player-ctl.sock`) | `--ctl-peer-uid` (Core uid; default own euid) | `--ctl-socket-mode` 0600 / 0660 |

`SO_PEERCRED` uid must match or the connection is closed unread. Handshake: `hello {proto:1}`
first; on `player.sock` anything else replies `hello_required`, on `player-ctl.sock` it gets
`{"ev":"error","code":"proto"}` and the connection is closed; a different `proto` gets the `proto`
error and a close on both. Session events (`state`, `time`, …) go to the UI socket only.

`hello` event (both sockets): `{proto:1, version, caps:["sw","mp_audio","sessions","audio_cut","audio_langs","audio_tag"(,"audio_transcode")(,"audio_quiet")(,"pcm_out")(,"car_card")(,"msdk")(,"hevc")],
codecs:{h264:"hw"|"sw", hevc:"hw"|"sw"|"none"}, hw:{ok, reason, api:"<major>.<minor>", openTimeouts},
pcm:{ok, reason, routes:["media_sink","carlife"], smartxGid}}` (0.1.7: `pcm_out` while libasound is loaded and PCM
not switched off, `reason` `alsa_load` | `alsa_symbols` | `env` | `open_timeout` | `alsa_stuck`)
(§4.4; the current caps, not the start-up ones; `openTimeouts` since 0.1.3: hardware probes/opens that
hit the watchdog, > 0 = software only).
Core passes `codecs` to the Source Selection Engine.

Replies: `{"ev":"reply","id":<echo or null>,"ok":bool,"err"?,"detail"?,"data"?}`. `id` is optional,
an integer 0..2^32−1. Generic errors: `bad_json` (with the parser reason), `bad_request` (detail names
the field), `unknown_cmd`, `not_implemented`, `bad_state`, `hello_required`.

**`player-ctl.sock` (Core)**

| Command | Fields (validation) | Reply `data` |
|---|---|---|
| `session.open` | `session` 32 lowercase hex (required); `url` 1..2048 `http://` without userinfo (required; `bad_url` with detail `userinfo` / `https_unsupported` / `scheme` …; an absolute path only with `--allow-local-files`); `auth {user ≤128 without ':', password ≤256}`; `title` ≤ 512 (ignored); `ttlMs` 1000..600000 (60000); `audioTag` (0.1.6, cap `audio_tag`) base64 ≤ 54616 chars of one ID3v2.3 tag ≤ 40960 bytes (§4.3 "Car media display"; else `bad_request` / `audioTag`) | `{expiresInMs}`; `bad_state` / `sessions_full` above 64 live sessions; the same token again replaces the entry |
| `session.revoke` | `session` | `{revoked: bool}` |
| `status` | – | `{state, sessions, version, decoder:"none"\|"sw"\|"hw", degraded, degradedReason:string\|null, caps, codecs, hw}` (`version`, `decoder`, `degraded*` since 0.1.3) |

**`player.sock` (UI)**

| Command | Fields (validation) | Notes |
|---|---|---|
| `open` | `session` 32 hex (required); **`url` refused** (`bad_request` / `url`); `startMs` int 0..864e6; `autoplay` bool (true); `audioTrack` int 0..63 (the n-th audio stream = 0-based position in `info.audio`, **not** `info.audio[].index`) or `"auto"`; `audioLangs` array of ≤ 8 codes of 2..16 `[A-Za-z0-9_-]` (0.1.5, cap `audio_langs`, §4.3; used only without a track number; older players ignore it); `title` ≤ 512 (ignored); `audioRoute` `"mediaplayer"` (default) or `"pcm"` (0.1.7, §4.3b; accepted even without libasound) | unknown, expired, revoked or used token → `bad_session`; the token is used up by this call whatever happens next |
| `play`, `pause`, `stop`, `suspend`, `resume` | – | `bad_state` per §6 |
| `seek` | exactly one of `ms` int 0..864e6 or `deltaMs` int ±864e6 | clamped to [0, duration]; `deltaMs` during a seek counts from its target |
| `video` | `on` bool (required) | park gate / drive lock (the UI decides; fails closed: default off) |
| `clock` | `elapsedMs` int ≥ 0, `monoMs` int ≥ 0 (required), `fileId` int ≥ 0 | §5; `data {applied, why?, driftMs?}` |
| `audioCut` (0.1.4) | `aheadMs` int 0..5000 (200), `minMs` int 0..60000 (3000); quiet switch (cap `audio_quiet`): `quietFromMs`, `quietToMs` int 0..864e6 (`quietToMs` ≥ `quietFromMs`), `holeMs` int 0..60000 (clamped to 50..3000), all three or none | §4.3; `data {fileId, path, startMs, untilMs, dueMonoMs, posMs, bytes, final, tagBytes?, capped?, switchMs?, switchDueMonoMs?, quietDb?, quietWhy?}`; `tagBytes` (0.1.6) only with `session.open audioTag`, the ID3 tag in front of the frames, not counted in `bytes` (§4.3 "Car media display"); `capped` when the cut ended at `--cut-max-bytes`; `switch*`/`quietDb` when a quiet switch was found, else `quietWhy` if it was asked; `minMs` does not apply at the end of the film |
| `rebuffer` (0.1.4) | – | §5; `data {applied}`; `bad_state` when not Playing; `bad_state` / `route` in a pcm session (also `audioCut`) |
| `audioOut` (0.1.7, cap `pcm_out`) | `on` bool (required); `route` `media_sink` \| `carlife` (required with `on:true`, else `bad_request` / `route`) | §4.3b, PLAYER_CLIENT §2.0; `data {state}` at once, the outcome as `audioOut` events; `off`: `{state:"off", writtenMs, xruns}`; `bad_state` / `route` outside a pcm session, `bad_state` / `state` for `on:true` in Ended, Error or Suspended |
| `carCard` (0.1.7, cap `car_card`) | `fromMs` int 0..864e6 | §4.3b; `data {path, lenMs, bytes, tagBytes, capped}`; `bad_state`, `internal` / `audio_file` \| `audio_write` |
| `audioPlayer` | `state` `playing` / `paused` / `stopped` / `error` | §5 |
| `offset` | `ms` int −500..500 | §5 |
| `status` | – | `data`: state, posMs, durationMs, bufferedMs, videoOn, flags, queue {pkts, bytes, ms, eof, capBytes}, audio {files, bytes, storeMs, storeBytes, leadMs}, frames {decoded, shown, dropped, decodeErrors, lastShownMs}, mgvfSeq, offsetMs, decoder, decoderOpen, degradedReason (string or null, 0.1.3), audioPlayer, clock (§5), version (0.1.3), caps, codecs, hw; 0.1.7: `route` `"pcm"` \| `"mediaplayer"`, `pcm` (PLAYER_CLIENT §2.0; `null` outside a pcm session) |
| `quit` | – | stops the session and exits 0 |
| `selectAudio`, `stats` | – | `not_implemented` |

Events (UI): `hello`; `reply`; `state {state, from, reason, flags}` (one per transition); `flags
{flags}` (when `videoGated` / `reconnecting` / `degraded` change); `info {durationMs, container,
video {codec, profile, w, h, fps, decoder:"hw"|"sw", pixfmt}, audio [{index, codec, channels,
default, selected, lang, title?}], subs []}` (`title` since 0.1.5; `subs` is always empty: the player shows no subtitles) (always before any codec refusal); `video {w, h, path,
matrix:"bt709"|"bt601", range, fill:false}` (at the first frame and on any geometry/colour change);
`time {posMs, durationMs, bufferedMs}` (≤ 4/s while playing,
coalescable); `error {code, retriable, detail?}`; `progress` (0.1.3, below).
`audioOut {state, route, device, reason?, err?, bufferMs?, periodMs?, lock?}` (0.1.7, pcm sessions; states and
reasons in PLAYER_CLIENT §2.0). `audioFile` and `audioAppend` are no longer sent (0.1.4). `bufferedMs` is the video lead.

**`progress` event (0.1.3, additive)**: `{ev:"progress", stage, attempt, waitedMs, bytes, percent?}`
while the session waits, at most one per `--progress-ms` (500 ms, i.e. ≤ 2/s), coalescable (a newer
one replaces a queued one; `time` events are coalesced separately):

| Field | Type | Meaning |
|---|---|---|
| `stage` | `"connecting"` \| `"reconnecting"` \| `"buffering"` | `connecting`: state Resolving or Connecting; `reconnecting`: `flags.reconnecting` is set (any state but Idle/Error/Ended); `buffering`: state Buffering without a lost link |
| `attempt` | int ≥ 1 | HTTP request attempt of the current wait (1 = first try; grows with every retry of an outage) |
| `waitedMs` | int ≥ 0 | connecting: since `open`; reconnecting: since the outage began; buffering: since Buffering began |
| `bytes` | int ≥ 0 | body bytes received in this session |
| `percent` | int 0..99 | buffering only: picture and sound buffered / start threshold (`--buffer-ms`) |

A UI built before 0.1.3 ignores it (unknown event). The error that may end the wait is the usual
`error` event (§4.1 for the `network` detail format). When the container has no duration, `durationMs` is
left out of `info` and `time` and is `null` in the `status` reply (it was `-1` before; the client
contract only allows a value ≥ 0).

Error codes: `bad_url` (detail `https_unsupported`, `scheme`, `userinfo`, …), `bad_session`,
`auth` (HTTP 401), `source_refused` (HTTP 403, e.g. TorrServer `MaxSize`), `source_gone`, `network` (retriable), `unsupported_video_codec` (detail = codec name, or
`<codec> <pixfmt>` for 10-bit / 4:2:2), `unsupported_audio_codec` (detail = codec name or
`aac <reason>`), `decoder_init` (detail e.g. `hw_failed` when hardware failed and no software path
exists), `out_of_memory`, `internal`, `bad_media` (detail `container`, `probe`, `no_video`) and
`bad_request`. Details never contain URLs, credentials or titles.

## 8. Memory bounds

| Buffer | Default cap | Option |
|---|---|---|
| Video packet queue | 300 s, 192 MiB, 24000 packets (300 s at 60 fps fits; checked before each read, so it can exceed by one packet). Before the quiet switch: 90 s, 64 MiB, 8192 | `--vq-max-ms`, `--vq-max-bytes` |
| … when memory is shorter | 64 MiB while `MemAvailable` < 1500 MB; 16 MiB while < 600 MB or unreadable (checked at open and every 5 s; a smaller cap at once, a larger one only 100 MB above its threshold; one log line per change). Packets already queued stay until played | `--mid-mem-mb`, `--low-mem-mb` (0: no checks, always `--vq-max-bytes`) |
| AAC store (RAM) | 32 MiB (300 s of 5.1 AAC at 640 kbit/s fits), kept 5 s behind the position | `--audio-max-bytes` |
| Audio files (tmpfs on the car, 64 MiB) | newest two, each ≤ 24 MiB of sound + the ID3 tag (≤ 40 KiB) | `--cut-max-bytes` |
| PCM ring (0.1.7, pcm session) | `--pcm-ring-ms` 3000 + 300 ms kept behind, 1024-frame S16 stereo slots: about 630 KB | `--pcm-ring-ms` |
| Compressed sound before the decoder (pcm session) | 32 MiB or the video queue's time cap (its own field: the AAC store's cap never changes it) | `--pcm-rawq-max-bytes` |
| AVIO buffer | 64 KiB | – |
| HTTP buffer | 64 KiB (+16 KiB header cap) | – |
| Probe | 5 MiB / 3 s | – |
| Event ring | 256 events; a new `time` replaces any queued one (newest wins); when full, a queued `time` goes first, then the oldest event | – |
| Client output buffer | 1 MiB, then the client is dropped | – |
| Decoder (software) | libavcodec, 2 frame threads | `--threads` |
| Decoder (MSDK) | NV12 surfaces suggested + 4, ≤ 96 MiB (else software); bitstream buffer ≤ 8 MiB; one I420 copy frame | – |
| Idle decoder | closed after 60 s with video off | `--idle-close-ms` |
| Sessions (Core) | ≤ 64 live tokens, ≤ 600 s each, purged on every lookup | – |
| Socket input | one line ≤ 64 KiB per socket | – |

Measured in Docker on the laptop (not the car), 107 MiB 30 Mbit/s 720p clip, 0.1.4: peak RSS
120.6 MiB + 0.56 MiB of audio files with the default 64 MiB queue (limit in the test: 320 MiB together),
72.7 MiB with a 16 MiB cap, 60.6 MiB with 4 MiB. The test does not fill the 16 MiB AAC store.
With the 192 MiB default (2026-12-11, same clip, Docker): the whole 30 s clip is queued (92.6 MiB), peak RSS
163.3 MiB + 0.91 MiB of audio files; 64 MiB cap 120.6 MiB, 16 MiB 72.1 MiB, 4 MiB 60.2 MiB. A full 192 MiB queue
was not measured (the clip is smaller); expect about 70 MiB + the queue + the AAC store.

Why the larger queue (after 0.1.6, owner's car report: a dropout of about half a second at the end of every audio
file): a cut holds the sound from the position to the newest packet read, so its length is how far the demuxer is
ahead, which the queue caps set. With 64 MiB and a 10-25 Mbit/s film that was 20-50 s, so the MediaPlayer's switch
time came every 20-90 s. 192 MiB is 60-150 s at those rates and 300 s for lighter files: fewer switches, each one put
in a quiet place (§4.3). The platform has about 5.6 GB RAM and about 2 GB available (MGU_COMPATIBILITY, reported
by RideTube); the 192 MiB step applies only with 1.5 GB available. Not measured on a car.

## 9. Test results (real output, laptop, Docker linux/amd64)

**0.1.4 final sound code (2026-12-07)**: dev build `integration: pass 61, fail 0 (462.3s)`; `CD_PLAYER_SANITIZE=1`:
`integration: pass 61, fail 0 (469.8s)`; release build, second run: `integration: pass 61, fail 0 (448.8s)`. The first
release run failed 42 cases that timed out waiting for their clips; the cause is unknown and it did not repeat.

**0.1.4 finished audio files and clock limits, first round (2026-12-06, exit 0)**: dev build ctest 7/7, `integration: pass
59, fail 0 (437.7s)`; `CD_PLAYER_SANITIZE=1`: 7/7, `integration: pass 59, fail 0 (441.4s)`. New tests, with printed values:
`frozen_clock_never_holds_picture` (the same MediaPlayer time with a fresh `monoMs` every 500 ms: film
10.02 s in 10.02 s, about 300 frames, no step back; video on and off, with and without `fileId`);
`slow_and_wild_clock` (MediaPlayer at half speed holds the film 1.41 s in total; jumps of ±5 s move nothing);
`cut_is_complete_and_starts_at_position`, `consecutive_cuts_join`, `cut_after_seek_between_keyframes`,
`cut_errors`, `cut_stale_when_the_state_changes` (shim with a slow `write`), `slow_link_soft_start_and_rebuffer_rules`
(Playing 8.0 s after Buffering began), `audio_short_or_with_a_hole_never_sticks`,
`audio_store_cap_never_stops_the_picture`, `low_memory_cap`, `seek_cut_stop_stress`. Nothing here ran on a car.

**0.1.3 review fixes (2026-12-06, exit 0)**: dev build ctest 7/7, `integration: pass 47, fail 0
(243.4s)`; `CD_PLAYER_SANITIZE=1`: 7/7, `integration: pass 47, fail 0 (244.7s)`. The release build was
not re-run for these changes yet. New: `net_timeouts` (206 header then close: 3 to 5 connections in a
3.5 s budget, one lost / back pair; the budget ends a 60 s header wait);
`msdk_stuck_probe_starts_in_software`, `msdk_stuck_open_drops_hevc`, `msdk_stop_during_open`,
`abandoned_sessions_restart_the_process` (exit 3); and, so that ASan sees the lifetime code,
`msdk_late_open_is_closed` and `abandoned_session_is_freed_when_it_ends` (hung close and hung decode
that return while the next session plays). FAKE libraries only, nothing on a car.

**0.1.3 network/watchdog changes (2026-12-06, all exit 0)**: dev build ctest `100% tests passed, 0
tests failed out of 7` (new `net_timeouts`: first-header wait vs. idle, header never sent, session
deadline, mid-body stall, connection refused, retry budget kept across reads with fail-fast,
open deadline), `integration: pass 41, fail 0 (216.3s)`; `CD_PLAYER_SANITIZE=1`: 7/7 and
`integration: pass 41, fail 0 (222.6s)`; release build (gcc 7.5, unit tests incl. `net_timeouts: 33
checks, 0 failed`, audit PASS) and `test_release.sh`: Debian 12 `pass 41, fail 0 (211.9s)`,
Ubuntu 18.04 `pass 41, fail 0 (176.6s)` (FAKE-MSDK tests skipped there, as before). New tests,
printed values: header after 29.8 s (30 s server delay), session played, 60 `progress`
{connecting} events, min gap > 0.3 s; never-sent header with `--open-timeout-ms 8000
--http-header-ms 3000`: error after 8.0 s, 2 attempts, detail `no_headers head 0`; mp4 tail that
never answers with `--net-retry-ms 4000`: error after 4.1 s, detail `no_headers tail 3641267`
(one budget, not one per FFmpeg re-read); slow link: buffering percent `[21, 40, 56, 72, 90]`;
FAKE stuck hardware open with `--hw-open-timeout-ms 2000`: software after the watchdog,
`degradedReason hw_timeout`, `hw.openTimeouts 1`, the next open skips hardware; FAKE stuck
`MFXClose` with `--stop-timeout-ms 1500`: stop answered after 1.5 s, Idle reported, `session.open`
answered at once, a fresh player played the next session. All Docker with FAKE servers/libraries;
**nothing here is measured on the car** (TorrServer's header delay is the car-side diagnosis, not
re-measured).

Run on 2026-12-06 (all exit 0). The numbers below are from the re-run after the 0.1.0 QA fixes
(incremental MSDK drain, `monoMs` bound, `degraded` semantics, decoder pointer detached under the
lock, `cd_wipe` of the request buffer); the printed values not repeated here did not change in a
meaningful way from the first run.

**Dev build** `sh native/player/test/run_docker.sh` (Debian 12, gcc 12.2, FFmpeg 5.1.9 shared):

- ctest: `100% tests passed, 0 tests failed out of 5` (state, json, adts, mgvf, http_url).
- integration: `integration: pass 32, fail 0 (152.8s)` (first run before the QA fixes: 31 tests,
  141.6 s). Printed values from the first run: HTTP link
  dropped by the test server: back after 3.02 s, played on to Ended; 107 MiB clip, 16 MiB queue
  cap: queue 16.1 MiB, peak RSS 72.1 MiB; 4 MiB cap: 4.1 MiB, peak RSS 60.1 MiB; video on at
  2564 ms: first frame +3 ms from the clock; video on at 12841 ms (after the last keyframe):
  −8 ms, 215 frames to the end; 512 KiB-capped 206 responses: 7 requests, Ended at 9981 ms, 300
  frames; `stop` during a hung DNS lookup answered in 0.00 s; MPEG-TS: 300 frames, decoder sw;
  FAKE MSDK: first frame vs testsrc2 t=0 Y 0.27, worst block 3.17, U 0.36, V 0.37, FAKE library
  counters `frames=182 resets=1 busy=1 moresurf=1`; FAKE hardware failure after 40 frames: 298
  frames shown in total (software fallback). Re-run: FAKE MSDK holding a 16-frame DPB: `300 shown,
  300 decoded, last 9967 ms`, Ended reached (the pre-fix drain hung in Playing on the same test:
  `timeout waiting for state Ended`, posMs 25087 of 10000).
- Earlier runs (2026-12-05/06) measured 29.5-32.2 frames/s for 30 fps clips over 2 s windows and
  a 1080p full-range → 720p scale keeping Y 16..228 (same as ffmpeg's own scale).
- `CD_PLAYER_SANITIZE=1` (ASan + UBSan, `-fno-sanitize-recover=all`, LeakSanitizer): ctest 5/5,
  `integration: pass 32, fail 0 (156.5s)`; any sanitizer finding aborts the player and the tests assert exit code 0 for
  every player process; the RSS limit is skipped (ASan RSS is about 326 MiB).

**Release build** `sh native/player/release/build.sh` (Ubuntu 18.04.6, gcc 7.5.0, glibc 2.27,
FFmpeg 5.1.11 static): C unit tests 5/5 with gcc 7.5; audit `PASS`: max `GLIBC_2.17` ≤ 2.27,
NEEDED `libc.so.6 libdl.so.2 libm.so.6 libpthread.so.0`, PIE, BIND_NOW, RELRO, NX stack, no RPATH,
no protocol/encoder/audio-decoder symbols, `CONFIG_GPL/NONFREE/VERSION3 0`, allow-listed
components present. Binary 3 844 312 bytes, SHA-256 `8df23bde…c2ca8ede` (after the QA fixes;
the first build was `d00c0357…d355d486`). The packaging audit
`python3 -I release/elf_audit.py program dist/cinedrive-playerd-x86_64` accepts it (exit 0).

**Lease DNS** (2026-12-06, after adding `src/dns.c`):

- Dev build `sh native/player/test/run_docker.sh`: ctest `100% tests passed, 0 tests failed out of
  6` (new `dns`: lease parsing, query/response wire format incl. CNAME chains, loops, forward
  pointers, every truncation; FAKE loopback DNS servers: dead/SERVFAIL/silent servers skipped,
  a reply with another id ignored, NXDOMAIN final, overall timeout, abort within 300 ms, lease
  re-read with a cache dropped on a server change); `integration: pass 34, fail 0 (158.2s)`. New
  integration test `lease_dns_resolves_stream_host`: a FAKE lease (pretty-printed, an IPv6 entry
  first) and a FAKE DNS server; the stream host is `media.fixture-slow-dns.invalid`, on which the
  LD_PRELOAD shim's `getaddrinfo` would hang for 30 s, and plays in 0.12 s (so the system resolver
  is not touched); `Host` keeps the name; a seek reconnect uses the cached answer; an unknown name
  ends in the retriable `network` error with the lease miss logged; the log holds no path/query.
- `CD_PLAYER_SANITIZE=1`: ctest 6/6, `integration: pass 34, fail 0 (161.7s)`.
- Release build: unit tests 6/6 with gcc 7.5 (`test_dns: 79 checks, 0 failed`), audit `PASS`
  (max `GLIBC_2.17`, NEEDED unchanged), binary 3853032 bytes, SHA-256 `9e5fc124…c4164033`.
- `test_release.sh`: Debian 12 `integration: pass 34, fail 0 (152.3s)`; Ubuntu 18.04 (glibc 2.27,
  no shims; the lease test then uses `media.fixture-lease.invalid`) `integration: pass 34, fail 0
  (123.1s)`. `sh tests/e2e/run_docker.sh` with this binary: `e2e: pass 19, fail 0`.
- Not on a car: that uid 3942 may read `/run/mgu-uplink/lease.json` and send UDP to its servers is
  from the mgu-uplink README, not measured.

**Release binary under test** `sh native/player/release/test_release.sh`:

- Debian 12 dev image with the FAKE MSDK and slow-DNS shims: `integration: pass 32, fail 0 (148.5s)`.
- Plain Ubuntu 18.04 (`ldd (Ubuntu GLIBC 2.27-3ubuntu1.6) 2.27`), no shims (the three shim tests
  report "skipped" and pass trivially, the HEVC hardware part likewise): `integration: pass 32,
  fail 0 (119.1s)`. So the release binary loads and plays on glibc 2.27 with the unit's loader
  path (a symlink to Ubuntu's loader inside the container). Not on a car.

What the integration tests cover (32 tests): protocol validation (hello gate, bad JSON, ids, field types and
ranges, unknown/not-implemented commands, 64 KiB line limit, second client, peer uid, proto
mismatch); MP4 and MKV: info event, states Resolving → Connecting → Buffering → Ready, no frames while
video is off, MGVF header (magic, version, 1280x720, nslot 3, BT.709 limited, reserved zero, slot =
seq mod 3, file size), first-frame pixel check, ~30 fps, `time` events, pause stops frames and the
clock, seek while paused shows the target frame and moves the position, relative seek, play to
Ended, final audio event, ADTS validity (sync, lengths, 48 kHz stereo, duration), audio restart at
the seek point, stop releases the MGVF/media/source fds and removes the session dir; autoplay +
a chain of cut files that covers the film to its end; BT.601 SD and 1080p → 1280x720 cap; HEVC, H.264 10-bit, AC-3 refusals (codes,
details, `info` first, no audio written); garbage → `bad_media`, missing → `source_gone`, mid-file
damage plays on; HTTP Range playback with moov at the end (tail range), backward seek = new range,
host-only logs; HTTP 401 / wrong password / 404 / https; drop + outage → reconnect flags → Ended;
server down → `network` after the retry budget; bounded queue and RSS; suspend / resume / suspend
timeout; client loss → paused + video off, then stopped; `clock` re-anchor above 120 ms only.
Added after the review: video on mid-play (current frame, no Buffering, audio untouched; paused
video off/on; after the last keyframe); the AAC store trimmed 5 s behind the position,
newest two files kept; short 206 responses (server caps each range at 512 KiB); 1080p
full range through the scaler (header, event and pixels); hung DNS (test-only LD_PRELOAD shim
`fake_slow_dns`) does not block `stop` or a new `open`; strict option parsing (exit 2); a
world-readable pre-existing frame file is refused; a missing session or media
dir and a full tmpfs are `audioCut` errors while the film goes on. Added for 0.1.0: `ctl_sessions` (Core socket strict
hello, `session.open` field checks incl. userinfo and bad `auth`, single use, expiry, revoke,
`bad_session`, `open {url}` refused, Basic credentials from the session reach the server, caps in
hello/status); `ctl_peer_uid_is_checked`; `mpegts_playback`; `msdk_hardware_path_fake` (FAKE MSDK:
caps, frames and pixels, seek = Reset, drain, close, `degraded:false`);
`msdk_failure_falls_back_to_software` (init failure at probe with reason, failure after 40 frames
mid-stream); `hevc_gate` (refused without a hardware path, plays on the FAKE HEVC plugin, `--sw-hevc`);
`driving_mode_audio_only_and_idle_close` (ADR-0020 «Только звук» and «Пауза»);
`clock_with_file_id_and_audio_player` (also: `monoMs` from another clock, from the future, 5 s old
or 0 is ignored; 1.5 s old is used). Added after the 0.1.0 QA review:
`msdk_drain_returns_a_full_dpb` (FAKE MSDK holding 16 frames: all 300 frames decoded and shown,
Ended reached with video on; the old single-call drain hung in Playing on this test) and
`degraded:false` on a software-only machine (`mpegts_playback`). Unit: `test_mgvf` covers mode 0660 on create, refusal of
"other" bits, and owner checks (euid / allowed peer uid / other uid, as root in Docker).

## 10. Unverified, gaps and TODOs

**Unverified on car** (needs the car, see the checklist): that the release binary loads on the
unit (glibc 2.27, loader path); everything about MSDK/VA-API (library ABI, HEVC plugin, render node
access for the player uid, real `DecodeFrameAsync` behaviour: the loop was only run against
`fake_msdk.c`); software decode CPU on Apollo Lake; the renderer accepting our MGVF file
(owner/mode U-V4); the MediaPlayer playing our ADTS files, their rotation gap and the clock path;
end-to-end A/V offset; memory on the unit; network behaviour through mgu-uplink, including the
lease DNS path (§4.1: lease file readable by uid 3942, UDP to the lease's servers allowed).

0.1.7 PCM (§4.3b), **unverified on car**: whether `media_sink` or `carlife` is audible and with what latency; the
media_sink lock name (INFERRED) and owner; whether filling all 8 channels of media_sink is right (bass or centre);
the real libasound's timing (delay granularity, xruns) and CPU on the Apollo Lake; that SmartX accepts a second
writer next to the car card's MediaPlayer. Tested only with `fake_asound.c` and alsa-lib's `file` plugin.

Gaps:

1. No RAM ring cache; no redirects; no chunked bodies; no keep-alive; no TLS (`https://` refused:
   Core must hand out `http://` TorrServer URLs).
2. HTTP read stalls are not distinguished from slow servers beyond the 15 s timeout; a 200 without
   `Content-Length` that closes early is taken as the end of the file (§4.1). An abandoned DNS
   lookup keeps its thread until libc returns.
3. `stop` joins the session threads. Every wait in them honours abort (≤ 200 ms slices, DNS helper,
   libavformat `interrupt_callback`); a libavcodec or MSDK call in progress (one frame) is not
   interruptible. Not proven for every FFmpeg code path.
4. Video resync after `video {on:true}` mid-play (and after a hardware fallback) re-reads up to one
   GOP + the queue window (up to 300 s or 192 MiB since the quiet switch; 90 s or 64 MiB in 0.1.4-0.1.6) from the source; a user seek also drops
   the whole queue. The resync decodes up to one GOP without showing. Video on in
   `Ended` shows nothing.
5. Audio: `Playing` does not wait for `audioPlayer: playing`;
   `selectAudio`, `stats` not implemented; no ID3/iTunes tags in the ADTS files; non-AAC audio is
   turned into AAC since 0.1.6 (§4.3a; ALAC, WMA and other rare codecs are still refused). That MediaPlayer plays
   a finished cut file to its end is **unverified on car**; so are the CPU of the audio thread on the Apollo Lake,
   the level of the downmix in the cabin and DTS-HD (only plain DTS fixtures exist: FFmpeg cannot write DTS-HD).
   A 6-channel track without a channel layout is taken as 5.1 (index 3 = LFE, dropped).
6. Seek: no `seek_slow` cap for MKV without Cues; an in-flight network retry delays a seek until it
   ends (abort is only checked for `stop`).
7. MSDK: system-memory surfaces only (no video-memory / VA surface path, so one NV12 → I420 copy
   per frame); a stream that changes resolution mid-way (`MFX_ERR_INCOMPATIBLE_VIDEO_PARAM`) is
   treated as a hardware failure and continues in software; the HEVC plugin lookup follows the
   dispatcher's `plugins.cfg` format, unverified against the unit's file.
8. Fuzzing of the JSON reader and the ADTS/HTTP parsers (ARCHITECTURE §4.2, Phase 10) not done; unit
   tests and sanitizer runs only.
9. The dev Docker image is pinned by tag (`debian:bookworm`); the release image is pinned by digest
   but its apt packages float within Ubuntu 18.04 (versions recorded in BUILDINFO).
10. Release binary size 4.9 MiB stripped since 0.1.6 (3.7 MiB before the audio decoders, the AAC encoder and libswresample; the HEVC decoder is about a quarter); dropping it is a
    configure change if the unit has no HEVC path at all.

## 11. Release build (ADR-0023, ADR-0006)

`sh native/player/release/build.sh` (Docker, linux/amd64) → `dist/` (git-ignored):

| File | What |
|---|---|
| `cinedrive-playerd-x86_64` | stripped release binary (PIE, debuglink to the `.debug` file) |
| `cinedrive-playerd-x86_64.debug` | separate debug info |
| `cinedrive-playerd-BUILDINFO.txt` | versions of the toolchain packages, base image digest, toolchain image id, FFmpeg version + hash + configure line, the exact compile and link lines |
| `cinedrive-playerd-audit.txt` | output of `audit_elf.sh` |
| `cinedrive-playerd-objects.tar` | our object files (deterministic tar), to relink against a modified FFmpeg |
| `ffmpeg-5.1.11.tar.xz` | the exact FFmpeg source the binary was built from |
| `ffmpeg-5.1.11-CONFIGURE_LINE.txt` | FFmpeg's own record of its configure line (`FFMPEG_CONFIGURATION`) |
| `LICENSE.FFmpeg-LGPL-2.1.txt` | FFmpeg's `COPYING.LGPLv2.1` |
| `cinedrive-playerd-SHA256SUMS` | SHA-256 of all of the above |

Steps:

1. **Source**: `release/ffmpeg.lock` pins FFmpeg 5.1.11 (`https://ffmpeg.org/releases/ffmpeg-5.1.11.tar.xz`,
   SHA-256 `e64f1d22416723f672da97db6f962d04e778f1826e46992d7ae10314d09ec999`, release-key
   fingerprint and provenance note in the file) and the base image `ubuntu:18.04@sha256:152dc042…`.
   The tarball is fetched once (or `CD_FFMPEG_TARBALL=path`), the hash is checked on the host and
   again inside the image; a mismatch deletes the file and stops.
2. **Toolchain image** (`release/Dockerfile`, tag = FFmpeg version + hash of Dockerfile, configure
   script and lock): Ubuntu 18.04 = glibc 2.27, gcc 7.5, binutils 2.30, nasm; FFmpeg built static
   with `release/ffmpeg_configure.sh`:
   `--enable-static --disable-shared --enable-pic --disable-everything --disable-autodetect
   --disable-programs --disable-doc --disable-network --disable-debug --disable-avdevice
   --disable-avfilter --disable-postproc --enable-avformat --enable-avcodec --enable-avutil
   --enable-swscale --enable-swresample --enable-demuxer=matroska,mov,mpegts
   --enable-parser=h264,hevc,aac,ac3,dca,mlp,mpegaudio,opus,vorbis,flac --enable-decoder=h264,hevc
   --enable-decoder=ac3,eac3,dca,truehd,mp3float,mp2float,opus,vorbis,flac,aac
   --enable-decoder=pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_u8,pcm_bluray
   --enable-encoder=aac --enable-bsf=h264_mp4toannexb,hevc_mp4toannexb,aac_adtstoasc`. No protocols, one
   encoder (FFmpeg's AAC), the audio decoders of §4.3a (0.1.6, ADR-0004 revision 3: the owner's decision; AC-3
   and DTS patents expired per the owner, not legal advice), never `--enable-gpl`,
   `--enable-nonfree`, `--enable-version3`.
3. **Build** in a throwaway container (`release/in_container.sh`, source via `docker cp`): gcc 7.5
   with `-O2 -fPIE -fstack-protector-strong -D_FORTIFY_SOURCE=2 -Werror`, linked
   `-pie -z relro -z now -z noexecstack --as-needed`, interpreter `/lib/ld-linux-x86-64.so.2`
   (the unit's loader path, MGU_COMPATIBILITY §1), against the static `libavformat.a libavcodec.a
   libswresample.a libswscale.a libavutil.a` and `-lm -lpthread -ldl`. Not fully static: `dlopen` of the unit's
   MSDK and libva needs the dynamic loader. The C unit tests are built and run with the same
   toolchain.
4. **Audit** (`release/audit_elf.sh`, before and after stripping): ELF64 x86-64, PIE, interpreter,
   highest `GLIBC_` version ≤ 2.27, no libstdc++ symbols, NEEDED ⊆ {libc, libm, libpthread, libdl,
   librt}, no RPATH/RUNPATH, BIND_NOW, RELRO, non-executable stack, `CONFIG_GPL/NONFREE/VERSION3 0`, and
   the FFmpeg components are **exactly** the allow-list (decoders, the one encoder `aac`, demuxers, parsers,
   bsfs; no muxer, protocol, device, filter or hwaccel), checked twice: in the unstripped binary's symbol table (where
   `aac_latm` and `mpegtsraw`, defined in the same files but never registered, are accepted) and in
   FFmpeg's `config.mak`; swresample on, avfilter/avdevice/network off. Any failure stops the build (0.1.6: the
   audit's exit code is checked; up to 0.1.5 a `| tee` hid it). `test_audit.sh` then proves that one extra
   hwaccel, filter, encoder, device demuxer or protocol in a test ELF, and one extra hwaccel, filter, indev or
   encoder line in a copy of `config.mak`, each fail the audit. `test_atrans` runs with gcc 7.5 against the
   release FFmpeg too.
   **glibc floor of 0.1.6: exactly `GLIBC_2.27`** (0.1.5: 2.17). The audio code pulls libm's float functions
   `expf`, `logf`, `powf`, `log2f`, `exp2f` at their 2.27 versions. Still within the rule (≤ 2.27), but with no
   margin: the unit's glibc 2.27 is VERIFIED only through its `libdl-2.27.so` (MGU_COMPATIBILITY §1), so "the
   player starts at all on the unit" is the first car check of 0.1.6 (CAR_TEST_PLAN, PLAYER_CHECKLIST §1).
5. **Release test** (`release/test_release.sh`): the whole integration suite (§9) against the
   release binary in the Debian 12 dev image (with the FAKE MSDK and slow-DNS shims) and, without
   the shims, in a plain Ubuntu 18.04 container (glibc 2.27) to prove the binary loads and plays
   there. That image has no ffmpeg: the AAC cuts its tests make are kept (`--keep-cuts`) and measured in
   a third step in the dev image (`--measure-kept`), so sync and sound on glibc 2.27 are checked too (0.1.6).

**Relinking** (LGPL-2.1 §6): build FFmpeg (modified or not) with the configure line from
`ffmpeg-*-CONFIGURE_LINE.txt` in a glibc ≤ 2.27 userland, unpack `cinedrive-playerd-objects.tar`
and run the link line from `BUILDINFO.txt` with your `lib*.a`. Our source is MIT and public as well.

**Reproducibility**: two builds on 2026-12-06 (about 45 minutes apart, same inputs and cached
toolchain image) gave byte-identical `cinedrive-playerd-x86_64`, `.debug` and objects tar
(`d00c0357…`, `d5c716d3…`, `d306aabf…`); only `BUILDINFO.txt` differs (build time). The
rebuild after the QA fixes (new source, so new hashes) was not repeated for reproducibility. A fresh
toolchain image pulls Ubuntu's current 18.04 packages, whose versions are recorded in BUILDINFO.

**Car-side** (not this area): the unit file, uids, tmpfs, sockets and the MGVF pre-creation belong
to the supervisor (ARCHITECTURE §3); the tool package (`release/build.py --player`) ships the
binary as `bin/cinedrive-playerd`. Whether the binary runs on the unit is **unverified on car**
(checklist §1).
