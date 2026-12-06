<!-- SPDX-License-Identifier: MIT -->
# CINEDRIVE report relay (Cloudflare Worker)

«Сообщить разработчику» (ADR-0028): Core POSTs a report the user saw and approved to this Worker; the
Worker checks it and forwards it to the owner's Telegram chat. The bot token and chat id live only
here, as Worker secrets; the app and Core know only the Worker's URL, which is not a secret.

This folder is **not** part of the car packages. It is ES-module code for the Workers runtime and is
tested with Node ≥ 20; the Node 8 rules of the rest of the repository do not apply here.

```
Core ──POST /report (JSON ≤ 64 KiB)──▶ Worker ──sendDocument (caption + report.json)──▶ Telegram chat
                                        │
                                        └─ Durable Object ReportGate (REPORT_GATE): rate limits, de-duplication
```

| File | What |
|---|---|
| `src/worker.js` | entry (`export default {fetch}`), routing, size cap, flow |
| `src/validate.js` | schema v1 check, defence-in-depth scrubbing |
| `src/ratelimit.js` | Durable Object `ReportGate`: atomic per-network hourly and global daily limits, de-duplication |
| `src/telegram.js` | caption (clip + escape), multipart `sendDocument` |
| `schema.md` | the request/response contract (normative) |
| `wrangler.toml` | Worker config (Durable Object binding + SQLite migration); deployed as is |
| `package.json`, `package-lock.json` | wrangler pinned to an exact version with integrity hashes (deploy only) |
| `scripts/setup.mjs` | deploy helpers used by the workflow |
| `test/*.test.mjs` | unit tests: MOCK fetch, FAKE Durable Object runtime, no network |

## Behaviour

- Only `POST /report` with `Content-Type: application/json`; anything else 404/405/415. No CORS
  headers; `OPTIONS` is 405 (browsers are not clients).
- Size: `Content-Length` > 65 536 → 413 before reading; the body is also read with a hard cap.
- Order: transport checks → configured? (secrets + `REPORT_GATE`, else 503) → read → JSON → schema
  (`schema.md`) → one atomic step in the gate (duplicate? same id in flight? limits? → count, mark
  in flight) → scrub → Telegram → gate: mark seen (or release on failure) → `200 {ok:true,id}`.
  Invalid requests and duplicates do not count against the limits. The same id sent twice at once is
  sent once; the second request gets 429 `scope: "busy"` and is a duplicate when retried.
- Telegram: one `sendDocument` with `parse_mode=HTML`. Caption ≤ 1024 characters: versions, where the
  user pressed the button, error code / cause / message / screen / operation / title, error time,
  report time, id, how many fragments the relay hid, whether logs were cut. Every value is clipped and
  stripped of control characters before `& < > "` are escaped. The file is
  `cinedrive-report-<id>.json` (the scrubbed report, pretty-printed).
- Logs (`console.log`, visible in Workers logs if enabled): one JSON line per request,
  `{evt, outcome, id}`. No IP, no body, no URL (the Telegram URL contains the token).

### Scrubbing

Core redacts before the user sees the preview (primary control, `packages/core/report_compose.js`).
The relay repeats a pattern-based pass over every string except `reportId`, `createdAt`, `versions`:
magnet links, `urn:btih:` / `urn:btmh:` values, 64/40/32-hex runs (info-hashes, TMDB-key shape) and
32-character base32 runs in any case, also glued to `_` or `-`, Telegram bot tokens, URL userinfo, values of `key/api_key/token/access_token/password/passkey/secret/sig` query
parameters, `Bearer`/`Basic` values. The owner may therefore see slightly less than the user did,
never more.

### Rate limits

- Per client network (`CF-Connecting-IP`): 5 per UTC hour (`RL_PER_IP_HOUR`). The network is the
  IPv4 address, or the **/64 prefix** of an IPv6 address (a client can use any of the 2^64 addresses
  of its own /64, so per-address limits would do nothing for IPv6). IPv4-mapped IPv6 counts as IPv4.
- Everyone: 50 per UTC day (`RL_GLOBAL_DAY`).
- 429 carries `retryAfter` (seconds to the end of the window) and `Retry-After`; scope `ip`,
  `global` or `busy` (the same report id is being sent right now).
- **Atomic:** all counters live in one SQLite-backed Durable Object (`ReportGate`, binding
  `REPORT_GATE`, name `global`). A Durable Object is a single instance with one JS thread; the
  check-and-count runs synchronously on its in-memory state and is then stored, so parallel requests
  are counted one by one and no burst can pass more than the limit (unit test: 40 parallel requests
  from one client → exactly 5 pass; 60 from many → exactly the global cap). The first version used
  KV, which has no atomic increment: a parallel burst passed in full.
