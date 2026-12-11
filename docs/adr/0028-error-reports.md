<!-- SPDX-License-Identifier: MIT -->
# ADR-0028: Error reports «Сообщить разработчику» through an owner-controlled relay to Telegram

- Status: Accepted (owner decision 2026-12-06: Telegram); revision 2 2026-12-11 (the error rule)
- Date: 2026-12-06
- Related: [ADR-0026](0026-built-in-tmdb-key.md) (build-time injection into the service package),
  [ADR-0021](0021-core-api-contract-v1.md) (contract v1; this adds API 1.2.0),
  [ADR-0027](0027-uplink-lease-dns.md) (`diag.net`, causes).

## Context

After the first car test the owner needs failure details from the car without a laptop. The app has
no network (only Core has), there is no browser on the head unit, and the owner's rule is: **never embed
hidden credentials in the app**. A Telegram bot token inside the package would be such a credential
(anyone could unpack it and post as the bot).

## Decision

1. **Path.** UI → Core (`report.preview`, `report.send` on `core.sock`) → HTTPS `POST <relay>/report`
   (JSON) → the owner's relay, a Cloudflare Worker (`relay/report-worker/`) → Telegram `sendDocument`
   to the owner's chat. The relay holds `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` as Worker secrets;
   the app and Core know only the relay URL, which is not a secret. The relay validates the schema
   (`relay/report-worker/src/validate.js`, `schema.md`), caps the size (64 KiB), rate-limits and
   scrubs again before anything reaches Telegram (relay details: `relay/report-worker/README.md`).
2. **Relay URL delivery (like ADR-0026).** The GitHub repository **variable** (not secret)
   `CINEDRIVE_REPORT_URL` is passed by `.github/workflows/release.yml` to the step that runs
   `release/build.py`, which writes `files/services/cinedrive-core/report_relay.json`
   `{"schema":1,"url":"https://…"}` into the `cinedrive-d` package only (mode 0644; provenance records
   `reportRelay: {present}`). `https` only, no userinfo, query or fragment; a malformed value fails the
   build; an empty variable gives a release without reports (a warning in the workflow, not an error).
   Core reads it with `packages/core/report_relay.js`; on the desk `CINEDRIVE_REPORT_URL` in the
   environment is used when the file is absent (the launcher on the car rebuilds the environment).
   `.github/workflows/report-relay-deploy.yml` deploys the Worker and can set the variable.
3. **Consent.** Nothing is sent automatically. `report.preview` composes the report and returns the
   exact JSON text; the UI shows it and only the user's «Отправить» calls `report.send {reportId}`,
   which sends exactly the held bytes. The screens offering the button are not available while
   driving (UI park gate); Core does not read vehicle signals.
