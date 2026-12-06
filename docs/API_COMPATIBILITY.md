# CINEDRIVE: Provider API Compatibility

Status: draft v1 (2026-12-05). Scope: the HTTP contracts CINEDRIVE uses to talk to **user-configured** services: TorrServer (playback), and the torrent-index "parsers" Jackett, Prowlarr and JacRed (search). It also records how Lampa calls them, because Lampa is the functional reference.

CINEDRIVE ships with **no** preset servers, URLs, API keys or credentials. Every base URL and key in this document is a placeholder that the user types in. CINEDRIVE does not scrape streaming sites.

## 0. Evidence legend and sources

- **VERIFIED**: read directly in the source at the commit listed below (file and function are cited).
- **INFERRED**: follows from the code but was not executed, or depends on framework behaviour (ASP.NET Core, Go `net/http`) that was not re-read here.
- **UNKNOWN**: not answerable from the available sources. Each one is listed in section 9.

Nothing here was obtained by running any of the reference projects. All clones are treated as untrusted, read-only data.

| Ref | Local path (root = `<scratch>/cdrefs/`) | Commit (`git rev-parse HEAD`) |
|---|---|---|
| TorrServer | `YouROK_TorrServer` (shallow, single commit; `server/version/version.go` = `MatriX.152`) | `cfefc6c99699471d96d781fe3a3e30f300fc56a5` |
| Jackett | `Jackett_Jackett` | `ee02864ee230de17b97f46a578c55507b62ec8af` |
| Prowlarr | `Prowlarr_Prowlarr` | `a5cc0a70c5560b4ff1b5c4857dcab765fb8b27c2` |
| JacRed | `jacred-fdb_jacred` | `2a79eab9a48428722f72e76fde490041ffc38737` |
| Lampa | `yumata_lampa-source` | `a89cca21c4f2f700045a8a4079277bcf80aaa870` |

Paths below are relative to each repo root.

---

## 1. TorrServer (MatriX line)

### 1.1 Routing and auth

Routes are registered in `server/web/server.go` (`/echo`, line ~103) and `server/web/api/route.go` (`SetupRoute`). VERIFIED.

Auth model (`server/web/auth/auth.go`). VERIFIED:
- Auth is on only when the server runs with HTTP auth (`settings.HttpAuth`). Accounts come from `accs.db` (JSON `{"user":"password"}`) in the config directory.
- `BasicAuth()` runs on **every** request. It sets `auth_required=true` and, if the `Authorization` header exactly matches `"Basic " + base64(user:pass)`, it sets the user. It never rejects a request by itself.
- `CheckAuth()` guards the `authorized` group. Without a valid user it returns `401` with `WWW-Authenticate: Basic realm=Authorization Required`.
- The media routes `/stream`, `/play/:hash/:id`, `/playlist` and `/subs` are **outside** `CheckAuth`. They run their own checks (section 1.4).
- CORS allows all origins and the `Authorization` and `Range` headers (`server/web/server.go`, `corsCfg`). A WAF filters clients by IP, `Referer` and `Origin` (`server/web/waf`, README "WAF" section). CINEDRIVE is a native client: it should send no `Origin` or `Referer`. INFERRED: the WAF then has no header to match against, so only an IP rule can block us.

### 1.2 Endpoint table (what CINEDRIVE needs)

| Method | Path | Auth | Body / query | Response | Source |
|---|---|---|---|---|---|
| GET | `/echo` | none | none | `text/plain` version string, for example `MatriX.152` | `server/web/server.go` `echo()` |
| POST | `/settings` | CheckAuth | `{"action":"get"}` | `BTSets` JSON (contains `CacheSize`, …) | `server/web/api/settings.go` |
| POST | `/torrents` | CheckAuth | `{"action":"add","link":…,"title":…,"poster":…,"data":…,"category":…,"save_to_db":bool}` | `TorrentStatus` JSON | `server/web/api/torrents.go` `addTorrent` |
| POST | `/torrents` | CheckAuth | `{"action":"get","hash":…}` | `TorrentStatus`, or `404` with an empty body | `getTorrent` |
| POST | `/torrents` | CheckAuth | `{"action":"list"}` | `TorrentStatus[]` (`[]` when empty) | `listTorrents` |
| POST | `/torrents` | CheckAuth | `{"action":"set","hash":…,"title"?,"poster"?,"category"?,"data"?}` | `200`, empty body | `setTorrent` |
| POST | `/torrents` | CheckAuth | `{"action":"drop","hash":…}` | `200` (drops it from memory, keeps the DB entry) | `dropTorrent` |
| POST | `/torrents` | CheckAuth | `{"action":"rem","hash":…}` | `200` (removes it from the DB) | `remTorrent` |
| POST | `/torrents` | CheckAuth | `{"action":"wipe"}` | removes all torrents (never call this) | `wipeTorrents` |
| POST | `/cache` | CheckAuth | `{"action":"get","hash":…}` | `CacheState` JSON, `{}` or `404` | `server/web/api/cache.go` |
| POST | `/viewed` | CheckAuth | `{"action":"list","hash"?}` / `{"action":"set","hash","file_index","timecode"?}` / `{"action":"rem",…}` | `Viewed[]` for list; `200` otherwise | `server/web/api/viewed.go`, `server/settings/viewed.go` |
| GET/HEAD | `/stream[/fname]` | special (1.4) | query: `link`, `index`, `play`, `preload`, `stat`, `save`, `m3u`, `fromlast`, `title`, `poster`, `category` | media bytes, `TorrentStatus` JSON (`stat`) or M3U | `server/web/api/stream.go` `stream()` |
| GET/HEAD | `/play/:hash/:id` | special (1.4) | path only | media bytes | `server/web/api/play.go` |
| GET | `/search/*query`, `/torznab/search/*query` | CheckAuth (public when run with `SearchWA`) | `?query=` | `TorrentDetails[]` | `route.go`, `rutor.go`, `torznab.go` |
| GET | `/gst/echo`, `/gst/:hash/master.m3u8?index=&audio=`, `/gst/remove?hash=` | see source | | HLS (gst builds only) | `server/gstreamer/handlers.go` |
| GET | `/ffp/:hash/:id` | CheckAuth | | ffprobe JSON (`404` if ffprobe is missing) | `server/web/api/ffprobe.go` |

Any other `action` on `/torrents` returns `400 {"error":"unknown action: \"x\""}`. VERIFIED.

### 1.3 Data shapes (VERIFIED, `server/torr/state/state.go`)

