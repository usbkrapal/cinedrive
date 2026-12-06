# Provider fixtures (FIXTURE, synthetic)

Everything in this folder is **synthetic test data**. It was written by hand (or by a small script) from the
response *shapes* documented in `docs/API_COMPATIBILITY.md` (TorrServer §1.3, Jackett §2.1, Prowlarr §3.1,
JacRed §4.3) and the TMDB endpoints listed in `docs/FEATURE_PARITY.md` §4. No response was captured from a
real server, no reference project was run, and nothing here names a real server, key or credential.

- Titles are public-domain films (The General, Nosferatu, Metropolis, Night of the Living Dead,
  Plan 9 from Outer Space, The Cabinet of Dr. Caligari) or invented names containing `Fixture`/`FIXTURE`.
- Infohashes are repeated digits (`1111…`, `2222…`), not real torrents.
- Keys inside proxy links (`FIXTURE-jackett-key`, `FIXTURE-prowlarr-key`) are fake.
- `{{BASE}}` is replaced by the contract mock server (`tests/contract/mock_servers.js`) with its own
  loopback origin when it serves the file. Other hosts use the reserved `.invalid` TLD.
- `_fixture` keys mark object roots as fixtures; clients ignore unknown keys. Files whose root must be an
  array or exactly `{}` (Prowlarr search, legacy TorrServer settings) carry no marker.

Folders: `ts/` TorrServer, `jackett/`, `jacred/`, `prowlarr/`, `tmdb/`, `titles/` (release-title
heuristics, §5.3), `files/` (per-file season/episode for TorrServer `file_stats`).
