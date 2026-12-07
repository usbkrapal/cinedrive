# CINEDRIVE: feature parity with Lampa

Status: research output (2026-12-05); v1 status column updated for release 0.1.0 on 2026-12-06.
**Statuses describe the desk only** (laptop, emulator, Docker, MOCK servers): nothing in this file has
been checked on a car.
Scope: maps Lampa's features to CINEDRIVE Native, a native app for BMW iDrive 7 (MGU High, 1920x720) with no Chromium, WebView or HTML. For each Lampa feature it records where the feature lives in Lampa's source, how CINEDRIVE should handle it, and its v1 status.

## 0. Sources and evidence labels

| Short name | Path / URL | Revision |
|---|---|---|
| `LS` | `<scratch>/cdrefs/yumata_lampa-source` (read-only clone, treated as untrusted data and never built or run) | `a89cca21c4f2f700045a8a4079277bcf80aaa870` (commit date 2026-12-05) |
| `MGU-LAMPA` | `.../scratch-2026-12-03-2de7e3/mgu-lampa` (our previous app, MIT) | working copy, read only for context |
| TMDB API Terms | https://www.themoviedb.org/api-terms-of-use | fetched 2026-12-05 |
| TMDB FAQ | https://developer.themoviedb.org/docs/faq | fetched 2026-12-05 |
| TMDB Getting started | https://developer.themoviedb.org/docs/getting-started | fetched 2026-12-05 |
| TMDB Rate limiting | https://developer.themoviedb.org/docs/rate-limiting | fetched 2026-12-05 |
| TMDB Image basics | https://developer.themoviedb.org/docs/image-basics | fetched 2026-12-05 |
| TMDB forum (moderator post) | https://www.themoviedb.org/talk/62737a5506f9840066baf620 | fetched 2026-12-05 |

Every path below is relative to `LS/` unless it says otherwise. Line numbers refer to the revision above.

Evidence labels:
- **VERIFIED**: read directly in the source or document cited.
- **INFERRED**: a reasoned conclusion from the cited source that was not confirmed end to end, for example by running the code.
- **UNKNOWN**: not established. Needs research or a hardware test.

Status values for v1:
- **Planned**: in v1 scope, implemented natively.
- **Unsupported**: not in v1. A reason is always given.
- **Partially implemented** (appended to the v1 value): code exists and is tested on the desk (laptop,
  Docker, emulator, local fakes); not complete end to end. **Implemented (desk)** is used only when the
  row works end to end in the app against MOCK servers and is tested (unit/flow tests, and the desk E2E
  run `tests/e2e/` where a step is named). **Not implemented**: planned, no user-visible code in 0.1.0.
  None of these says anything about the car.
- **Requires hardware validation**: planned, but whether it can ship depends on an in-car test on MGU High with the target firmware. The target config (P18_23w24.2-1-5, MGU Render 0.6.21, MGU Python 1.0.3, MGU Deploy 0.8.19, App Privacy 1.7.2) is **not verified by this document**.

Approach values:
- **Reimplement natively**: write new code from the behaviour and public API contract. Lampa code is not copied.
- **Adapt**: same concept, reshaped for a car display, iDrive controller and native rendering.
- **Drop**: not carried over.

---

## 1. Licensing: what can be reused from Lampa

| Fact | Evidence | Label |
|---|---|---|
| The repository `LICENSE` file is the full GNU GPL **version 2** text (339 lines). No "or any later version" clause was found in the repository. | `LICENSE` | VERIFIED |
| `package.json` declares `"license": "ISC"` and `"author": "unk"`. This conflicts with `LICENSE`. | `package.json` | VERIFIED |
| There are no per-file copyright or SPDX headers in `src/`. The only `@license` tag is `@license MIT` on vendored code in `src/utils/define/define.js:1145`. | grep over `src/` | VERIFIED |
| The safest reading is that Lampa source is GPL-2.0, and the ISC field is an npm placeholder. | the two rows above | INFERRED |

**Decision (recommended): reuse no Lampa code. Reimplement every feature from behaviour and from the public API contracts (TMDB, Jackett/Prowlarr/JacRed, TorrServer).**

Reasons:
1. Copying or translating GPL-2.0 code into CINEDRIVE would make CINEDRIVE a derivative work under GPL-2.0. That conflicts with our MIT codebase (`MGU-LAMPA/LICENSE`) and with the GPL-2.0 incompatibilities of any Apache-2.0 dependencies.
2. Lampa is JavaScript with jQuery, DOM and HTML templates (`src/templates/`, `src/sass/`). CINEDRIVE renders natively, so nothing in its UI layer transfers.
3. These things are facts or interoperability contracts and can be reimplemented from their specifications: TMDB endpoint paths, the TorrServer `/torrents` and `/stream` contract, the Jackett `/api/v2.0/indexers/.../results` contract and the Prowlarr `/api/v1/search` contract. Implement them from the upstream projects' own docs and source (the TorrServer, Jackett, Prowlarr and JacRed reference clones), not from Lampa's code.

| Lampa module | Reuse? | Notes |
|---|---|---|
| `src/lang/*.js` (strings) | **No** (do not copy). | Translations are copyrightable text under the GPL. Write our own strings. The language list can be used as a guide only. |
| `src/utils/episodes_parser.js` (S/E regex set) | **No** (reimplement). | The idea of parsing season and episode from file names is generic. Write our own patterns and test them against our own fixtures. |
| `src/core/tmdb/keys.js` (keyword blocklists, title filter) | **No**. | Contains Lampa's editorial and political title filter (`filter` array) and LGBT keyword lists. These are product decisions we do not inherit. The adult-content filter concept is replaced by TMDB's own `adult` flag and `include_adult=false`. |
| `src/utils/define/define.js` (MIT-tagged vendored code) | Not needed. | Irrelevant to a native app. |
| Everything else (`components/`, `interaction/`, `core/`) | **No**. | Reference for behaviour only. |

