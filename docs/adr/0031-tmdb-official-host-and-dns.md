<!-- SPDX-License-Identifier: MIT -->
# ADR-0031: TMDB only at its official hosts; optional lookup of those hosts at Quad9

- Status: Accepted (owner request 2026-12-07)
- Date: 2026-12-07
- Supersedes: the custom TMDB addresses of [ADR-0008](0008-tmdb-key-handling.md) and the risk "Custom API
  base" of [ADR-0026](0026-built-in-tmdb-key.md); [ADR-0027](0027-uplink-lease-dns.md) decision 2 ("no fixed
  public resolver") for the two TMDB zones, only when the user turns the switch on.

## Context

Settings → TMDB had two address fields (`tmdb.apiBase`, `tmdb.imageBase`). The built-in key went to whatever
address was there, so anybody could enter their own server and receive it. The fields existed for places
where TMDB does not open. Part of those cases is DNS: the provider's resolver, or TMDB's own DNS, answers with an
address that does not lead to the site (none, `0.0.0.0`, `127.0.0.1`).

## Decision

1. **No address setting.** Both keys are gone from the contract, the UI, export, import and reports.
   `settings.set` refuses them, an import skips them, a stored value is never read and is removed from
   `config.json` on load (a file of a newer schema is not rewritten, and not used either). Cached answers and
   pictures of a former custom address have other cache keys and are never served.
2. **Lock at the request layer** (`packages/providers/tmdb/tmdb_hosts.js`): every TMDB request passes
   `onlyHost()`: exactly `https://api.themoviedb.org` (or `https://image.tmdb.org` for pictures, without a key),
   port 443, no userinfo. Redirects are not followed by the transport; a redirect to another origin is refused;
   an answer from another host is refused. A caller cannot add a CA, an agent or a resolver. TLS checks stay on.
3. **Mocks** (e2e, simulator demo): the process that starts Core loads `dev/tmdb_mock_preload.js` with
   `node -r`. It sends the two hosts to an https loopback mock. Core has no option for it. The file is in no
   package (`release/build.py` takes the require closure of `services/` and `packages/`), the launcher builds
   argv and the environment itself, and the preload exits (78) next to a built-in key file unless the
   starting process sets `CINEDRIVE_DEV_TMDB_MOCK_WITH_PACKAGE_KEY=1`. Tested.
4. **Switch «Другой DNS для TMDB»**, `tmdb.dns`: `auto` (default, as before) or `quad9`. With `quad9`, names under
   `themoviedb.org` and `tmdb.org` and the CNAME targets they lead to are looked up at Quad9, for Core's TMDB
   API and picture requests only (`packages/networking/tmdb_dns.js`, `quad9_dns.js`). No resolver address can
   be typed.
   - DNS over HTTPS to 9.9.9.9 and 149.112.112.112 by address, certificate checked for `dns.quad9.net`; then
     plain DNS on port 53 at the same servers. At most 4 s in all. Quad9 answers DoH only over HTTP/2
     (HTTP/1.1: status 505, measured 2026-12-07), so Node's `http2` is used; without it, plain DNS.
   - IPv4 only; private, loopback, `0.x` and other non-public addresses are dropped. TTL cache 30 s..5 min.
   - Quad9 fails: the normal lookup is used, the cause is shown in the test row, at the switch and in
     Diagnostics, and Quad9 is left alone for 30 s.
   - Connections made with Quad9's addresses have their own keep-alive pool. A change of the switch closes idle
     sockets and the DNS connections and empties the cache.
   - A wrong address cannot receive the key: TLS is verified for the TMDB host name.
5. **Offer, never automatic.** «Попробовать другой DNS» appears on Home when no TMDB row loaded, and in Settings →
   TMDB, for DNS errors, refused, reset and timed-out connections, a certificate of another site, and
   answers of only `0.x`/`127.x` (cause `EDNSBLOCK`, set only after the request failed). Not for "no route".
   The same offer is there after the first-run wizard. In motion it follows the settings lock (ADR-0020).
6. Contract API 1.3.0. Removing two settings keys would be a major change by CORE_API §2.1; app and
   service are released together (version pin), so `PROTO` stays 1.

## What this does not do

**The built-in key is not a secret.** It is in the public release package `cinedrive-d@<version>.tgz`, and
whoever downloads it can read the key. The same holds for root on the head unit, for other uids there (file mode
0644), and for anybody who changes Core's code. This ADR closes one way: sending the key to another server through
the app's settings, files, IPC or a redirect. Only a relay of the owner's, with the key on that server, would keep
it private.

The switch does not help when TMDB's address itself is blocked, or when the connection is cut by host name
(SNI). With plain DNS the provider can read and change the question; with DoH it sees only that Quad9 is asked.
Quad9 sees the car's public address and the names of the TMDB hosts.

## Consequences

- Users of their own TMDB proxy lose it.
- Unverified on a car: whether mgu-uplink lets uid 3941 reach 9.9.9.9 on 443 and 53, and whether the head unit's
  Node 8.16.2 (OpenSSL 1.1.1t by the owner's report; our Docker image has 1.0.2s) has a working `http2`.
- Node 8 prints one `ExperimentalWarning` for `http2` in the service log.

## Alternatives considered

- Keep the fields but never send the built-in key to them: users without their own key get nothing, and the
  form still invites typing a stranger's address.
- `dns.setServers()` for the whole process: would change parsers and TorrServer too.
- A free choice of resolver: an address field again. Quad9 is the owner's choice.
