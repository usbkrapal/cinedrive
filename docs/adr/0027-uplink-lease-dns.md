<!-- SPDX-License-Identifier: MIT -->
# ADR-0027: Core resolves names through the mgu-uplink lease; network failures keep their cause

Status: accepted (0.1.2). Car evidence: none measured by CINEDRIVE (see Context).

## Context

First car test of 0.1.1 (BMW iDrive 7 MGU, reported by a human): Settings → TorrServer by IP
address passed «Проверить»; TMDB and a JacRed parser by host name both showed «Сервер недоступен».
Core used Node's default `dns.lookup` (getaddrinfo → the head unit's `/etc/resolv.conf`).

mgu-uplink (mgu-store `native/mgu-uplink`, README and `state.go`) routes registered uids (Core 3941,
player 3942) to the internet, leaves the unit's resolver alone, and states that the unit's resolver
does not reach the internet: allowed processes resolve names themselves through the `dns` servers of
the lease, `/run/mgu-uplink/lease.json` (`0644` in a `0755` folder, present only while online,
`{interface, ip, prefix, router, dns[], leaseSeconds, updated}`, rewritten on every link change).
Only IPv4 leaves through the uplink. RideTube (`uplinkLookup`), mgu-updater (`lookupVia`) and
mgu-media-client do the same on Node 8 in real cars.

The 0.1.1 error path also lost the cause: `provider_errors.fromTransport` kept only `ENET`, the
`tls` flag never reached `toIpcError`, `settings.test` mapped every network failure to
`unreachable`, and http.js judged TLS by a regex over the message, which includes the host name.

## Decision

1. Every outbound request of Core goes through `packages/networking/http.js` with
   `lookup` = `packages/networking/uplink_dns.js` (dns.lookup-compatible, Node 8): lease DNS
   servers (`ip` or `ip:port`, IPv4) through `dns.Resolver.resolve4`, one Resolver per server per
   query (Node 8's c-ares waits 5 s per server before trying the next): server 1 at once, the next
   when the previous failed or after 1.5 s; NXDOMAIN is final; deadline 4 s + 1.5 s per extra server
   (at most 8 s); every Resolver of a finished query is cancelled; cache by TTL
   clamped to 30 s..5 min, stale answers up to 10 min after a failure, one query per host at a time,
   lease re-checked (stat ≤ 1/s) and a changed lease switches the servers, empties the cache and
   closes idle keep-alive sockets. No lease or no usable entries → system resolver (desk, Docker,
   LAN). IP literals and `localhost` bypass. When lease DNS fails for another reason than "no such
   name", the system resolver is tried once (1.5 s). TLS `servername` stays the URL host;
   `ecdhCurve: 'auto'` (Node 8 otherwise offers only P-256; tested on 8.9.4 and 8.16.2 in Docker).
2. No fixed public resolver or DNS-over-HTTPS fallback (would be a preset host, ADR-0007 spirit).
   Exception since [ADR-0031](0031-tmdb-official-host-and-dns.md): the TMDB hosts, when the user turns on
   «Другой DNS для TMDB».
3. Errors keep a plain cause code (`/^[A-Z0-9_]{1,40}$/`) plus `tls`/`dns` flags from transport to
   ProviderError to the contract: `settings.test` status `dns`, `cause`, `clockSuspect`; error code
   `dns`; `net.state` `reason/cause/cached/clockSuspect`; `diag.status.net` details; `diag.net`.
   Contract API 1.1.0 (additive, CORE_API.md §2.1). TLS is classified from the error code; only a
   code-less error is judged by its message with host names removed.
4. A certificate date error with the clock before `BUILD_FLOOR` (packages/core/clock_floor.js,
   moved with each release), or any `CERT_NOT_YET_VALID`, is flagged `clockSuspect`.
5. Transport retries skip TLS failures and `ENOTFOUND`.

## Consequences

- Names work on the car when mgu-uplink is online (UNVERIFIED ON CAR until a human re-tests).
- `cinedrive-playerd` (uid 3942) resolves TorrServer host names through the same lease itself
  (`native/player/src/dns.c`: A records only, at most 4 servers, 1.5 s then 3 s per server, the
  system resolver as fallback, `--dns-lease` option). Core keeps passing host names to the player
  unchanged.
- A 1.0 UI rejects a 1.1 `settings.test` reply with status `dns` as `bad_reply`; app and Core are
  released together (the `mgu-repo.json` version pin), see CORE_API.md §2.1.
- When mgu-uplink is not installed or offline, behaviour is as in 0.1.1, now reported as `dns`.