---

## 2. TMDB usage rules for CINEDRIVE

| Rule | Evidence | Label | CINEDRIVE decision |
|---|---|---|---|
| A key comes from the user's TMDB account settings (`/settings/api`) after accepting the terms. | TMDB Getting started | VERIFIED | **The user enters their own TMDB API key (v3 key or v4 read token) on first run.** No key ships in the package. Validate the key with one cheap call, such as `configuration` or `genre/movie/list`. Whether a v4 bearer token works for every endpoint we call is UNKNOWN; check the Authentication guide (https://developer.themoviedb.org/docs/authentication-application). |
| Lampa ships a hard-coded v3 key in `src/core/tmdb/tmdb.js` (`function key()`, lines 52-55) and sends it as `api_key=` in every URL (`src/core/api/sources/tmdb.js:240`). | source | VERIFIED | **Never reuse it.** It belongs to Lampa. Reusing it would also hide our identity, which the terms forbid ("must not conceal the identity of the application"). |
| Attribution: use the TMDB logo, less prominent than our own branding, and show the notice "This product uses the TMDB API but is not endorsed or certified by TMDB." in an About/Credits section. The Terms page phrases it as "uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB". | TMDB FAQ; TMDB API Terms | VERIFIED | Add an **About / Credits** screen with the TMDB logo and the notice, using the Terms wording since it is stricter. Status: **Planned · Implemented (desk)** (Settings → About; `packages/catalog/tmdb_attribution.js`). The TMDB logo is drawn as text, not the official image. |
| Caching: no TMDB data may be cached for longer than 6 months. All of it must be deleted when the licence ends. | TMDB API Terms | VERIFIED | Image and JSON cache TTL is at most 7 days (Lampa uses 2-7 days, for example `{life: day * 7}` in `src/core/api/sources/tmdb.js:688-742`). Bookmarks store only `id`, `media_type`, title and poster path, refreshed on view. Add a "Clear TMDB cache" action. |
| Free licence is non-commercial. Charging for an app that integrates TMDB needs a written commercial agreement. | TMDB API Terms | VERIFIED | CINEDRIVE must be free, or a commercial agreement is needed. Keeping the key user-supplied leaves each user operating under their own non-commercial licence (INFERRED; this is not legal advice). |
| TMDB content must not be used to train AI/ML. | TMDB API Terms | VERIFIED | Not applicable. Record in `docs/` that telemetry must not export TMDB content. |
| Rate limit is "somewhere in the 40 requests per second range". Clients should honour HTTP 429. | TMDB Rate limiting | VERIFIED | Client-side limiter (for example 20 req/s), retry with backoff on 429, at most 4-6 concurrent requests. Lampa's detail screen alone fires 7-9 requests in parallel (`src/core/api/sources/tmdb.js:680-776`). |
| Image URL pattern is `https://image.tmdb.org/t/p/{size}/{file_path}`. Valid sizes come from `/configuration`. | TMDB Image basics | VERIFIED | Fetch `configuration` once a day and pick the closest valid sizes (see section 4). |
| **Russia/Belarus.** A TMDB forum moderator wrote on 2022-05-09 that "Servers located in Russia are blocked from accessing TMDb" and linked a TMDB blog post titled "The Movie Database Suspends Access From Russia and Belarus" (`blog.themoviedb.org/the-movie-database-suspends-access-from-russia-and-belarus-b6a1a96fb35b`). The blog post did not load (timeout), so its date and exact scope (website, API, images) were not read. | TMDB forum moderator post | Moderator post VERIFIED. Scope and date of the block **INFERRED** (circa March 2022). | Earlier 2021 forum posts in https://www.themoviedb.org/talk/6036ee9d4fd141003eae8534?page=5 also describe Russian ISP-level blocking by Roskomnadzor, a separate cause on the Russian side. |
| Lampa works around the geo-block with its own proxy infrastructure: `apitmdb.<cub_domain>/3/`, a backup proxy, and image mirrors (`imagetmdb.com`, `nl.`/`de.`/`pl.imagetmdb.com`, and others). `proxy_tmdb` defaults to **on**. Proxied URLs get `email=<CUB account email>` appended. | `src/core/tmdb/proxy.js:9-55,79-95`; `src/interaction/settings/params.js:787-788,833-834` | VERIFIED | **CINEDRIVE ships no proxy or mirror hosts.** Settings offer an optional, user-entered "TMDB API base URL" and "TMDB image base URL" (empty by default, meaning the official hosts). The URL must be HTTPS, and no user identifiers are ever appended. The privacy impact of user-chosen proxies is documented. Status: **Planned · Implemented (desk)** (setting only: Settings → TMDB, URL keyboard; Core keys its cache by the base). |

---

## 3. CUB cloud: Lampa's own infrastructure, not TMDB

Lampa's account and sync features call **CUB**, Lampa's own backend (`Manifest.cub_domain`, base `cub_site: 'cub.best'` with mirrors). See `src/core/manifest.js:6,55-100`. All account calls go to `https://<cub_domain>/api/<path>` with `token` and `profile` headers (`src/core/account/api.js:11-35`). VERIFIED.

CUB paths seen in the source (VERIFIED as strings in client code only. **No public API documentation exists in the repository or was found. These are not a supported public API**):

