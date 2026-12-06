<!-- SPDX-License-Identifier: MIT -->
# ADR-0026: Built-in TMDB key, injected at release time into the service package only

- Status: Accepted (owner decision 2026-12-06)
- Date: 2026-12-06
- Supersedes in part: [ADR-0008](0008-tmdb-key-handling.md) ("the user enters their own TMDB key"; "ship
  a project key: rejected"). The rest of ADR-0008 stays (official hosts by default, limiter, cache,
  attribution, never logged).
- Numbering note: the task asked for `0021-built-in-tmdb-key.md`; 0021 is taken (Core API contract v1),
  so this is the next free number.

## Context

- Typing a 32-character key on the car's rotary/touch keyboard is the hardest step of the first run.
  The owner registered a TMDB v3 API key for CINEDRIVE itself and wants it built in.
- ADR-0007/0008 and CLAUDE.md forbid preset keys in code, config, fixtures or docs. That rule protects
  the repository and stays: the key is never in git.
- The rule against extracting other projects' keys (Lampa's key, FEATURE_PARITY §2) stays: the
  built-in key is the owner's own registration for this app and nothing else.
- TMDB terms require the attribution and the non-endorsement notice; the About screen already shows
  the current official wording in RU and EN ("This product uses TMDB and the TMDB APIs but is not
  endorsed, certified, or otherwise approved by TMDB.").

## Decision

1. **Where the key lives.** Only in the GitHub Actions repository secret `TMDB_API_KEY`, set by the
   owner. Agents never know, ask for or create it.
2. **Injection.** `.github/workflows/release.yml` passes the secret, as an environment variable, to the
   single step that runs `release/build.py` (the `cinedrive-d` tool package). That step fails when the
   secret is empty; `build.py` also refuses a non-dry-run build without `TMDB_API_KEY` or with a value
   that is not 32 hex characters, before anything is built, and never prints the value. The app package
   is built in the next step, without the secret. GitHub masks secret values in logs; no step echoes it
   or lists file contents. The build job keeps its read-only token (secrets do not change it). The
   build → publish hand-over artifact (which holds the keyed `cinedrive-d` package) is kept 1 day
   (`retention-days: 1`), not GitHub's default 90, so a failed or cancelled publish does not leave it
   downloadable for months.
3. **Form.** One generated file in the tool package:
   `files/services/cinedrive-core/tmdb_builtin_key.json` = `{"schema":1,"tmdbApiKey":"<key>"}`.
   `build-provenance.json` records only `tmdbKey: {present: true|false}`; a missing key adds
   `tmdb-key` to `incomplete`, which `publish.py prepare` refuses. `prepare` also refuses a tool package
   without the key file and an app package that contains a key file or the key bytes.
4. **Mode 0644**, like every payload file. `component.json` carries modes but no owners; the package is
   installed by root (INFERRED, MGU_COMPATIBILITY §10.4), so a Core-only mode (0600/0400) would make the
   file unreadable for Core's uid 3941. A root-side copy by the supervisor into a Core-owned file was
   considered and not done: the identical bytes are in the public release asset, so it would protect
   nothing against anyone who can download the release. Other uids on the head unit can read the file.
5. **Core.** `services/cinedrive-core/main.js` loads the file once (`packages/core/builtin_tmdb_key.js`),
   registers the value with the log redactor (`packages/log/redact.js addSecret`: every occurrence in any
   log line is replaced by `[REDACTED]`, case-insensitively, also in URL paths, besides the existing
   query masking that already hides `api_key=`), and passes it to `createCore({builtinTmdbKey})`.
   A key file that is present but damaged or unreadable is ignored (with a log warning) and reported
   as `diag.status.settings.tmdbKeyError` (`invalid` | `unreadable`), so Diagnostics and Settings say
   "damaged, reinstall cinedrive-d" instead of "this build has no key".
   - Precedence: **the built-in key wins**. A `tmdb.key` stored by a 0.1.0 install (or set by any
     client) is used only when the build has no key. `tmdb.key` stays in the contract (reads `{set}`),
     never exported (unchanged).
   - Without a built-in key and without a stored one, TMDB is `not_configured` (as before) and
     `diag.status.settings.tmdbKeySource` is `none`; the Diagnostics screen says "this build has no TMDB
     key". Values: `builtin` | `user` | `none` (new optional field, contract stays v1).
   - The built-in key goes to the configured TMDB API base like a user key did: the official host by
     default, the user's own HTTPS base when set (ADR-0008). See Risks.
6. **Dev / CI.** No secret is needed anywhere except the release build. Desk, emulator and e2e runs pass
   a FIXTURE key as `CINEDRIVE_TMDB_KEY` (read only when there is no package file; on the car the
   launcher rebuilds the environment, so it cannot come from there). Tests use MOCK servers and keys
   generated per run. `services/cinedrive-core/tmdb_builtin_key.json` is git-ignored and a test
   asserts it is not in the tree.
7. **UI.** The TMDB key item is gone from Settings → TMDB and from the
   first-run wizard (no TMDB step; the fast-path hint no longer says "TMDB key later"). The wizard now
   opens when there is no parser and no TorrServer. The Settings → TMDB note follows `diag.status`:
   built in / using the key saved by an earlier version (no built-in key) / no key in this build /
   key file damaged. A key stored by 0.1.0 is shown as a removable row («Удалить ключ TMDB прежней
   версии», only when one is stored); its value is never shown, and Core never deletes it on its own. The FAKE Core models a build with a key by default
   (`--no-builtin-key` for the other case).
8. Version 0.1.1.

## Risks

- **The key is extractable.** Anyone can download `cinedrive-d@<v>.tgz` from the public release (and the
  workflow artifact) and read the file. It is not a secret from users; it is only kept out of the
  repository, docs and logs.
- **Abuse affects everyone.** If the key is copied and abused (rate, terms), TMDB can revoke it, and then
  the catalogue stops for every installation at once. Signs: TMDB answers 401 (`settings.test` → `auth`).
- **Custom API base.** A user who sets their own `tmdb.apiBase` sends the owner's key to that host. The
  host's operator can collect it, which adds nothing to what the public package already gives away;
  restricting the built-in key to the official host would break users who rely on their own reachable
  base (TMDB is blocked in some regions, ADR-0008). Open for the owner to decide.
- **Rotation** = the owner changes the GitHub secret and publishes a new release (new version; a
  published version's bytes are never replaced). Installed versions keep the old key until updated.
  No remote key update exists and none is planned (no remote config, ARCHITECTURE §9.1).
- Whether mgu-deploy applies `component.json` modes is INFERRED; nothing here depends on it beyond
  readability for Core.

## Alternatives considered

- **User enters their own key** (ADR-0008, 0.1.0): no shared-key risk, but the hardest first-run step on
  a car keyboard; kept only as the fallback for a build without a key (stored key from 0.1.0).
- **Hex keypad** (a 16-key layout for the key): faster than the full keyboard, still 32 presses with no
  way to check them; rejected by the owner's decision.
- **QR code from the phone** (the head unit shows a QR / local URL, the phone sends the key): needs a
  local HTTP endpoint or a relay and a camera-free pairing flow; more code and more attack surface than
  a built-in key. Not now.
- **Supervisor copies the key into a Core-only file** (to get mode 0400 for uid 3941): see Decision 4.