- State: `{hour, ip: {<hmac16>: n}, day, dayN, seen: {<reportId>: t}, pending: {<reportId>: t}}`.
  Networks are kept only as HMAC-SHA256 keyed with the bot token, cut to 16 hex characters, and only
  for the current hour; `seen` for 7 days, `pending` for 120 s. It stays small (≤ 50 sends a day).
- Why not the Workers Rate Limiting binding: it supports only 10 s and 60 s periods.
- **Trade-off (denial of service):** the global cap protects the owner's chat, but a determined
  sender with many networks can use up the 50-per-day budget and real reports then get 429 until the
  next UTC day. Cars keep them (up to 5, retried with back-off, 30 days), so a quiet day delivers them.
  Raising `RL_GLOBAL_DAY` trades chat noise for availability.

## Deploy (owner, once)

1. In Telegram, create a bot with @BotFather and copy its token. Open the bot and send `/start`
   (the workflow finds your chat from that message; Telegram keeps it for 24 hours).
2. Cloudflare: an account with a workers.dev subdomain (open Workers & Pages once), an API token
   with **Account → Workers Scripts: Edit** (covers Durable Objects; template "Edit Cloudflare
   Workers" works), and the account id. Durable Objects with SQLite storage are available on the
   Workers Free plan (UNVERIFIED for this account: the first deploy shows it).
3. GitHub repository secrets: `TELEGRAM_BOT_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
   Optional: `REPO_VARIABLES_TOKEN`, a fine-grained personal access token for this repository with
   **Variables: Read and write**, so the workflow can set the variable itself (`GITHUB_TOKEN` has
   no permission for Actions variables).
4. Store your Telegram @username as the repository secret `TELEGRAM_OWNER_USERNAME` (a secret, not a
   workflow input: inputs of a public repository's runs are visible to everyone), then Actions →
   **report-relay-deploy** → Run workflow (the username is **required**:
   anyone who finds the bot can send `/start`, so only a `/start` from that account is accepted;
   usernames are unique and only their owner can set them). The run: unit tests → checks the token
   (`getMe`) → finds the chat (the newest private `/start` from that @username among the newest 100
   pending updates — `getUpdates` with `offset=-100`, older pending updates are dropped by Telegram;
   fails clearly if there is none or a webhook is set) → installs wrangler from `package-lock.json`
   (`npm ci --ignore-scripts`, then only `npm rebuild esbuild workerd` for their binary checks) →
   deploys (the first deploy creates the Durable Object through the migration in `wrangler.toml`) →
   sets both Worker secrets from stdin (wrangler's environment holds only the Cloudflare credentials;
   the bot token reaches it on stdin from a 0600 temp file) →
   smoke test (`POST {}` must be refused with 400, nothing goes to Telegram) → sends
   «CINEDRIVE: отчёты будут приходить сюда» to the chat → sets `CINEDRIVE_REPORT_URL`.
   The step summary shows the URL. No step prints the token; the chat id is masked.
5. If the variable was not set (no `REPO_VARIABLES_TOKEN`): `gh variable set CINEDRIVE_REPORT_URL
   --body https://cinedrive-report.<subdomain>.workers.dev` (Settings → Secrets and variables →
   Actions → Variables works too). The value is the Worker's origin without `/report`; Core appends
   `/report`. The next release build writes it into the `cinedrive-d` package (release/build.py).

Re-running the workflow is safe (same Worker and Durable Object, secrets overwritten). To update
wrangler: change `devDependencies.wrangler` (exact version), run `npm install --package-lock-only
--ignore-scripts` here, and set the same version in the workflow's `WRANGLER_VERSION` (a unit test
checks that all three agree). To move to
another chat: send `/start` from it and re-run. To stop reports: delete the Worker in Cloudflare (Core
keeps up to 5 reports and retries; they expire after 30 days) or clear the variable before the next
release.

## Tests

```sh
cd relay/report-worker && node --test test/worker.test.mjs test/setup.test.mjs    # Node ≥ 20
```

They also run in the deploy workflow before deploying. They are not part of the main `npm test`
(Node 8 tree).

## Local run (optional)

`npm ci --ignore-scripts && npm rebuild esbuild workerd && npx wrangler dev` with a `.dev.vars` file
holding `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` (never commit it); the Durable Object runs locally.
Point Core at it with `CINEDRIVE_REPORT_URL` only if it is served over https.