| Area | Paths (client-side strings) | File |
|---|---|---|
| Users / devices | `users/get`, `users/logout`, `device/add`, `device/code`, `device/token` | `src/core/account/api.js:54,77`; `src/core/account/device.js:41,170,195` |
| Bookmarks | `bookmarks/`, `bookmarks/dump`, `bookmarks/changelog?since=`, `bookmarks/clear`, `bookmarks/sync` | `src/core/account/bookmarks.js:40,202,251,333,503` |
| Timeline (timecodes) | `timeline/update`, `timeline/dump`, `timeline/changelog?since=`, `timeline/import` | `src/core/account/timeline.js:51,80,145,227` |
| Profiles | `profiles/all`, `profiles/create` | `src/core/account/profile.js:73,117,169` |
| Backup | `users/backup/import`, `users/backup/export` | `src/core/account/backup.js:13,77` |
| Social / content | `notice/all`, `person/list`, `friends/list`, `/api/feed/all`, `/api/reactions/get/...`, `/api/discuss/get/...`, `/api/ai/video-view/.../metadata`, release list at `tmdb.<cub_domain>?sort=releases` | `src/core/account/api.js:38-46,110`; `src/components/friend.js`; `src/components/feed.js:87`; `src/core/api/sources/cub.js:590-606`; `src/core/api/api.js:264-277` |

**Decision: every CUB-backed feature is Unsupported in v1.** There is no documented public API. Calling it would make CINEDRIVE depend on a third party's private service, it needs a Lampa account, and it would send user identifiers to that service. Local equivalents (bookmarks, history, continue watching) are reimplemented on-device. A user-configured WebDAV or file export/import could replace cloud sync later (post-v1 idea, not designed yet).

---

## 4. TMDB endpoints Lampa uses (reference for our TMDB client)

All of these are VERIFIED as call sites in `src/core/api/sources/tmdb.js` unless noted. Every call appends `api_key` and `language` (`:240-241`). Optional query params are `with_genres`, `page`, `query`, `with_keywords`, `watch_region`, `with_watch_providers`, `with_companies`, `with_networks`, `sort_by` and `with_original_language` (`:243-252`).

| Purpose | Endpoint | Lampa call site |
|---|---|---|
| Home rows | `movie/now_playing` (or `discover/movie?with_release_type=4\|5\|6&release_date.lte=...` when "only released" is on), `trending/movie/day`, `trending/movie/week`, `movie/upcoming`, `movie/popular`, `trending/tv/week`, `movie/top_rated`, `tv/top_rated` | `:122-133`, `:381-470` |
| Genre rows / category | `discover/movie`, `discover/tv` with `with_genres`, `sort_by` and other filters | `:490`, `:509-670` |
| Category menu (movie/tv) | `{movie\|tv}/now_playing`, `{movie\|tv}/popular`, `discover/{type}?sort_by=release_date.desc&year=Y&first_air_date_year=Y&vote_average.gte=7`, `tv/airing_today`, `tv/on_the_air`, `{movie\|tv}/top_rated` | `:1025-1070` |
| Genres list | `genre/movie/list` (Lampa only fetches the **movie** list. CINEDRIVE should also fetch `genre/tv/list`, a standard TMDB endpoint to confirm in TMDB docs: INFERRED) | `:1007-1023` |
| Details | `{movie\|tv}/{id}?append_to_response=content_ratings,release_dates,external_ids,keywords,alternative_titles,images&include_image_language=<lang>,en,null` | `:688` |
| Fallback overview | `{movie\|tv}/{id}` with `language=en` when the localized overview is empty | `:695-703` |
| Credits | `{movie\|tv}/{id}/credits` | `:732` |
| Recommendations / similar | `{movie\|tv}/{id}/recommendations`, `{movie\|tv}/{id}/similar` | `:736-742` |
| Videos (trailers) | `{movie\|tv}/{id}/videos` (in the UI language, plus `en`) | `:778-799` |
| Season | `tv/{id}/season/{n}`. Lampa has a "season fix" that splits season 1 by episode metadata when season N is missing. | `:272-296`, `:333-359`, `:1131-1139` |
| Collection | `collection/{id}` | `:716` |
| Movie release dates | `movie/{id}/release_dates` | `:135-160` |
| Search | `search/movie`, `search/tv`, `search/person` (3 parallel calls) | `:819-857` |
| Person | `person/{id}`, `person/{id}/combined_credits` | `:997-1004` |
| Company | `company/{id}`, `discover/{movie\|tv}?sort_by=vote_count.desc&with_companies={id}` | `:1118-1128` |
| External IDs | `{tv\|movie}/{id}/external_ids` | `:1072-1082` |
| Popular persons | `person/popular` | `src/components/myperson.js` (string match) |

**Image sizes Lampa uses** (VERIFIED): posters are selectable `w200`/`w300`/`w500`, default `w300` (`src/interaction/settings/params.js:534-538`). Backdrops use `w1280` for the background (`src/components/full.js:228`, `src/utils/utils.js:548`), `w780` for wide cards (`src/interaction/card/module/card.js:11`) and `w500` for collections. Episode stills use `w300` (`src/interaction/episode/module/card.js:54`). Profiles use `w200`/`w500` (`src/interaction/person/module/about.js:25`). Logos use `w500` (`src/interaction/media_loading.js:24`).

**CINEDRIVE image plan** (INFERRED, to be tuned on hardware): the display is 1920x720. A poster tile around 200x300 px suggests `w342` if `/configuration` offers it, otherwise `w300`. The backdrop is 1920 wide, so use `w1280` upscaled, or `original` only when the network allows. Stills use `w300`. Decode to the renderer's native format once and keep an LRU memory cache and a disk cache.

Behaviours worth copying as ideas (reimplemented): fall back to the English overview; filter out unreleased titles when "only released" is on; `include_adult=false` plus filtering on the `adult` flag (`:903-916`); child-profile genre forcing to animation (`:236`) belongs to parental controls (Unsupported in v1, see the matrix).

---

## 5. Feature parity matrix

Abbreviations: **RN** = reimplement natively, **AD** = adapt, **DR** = drop. **P** = Planned, **U** = Unsupported, **HW** = Requires hardware validation.

