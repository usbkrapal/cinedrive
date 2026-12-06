# ADR-0008: TMDB key handling — the user's own key, official hosts by default, no proxies shipped

- Status: Proposed; superseded in part by [ADR-0026](0026-built-in-tmdb-key.md) from 0.1.1 (the build
  carries the owner's own key; a key the user stored is used only when the build has none)
- Date: 2026-12-05
- Related: [FEATURE_PARITY.md](../FEATURE_PARITY.md) §2, §4

## Context

- TMDB keys are issued per user account after accepting the terms (TMDB Getting started). VERIFIED.
- Lampa hard-codes its own v3 key (`src/core/tmdb/tmdb.js` lines 52-55) and routes traffic through its
  own proxies/mirrors with the user's CUB email appended (`src/core/tmdb/proxy.js` lines 9-95). VERIFIED.
- TMDB terms: attribution with logo and non-endorsement notice; cache ≤ 6 months; free licence is
  non-commercial; no AI training; about 40 req/s with 429 to be honoured. VERIFIED, FEATURE_PARITY §2.
- A TMDB moderator stated servers in Russia are blocked (2022-05-09); scope INFERRED. FEATURE_PARITY §2.

## Decision

- The user enters their own TMDB credential (v3 API key or v4 read token) on first run. Nothing ships
  in the package; Lampa's key is never used.
- Stored only in Core's `config.json` (0600). Sent as `api_key` query (v3) or `Authorization: Bearer`
  (v4) only to the configured TMDB API origin. Never logged (logs show host + path without query).
- Default hosts are TMDB's official API and image hosts. Optional user-entered HTTPS "API base URL" and
  "image base URL" settings, empty by default; no user identifiers appended; the UI explains the
  privacy impact. No automatic fallback to any other host.
- Validation with one cheap call (`configuration` or `genre/movie/list`).
- Client limiter about 20 req/s, ≤ 6 concurrent, backoff on 429; cache TTL ≤ 7 days with "Clear TMDB
  cache".
- About/Credits screen with the TMDB logo (less prominent than ours) and the Terms' non-endorsement
  wording. CINEDRIVE is free/non-commercial.

## Consequences

- Catalog does not work until the user adds a key; onboarding must guide it.
- Users in regions where TMDB is blocked need their own reachable base URL; we do not provide one.
- Whether a v4 token works for every v3 endpoint used is UNKNOWN (U-T2); v3 key is the documented
  default in the settings UI until checked.

## Alternatives considered

- Ship a project key: violates the no-preset rule and makes us the operator for all users' traffic.
  Rejected.
- Ship proxies/mirrors: same, plus privacy issues. Rejected.
