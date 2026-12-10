<!-- SPDX-License-Identifier: MIT -->
# ADR-0034: https film without stops: no fsync on Core's loop while playing, the relay in its own process

- Status: Accepted for 0.1.6 (desk-tested with the real TorrServer, Core, relay and player; **not run on the car**)
- Date: 2026-12-09
- Related: [ADR-0029](0029-https-torrserver-proxy.md) (the relay), [ADR-0005](0005-storage.md) (collections,
  fsync), [ADR-0025](0025-core-implementation-0-1-0.md) (images decoded in Core, in slices),
  [ADR-0028](0028-error-reports.md) (reports). ADR numbers 0032/0033 are taken by proposals in other branches.

## Context

Car report (human, 0.1.5): the same film over https (Core relays TorrServer's TLS to the player's loopback
http) plays 5-8 s, then buffers, again and again. Over plain http (the player reads TorrServer directly) it
plays smoothly.

Desk diagnosis (not proven in the car): Core is one Node 8 event loop. While a film plays, the UI saves the
position every 10 s (`library.progress.save`): `timecodes.put` + `history.put`, each a `writeSync` and a
synchronous `fsyncSync` (packages/storage/collection.js), and every 512 lines a compaction with 4 more fsyncs.
On a slow flash an fsync can take seconds; for that time the loop does nothing, so the relay neither reads
TLS from TorrServer nor writes to the player. The saves happen only while the state is Playing, so once the
player buffers they stop, the film refills, plays, saves, and the cycle repeats. Picture decoding (in 8 ms
slices), JSON, settings and reports also run on the same loop. A second possible cause, also unproven:
Node 8.16.2 with OpenSSL 1.1.1t negotiating TLS 1.3 with TorrServer's Go TLS. Rejected by the desk work:
one TCP connection being too slow, crypto CPU, TorrServer's TLS speed, logging, backpressure.

## Decision

1. **Periodic saves without fsync.** `library.progress.save` gets `durable` (API 1.4, optional, default
   true). The player screen sends `durable: false` for the save every 10 s while Playing; pause, stop, end,
   leaving the player and a re-open save durably as before. A non-durable put writes the log line
   (`writeSync`, page cache) and returns; the next durable put, `sync()` or `close()` (Core's stop) fsyncs the
   same file. Older Cores ignore the unknown field (arguments are not strict) and fsync as before.
2. **Compactions wait while a film plays or is relayed** (`packages/core/play_activity.js`): Core counts as
   playing for 30 s after a periodic save, until a durable save, and while the relay has an open relay. A due
   compaction then waits, at most until the log reaches half of its ceiling (1 MiB). Every 10 s Core checks the
   gate; once it is open it fsyncs lines that periodic saves left in the page cache and runs the deferred
   compactions (`library.maintain()`, `Collection.maintain()`). This matters for https films: the leave save
   arrives while the relay is still open (the UI saves before it stops the session), so the gate is still closed
   then, and without the timer the compaction would wait for the next film's first write and run during it. The
   selection-history record written once per film (`playok`, after 2 min of film) is also written without fsync
   when it comes from a periodic save, and its compactions wait on the same gate.
3. **Worst data loss after a power cut** (stated, not measured on the car): the positions written by periodic
   saves since the last fsync of that file. They reach the flash when the kernel writes dirty pages back
   (Linux default `dirty_expire_centisecs` 30 s plus `dirty_writeback_centisecs` 5 s, then up to 5 s more for the
   ext4 journal commit that makes the appended size durable; the car's mount options are UNKNOWN), or at the next
   durable save. Add the 10 s between periodic saves: a cut while playing may resume the film **up to about 40-50 s
   earlier** than where it was (calculated from Linux defaults, not measured; more if the car's settings differ),
   and a film started less than that before
   the cut may be missing from «Продолжить» (it appears there only after 30 s of film anyway). A torn last line
   is dropped on open (as before). Bookmarks, settings, history entries written by other paths and the pause /
   stop / leave saves stay durable. Considered: an asynchronous `fs.fsync` after every periodic save (on the
   libuv pool, not the loop); not taken now because the task asked for page cache only, it may be added later.
4. **The relay in its own process.** `packages/core/relay_host.js` forks `services/cinedrive-core/relay_main.js`
   with Core's node on the first https film (same uid; `--max-old-space-size=64`; an environment built from
   scratch with only `CINEDRIVE_LOG_LEVEL`, `CINEDRIVE_UPLINK_LEASE`, `NODE_EXTRA_CA_CERTS`,
   `CINEDRIVE_PLATFORM`; no arguments). It runs the same `stream_proxy.js` + `networking/http.js`, listens on
   127.0.0.1 only, and nothing on Core's loop (fsync, picture slices, JSON, settings, reports) can stop it.
   - Core keeps the API (`register` / `revoke` / `revokeAll` / `stats` / `close`) and the registry. Tokens and
     the TorrServer `Authorization` go only over the fork's IPC channel (a private socketpair), never in argv
     or the environment; logs from the process carry codes and numbers only and are logged again by Core.
   - If the process dies, Core starts it again (0.5 s, doubling to 30 s; reset after 60 s of good running) on
     the **same port**, handing the tokens back before it listens. The player's own reconnect (1, 2, 4, 8 s,
     then every 15 s within 120 s, Range from the byte it had) then reaches the same URL. If the port is taken,
     the reconnect fails and the UI's existing outage path prepares a new session. A token revoked (or
     `revokeAll`, e.g. the TorrServer changed) between the new process's `ready` and its start reply was in the
     copied registry; Core sends the revoke right after the reply, so the new process does not keep serving it.
   - An exit with code 0 or by SIGTERM (systemd stopping the unit signals Core and the relay together) is not a
     crash: logged at info, not counted, and the process is started again only while a film is relayed (else
     with the next film). Core's stop closes the relay host first, so a stop does not start it again.
   - If the process cannot start (fork fails, no `ready` within 10 s) or dies 5 times within 10 minutes,
     relaying moves into Core (`stream_proxy.js`, the 0.1.5 way) for the rest of that Core run, with the
     same tokens on the process's old port once the process has exited (any free port if it is taken), so the
     running film's reconnect still reaches its URL. `diag.status.relay.mode` says `child` or `core`.
   - It ends with Core: `close()` asks it to stop and kills it after 2 s; if Core dies, the IPC channel closes
     and the process exits by itself (tested with SIGKILL of a Core).
   - Memory: see "Desk results" (RSS measured); the service's MemoryLimit is 640 MiB.
   - `CINEDRIVE_RELAY_PROCESS=0` keeps the 0.1.5 way for desk comparisons (the launcher sets no such variable on
     the car).