### 5.1 Browsing and catalog

| # | Lampa feature | Where in source | CINEDRIVE approach | v1 | Notes |
|---|---|---|---|---|---|
| 1 | Home screen with horizontal rows (now playing, trending day/week, upcoming, popular, top rated, genre rows, keyword and person rows) | `src/components/main.js` (53 lines, `Api.main`); `src/core/api/sources/tmdb.js:381-500`; `src/core/content_rows.js`, `src/core/content_rows_order.js` | AD: fixed set of 6-8 rows designed for 1920x720 (about 2.5 rows visible). Rows load lazily. | P · Implemented (desk): TMDB rows via Core `catalog.home`/`catalog.row`, library rows; E2E step 5 | Row order is user-reorderable in Lampa (`content_rows_order.js`). v1 uses a fixed order. Lampa's shuffled keyword and person rows (`Api.partKeywords`/`partPersons`, `:484-486`) are dropped. |
| 2 | Movies / TV category screens and submenu | `src/components/category/main.js`, `src/components/category/full.js`; `tmdb.js:509-670,1025-1070` | RN | P · Implemented (desk): Фильмы / Сериалы / Мультфильмы grids and «Фильтр» (`catalog.discover`) | Same TMDB lists as section 4. |
| 3 | Infinite category grid (paged) | `src/components/category/full.js`; `tmdb.js:801-817` (`list` skips pages emptied by filters) | RN: paged grid driven by the iDrive rotary controller, prefetching the next page. | P · Partially implemented: paged grid, stops at 10 pages (200 cards) with a "narrow the filter" note | Keep the "skip pages emptied by filters" behaviour. |
| 4 | Genre filter / advanced filter (genres, year, rating, sort, language) | `src/interaction/filter.js`, `src/interaction/content_filter/data.js`, `src/interaction/content_filter/menu.js` | AD: simplified filter sheet (type, genre, year range, sort). | P · Partially implemented: genre chips + sort mode; no year/rating/language filter | Lampa's full filter UI is too dense for a car screen. |
| 5 | Full card (details): backdrop, poster, title, year, rating, runtime, genres, overview, age rating | `src/components/full.js` (351 lines), `src/components/full/start.js`, `src/components/full/descr.js`; `tmdb.js:680-776` | RN | P · Implemented (desk): details via one `append_to_response` request; E2E step 7 | Use a single `append_to_response` request. Reduce parallel calls (section 2, rate limit). |
| 6 | Cast and crew row | `src/components/full/persons.js` | RN | P · Implemented (desk): cast row opens the person screen | From `/credits`. |
| 7 | Recommendations and similar rows on the card | `src/components/full/cards.js`; `tmdb.js:736-742` | RN | P · Implemented (desk): one row (recommendations, else similar) | |
| 8 | Collection (franchise) row | `tmdb.js:715-721` | RN | P · Not implemented: Core maps the collection id, no UI row | |
| 9 | Seasons and episodes screen (TV) | `src/components/episodes.js` (`Api.seasons`), `src/components/full/episodes.js`, `src/interaction/episode/`, `src/interaction/season/season.js`; `tmdb.js:272-359,1131-1139` | RN | P · Implemented (desk): season chips, episodes with saved progress; E2E steps 15-16 | Shows per-episode watched progress (see 5.4). Keep the "season fix" idea for shows where TMDB folds every season into season 1 (re-derive, do not copy). |
| 10 | Trailers (YouTube) | `tmdb.js:778-799`; `src/interaction/player/youtube.js`, `src/interaction/youtube.js` | DR | U | Needs YouTube playback, which means a web player or scraping. Both are out of scope (no WebView, no scraping). The card may show "Trailer available" as text only. |
| 11 | Person page (bio, photo, known for, filmography by department) | `src/components/person.js`, `src/interaction/person/person.js`; `tmdb.js:918-1005` | RN | P · Partially implemented: person screen (`catalog.person`); not compared with Lampa's layout | Simplify to bio plus "Movies"/"TV" rows. |
| 12 | Company / studio page | `src/components/company.js`; `tmdb.js:1084-1129` | RN | U | Low value in a car. Post-v1. |
| 13 | Search (movies, TV, people) with history | `src/interaction/search/global.js`, `src/interaction/search/results.js`, `src/interaction/search/history.js`, `src/interaction/search/sources.js`; `tmdb.js:819-896`; keyboard `src/interaction/keyboard/` | AD: native on-screen keyboard driven by the rotary controller and touch, with local search history. | HW · Implemented (desk): own on-screen keyboard RU/EN; history in UI memory only. Car text entry unverified | Text entry is the hard part. Whether MGU Render / the system offers a native IME, or touchpad handwriting on the iDrive controller, is **UNKNOWN**. Lampa's speech input and plugin search sources are dropped. |
| 14 | Facts / discussions / reactions on a card | `src/components/facts.js`, `src/components/discuss.js`, `src/interaction/discuss/discuss.js`; `src/core/api/sources/cub.js:590-606` | DR (CUB) | U | CUB-backed, section 3. |
| 15 | Release calendar ("Releases") | `src/components/relise.js`; `src/core/api/api.js:264-277` (`tmdb.<cub_domain>?sort=releases`) | DR (CUB). Optional TMDB replacement: `movie/upcoming` row. | U | The upcoming row in #1 covers most of the need. |
| 16 | Feed (news/posts) | `src/components/feed.js` (`/api/feed/all` on CUB) | DR | U | CUB. |
| 17 | Popular persons / subscribed persons | `src/components/myperson.js` (`person/popular`, `Account.Api.persons`) | DR | U | The subscription part is CUB. Popular persons alone has low value. |
| 18 | Local "recommended for you" row (TMDB `/recommendations` of items in watch history, scanned in the background every 120 s, cached) | `src/core/recomend.js:10-110`; `src/components/recomend.js`, `src/components/recommendations.js` | RN: compute recommendations on device from local history, rate-limited. | P · Not implemented | Pure TMDB plus local data, no CUB. Run at low priority. |
| 19 | Content-language selection for TMDB (`tmdb_lang`) | `src/interaction/settings/params.js:255` | RN | P · Implemented (desk): `tmdb.language`, empty overview falls back to en-US | Send TMDB `language=` and fall back to `en`. |
| 20 | "Only released" filter | `tmdb.js:122-133,184-229`; `src/lang/en.js:110-111` | RN | P · Not implemented | Default on. Needs `movie/{id}/release_dates`, so it costs extra calls. Make it cheaper by relying on `release_date` plus the `discover` release type. |
| 21 | Adult content filter | `tmdb.js:903-916`; `src/core/tmdb/keys.js` (adult keyword regex) | AD: `include_adult=false`, hide `adult:true`. No custom keyword lists. | P · Implemented (desk): `include_adult=false`, adult items removed | Lampa's political title filter (`keys.js` `filter`) and LGBT keyword lists are **not** carried over. |
| 22 | DMCA blocklist (`lampa_settings.dcma`) | `src/utils/utils.js:808-809`; `tmdb.js:686` | DR | U | Lampa-operated list delivered from its infrastructure. Not applicable. |