```json
// TorrentStatus (fields with omitempty disappear when zero)
{
  "title": "string", "category": "movie|tv|music|other|…", "poster": "url", "data": "opaque string",
  "timestamp": 1733400000, "name": "info name", "hash": "40-hex infohash", "torrs_hash": "…",
  "stat": 0, "stat_string": "Torrent added",
  "loaded_size": 0, "torrent_size": 0, "preloaded_bytes": 0, "preload_size": 0,
  "download_speed": 0.0, "upload_speed": 0.0,
  "total_peers": 0, "pending_peers": 0, "active_peers": 0, "connected_seeders": 0, "half_open_peers": 0,
  "duration_seconds": 0.0, "bit_rate": "…",
  "file_stats": [ { "id": 1, "path": "Folder/File.S01E01.mkv", "length": 123456789 } ]
}
```

- `stat` enum: `0` Added, `1` GettingInfo, `2` Preload, `3` Working, `4` Closed, `5` InDB (`TorrentStat` const block).
- **File ids are 1-based.** `Id: i + 1 // in web id 0 is undefined` (`server/torr/torrent.go:443`). `viewed.go` also says "file index starts from 1".
- `Viewed`: `{"hash":"…","file_index":1,"timecode":123.4}` (`server/settings/viewed.go`).
- `CacheState` (`server/torr/storage/state/state.go`): `Hash, Capacity, Filled, PiecesLength, PiecesCount, Torrent (TorrentStatus), Pieces{int→ItemState}, Readers[]`. These keys are PascalCase because the struct has no json tags.
- `TorrentDetails` (search results, `server/rutor/models/torrentDetails.go`) is also untagged PascalCase: `Title, Name, Names, Categories, Size (string, e.g. "1.4 GB"), CreateDate, Tracker, Link, Year, Peer, Seed, Magnet, Hash, IMDBID, VideoQuality, AudioQuality`.

### 1.4 `/stream` and `/play` semantics (VERIFIED, `server/web/api/stream.go`, `play.go`, `server/torr/stream.go`)

- `link` can be a magnet URI, a bare infohash (an empty URL scheme is turned into `magnet:?xt=urn:btih:<x>`), an `http(s)` `.torrent` URL, `file://`, or `torrs://`/base62 TorrsHash (`server/web/api/utils/link.go` `ParseLink`).
- For `http(s)` links, TorrServer fetches the `.torrent` itself: 60 s timeout, UA `DWL/1.1.1 (Torrent)`. A redirect to `magnet:` is accepted (`fromHttp`). **The TorrServer host must be able to reach the parser's download URL.**
- `index` selection: if the torrent has exactly one file, `index` is forced to `1`. Otherwise `index` must parse as an int. When `play` is set without a valid index the server returns `400 {"error":"\"index\" is empty or wrong"}`.
- Flags: `play` streams bytes. `preload` starts a preload of that file (`torr.Preload`). `stat` returns `TorrentStatus` JSON. `m3u` returns a playlist. `save` stores the torrent in the DB.
- If the metadata is not available, the handler blocks in `GotInfo()`, which waits up to `1 min + TorrentDisconnectTimeout` (`server/torr/torrent.go:142`). On failure it returns `500 {"error":"torrent connection timeout"}`.
- Auth on `/stream` with auth enabled and no valid header:
  - `link` must be magnet/hash/torrs (`utils/testlink.go`). An `http(s)` link gets `400 {"error":"wrong link"}`.
  - `play` or `m3u` goes to `streamNoAuth`. That path serves **only torrents already on the server**; an unknown hash gets `401`.
  - Anything else (`stat`, `preload` alone, `save`) gets `401`.
- `/play/:hash/:id` behaves the same way: an unknown torrent without auth gets `401`, and a torrent in `InDB` state is re-added.
- **HTTP Range**: bytes are served by Go `http.ServeContent(resp, req, file.Path(), modtime, bufferedReader)` (`server/torr/stream.go:181`). INFERRED from Go stdlib behaviour: single and multi-range requests, `206`/`416`, `If-Range` and `HEAD` all work, and the content length is the file length. Headers the server sets explicitly: `Connection: close`, `ETag`, `Content-Type` (media MIME by extension), `Accept-Ranges: bytes` (only if the request had a `Range` header), `X-Stream-Timeout` and the DLNA headers. A missing file id returns `404` with a text body. A file over `MaxSize` returns `403`. A closed torrent returns `503`.
- Every new `(hash, file_index)` is recorded in `viewed` automatically when streaming starts.

### 1.5 How Lampa uses TorrServer (VERIFIED, `src/interaction/torserver.js`, `src/interaction/torrent.js`, `src/utils/reguest.js`)

| Step | Lampa call | Timeout |
|---|---|---|
| Connection and MatriX check | `POST {url}/settings {"action":"get"}`. If the response lacks `CacheSize`, Lampa fails with `torrent_error_nomatrix` ("Failed to verify Matrix version") | 5 s (`connected()`) |
| gst probe | `GET {url}/gst/echo` (any success sets `gst_work=true`) | 5 s |
| Add | `POST /torrents {"action":"add","link": MagnetUri \|\| Link,"title":"[LAMPA] "+title,"poster","data": JSON.stringify({lampa:true,movie}),"save_to_db": setting,"category":"tv"\|"movie"}`; takes `hash` from the response | default 30 s |
| Files | `POST /torrents {"action":"get","hash"}`, polled every 2 s until `file_stats` exists; after 45 tries (about 90 s) it reports a timeout and sends `drop` | 2 s per request |
| Viewed | `POST /viewed {"action":"list","hash"}` (5 s); `set` with `file_index` and `timecode` | |
| Stream URL | `{url}/stream/{encodeURIComponent(basename)}?link={hash}&index={id}&preload` (or `&play`). With gst: `{url}/gst/{hash}/master.m3u8?index={id}&audio=0` | |
| Preload loop | first request goes to the `&preload` URL, then the same URL with `&stat` every 1 s (2 s timeout each). Playback starts when `preloaded_bytes/preload_size ≥ 95%` (or NaN). Lampa gives up after 30 s without progress (`torrent.js` `preload()`) | |
| Stop | `POST /torrents {"action":"drop","hash"}` (or `GET /gst/remove?hash=`) | |
| Auth | adds `Authorization: Basic base64(login:password)` to any request whose URL contains the configured TorrServer URL (`reguest.js` `beforeSend`) | |

Note: Lampa's `drop()` gst branch uses `data` before declaring it (`torserver.js` `drop`). This is a Lampa bug; do not copy it.

