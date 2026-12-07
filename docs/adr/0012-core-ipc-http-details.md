# ADR-0012: Core skeleton details — IPC envelope and command names, HTTP error contract, storage files

- Status: Proposed
- Date: 2026-12-05
- Related: [ARCHITECTURE.md](../ARCHITECTURE.md) §4, §8, §9; [ADR-0005](0005-storage.md),
  [ADR-0010](0010-kit-pin-and-layout.md), [ADR-0015](0015-provider-client-details.md)

## Context

`packages/{log,networking,storage,ipc,core}` and `services/cinedrive-core` were built from a brief
that names things differently from ARCHITECTURE §4.3 and §11, and some details were left open
(message envelope, which HTTP outcomes are errors, snapshot format). This records what the code does.

## Decision

1. **Service folder** `services/cinedrive-core/main.js` (brief) instead of `services/core`
   (CLAUDE.md table, ADR-0010 mapping). Shared logic lives in `packages/core/`.
2. **IPC envelope (proto 1)**: requests are flat, `{"id":u32,"cmd":"name", ...fields}` (like the
   player spec, PLAYER_RESEARCH §7); `hello` is `{"cmd":"hello","proto","app","version"}` and is
   answered by the event `{"ev":"hello","proto","version","caps"}`; replies are
   `{"ev":"reply","id","ok","data"|"err","detail"?}`; events `{"ev","seq",...}`. Protocol violations
   (line > 64 KiB, bad JSON/UTF-8, non-object, missing `cmd`/`id`, no hello first, proto mismatch,
   hello timeout 5 s, slow consumer) send `{"ev":"error","code"}` and close. Argument errors reply
   `bad_args` with `detail` = `field: reason` and keep the connection.
   **Slow consumers** (differs from ARCHITECTURE §4.1 "coalesced when the queue is full"): while the
   socket is congested, events are queued (256 per connection). An event sent with `coalesce`
   removes the queued event of the same name and is appended at the tail, so `seq` stays strictly
   increasing on the wire (a client sees gaps, never a step back). When the queue is still over its
   cap after that, the connection is closed with `slow_consumer`; the client reconnects and
   re-reads state.
   **Request timeouts**: each request has its own cancel signal (`ctx.signal`), aborted with reason
   `timeout` when the reply `timeout` is sent, or when the connection closes. A timed-out handler
   keeps its in-flight slot (32 per connection) until it really settles, so the cap bounds running
   handlers; a handler that ignores the signal makes later requests get `busy`.
3. **Core command names** follow the brief: `settings.get/set`, `library.bookmark.add/remove/list`,
   `progress.save/get`, `health`. ARCHITECTURE §4.3 lists `library.bookmark.set/del/list` and
   `library.timecode.get/set`, and `status`; those names are replaced by these (`status` →
   `health`). `history.*`/`continue.list` are not implemented yet. `settings.set` takes `{values:{key:value}}`, all-or-nothing; secrets are
   write-only (`{set:bool}` on read; `""` clears).
4. **HTTP error contract** (`packages/networking/http.js`): `request()` resolves for every HTTP
   status (providers map 401/403/429 themselves, API_COMPATIBILITY §6). It rejects only with
   `ETIMEDOUT` (whole request incl. body), `ECANCELED`, `ETOOBIG` (decoded body > maxBytes, default
   8 MiB), `ENET` (connect/DNS/reset/TLS; `err.tls` marks certificate failures) and `EHTTP`
   (invalid options/URL, malformed response, bad/too many redirects, https→http redirect,
   unsupported encoding). `rejectUnauthorized:false` is refused; a user-supplied `ca` adds trust
   anchors with verification still on. Cross-origin redirects drop `Authorization`,
   `Proxy-Authorization`, `Cookie`, `X-Api-Key` and the query parameters `api_key`, `apikey`,
   `passkey`, `jackett_apikey`, `token`, `access_token`. `followRedirects:false` returns the 3xx
   (ADR-0015 uses this). A caller-set `Host` header is dropped on cross-origin redirects.
   `requestWithRetry` honours `Retry-After`: `0` (or a past date) retries at once; a value above
   `retryOpts.maxMs` (10 s default) is **not** retried and the 429/503 response is returned to the
   caller (no retry before the server allows it). `stream()` judges truncation on the bytes the
   socket delivered, not on what a slow consumer has read so far.