### 5.2 Torrent search and TorrServer playback flow

| # | Lampa feature | Where in source | CINEDRIVE approach | v1 | Notes |
|---|---|---|---|---|---|
| 23 | Parser configuration (type: Jackett-compatible / Prowlarr / TorrServer search; two URLs + keys each) | `src/core/api/sources/parser.js:23,107-116`; settings in `src/interaction/settings/params.js` | AD: list of user-added parsers (type, base URL, API key), **empty by default**. | P · Implemented (desk): parser list (add/edit/delete, enable, priority, «Проверить»), empty by default | Lampa rewrites `jacred.xyz` to `jac.red` (`parser.js:109-110`), a built-in source hint. **We ship no such hint or default.** |
| 24 | Jackett-API search (also used for JacRed): `GET {base}/api/v2.0/indexers/{all\|status:healthy}/results?apikey=&Query=` plus extra `title`, `title_original`, `year`, `is_serial`, `genres`, `Category[]=2000\|5000(,5070)` | `src/core/api/sources/parser.js:292-331` | RN: implement from Jackett's own API source (Jackett reference clone) and JacRed's source (jacred reference clone). | P · Implemented (desk): Core fan-out + merge; E2E (Jackett) and emulator (Jackett + JacRed + Prowlarr) vs MOCK servers; real servers untested | Whether `title`, `title_original`, `year`, `is_serial` and `genres` are JacRed extensions or are ignored by stock Jackett is **INFERRED** (they look like JacRed extras). Confirm against `cdrefs/jacred-fdb_jacred` and `cdrefs/Jackett_Jackett`. |
| 25 | Prowlarr search: `GET {base}/api/v1/search` with `apikey`, `query`, `categories=2000\|5000` | `src/core/api/sources/parser.js:333-380` (the comment cites https://wiki.servarr.com/en/prowlarr/search#search-feed) | RN from Prowlarr docs and source | P · Implemented (desk): as #24, vs MOCK only | |
| 26 | TorrServer-side search: `/search/?query=` (rutor) and `/torznab/search/?query=` | `src/core/api/sources/parser.js:385-440` | DR in v1 | U | `/search/` uses TorrServer's built-in **rutor scraper**, a public-tracker scrape that conflicts with our no-built-in-sources policy. `/torznab/` depends on the user's TorrServer config. Revisit Torznab post-v1 after confirming it in `cdrefs/YouROK_TorrServer`. |
| 27 | Torrent results list: filter by quality, voice/translation, tracker, season, subtitles and language; sort by seeders, size or date; mark already-viewed results | `src/components/torrents.js` (1042 lines), `src/components/torrents/parser.js`, `src/components/torrents/voices.js`, `src/components/torrents/lang.js` | AD: simplified list (title, size, seeders, quality badge) with sort and a few filters (quality, season). | P · Partially implemented: badges, engine verdicts, 4 sort modes, autoplay of the best "ok" source; no quality/season filters | Russian-specific voice-over detection (`voices.js`) is dropped in v1. A generic 4K/1080p/720p and HDR/HEVC badge from the title is kept because it drives the codec warning (#38). |
| 28 | Search refinement ("clarification"), manual query edit | `parser.js:301` (`params.clarification`) | AD | HW | Needs text entry (see #13). |
| 29 | Add a torrent to TorrServer and get its hash: `POST {ts}/torrents` with `{action:'add', link, title, poster, data}` | `src/interaction/torrent.js:124-154`; `src/interaction/torserver.js:100-160` | RN from the TorrServer source (`cdrefs/YouROK_TorrServer`). | P · Implemented (desk): `playback.prepare` adds magnet/infohash/torrent URL with ownership; E2E step 9 | `data` carries Lampa's movie JSON. We store a compact JSON of our own (TMDB id, type, season). |
| 30 | Poll the file list: `POST {ts}/torrents {action:'get', hash}` every 2 s for up to 45 tries (90 s), then `drop` | `src/interaction/torrent.js:156-186` | RN | P · Implemented (desk): poll every 2 s, ≤ 45 tries | Cancellable progress UI. |
| 31 | File list: filter by video extension, natural sort, parse season/episode, map to TMDB episodes, show viewed progress | `src/interaction/torrent.js:201-248,348-...`; `src/utils/episodes_parser.js`; `src/interaction/torserver.js` (`parse`, `clearFileName`) | RN (own parser) | P · Implemented (desk): video filter, natural sort, S/E match for TV, file picker; E2E step 16 | |
| 32 | Stream URL: `{ts}/stream/{filename}?link={hash}&index={id}&preload\|play`; preload status polled via `&stat` until at least 95% or 30 s stall | `src/interaction/torserver.js:248-251`; `src/interaction/torrent.js:276-346` | RN | HW · Implemented (desk): Range stream read by the REAL release player in Docker (E2E step 9). Car network unverified | Whether the native player can consume TorrServer's HTTP stream (range requests, MKV/MP4) at acceptable latency is the central hardware question. |
| 33 | TorrServer GStreamer/HLS transcoding: `{ts}/gst/echo`, `{ts}/gst/{hash}/master.m3u8`, `{ts}/gst/remove` | `src/interaction/torserver.js:205-262,269` | DR in v1 | U | These `/gst/` routes may not exist in upstream TorrServer (UNKNOWN; check `cdrefs/YouROK_TorrServer`). They may belong to a fork. Server-side transcoding is still a useful fallback for HEVC/AC-3 if upstream supports it. |
| 34 | TorrServer timecode tracking (`/viewed` list/set) | `src/interaction/torserver.js:69-89`; `src/interaction/torrent.js:166-172` | AD: optional, read-only import of viewed flags. | U | Local timecodes (#45) are the source of truth in v1. |
| 35 | "My torrents" (list and remove torrents on the user's TorrServer) | `src/components/mytorrents.js` (`Torserver.my`, `Torserver.remove`); `src/interaction/torserver.js:43-50,286-295` | RN | P · Not implemented (client functions exist, no UI) | |
| 36 | TorrServer settings and cache view (`/settings`, `/cache`) | `src/interaction/torserver.js:60-66,188-203` | DR | U | Users configure TorrServer on its own web UI. |
| 37 | External subtitles shipped inside a torrent (`.srt` and similar next to the video, parsed with `subsrt`) | `src/interaction/torrent.js:250-274`; `src/utils/subsrt/` | RN: SRT (plus maybe ASS-as-plain-text) parser, rendered natively. | HW | Native text rendering over video depends on the render pipeline. |

### 5.3 Player

| # | Lampa feature | Where in source | CINEDRIVE approach | v1 | Notes |
|---|---|---|---|---|---|
| 38 | Built-in player (HTML5 video plus hls.js/dash.js, Tizen and webOS variants) | `src/interaction/player.js`, `src/interaction/player/video.js` (imports `video/hls`, `video/dash`, `video/tizen`, `video/webos`) | RN: native player on MGU. The decode path (hardware vs software, `native/jpeg_frame.c` / `native/audio_bridge.c` patterns in `MGU-LAMPA/native/`) is decided in the architecture docs. | HW · Implemented (desk): release player 0.1.0, SW H.264 in Docker (ubuntu:18.04); MSDK path unverified on car | `MGU-LAMPA/README.md` ("Известные ограничения") records that under software Chromium on this head unit **HEVC showed no picture and AC-3/E-AC-3/DTS had no sound**, and heavy 1080p stuttered. These are VERIFIED for that Chromium setup only. Native decoder capabilities are **UNKNOWN**. |
| 39 | Play/pause, seek with a configurable rewind step | `src/interaction/player/panel.js`; `player_rewind` in `src/interaction/settings/params.js:640` | AD: iDrive rotate = seek, press = play/pause, back = exit. | HW · Implemented (desk): OSD play/pause, −30/−10/+10/+30 s (`player.seekStepS`); car input unverified | Input event mapping depends on the controller API. |
| 40 | Audio track selection | `src/interaction/player/video.js:376-387` | RN | HW · Partially implemented: button with > 1 track (re-opens the session); not in E2E | Depends on demuxer support (MKV multi-audio is common in torrents). |
| 41 | Subtitle track selection, embedded and external | `src/interaction/player/subtitles.js`, `src/interaction/player/subs.js`; `video.js:376` | RN | HW · Partially implemented: button only when the player reports tracks; the player reports none in 0.1.0 | |
| 42 | Playlist / next episode / autoplay next | `src/interaction/player/playlist.js`; `src/interaction/torrent.js:695-730` (`autostart`) | RN | P · Partially implemented: «Следующая серия» button + auto-next setting; not in E2E | Built from the torrent file list. |
| 43 | Skip segments (intro/credits) | `src/interaction/player/segments.js`, `src/interaction/player/skip.js` (segment data arrives with the play request) | DR | U | Segment data has no public source we may use. |
| 44 | External players (VLC, MX, Infuse, tvOS deep links and similar) | `src/interaction/player.js:520-680`; `src/core/externalPlayer.js`, `src/core/infusePlayer.js` | DR | U | No such apps on MGU. |
| 45 | Timecodes / resume: localStorage `file_view[_profile]`, keyed by `Utils.hash(...)` of season/episode/original title, with a card-link index for title changes; policy setting `player_timecode` = again / continue / ask | `src/interaction/timeline.js:133-281,319-344`; `src/interaction/settings/params.js:650-653` | RN: on-device store keyed by `(tmdb_type, tmdb_id, season, episode)`, saved every 10 s and on pause/exit. Default policy is "ask". | P · Implemented (desk): progress every 10 s, on pause/end/leave; survives a Core restart; resume E2E steps 12-14 | Keying by TMDB ids avoids Lampa's title-hash fragility, which Lampa itself patches with `link()`/`indexKey` (`timeline.js:75-109`). |
| 46 | Playback info / stats overlay, charts, chat, reactions | `src/interaction/player/playback_info.js`, `charts.js`, `chat.js`, `reaction.js` | DR, except a minimal info overlay (codec, resolution, buffer) | P (minimal) · Partially implemented: Diagnostics screen (`diag.status`), no overlay in the player | The info overlay is a debugging aid on hardware. |
| 47 | Volume normalization (`player_normalization`) | `src/interaction/settings/params.js:797` | DR | U | Car audio is handled by the head unit. |
| 48 | **Driving safety: video while moving** | Not in Lampa. `MGU-LAMPA/README.md` already pauses video in motion by default (pause / audio only / unrestricted for passengers). | AD from MGU-LAMPA (MIT, ours). | HW · Implemented (desk): fail-closed park gate, 3 modes, consent, drive lock (ADR-0020, ADR-0022); E2E steps 11, 17. Car signals unverified | Speed signal source and legal requirements must be confirmed on the target firmware. Video must be blocked while driving by default. |

### 5.4 Library: bookmarks, history, continue watching

| # | Lampa feature | Where in source | CINEDRIVE approach | v1 | Notes |
|---|---|---|---|---|---|
| 49 | Bookmarks with categories `like`, `wath` (sic), `book`, `history` and marks `look`, `viewed`, `scheduled`, `continued`, `thrown`, stored locally in localStorage `favorite` | `src/core/favorite.js:12-15,105-130,337-360`; `src/components/favorite.js` (`Api.favorite`), `src/components/bookmarks.js`; `src/core/api/api.js:186-205` | AD: on-device store with three lists, "Watchlist", "Favorites" and "History", plus optional statuses (watching / watched / dropped). | P · Partially implemented: one bookmarks list; no categories or statuses | Lampa's local storage works without CUB (VERIFIED: `Storage.get('favorite')`). CUB only syncs it (`src/core/account/bookmarks.js`). |
| 50 | "Continue watching" row on home and category screens | `src/core/favorite.js:20-60` (`ContentRows.add('continue_watch')`), `:385-411` (`continues`) | RN from local history plus timecodes | P · Implemented (desk): «Продолжить» row (≥ 30 s, not watched); E2E step 13 | |
| 51 | Watch history screen (local, plus CUB watch history) | `src/components/watch_history.js` (378 lines; `Account.Api.watchHistory`, `Favorite.history`); `src/core/account/api.js:177-226` | AD: local only | P (local) · Implemented (desk) / U (CUB) | |
| 52 | Watched-episode markers on cards and episodes | `src/interaction/timeline.js:319-344`; `src/core/markers.js` | RN | P · Partially implemented: episode progress on Details; no markers on cards | |
| 53 | Timetable: upcoming episodes of bookmarked series, cached, polling `tv/{id}` and `tv/{id}/season/{n}` with a 7-day season refresh | `src/core/timetable.js:24-313`; `src/components/timetable.js` | RN: compute from local bookmarks via TMDB, rate-limited. | P · Not implemented | No CUB needed in local mode (VERIFIED: it uses `TMDB.get`). Notification popups are dropped. A badge on the card is kept. |
| 54 | Subscriptions to new voice-over translations | `src/components/subscribes.js` (`Account.Api.subscribes`); `src/core/account/api.js:126-175` | DR | U | CUB. |
| 55 | CUB cloud sync of bookmarks, timeline and profiles; device pairing by code; backups | `src/core/account/*.js` (3612 lines in total) | DR | **U** | No documented public API (section 3). |
| 56 | Local profiles (multiple users) | `src/core/account/profile.js` (CUB-backed) | DR | U | Possible post-v1 as on-device profiles, which would tie in with BMW driver profiles (UNKNOWN whether the API exposes them). |
| 57 | Friends, notices, bell | `src/components/friend.js`; `src/interaction/notice/*.js`; `src/interaction/bell.js` | DR | U | CUB. |
| 58 | Local data backup / export | `src/core/account/backup.js` (CUB) | AD: export/import JSON to USB or a user URL | U | Post-v1 replacement for cloud sync. |

### 5.5 Navigation, input, settings, localization, platform

| # | Lampa feature | Where in source | CINEDRIVE approach | v1 | Notes |
|---|---|---|---|---|---|
| 59 | Activity stack (push/back/replace, history state, limit of stacked screens) | `src/interaction/activity/activity.js` (`push`, `back`, `replace`, `limit`, `backward`) | RN: native screen stack with a depth limit (memory). | P · Implemented (desk): `nav_stack.js` with depth limit | |
| 60 | Controller focus model: named controllers, `toggle`, `move(direction)`, `enter`, `back`, collection focus | `src/core/controller.js:71-523`; spatial nearest-element navigation in `src/interaction/keyboard/navigation.js:26-68` | AD: focus graph per screen. iDrive rotate maps to next/previous within a row, tilt (push left/right/up/down) moves between rows and columns, press = enter, back key = back, long press = context menu. Touch is supported too. | HW · Implemented (desk): focus engine, keys and touch in the emulator; car input unverified | `MGU-LAMPA/README.md` maps rotate, tilt and press to navigation and long press to back. Our previous app VERIFIED this works with app-kit. Event names under MGU Render are in `MGU-LAMPA/.kit/kit/renderd` docs (not re-read for this document). |
| 61 | Router (named routes such as `full`, `actor`) | `src/core/router.js` | RN | P · Implemented (desk): `apps/cinedrive/screens.js` | |
| 62 | Settings UI (many sections: interface, TMDB, parser, TorrServer, player, parental, account) | `src/interaction/settings/*.js`, `src/interaction/settings/params.js` | AD: a few sections: Sources (TMDB key, parsers, TorrServer), Playback (resume policy, video in motion), Interface (language), About/Credits (TMDB attribution, licences). | P · Implemented (desk): profile/language, TMDB (key, language, base URLs), parsers, TorrServers, player, driving mode, network, cache, diagnostics, About | All source fields are empty by default. URLs are validated, and an "HTTP vs HTTPS" warning is shown. |
| 63 | TorrServer URL x2 with a toggle | `src/interaction/torserver.js:29-34` | AD: one or more user-entered servers | P · Implemented (desk): several servers, primary, «Проверить», Basic auth; no failover during playback | Basic-auth support depends on what TorrServer offers (check `cdrefs/YouROK_TorrServer`). UNKNOWN here. |
| 64 | Interface localization: 15 language files (`be bg cs en es fr he lt pl pt ro ru uk zh`) with `meta.js` | `src/lang/`; `src/lang/README.md`; `src/core/lang.js` | RN: our own string tables. v1 ships **en** and **ru** (written by us, not copied). | P · Partially implemented: RU complete, EN partial (missing strings fall back to RU) | Hebrew needs RTL support, which is out of scope for v1. Whether the native renderer supports the needed fonts and glyphs (Cyrillic, CJK) is **UNKNOWN**. Check MGU Render docs or fonts. |
| 65 | Parental control (PIN, child profiles, genre forcing) | `src/interaction/parental_control.js`; `src/core/account/permit.js`; `tmdb.js:236` | DR | U | Post-v1. |
| 66 | Plugins / extensions store, themes, screensavers, ads (VAST/IMA), IPTV, YouTube, iframe, speedtest, developer console | `src/interaction/extensions/`, `src/core/plugins.js`, `src/core/theme.js`, `src/interaction/screensaver/`, `src/interaction/advert/`, `src/core/iptv.js`, `src/interaction/iframe.js`, `src/interaction/speedtest.js`, `src/interaction/console.js` | DR | U | Plugins would allow remote code and preset sources, which conflicts with the no-preset-sources policy and the native-only design. No ads. |
| 67 | Platform adapters (Android, Tizen, webOS, Orsay) | `src/core/android.js`, `src/core/tizen.js`, `src/core/orsay.js`, `src/interaction/webos_launcher.js` | DR | U | The target is MGU only. |
| 68 | Network layer with response caching (`cache: {life}`) | `src/utils/reguest.js`; `src/utils/cache.js` | RN: native HTTP client with a disk cache (TTL at most 7 days), timeouts and cancellation per screen. | P · Implemented (desk): Core HTTP client (timeouts, cancel, Retry-After) + TMDB disk cache ≤ 7 days | TLS capabilities of the target runtime are **UNKNOWN** (`MGU-LAMPA/README.md` hit `ERR_SSL_VERSION_OR_CIPHER_MISMATCH` against one server under Chromium). |
| 69 | Image loading with a broken-image counter that auto-enables the proxy after 50 failures | `src/core/tmdb/tmdb.js:39-49` | AD: count failures and show a "TMDB unreachable, check network or set a custom image base" hint. Never switch to a third-party host automatically. | P · Partially implemented: `net.state` offline/degraded and cached rows; no dedicated hint | |

---

## 6. v1 summary

**Release 0.1.0 (desk):** implemented end to end against MOCK servers: TMDB home rows, category grids,
details, cast/person, recommendations, seasons/episodes, search with our keyboard, parser and
TorrServer settings with tests, Jackett/JacRed/Prowlarr search with verdicts, TorrServer add → file
pick → stream, native player (SW H.264 in Docker), progress/resume, continue watching, bookmarks,
history, driving modes with consent, About with the TMDB notice. Not implemented in 0.1.0: collections,
"only released", recommended-for-you row, timetable, My torrents, result filters, subtitles from the
player. Everything marked HW is still unverified on the car.

Original v1 plan:

- **Planned (native):** TMDB catalog (home rows, categories, details, seasons/episodes, cast, recommendations, collections, person), filters, local bookmarks/history/continue-watching/timetable/recommended row, user-configured Jackett-API (JacRed) and Prowlarr search, the TorrServer add → files → stream flow, My torrents, local timecodes with a resume policy, settings, en/ru localization, TMDB attribution screen.
- **Requires hardware validation:** native playback of TorrServer HTTP streams (codecs: HEVC, AC-3/E-AC-3/DTS; containers: MKV/MP4), audio and subtitle tracks, subtitle rendering, iDrive input mapping, text entry for search, video-in-motion lock, fonts and glyph coverage, TLS.
- **Unsupported in v1:** everything backed by CUB (sync, profiles, feed, releases, discussions, reactions, subscriptions, friends, notices, backups), YouTube trailers, external players, plugins/themes/ads/IPTV, skip-segments, TorrServer rutor search and `/gst/` transcoding, parental control, company pages.

---

## 7. Open questions (UNKNOWN)

1. Native video/audio decode capability on MGU High with the target firmware: hardware H.264/HEVC decode, AC-3/E-AC-3/DTS audio. This decides whether TorrServer playback is viable at all.
2. Text input on MGU Render (system IME or a custom on-screen keyboard; iDrive touchpad handwriting).
3. Font and glyph coverage for Cyrillic and other scripts in the native renderer.
4. Exact scope and date of TMDB's Russia/Belarus suspension (the blog post did not load). Whether TMDB API traffic from Russian mobile networks or SIMs is blocked today must be tested from the car's real network.
5. Whether the TMDB v4 read-access token works as a Bearer token for every v3 endpoint we use (check https://developer.themoviedb.org/docs/authentication-application).
6. Which of Lampa's Jackett query extras (`title`, `title_original`, `year`, `is_serial`, `genres`) JacRed supports, and whether stock Jackett ignores them. Confirm in `cdrefs/jacred-fdb_jacred` and `cdrefs/Jackett_Jackett`.
7. Whether TorrServer upstream (`cdrefs/YouROK_TorrServer`) provides `/gst/*`, `/viewed`, `/torznab/search`, and basic auth.
8. Legal and UX rules for video playback while the vehicle moves, and how to read vehicle speed on this firmware.
9. The licence conflict in Lampa (GPL-2.0 `LICENSE` vs ISC `package.json`). It does not matter if we reuse nothing, which is the recommendation.
