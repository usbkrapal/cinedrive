# ADR-0007: Provider model — user-configured parsers and TorrServer, no preset sources

- Status: Proposed
- Date: 2026-12-05
- Related: [API_COMPATIBILITY.md](../API_COMPATIBILITY.md) §1-8; [FEATURE_PARITY.md](../FEATURE_PARITY.md) §5.2

## Context

- Product rule: ship no preset content sources, servers, keys or credentials; no scraping of streaming
  sites.
- Lampa ships hints and rewrites (`jacred.xyz` → `jac.red`, `parser.js` lines 109-110) and TorrServer
  has a built-in rutor scraper (`/search/`). VERIFIED, FEATURE_PARITY key facts.
- Verified contracts: Jackett JSON `/api/v2.0/indexers/{all|id|status:healthy}/results` (key only in
  query `apikey`/`passkey`), JacRed Jackett-compatible endpoint (+ `/api/v1.0/conf` probe), Prowlarr
  `/api/v1/search` (`X-Api-Key` header), TorrServer MatriX JSON action API and `/stream`. VERIFIED,
  API_COMPATIBILITY §1-4.

## Decision

- One `ParserProvider` interface; adapters `JackettJsonAdapter` (Jackett and JacRed, auto-tagged by
  `jacred:true`), `ProwlarrAdapter`, optional `TorrServerSearchAdapter` (`/torznab/search` only;
  TorrServer's built-in rutor `/search/` is not exposed). No Torznab XML adapter in v1.
- All provider lists and TorrServer entries are **empty by default**; the user types URL and key/
  credentials. Settings validate with a probe (TorrServer: `/echo` then `/settings {action:get}` must
  contain `CacheSize`; JacRed: `/api/v1.0/conf`; Jackett/Prowlarr: a minimal search).
- TorrServer: MatriX only, detected by probing. Add by magnet/infohash first; Basic auth on every request
  including `/stream`; `save_to_db` default false; torrents tagged with CINEDRIVE data.
- Results normalized to `SourceResult` (infohash-first merge, probe-derived fields over title guesses,
  per-field confidence).
- Secrets (API keys, proxy URLs with keys, Basic credentials) never logged, never sent to other origins.
- Contract tests run against a local fake server with synthetic fixtures; live tests only against the
  user's own servers with URLs typed at runtime.
- No other content sources (no online cinemas, no balancers, no plugins).

## Consequences

- First run is empty until the user configures sources; onboarding must explain this.
- Behaviour across forks/versions handled by probing, not version numbers.

## Alternatives considered

- Bundled default parsers/servers (Lampa-like): violates the product rule. Rejected.
- Plugin system for sources: remote code and preset sources risk. Rejected.