File filtering in Lampa (`torrent.js` `show`):
- Keep only video extensions: `asf wmv divx avi mp4 m4v mov 3gp 3g2 mkv trp tp mts mpg mpeg dat vob rm rmvb m2ts ts`.
- Natural-sort paths by zero-padding numbers to 4 digits.
- Strip the common title prefix (`torserver.js` `clearFileName`).
- Parse season and episode per file with `src/utils/episodes_parser.js` (section 5.3).
- Subtitles: sibling files whose extension is a supported subtitle format and whose name contains the video basename.

### 1.6 Version compatibility matrix

| Capability | MatriX (this checkout, `MatriX.152`) | Older MatriX releases | TorrServer 1.1.x (legacy) |
|---|---|---|---|
| `/echo` text version | VERIFIED | INFERRED present (Lampa relies on the MatriX API) | UNKNOWN |
| `POST /settings {"action":"get"}` with `CacheSize` | VERIFIED | INFERRED (this is Lampa's MatriX check) | INFERRED **absent**: Lampa treats it as "not MatriX" |
| `POST /torrents` action API (add/get/list/set/rem/drop) | VERIFIED; `wipe` is also present | INFERRED | UNKNOWN (different API; no 1.1.x source available) |
| `/stream?link=&index=&play|preload|stat` | VERIFIED | INFERRED | UNKNOWN |
| `/play/:hash/:id` | VERIFIED | UNKNOWN which release added it | UNKNOWN |
| `/viewed` | VERIFIED | INFERRED | UNKNOWN |
| `torrs://` TorrsHash links | VERIFIED | UNKNOWN since when | no |
| `/torznab/search` + `TorznabUrls` settings | VERIFIED | UNKNOWN since when | no |
| `/gst/*` HLS transcoding | VERIFIED; separate `-gst` binaries "from release 141.10" (README) | no before 141.10 | no |
| `/ffp/:hash/:id` | VERIFIED | UNKNOWN | no |
| `/mcp`, `/ssl/*`, `/waf` | VERIFIED | recent only (INFERRED) | no |

**Decision:** CINEDRIVE supports **MatriX only**. On connect it runs this probe sequence:
1. `GET /echo` and store the version string. This works without auth.
2. `POST /settings {"action":"get"}`. A `401` means credentials are needed or wrong. A missing `CacheSize` means "unsupported (not MatriX)".
3. Optional: `GET /gst/echo` (only to log capability; see the decision in section 8).

Do not version-gate on the numeric part of `/echo`; gate on probing.

---

## 2. Jackett

### 2.1 JSON manual-search API (the one Lampa uses)

`GET {base}/api/v2.0/indexers/{indexerId}/results?apikey=KEY&Query=…&Category[]=2000,5070&Tracker[]=id1,id2`

Source: `src/Jackett.Server/Controllers/ResultsController.cs` (`ResultsController.Results`, filters `RequiresApiKey`, `RequiresConfiguredIndexer`, `RequiresValidQuery`). VERIFIED.

- `indexerId`: `all` (meta indexer), a single indexer id, or a filter expression such as `status:healthy` (`IndexerManagerService.GetWebIndexer`, `Utils/FilterFuncs/StatusFilterFunc.cs`: `healthy|failing|unknown`; also `tag:`, `lang:`, `type:`, `test:`).
- **Auth:** the query key must be exactly `apikey` or `passkey`; the match is case-sensitive (`RequiresApiKey`). There is no header alternative. A bad key on the JSON path returns `401` with an empty body (`GetErrorActionResult` → `UnauthorizedResult`).
- Query parsing: `ApiSearch` is bound `[FromQuery]` (INFERRED case-insensitive, so Lampa's `Query=` binds). `ApiSearch.ToTorznabQuery` removes a trailing `SxxEyy`/`Exx`/`Sxx` into season/episode and turns a `tt…` term into an IMDb search (`Models/DTO/ApiSearch.cs`). The loop in `Results()` also reads exact keys `Tracker[]`, `Category[]` (comma list, parsed with `int.Parse`, so a non-int returns 500, INFERRED), `query`, `imdbid`, `tmdbid`, `tvdbid`, `tvmazeid`.
- Unknown parameters are ignored. Lampa sends `title`, `title_original`, `year`, `is_serial`, `genres`; Jackett has no binding for them (INFERRED). Only JacRed uses them.
- **No pagination** and no limit. Results are ordered by `PublishDate` descending.
- **Timeouts:** the manual path awaits every indexer task with `Task.WhenAll` and no deadline. The 40 s cap in `BaseMetaIndexer` (`Indexers/Meta/BaseMetaIndexer.cs:93`) applies to the Torznab meta path, not this one (INFERRED). The client must set its own deadline.
- Errors per indexer do not fail the request. They appear in `Indexers[]` with `Status` (`0` Unknown, `1` Error, `2` OK) and `Error` text. INFERRED: enums serialize as ints, because Newtonsoft is used with `DefaultContractResolver` and no string converter was found.
- Other errors: `404` text body for an unknown or unconfigured indexer (codes 200/201). Unknown indexer names throw `Unknown indexer` (INFERRED 500).
- JSON casing is **PascalCase**: `Startup.cs` uses `AddNewtonsoftJson(… new DefaultContractResolver())`.

Response (field set from `Models/TrackerCacheResult.cs` + `Models/ReleaseInfo.cs` + `Models/DTO/ManualSearchResult.cs`):

```json
{
  "Results": [{
    "FirstSeen": "0001-01-01T00:00:00", "Tracker": "Indexer Name", "TrackerId": "indexerid", "TrackerType": "public|private|semi-private",
    "CategoryDesc": "Movies/HD", "BlackholeLink": null,
    "Title": "Movie.2019.1080p.BluRay.x264-GRP", "Guid": "https://…", "Link": "http://jackett:9117/dl/indexerid/?jackett_apikey=…&path=…&file=…",
    "Details": "https://…", "PublishDate": "2019-01-01T00:00:00", "Category": [2000, 2040],
    "Size": 8589934592, "Files": 3, "Grabs": 10, "Description": null,
    "RageID": null, "TVDBId": null, "Imdb": 1234567, "TMDb": null, "TVMazeId": null, "TraktId": null, "DoubanId": null,
    "Genres": [], "Languages": [], "Subs": [], "Year": 2019,
    "Author": null, "BookTitle": null, "Publisher": null, "Artist": null, "Album": null, "Label": null, "Track": null,
    "Seeders": 120, "Peers": 15, "Poster": null, "InfoHash": "abcdef…", "MagnetUri": "magnet:?xt=urn:btih:…",
    "MinimumRatio": null, "MinimumSeedTime": null, "DownloadVolumeFactor": 0, "UploadVolumeFactor": 1, "Gain": 1030.0
  }],
  "Indexers": [{ "ID": "indexerid", "Name": "Indexer Name", "Status": 2, "Results": 42, "Error": null, "ElapsedTime": 812 }]
}
```

Notes (all VERIFIED unless marked):
- **`Peers` = leechers.** The `TrackerCacheResult` constructor runs `Peers -= Seeders`.
- `Link` is rewritten to a **Jackett proxy URL containing `jackett_apikey=<KEY>`** (`ServerService.ConvertToProxyLink`). Magnet links are not proxied, so `MagnetUri` is raw. Treat `Link` as a secret: never log it.
- `Link` is built from the server URL **as seen by the CINEDRIVE request** (`serverService.GetServerUrl(Request)`). If TorrServer resolves that host differently, the `.torrent` fetch fails (INFERRED).
- `MagnetUri` and `InfoHash` can be null for private trackers. Then `Link` is the only usable source.
- The XML `<enclosure type>` is always `application/x-bittorrent` (`Models/ResultPage.cs`).

### 2.2 Torznab XML API (supported as a fallback only)

`GET {base}/api/v2.0/indexers/{id}/results/torznab/api?apikey=KEY&t=caps|search|tvsearch|movie&q=&cat=&season=&ep=&imdbid=&limit=&offset=…` (`ResultsController.Torznab`, `Models/DTO/TorznabRequest.cs`). VERIFIED.

- `t=caps` returns `application/rss+xml` capabilities. `t=indexers` lists indexers (meta only).
- On this path, errors return **HTTP 200** with a Torznab `<error code="…" description="…"/>` XML body (`GetErrorActionResult`, `isTorznab`). Codes seen: `100` Invalid API Key, `200/201` indexer problems, `203` function not available, `900`.
- Item fields (`Models/ResultPage.cs`): `title, guid, jackettindexer@id, type, comments, pubDate, size, files, grabs, description, link, category*, enclosure@url/length`. Attributes: `torznab:attr name=category|rageid|tvdbid|imdb|imdbid|tmdbid|tvmazeid|traktid|doubanid|genre|language|subs|year|…|seeders|peers|coverurl|infohash|magneturl|minimumratio|minimumseedtime|downloadvolumefactor|uploadvolumefactor`.
- `limit`/`offset` are accepted (INFERRED: honoured per indexer, not checked).

### 2.3 Lampa's Jackett call (VERIFIED, `src/core/api/sources/parser.js` `jackett()`)

```
{base}/api/v2.0/indexers/{all | status:healthy}/results?apikey={key}&Query={enc(search)}
  [&title=…&title_original=…]   (omitted on "clarification" re-search)
  &year=YYYY&is_serial={2 if original_name else 0 if params.other else 1}&genres=a,b
  [&Category[]=5000|2000[,5070 anime]]   (omitted when params.global)
```

- Timeout: `parse_timeout`, default **15 s**; choices 15/30/60/90/120 (`src/interaction/settings/params.js`).
- Success requires `json.Results` to exist. Anything else is an error ("no response").
- Normalization adds `PublisTime`, `hash = Utils.hash(Title)` (32-bit string hash), `size` (human), `checked_at` and `source_rank`.
- Lampa rewrites the user's `jacred.xyz` URLs to `jac.red`. CINEDRIVE must not do this (no preset hosts).
- With two configured URLs the results are merged by `resultKey` (`MagnetUri` → `downloadUrl` → hash+size+tracker), preferring the lower `source_rank`, then the newer `checked_at` (`mergeResults`).

---

## 3. Prowlarr

### 3.1 Search API

`GET {base}/api/v1/search?query=…&type=search|tvsearch|movie|…&categories=2000&categories=5070&indexerIds=1&indexerIds=2&limit=100&offset=0`

Source: `src/Prowlarr.Api.V1/Search/SearchController.cs` (`GetAll` → `GetSearchReleases`), `SearchResource.cs`, `ReleaseResource.cs`. Route template `api/v{version}/[controller]` (`src/Prowlarr.Http/VersionedApiControllerAttribute.cs`). VERIFIED.

- **Auth:** header `X-Api-Key: KEY` or query `apikey=KEY` (`src/Prowlarr.Http/Authentication/AuthenticationBuilderExtensions.cs`). **Prefer the header** so the key stays out of URLs and logs. Failure → INFERRED `401`.
- `SearchResource`: `Query`, `Type` (default `"search"`), `IndexerIds` (null = all), `Categories` (default empty), `Limit`, `Offset`. **Pagination exists** via `limit`/`offset`, which are passed into `NewznabRequest`. INFERRED: applied per indexer.
- JSON casing is **camelCase**, and enums are camelCase strings (`src/NzbDrone.Common/Serializer/System.Text.Json/STJson.cs`).
- Errors: `SearchFailedException` returns `400` with a message. **Any other exception is logged and returns `200 []`** (`GetSearchReleases` catch). An empty array is therefore not proof of "no results".
- `downloadUrl` **and `magnetUrl`** are both rewritten to a Prowlarr proxy URL `{server}{urlBase}/{indexerId}/download?apikey=<KEY>&link=…&file=…` (`src/NzbDrone.Core/Download/DownloadMappingService.cs`). Unlike Jackett, Prowlarr proxies magnets too. The raw magnet is then only available through `infoHash`. Treat these URLs as secrets.

Response element (`ReleaseResource`):

```json
{
  "id": 0, "guid": "…", "age": 12, "ageHours": 290.5, "ageMinutes": 17430.0,
  "size": 8589934592, "files": 3, "grabs": 10, "indexerId": 1, "indexer": "Indexer Name",
  "subGroup": null, "releaseHash": null, "title": "Show.S01E02.1080p.WEB-DL.H264", "sortTitle": "…",
  "imdbId": 0, "tmdbId": 0, "tvdbId": 0, "tvMazeId": 0,
  "publishDate": "2024-01-01T00:00:00Z", "commentUrl": "…", "downloadUrl": "http://prowlarr:9696/1/download?apikey=…&link=…&file=…",
  "infoUrl": "…", "posterUrl": null, "indexerFlags": [], "categories": [{ "id": 5000, "name": "TV", "subCategories": [] }],
  "magnetUrl": "http://prowlarr:9696/1/download?apikey=…", "infoHash": "abcdef…",
  "seeders": 50, "leechers": 4, "protocol": "torrent", "fileName": "Show.S01E02….torrent"
}
```

Field names above are VERIFIED from `ReleaseResource.cs`. The exact shape of `categories[]` items (`IndexerCategory`) is INFERRED.

### 3.2 Per-indexer Torznab/Newznab

`GET {base}/api/v1/indexer/{id}/newznab?t=…&apikey=…` and `GET {base}/{id}/api?t=…`; downloads at `/api/v1/indexer/{id}/download` and `/{id}/download` (`src/Prowlarr.Api.V1/Indexers/NewznabController.cs`). VERIFIED routes only; parameters are INFERRED to follow Newznab.

### 3.3 Lampa's Prowlarr call (VERIFIED, `parser.js` `prowlarr()`)

- `{base}/api/v1/search?apikey={key}&query={search}`, plus, when the search is not from global search: `categories=5000|2000` (+`5070` anime) unless `global`, and `type=tvsearch|search`.
- Keeps only `protocol === 'torrent'`. Maps `title→Title`, `indexer→Tracker`, `size→Size`, `publishDate→PublishDate`, `seeders→Seeders`, `leechers→Peers`, **`downloadUrl→MagnetUri`**.
- Lampa ignores `magnetUrl` and `infoHash`, so TorrServer has to fetch the proxy URL. CINEDRIVE should prefer `infoHash` (section 5).

---

## 4. JacRed

### 4.1 Endpoints (VERIFIED, `Controllers/*.cs`)

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/api/v2.0/indexers/{status}/results` | Jackett-compatible JSON search (Lampa path) | `Controllers/JackettController.cs` |
| GET | `/api/v1.0/torrents?search=&altname=&exact=&type=&sort=&tracker=&voice=&videotype=&relased=&quality=&season=` | native search | `Controllers/TorrentsController.cs` → `Application/Search/TorrentQueryService.cs` |
| GET | `/api/v1.0/trackers`, `/api/v1.0/qualitys?name=&originalname=&type=&page=&take=` | catalog helpers | `TorrentsController.cs` |
| GET | `/torznab/api`, `/api/v2.0/indexers/{indexer}/results/torznab/api`, `/api/v1/indexer/{indexer}/newznab` | Torznab XML | `Controllers/TorznabController.cs` |
| GET | `/api/v2.0/indexers`, `/api/v1/indexer`, `/api/v1/indexer/{id}` | indexer lists (Jackett/Prowlarr style) | `TorznabController.cs` |
| GET | `/api/v1/search` | Prowlarr-compatible search feed (`404` when Torznab XML is disabled) | `TorznabController.ProwlarrSearch` |
| GET | `/api/v1.0/conf?apikey=` | **public** probe: `{"jacred":true,"configured":bool,"apikey":bool(valid or not required),"version":"…"}`; a classic JacRed answers only `{"apikey":bool}` (seen on a public instance, 2026-12-06, desk curl) and is accepted as JacRed too | `Controllers/HealthController.cs` |
| GET | `/health`, `/version`, `/lastupdatedb` | public health | `HealthController.cs` |

### 4.2 Auth (VERIFIED, `Infrastructure/Security/JacRedEndpointRegistry.cs`, `JacRedAccessEvaluator.cs`, `JacRedKeyValidators.cs`)

- Search paths use the policy `ApiKeyWhenConfigured`. If `apikey` is empty in the config (`Data/example.conf`: `"apikey": ""`), everything is open. Otherwise the key is required.
- The key can be sent as query `apikey=`, header `X-Api-Key`, or `Authorization: Bearer <key>` (`GetApiKeyFromRequest`).
- Deny: `401` when a key is configured. `OPTIONS` returns `204`. `403` is used for dev/admin paths.
- Special value: `apikey=rus` filters results to Russian-language, sport, tvshow and docuserial records (`JackettResultBuilder.Build`). It is a filter, not a credential.
- Default listen port in the example config is `9117` (`Data/example.conf`). This is shown only to explain why users may confuse JacRed with Jackett. CINEDRIVE presets nothing.

### 4.3 Jackett-compatible search semantics (VERIFIED, `Application/Search/JackettSearchService.cs`)

- Params: `apikey`, `query` (also `q`, resolved by `IndexerRequestParams.ResolveSearchQuery`), `title`, `title_original`, `year`, `is_serial` (`1` movie, `2` serial, `-1` default), `category`. `{status}` = `all`, `status:healthy`, or a tracker slug (`TrackerNameMatching.ApplyIndexerPathFilter`). Doc: `docs/api-reference/jackett.mdx`.
- Ids are accepted in `query`: `tt…` (IMDb), `kp…` (Kinopoisk), `tmdb…` (`docs/api-reference/jackett.mdx`). This is a doc claim; the parser was not traced (INFERRED).
- When `query`, `title` and `title_original` are all empty → `{"Results":[],"jacred":true}`.
- "rqnum" mode: when the UA equals the exact Chrome/106 string and there is no `&is_serial=`, `ffprobe` and `info` are left out. CINEDRIVE must send its own UA.
- Duplicates (same btih across trackers) are merged. `Tracker` becomes `"a, b"`, `MagnetUri` is rebuilt with `dn` and `tr`, voices are appended to `Title` as `" | voice | voice"` (`JackettResultBuilder.MergeDuplicates`).
- **No pagination.** The DB read is capped by `maxreadfile` (example 250). Results are cached for 5 min when evercache is enabled.
- The response adds `"jacred": true` at the root (`Models/Api/RootObject.cs`). **Use it for auto-detection.**

Response (field set from `Models/Api/Result.cs`, `TorrentInfo.cs`, `Models/Tracks/ffStream.cs`; casing INFERRED PascalCase for `Result`, because Lampa reads `Results`, `Title`, `MagnetUri`, but camelCase-named properties keep their declared names):

```json
{
  "Results": [{
    "Tracker": "rutracker, kinozal", "Details": "https://tracker/…", "Title": "Name / Original (2019) WEB-DL 1080p | Voice",
    "Size": 8589934592.0, "PublishDate": "2024-01-01T00:00:00", "Category": [2000], "CategoryDesc": "Movies",
    "Seeders": 50, "Peers": 4, "MagnetUri": "magnet:?xt=urn:btih:<hex>&dn=…&tr=…",
    "ffprobe": [{ "index": 0, "codec_name": "hevc", "codec_type": "video", "width": 1920, "height": 1080 },
                { "index": 1, "codec_name": "ac3", "codec_type": "audio", "channels": 6, "tags": { "language": "rus" } }],
    "languages": ["rus", "eng"],
    "info": { "quality": 1080, "videotype": "sdr|hdr", "voices": ["…"], "seasons": [1], "types": ["movie"],
              "sizeName": "8 GB", "name": "…", "originalname": "…", "relased": 2019 }
  }],
  "jacred": true
}
```

- **Docs/code mismatch:** `docs/api-reference/jackett.mdx` shows `Guid`, `TrackerId`, `InfoUrl`, `Imdb`, `Kp`, `Tmdb`. `Result.cs` has none of these. Trust the code: parse them as optional and never require them.
- The exact `videotype` values and the `tags` sub-shape of `ffStream` are INFERRED (the struct was read only partially).

### 4.4 Native `/api/v1.0/torrents` (VERIFIED, `TorrentQueryService.QueryTorrentsAsync`)

This endpoint returns a bare JSON array (at most 2000 items) of camelCase objects: `tracker, url, title, size, sizeName, createTime, updateTime, sid, pir, magnet, name, originalname, relased, videotype, quality, voices, seasons, types`. It filters on `quality`, `videotype`, `voice` and `season`.

**Decision:** CINEDRIVE does not use this endpoint in v1. The Jackett-compatible endpoint is a superset for our needs (it adds ffprobe and languages) and keeps one code path.

---

## 5. Normalized `SourceResult` model (CINEDRIVE)

### 5.1 Schema

```jsonc
{
  "providerId":   "jackett:<cfgId> | prowlarr:<cfgId> | jacred:<cfgId> | torrserver:<cfgId>",
  "sourceId":     "btih:<40-hex> | url:<sha1(downloadUrl without secrets)> | t:<hash(title|size|tracker)>",
  "title":        "raw release title (never truncated in the model)",
  "tracker":      "comma-joined tracker names",
  "size":         8589934592,          // bytes, number or null
  "sizeText":     "8.0 GB",            // display only
  "seeders":      50,                  // int or null
  "leechers":     4,                   // int or null (Jackett Peers already excludes seeders)
  "publishDate":  "2024-01-01T00:00:00Z", // ISO or null; drop 0001-01-01
  "quality":      { "resolution": "2160p|1080p|720p|480p|null", "source": "WEB-DL|BDRip|…|null", "hdr": "HDR|DV|null", "is3d": false },
  "vcodec":       "hevc|h264|av1|mpeg2|vc1|null",
  "acodec":       ["ac3","eac3","dts","truehd","aac", …],
  "audioChannels": 6,                  // max channels or null
  "languages":    ["rus","eng"],       // ISO-639-2 when known
  "voices":       ["…"],               // JacRed info.voices
  "season":       [1] ,                // list; ranges expanded
  "episode":      "1-7|5|null",        // as parsed from the title
  "uri": {
    "infohash":   "40-hex lowercase or null",
    "magnet":     "magnet:?xt=urn:btih:… or null",
    "torrentUrl": "http(s) .torrent/proxy URL or null (SECRET: may embed apikey)"
  },
  "categories":   [2000, 5070],
  "detailsUrl":   "https://… or null",
  "confidence":   { "quality": "probe|provider|title", "codec": "probe|title|none" },
  "extra":        { /* provider-specific raw fields kept for debugging, minus secrets */ }
}
```

### 5.2 Field mapping (all source fields VERIFIED in the sections above)

| SourceResult | Jackett JSON | Prowlarr | JacRed (Jackett-compat) | TorrServer search |
|---|---|---|---|---|
| title | `Title` | `title` | `Title` | `Title` |
| tracker | `Tracker` | `indexer` | `Tracker` | `Tracker` |
| size | `Size` (long) | `size` | `Size` (double → round) | `Size` string → parse "x.y GB/GiB" (Lampa `normalizeTorrServerSize`) |
| seeders / leechers | `Seeders` / `Peers` | `seeders` / `leechers` | `Seeders` / `Peers` | `Seed` / `Peer` |
| publishDate | `PublishDate` | `publishDate` | `PublishDate` | `CreateDate` |
| infohash | `InfoHash` → else from `MagnetUri` | `infoHash` | from `MagnetUri` | `Hash` → else from `Magnet` |
| magnet | `MagnetUri` | build from `infoHash` (`magnetUrl` is a proxy URL) | `MagnetUri` | `Magnet` (or `Link` if it starts with `magnet:`) |
| torrentUrl | `Link` | `downloadUrl` | none | `Link` |
| categories | `Category` | `categories[].id` | `Category` | none |
| languages | `Languages` | none | `languages` | none |
| vcodec/acodec/channels | title guess | title guess | `ffprobe[]` (`codec_type`, `codec_name`, `channels`) → else title guess | title guess |
| resolution | title guess | title guess | `info.quality` (int p) → else `ffprobe` height → title | `VideoQuality` (INFERRED meaning) → title |
| season | title parse | title parse | `info.seasons` → title parse | title parse |
| detailsUrl | `Details` | `infoUrl`/`commentUrl` | `Details` | none |

Infohash extraction: take `xt=urn:btih:<v>` from the magnet. If `v` is 40 hex, lowercase it. If `v` is 32 chars, decode base32 to hex. Reject anything else. This matches what TorrServer accepts (`metainfo.ParseMagnetUri` in `utils/link.go`; the base32 detail is INFERRED from anacrolix).

**Link precedence for TorrServer `add`:** `magnet` (or `magnet:?xt=urn:btih:<infohash>`) → `torrentUrl`. A bare infohash also works (`ParseLink` empty scheme). Prefer magnet/infohash for three reasons:
- TorrServer does not need to reach the parser host.
- The proxy URL carrying the API key never leaves our process.
- Unauthenticated `/stream` refuses http links anyway (section 1.4).

### 5.3 Title heuristics (port of Lampa, VERIFIED in `src/components/torrents/parser.js` `general()` and `src/utils/episodes_parser.js`)

- Resolution: `/\b(4K|UHD|2160p|1080p|720p|480p|360p)\b/i`. Lampa's filter also uses `fullhd|1080[pр]` and `(4k|uhd)…|2160[pр]|ultrahd` (`src/components/torrents.js` `filtred`; note the Cyrillic `р`).
- Source (first match wins, in this order): `WEB-DLRip, WEB-DL, WEBRip, WEB, Blu-Ray, BluRay, BDRip, HDRip, HDTV, DVDRip, DVD, CAM, TS`, each with `(?![a-zA-Z])`.
- HDR: `/\b(HDR|Dolby Vision)\b/i`. 3D: Lampa `_3d` regex (`torrents.js`).
- Season: range forms `[S01-02]`, `сезон 1-3`, `1-3 сезон`; single forms `N сезон|season`, `season N`, `tv-N`, `NxMM`, `sNNe`, `sNN`. **Default: 1.**
- Episodes: ranges `NxMM-KK`, `N-M серия`, `[a-b из c]`, `eN-M`; single `sNNeMM`, `NxMM`, `eNN`, `N из M`, `N серия`. Year-like ranges (≥1900) are rejected.
- Per-file (TorrServer `file_stats.path`): `episodes_parser.js` regex list (`sNNeMM`, `NxMM`, `sNNMMM`, "season N episode M", Russian forms, `[NN]`, ` - NN`), with a folder-name season fallback. Season defaults to 1 for serials and 0 for movies; episode defaults to the leading number of the cleaned name, else 0.
- **vcodec/acodec guesses (CINEDRIVE addition, not in Lampa):** `x265|h\.?265|hevc` → hevc; `x264|h\.?264|avc` → h264; `av1`; `xvid|divx` → mpeg4; audio `truehd|atmos`, `dts(-hd)?`, `e-?ac-?3|ddp|dd\+`, `ac-?3|dd5\.1`, `aac`, `flac`, `mp3`. Mark these `confidence:"title"`. Codec support on MGU is decided elsewhere.

### 5.4 Merge and sort

Port Lampa's `mergeResults` key, but key on `infohash` first: `btih:<hex>` → `url:<torrentUrl>` → `t:<title|size|tracker>`. On collision prefer, in order:
1. A result that has a magnet/infohash.
2. Lower provider rank.
3. Newer `checked_at`.

Default sort is seeders descending (Lampa global search sorts on `Seeders`).

---

## 6. Error handling and timeouts (CINEDRIVE contract)

| Situation | Detection (source) | CINEDRIVE behaviour |
|---|---|---|
| Wrong TorrServer creds | `401` + `WWW-Authenticate` (`auth.go` `CheckAuth`) | "Check login/password"; do not retry |
| Not MatriX | `/settings get` lacks `CacheSize` (Lampa `connected()`) | "Unsupported TorrServer version" |
| Metadata timeout | `/stream` `500 torrent connection timeout`; `/torrents get` never gains `file_stats` | Poll `get` every 2 s, give up at 90 s (Lampa), then `drop` |
| Bad file index | `400 "index" is empty or wrong`, `404 file with id N not found` | Re-fetch `file_stats` |
| File too large | `403` (`MaxSize`) | Show the message; the player reports `source_refused`, never `auth` (only `401` means credentials) |
| Jackett bad key | `401`, empty body | "Invalid API key" |
| Jackett indexer failures | `Indexers[].Status==1`, `Error` | Show partial results plus a warning count |
| Torznab errors | HTTP 200 + `<error code>` | Parse the XML error before parsing items |
| Prowlarr internal error | `200 []` (`GetSearchReleases` catch) | An empty array carries no error signal, so show "no results (check Prowlarr logs if unexpected)" |
| Prowlarr search failure | `400` message | Show the message |
| JacRed key | `401`; `/api/v1.0/conf` `apikey:false` | Use the conf probe in settings validation |
| Network/timeout | no response | Per-provider error and the other providers continue (Lampa pattern) |
| Preload disabled | TorrServer preload cache 0: `&stat` has no `preload_size` and `preloaded_bytes` stays 0 (from the review's reading of MatriX and Lampa; quoted from memory, not re-checked against the source or a real server here: INFERRED) | Lampa's "NaN = ready": playback starts once two stats in a row say `stat` 3 (Working) with `preload_size` 0/absent after our `&preload` request has returned (five stats while it is still open), or bytes arrived; no 30 s stall error |
| Re-add of a known torrent | MatriX `AddTorrent` fills the existing torrent's EMPTY title/poster/data from the request (from the review of `server/torr/apihelper.go`; quoted from memory, not re-checked against the source here: INFERRED) | Our `data` marker is never sent with an add that may hit someone else's torrent: a known foreign hash is added with empty title/poster/data/category and `save_to_db:false`; a `.torrent` URL add carries no metadata and a new hash gets it afterwards with `set` and, when `save_to_db` is on, a hash re-add with the metadata (each step best effort on its own: a server that refuses `set` still gets the re-add, which saves the torrent and, by the fill rule, labels it); Core remembers foreign hashes (at most 300 records, oldest dropped first), so a marker found on them never allows `drop`/`rem` (ADR-0016 §3). Limits: the protection lives in Core's state, so after a fresh install (or once a foreign record was dropped) a foreign torrent that already carries our marker, e.g. copied in by a 0.1.0 build, counts as ours again; records 0.1.0 stored as ours for such torrents are not cleaned up |
| Huge or crafted result lists | many items, or item fields that are objects | At most 1000 results per provider and search (`meta.truncated`); an item that cannot be mapped is skipped (`meta.droppedInvalid`), the rest stay; `file_stats` at most 20 000 entries / 5 000 videos |

Timeouts (recommended; Lampa values cited):

| Call | Value |
|---|---|
| Parser search | user setting, default **15 s**, max 120 s (Lampa `parse_timeout`) |
| TorrServer `/echo` and `/settings` | 5 s |
| `/torrents get` poll | 2 s per request, every 2 s, 45 tries |
| `/stream …&stat` poll | 2 s per request, every 1 s; abort after 30 s without progress |
| `/torrents add` | 30 s (Lampa default request timeout). With an http `.torrent` link, TorrServer itself may take up to 60 s (`fromHttp`), so use **65 s** for link adds |
| Stream socket | no total timeout; read-idle timeout about 30 s; reconnect with `Range: bytes=<pos>-` |

---

## 7. Contract test plan

Goal: prove that CINEDRIVE's provider clients match the source-derived contracts above, without running any third-party service or code. All fixtures are hand-written from the cited structs. They are synthetic: no real titles, hashes, hosts or keys.

### 7.1 Harness

A local fake HTTP server (Node, part of our test tree) serves the fixtures by route and records the requests. Tests run the real CINEDRIVE provider modules against `http://127.0.0.1:<port>`.

### 7.2 Fixtures (`test/fixtures/providers/…`)

| Fixture | Content | Asserts |
|---|---|---|
| `ts/echo.txt` | `MatriX.152` | version captured |
| `ts/settings_get.json` | `{"CacheSize":67108864,…}` | MatriX accepted |
| `ts/settings_get_legacy.json` | `{}` | rejected as non-MatriX |
| `ts/torrents_add.json` | `TorrentStatus`, `stat:1`, no `file_stats` | `hash` extracted; poller starts |
| `ts/torrents_get_ready.json` | `stat:3`, `file_stats` with ids 1..N, mixed video/sub/nfo | 1-based ids; video filter; natural sort; subtitle pairing |
| `ts/torrents_get_404` | `404` empty body | handled |
| `ts/stream_stat_progress_*.json` | `preloaded_bytes`/`preload_size` sequence | ≥95% triggers play; 30 s stall aborts |
| `ts/401` | `401` + `WWW-Authenticate` | credential error surfaced |
| `ts/stream_range` | 1 MiB synthetic bytes | client sends `Range`, handles `206` + `Content-Range`, resumes after disconnect |
| `jackett/results_ok.json` | 3 results: magnet+InfoHash; Link only (proxy URL with fake `jackett_apikey`); private (no magnet) + `Indexers[]` with one `Status:1` | mapping table 5.2; `Peers` = leechers; secret redaction in logs |
| `jackett/torznab_error.xml` | HTTP 200 `<error code="100"/>` | parsed as auth error |
| `jackett/torznab_caps.xml` | caps | categories parsed |
| `prowlarr/search_ok.json` | camelCase array: one torrent with `infoHash`, one `protocol:"usenet"` | usenet dropped; magnet built from `infoHash`; `X-Api-Key` header sent, no key in URL |
| `prowlarr/search_empty.json` | `[]` | "no results" path |
| `prowlarr/400.json` | message | surfaced |
| `jacred/conf.json` | `{"jacred":true,"configured":true,"apikey":false,"version":"x"}` | key-invalid detection |
| `jacred/results_ok.json` | merged tracker `"a, b"`, `ffprobe` (hevc/ac3 6ch), `languages`, `info.quality:2160`, `info.seasons:[1,2]` | probe-derived fields win over title guesses; `jacred:true` detection |
| `jacred/results_empty.json` | `{"Results":[],"jacred":true}` | empty handled |
| `titles/*.txt` | about 200 synthetic titles with expected `general()` output | regression for the 5.3 heuristics, including Cyrillic `р`, ranges, years |
| `files/*.json` | synthetic `file_stats` path lists | per-file season/episode parse vs expected |

### 7.3 Request-shape assertions

- Jackett: path `/api/v2.0/indexers/all/results`, query key **exactly** `apikey`, `Query` present, `Category[]` comma-joined.
- Prowlarr: header `X-Api-Key`, repeated `categories=`, `type=`.
- JacRed: our UA is not the Chrome/106 string, and `is_serial` is present (avoids rqnum).
- TorrServer: `Content-Type: application/json`; `Authorization` sent on every request when configured, **including `/stream`**; no `Origin`/`Referer`.

### 7.4 Live smoke tests (manual, user-owned servers only)

This is a checklist the user runs against **their own** instances, in a debug build, with their own URLs typed in at runtime and never committed. It records `/echo`, the `/settings` probe, one search per configured provider, one add/get/stream (Range seek)/drop cycle. Responses are stored only locally, with secrets redacted.

---

## 8. Decisions (recommended)

1. **One `ParserProvider` interface, three adapters:** `JackettJsonAdapter` (Jackett **and** JacRed, auto-tagged when `jacred:true`), `ProwlarrAdapter`, `TorrServerSearchAdapter` (optional, `/search` + `/torznab/search`). No Torznab XML adapter in v1. Torznab XML is the fallback only if a user's Jackett JSON path proves unusable.
2. **TorrServer: MatriX only**, detected by probing (section 1.6). Use the `/stream/<basename>?link=<infohash>&index=<id>&play` URL for the native player. Use `&preload` + `&stat` polling for the buffer screen. Fall back to `/play/<hash>/<id>` only if needed.
3. **Always send Basic auth on media requests** from our native HTTP stack. Do not rely on `streamNoAuth`: it works only for torrents already on the server and refuses http links.
4. **Prefer magnet/infohash over `.torrent` proxy URLs** when adding. Never log `Link`/`downloadUrl`/`magnetUrl` from Jackett or Prowlarr, because they embed the API key.
5. **Prowlarr key in the `X-Api-Key` header**, not the query string. JacRed accepts both (use the header). Jackett supports only the query.
6. **Stream through TorrServer's own byte endpoint; no gst HLS in v1.** `/gst` exists only in `-gst` builds, and transcoding policy belongs to the playback design.
7. **Mark the torrent in TorrServer** with `title`, `poster`, `category` and `data` (`{"cinedrive":1,"tmdb":…}`), and set `save_to_db` from a user setting (default false). This mirrors Lampa while staying distinguishable from it (`[LAMPA]` prefix).
8. **Resume** by using TorrServer `/viewed set` (timecode) **and** local history. Local history is the source of truth, because `/viewed` is per-server.
9. **No preset hosts.** Do not port Lampa's `jacred.xyz→jac.red` rewrite.

## 9. Unknowns

- U1: TorrServer **1.1.x** API (routes, payloads). There is no source in the refs and the shallow clone has no history, so CINEDRIVE treats it as unsupported.
- U2: Which MatriX release introduced `/play/:hash/:id`, `/viewed`, `torrs://`, `/torznab/search`. Needs a full-history clone or release notes.
- U3: Exact `/echo` string formats across builds (dev builds, forks); the default in source is `MatriX.152`.
- U4: Jackett JSON enum serialization (`Status` int vs string) and the `Category[]` bad-input behaviour. Confirm with a live smoke test.
- U5: Whether Jackett's manual search has any server-side deadline; no deadline was found in `ResultsController.Results`.
- U6: Prowlarr `IndexerCategory` exact JSON shape, the auth failure status (401 assumed), and whether `limit`/`offset` are global or per indexer.
- U7: JacRed exact JSON casing for `Result` (Newtonsoft vs System.Text.Json settings not traced), the `videotype` enumeration, the `ffStream.tags` sub-shape, and the id-query parsing (`tt`/`kp`/`tmdb`) beyond the docs.
- U8: How TorrServer's WAF default rules treat clients without `Origin`/`Referer`.
- U9: Whether MGU's HTTP client and player can attach `Authorization` to media requests. This is a platform question owned by the playback/platform docs; it decides whether decision 3 holds.
