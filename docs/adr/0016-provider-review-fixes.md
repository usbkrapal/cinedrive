# ADR-0016: Provider client review fixes: keyed torrent links, foreign torrents, Atmos, JacRed probe

- Status: Proposed
- Date: 2026-12-05
- Related: [ADR-0007](0007-provider-model-no-preset-sources.md), [ADR-0015](0015-provider-client-details.md),
  [API_COMPATIBILITY.md](../API_COMPATIBILITY.md) §1, §4.1, §5.2, §5.3, §8, [ARCHITECTURE.md](../ARCHITECTURE.md) §9.2

## Context

A QA review of `packages/providers` found places where the code and the docs did not agree, or where
the docs allowed something that ADR-0007 forbids. This ADR records how the code now handles them.

## Decision

1. **Keyed torrent links need consent.** Jackett and Prowlarr proxy links (`uri.torrentUrl`) carry the
   indexer key in the query (`jackett_apikey=`, `apikey=`). API_COMPATIBILITY §5.2 allows the torrent
   URL as the last fallback for TorrServer `add`, but sending it gives the key to TorrServer, which is
   a different host. ADR-0007 and ARCHITECTURE §9.2 say that secrets go only to their own origin.
   - `torrserver.add({torrentUrl})` rejects a link that has a secret query parameter or userinfo
     with `CONSENT_REQUIRED`, and sends nothing.
   - It sends the link only when the caller passes `allowKeyedTorrentUrl: true`. Core sets this after
     the user agrees in the UI, either per source or as a setting that is off by default.
   - Links without a key, magnets and infohashes are not affected. Magnet and infohash are still
     preferred.
   - This is the only exception to "secrets go only to their own origin", and it needs the user's
     consent.
2. **Secrets are scrubbed from all server error text.** Servers can quote URLs from other services
   (for example, TorrServer quoting the Jackett link it failed to fetch). The text kept in
   `err.bodyText`, and copied into messages, is scrubbed of:
   - our own credentials;
   - any literal secrets given for the request (`add` passes the link it sent);
   - the values of all known secret query keys (`apikey`, `api_key`, `passkey`, `jackett_apikey`,
     `token`, `access_token`, `password`, `pass`), in `k=v` and JSON forms;
   - `Basic`/`Bearer` tokens;
   - URL userinfo.

   Scrubbing happens before the text is cut to 200 characters.
3. **TorrServer: an `add` never takes over a torrent.** Before an `add`, the client checks what is
   already on the server:
   - for a magnet or infohash it calls `get <hash>`;
   - for a torrent URL it calls `list`.

   If the hash was already there and was not ours (not in the ownership set, no `cinedrive` data
   marker), the client does not add it to the ownership set. The result carries `preexisting: true`
   and `cinedrive: false`, so `drop`/`rem`/the give-up drop in `waitForFiles` are refused or skipped.
   If the server answers with a different hash than the magnet named, nothing is claimed. If this
   check fails, the add is aborted. This extends ADR-0015 §4.
4. **Atmos is a flag, not a codec.** API_COMPATIBILITY §5.3 says that `truehd|atmos` maps to `truehd`.
   That is wrong for E-AC-3 JOC releases ("DDP5.1 Atmos"), and it would feed false codec warnings
   (#38).
   - The title parser reports `atmos: true` on its own. A SourceResult carries it as `extra.atmos`.
   - `acodec` only lists real codec names, so a bare "Atmos" with no codec gives `acodec: []`.
   - Audio channels (`5.1`, `7.1`, `2.0`) are counted only right after an audio codec word or before
     `ch`/`channels`/`кан`, so "Part 2.0" is not read as stereo.
   - The doc line in §5.3 should be updated by the docs owner.
5. **JacRed `/api/v1.0/conf` probe: header first.** §8 decision 5 prefers `X-Api-Key`; §4.1 documents
   the probe as `?apikey=`.
   - The probe first sends only the header.
   - If the server then reports `apikey: false`, it retries once with the documented query form,
     because some servers may read only the query.
   - A server that reads the header never sees the key in a URL. One that reads only the query gets
     it there, as §4.1 documents.
6. **InfoHash and magnet that disagree:** the magnet's hash wins, because the magnet is what
   TorrServer fetches. The provider's value is kept in `extra.infohashConflict`.

## Consequences

- Core must handle `CONSENT_REQUIRED` (ask the user, or offer a magnet/infohash source instead) and
  `preexisting`/`cinedrive` on the `add` result. It should not remove a preexisting foreign torrent
  after playback.
- Every `add` makes one extra request: a `get` or a `list`.
- Consumers that showed `acodec: ["truehd"]` for "Atmos" titles now get the real codec, or none.