5. **Diagnostics.** A 250 ms timer on a monotonic clock in Core and in the relay process logs
   `loop stall {ms, relays}` when it fires more than 500 ms late (at most one line per 10 s, the rest counted in
   `more`). `progress.save slow {ms, durable, relays}` when a save takes more than 200 ms. The existing
   `stream proxy relay` line gains `tls` (protocol), `cipher`, `resumed` (TLS session reused), `maxGapMs` (the
   longest wait for upstream bytes while the player was ready for them; time spent waiting for the player is
   not counted) and `kbps` (bytes over the body's time). `diag.status.relay` (API 1.4), the report's
   `status.relay` (a whitelist) and one line on the Diagnostics screen show the process, restarts, RSS, the last
   relay's TLS facts and pacing, Core and relay loop stalls and slow saves. No URL, token or secret is there.
6. **«TLS 1.2 для TorrServer»** (`torrserver.tls12`, off by default; Settings → TorrServer with a short hint):
   the relay's upstream connections use `secureProtocol: 'TLSv1_2_method'` (Node 8 has no `maxVersion`). It
   applies to the next film. For the second, unproven cause; the report shows which TLS version was used.

## Desk results

Real_chain car rig, https TorrServer, film 1.57 Mbit/s, Core's fsync slowed to 0.5-3 s, 300 s (STATUS.md "0.1.6"):

- Link 1.9 Mbit/s and the car namespace's TCP receive buffer capped at 256 KiB: **0.1.5 played 241 s and waited 59 s
  with 12 underruns** (stretches of 4-48 s, waits of 3-8 s); without the slow fsync 0.1.5 played clean; **0.1.6 played
  300 s with no underrun**, also with JPEG decodes on Core's loop, and also with only point 1 (relay inside Core).
- With Linux's default receive buffers (6 MiB) and 2.0 Mbit/s, 0.1.5 did not stutter: the kernel absorbs a 3 s block.
  So the diagnosis needs a small effective receive window or longer blocks on the car; neither is known.
- This is **consistent with** the hypothesis, not a proof of it. The rig needs tuned conditions (capped receive
  buffer, link just above the film's rate, slowed fsync), and even then the desk's play stretches (4-48 s) do not
  match the car's 5-8 s cadence. The clean 0.1.6 result follows by construction: 0.1.6 calls no fsync during play,
  so the slowed fsync has nothing to slow. Removing the modelled block removes the modelled stutter; whether fsync
  is the car's cause is decided in the car with `loop stall`, `slowSaves` and the TLS fields.
- A killed relay process was back in 0.9 s on the same port; the player reconnected by itself, the picture never stood.
- Relay process RSS 56-69 MB on Node 8.16.2.

## Consequences

- One more Node process on the car while an https film was opened (the first time); none for http films.
- A power cut while playing can lose up to about 40-50 s of position (point 3; Linux defaults, not measured).
- Not verified on the car: whether fsync is slow there at all, the fork under the launcher's environment
  (NoNewPrivs, no capabilities: fork needs none), the process's RSS on the unit, TLS 1.3 vs 1.2 with the
  owner's TorrServer.