5. **Cancellation on Node 8**: a minimal token with the AbortSignal shape
   (`aborted`, `reason`, `addEventListener('abort')`), so a real AbortSignal also works later.
6. **Storage files** (refines ADR-0005): the snapshot is one JSON object
   `{"schema","collection","count","seq","records":[{"k","v","t"}]}`; log lines carry a sequence
   number `n`, and replay skips `n <= snapshot.seq`. This makes a crash between "new snapshot
   written" and "log truncated" safe, including right after a migration. Compaction moves the old
   snapshot to `.bak` first; load falls back to `.bak` + log when the snapshot is missing or corrupt.
   Corrupt files are kept aside (`*.corrupt-<ms>`), never overwritten. Every acknowledged write is
   `fsync`ed. Put lines also carry `s`, the schema the value was written with, so a fallback to an
   older-schema `.bak` migrates only values that really are older. Record order is the array/log
   order (LRU); `t` is display-only wall-clock time and never used for ordering (car clocks step).
   A failed compaction after a durable write is logged and retried on the next write; the write
   reports success. If a failed append cannot be truncated back, the collection turns read-only
   (`write_failed`) until reopened.
   Settings: a `config.json` that is corrupt or too big is kept aside; one that exists but cannot be
   read (EACCES, EIO) is left alone and `settings.set` replies `read_only` until a restart.
   Base URL settings (`jackett/jacred/prowlarr/torrserver.url`; the TMDB ones were removed by ADR-0031) refuse a
   query or fragment: keys belong in the secret `*.key` fields (ARCHITECTURE §9.2).
7. **Peer check fails closed**: without an SO_PEERCRED helper (`peer_uid.node`) the IPC server
   refuses all peers; `main.js` refuses to start on `mgu` without it or without
   `CINEDRIVE_APP_UID` (exit 78). Only `CINEDRIVE_PLATFORM=emu` serves unchecked peers (0600 socket,
   logged at WARN).
   **Socket mode and group**: Core chmods `core.sock` itself right after every `listen()` to
   `CINEDRIVE_CORE_SOCK_MODE` (`0600` default, or `0660`; anything else exits 78), so a Core restart
   needs no outside chmod and does not race the UI's reconnects. Core never chowns: the group A
   comes from the directory. The supervisor creates `/run/cinedrive` so that uid C can create the
   socket there and it gets group A: owner root, group A, mode 2770 (setgid), or C with
   supplementary group A. This refines ARCHITECTURE §3 (`/run/cinedrive/` root:A 0750, where uid C
   could not create the socket) and is the supervisor area's job; SO_PEERCRED still admits only
   `CINEDRIVE_APP_UID`.
8. **Logs**: one JSON object per line, levels TRACE..FATAL, redaction of secret-named fields,
   URLs reduced to scheme://host/path with `?[REDACTED]`, magnet links, Authorization/Cookie/
   X-Api-Key/Bearer values and `key=value` pairs. IPC logs carry command names and ids only; handler
   errors are logged without their message.

## Consequences

- The UI area must use the command names and envelope above (or a new ADR changes both sides).
- ARCHITECTURE §4.3 and §11 should point here (lead).
- Providers can rely on statuses being resolved, not rejected.

## Alternatives considered

- Reject non-2xx as `EHTTP`: loses bodies and headers providers need (`WWW-Authenticate`, 400
  messages). Rejected.
- Nested `{"cmd","args":{...}}` envelope: differs from the player protocol for no gain. Rejected.