4. **Content (Core).** Versions (app from the UI, Core, player hello version, node, openssl,
   platform), `diag.status` without values of keys, passwords or logins, non-secret scalar settings
   (bool/enum/int; base URLs only as `custom`/`default`), parsers and TorrServers as `{type, enabled,
   scheme, host: lan|ip|name, port, apiKeySet / authSet}` (no URLs), `diag.status.net` and the last
   error per service, the error being reported (code, cause, screen, operation, time, the failing
   item's title, the message the user saw), park / driving mode / screen from the UI, the last 200
   Core log lines from an in-memory ring (`createLogRing`, already redacted by
   `packages/log/redact.js`) and up to 80 UI log lines. No watch history or library entries (counts
   only), no magnets, no info-hashes.
5. **Redaction (Core).** Every string goes through `packages/core/report_compose.js` `scrubber`:
   literal masking of every secret setting value and login and of the built-in TMDB key in every form
   it can take in a line (as is, JSON-escaped once and twice, `\uXXXX`-escaped, percent-encoded in
   either case and with strict encoding, form-encoded with `+`; also `login:password`, plain and
   base64). Revised in 0.1.4: values shorter than 8 characters without unusual symbols are masked only
   where they can be the credential (whole words in free text; next to `user`/`login`/`password` or in
   `user:pass@` when the value is also a word of our own log texts), never inside JSON keys, fixed codes
   or the sound summary. Before that, a short login that was part of common words cut up field names in
   the first car report and could be guessed from what was left. One-label host names (`nas`) follow the
   same rule; 1-character values are not masked. Then the log redactor again; magnets (also percent-encoded),
   `urn:btih:` / `urn:btmh:` masked; URLs reduced to `scheme://[lan|ip|name][:port]/…` (official TMDB
   hosts keep host and path); configured host names, bare IPv4 and IPv6 addresses (also bracketed with
   a port) and host names the text marks as hosts (DNS errors, `host`/`hostname` fields, redirects,
   `name:port`) replaced by their kind; 64/40-hex and 32-base32 info-hashes in any case, also glued to
   `_` or letters, masked; control characters removed. Proven with FIXTURE secrets in `packages/core/test/report.test.js`.
6. **Size.** Body ≤ 48 KiB (the relay accepts 64 KiB): the oldest Core log lines go first (down to the
   newest 50), then UI lines (down to 20, or to the sound summary at the end when it is longer), then the rest; the preview reply (the body as a JSON string)
   stays under the 64 KiB IPC line. `truncated: true` marks a cut report.
7. **Offline.** Network failures, timeouts, 408, 429 and 5xx keep the report in
   `<state>/reports/<reportId>.json` (0600, at most 5, oldest dropped, 30 days max). Re-sent on Core
   start (after 30 s), when `net.state` turns `ok`, and every 10 min while something waits, each report
   not more often than `min(6 h, 1 min × 2^attempts)`. 404 / 405 (wrong relay address, Worker
   removed) also keep it, with a warning in Core's log. Other 4xx are final (`rejected`). The relay
   de-duplicates by `reportId`.
8. **Contract 1.2.0** (additive): `report.preview`, `report.send`, `report.pending`, event
   `report.changed`, `diag.status.reportRelay` / `reportsPending`, cap `report`
   ([CORE_API.md](../CORE_API.md) §9.2).

## Relay (`relay/report-worker/`)

9. **Endpoint.** One route: `POST /report`, `Content-Type: application/json`, body ≤ 64 KiB (checked on
   `Content-Length` and while reading), request schema v1 in
   [`relay/report-worker/schema.md`](../../relay/report-worker/schema.md) (strict top level, strict
   `versions` / `error` / `logs`, bounded free-form `status` / `net` / `lastErrors` / `drive`).
   Answers: `200 {ok:true, id}` (`id` = the client's `reportId`; `duplicate:true` when already
   delivered), `400 bad_json | bad_schema {field, reason}`, `404`, `405`, `413`, `415`,
   `429 rate_limited {scope, retryAfter}` + `Retry-After`, `502 upstream` (Telegram failed),
   `503 not_configured`, `500 internal`. No CORS headers (browsers are not clients); `OPTIONS` is 405.
10. **Telegram.** One `sendDocument` (multipart) per report to `TELEGRAM_CHAT_ID`: an HTML caption
    (versions, origin, error code / cause / message / screen / operation / title, error time, report
    time, id; every value clipped, control characters removed, then `& < > "` escaped; ≤ 1024
    characters) and the whole report as `cinedrive-report-<id>.json`. The bot token is only in the
    request URL; no URL, request or Telegram error text is logged or returned.
11. **Defence in depth.** Before forwarding, the relay scrubs every string outside `reportId`,
    `createdAt`, `versions` again: magnets, `urn:btih:`/`urn:btmh:` values, 64/40/32-hex runs
    (info-hashes, TMDB-key shape) and 32-char base32 runs in any case, also glued to `_`/`-`, Telegram bot tokens, URL userinfo, `key/token/password/…=` query values,
    `Bearer` / `Basic` values. The caption says how many fragments it hid. Core's redaction (5.) is the
    primary control; this only catches what slipped through.
12. **Rate limits.** Per client network 5 per UTC hour and for everyone 50 per UTC day (Worker vars
    `RL_PER_IP_HOUR`, `RL_GLOBAL_DAY`), fixed windows in one SQLite-backed **Durable Object**
    (`ReportGate`, binding `REPORT_GATE`). A network is an IPv4 address or the /64 of an IPv6
    address (an IPv6 client owns its whole /64). The check-and-count runs synchronously inside the
    single DO instance, so it is atomic: parallel requests cannot pass more than the limit. (Revised
    during review: the first version kept the counters in KV, which has no atomic increment, and a
    parallel burst from one client passed in full.) The Workers Rate Limiting binding was not used: it
    only supports 10 s / 60 s periods. Networks are stored only as HMAC-SHA256 keyed with the bot
    token, 16 hex characters, for the current hour. Invalid requests and duplicates do not count.
    De-duplication in the same object: an id is "in flight" (120 s; a second request with it gets
    429 `busy`) and "seen" for 7 days once Telegram accepted the document; a failed send releases it.
    Trade-off: someone with many networks can use up the global 50/day and real reports wait (Core
    keeps up to 5 and retries); accepted for a single-owner relay, `RL_GLOBAL_DAY` is the knob.
13. **Deploy.** `.github/workflows/report-relay-deploy.yml` (manual only): unit tests → secrets present
    → `getMe` → owner chat = newest private `/start` from the owner's @username (input
    `telegram_username`, **required**: without it a stranger's `/start` could win), looked up in the
    newest 100 pending updates (`offset=-100`; fails clearly when none, or when a webhook is set) →
    wrangler from `relay/report-worker/package-lock.json` (`npm ci --ignore-scripts`, then only
    esbuild's and workerd's own binary checks) → `wrangler deploy` (creates the Durable Object by
    migration) → `wrangler secret put` for both secrets from stdin, with only the Cloudflare
    credentials in wrangler's environment → URL from the account's workers.dev subdomain →
    smoke test (`POST {}` must give 400, nothing reaches Telegram) → test message «CINEDRIVE: отчёты
    будут приходить сюда» → repository variable. `GITHUB_TOKEN` cannot write Actions variables (there
    is no such permission), so the variable is set only with an optional `REPO_VARIABLES_TOKEN`
    secret (fine-grained PAT, "Variables: write" on this repo); otherwise the run ends with a warning
    and the exact `gh variable set` command for the maintainer. `CINEDRIVE_REPORT_URL` is the Worker's
    origin (`https://cinedrive-report.<subdomain>.workers.dev`), Core appends `/report`. The release
    build and Core accept only an origin (a trailing `/report` is removed; any other path is refused,
    it would make Core POST to `<path>/report`). Core keeps a report on 404/405 (wrong address or
    Worker gone) instead of dropping it.
14. **Tests.** `node --test relay/report-worker/test/*.test.mjs` on Node ≥ 20 (MOCK fetch, a FAKE
    Durable Object runtime with storage latency for the concurrency tests, no network). The relay is
    ES-module code for Workers, outside the Node 8 tree and the main
    `npm test` discovery; it runs in the deploy workflow before deploying.

## Revision 2 (2026-12-11): the error rule, Diagnostics never drops the button silently

Owner's report from the car on 0.1.6 (human): «Отправить отчёт» was not in Diagnostics; the button must appear
in the window at any unknown error, and a known error must be shown to the user.

- Desk investigation: the 0.1.6 code, the released package and the layout (1790x638, the button fits with
  about 47 px to spare) do not hide the button while parked with Core up; Core always announces `report`.
  The button is offered only by `kit.canReport` (parked, Core up, cap `report`) and was simply left out
  otherwise. Most likely cause on the car (INFERRED, not proven; no 0.1.6 car data): the park gate read not
  parked (fail-closed: stale speed, no P, the selector provider unavailable, the first seconds after start) or
  Core was reconnecting.
- Decision 1: the button is never missing without a reason. Where it cannot be offered, a short dim line says
  why (moving with the gate's reason in words, Core not answering, a Core without reports), and the reason is
  logged. In Diagnostics the button itself is always shown (review of revision 2): its press opens the preview
  only when allowed, else it says why; the preview is never shown while the gate does not read parked.
  The rules above stay: never while moving, preview before sending, redaction in Core.
- Decision 2 (the error rule, docs/UI.md «Errors»): every error shown in a window, panel or note is KNOWN (a
  mapped code: its message, no button) or UNKNOWN (internal faults, unexpected codes, exceptions:
  «Неизвестная ошибка: <code>» plus «Сообщить разработчику»). One table (`err.*` in `cd_strings.js`), one
  helper (`kit.errorInfo`). Known errors in Sources, the player and Settings no longer offer the button; the
  manual «Отправить отчёт» in Diagnostics stays for anything else. Unknown errors shown only by a toast are
  kept for Diagnostics, whose report carries them. The screen-build error frame shows no raw exception text.
  `upstream` counts as known only with a remote HTTP status; `player_down` is unknown (CINEDRIVE's own player).
- No contract change: other screens than sources / player / settings / diagnostics send origin `diagnostics`
  with the screen in `error.screen` and `app.screen`.
- UNVERIFIED ON CAR: the dim line and the button with the real park gate.

## Consequences

- A release without the variable works; the UI shows «Отправка отчётов не настроена» and only the
  offline fallback (QR, if the UI implements it).
- The relay URL is public in the release asset, like any address; abuse is limited by the relay's
  rate limits, not by secrecy.
- Report text can contain the title of the failing item; the user sees it in the preview.
- UNVERIFIED ON CAR: Core's network uid reaching `*.workers.dev` through the uplink, and the time a
  48 KiB POST takes over the car's connection. Desk tests use a stub transport only.

## Alternatives rejected

- Bot token in the package or the app: a hidden credential (owner's rule).
- E-mail / SMTP: needs credentials too, and is blocked on many networks.
- Automatic sending on every error: no consent, and a privacy risk.
