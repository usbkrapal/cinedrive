# Source Selection Engine

Code: `packages/selection/` (pure, no I/O except the history file). Used by Core's `sources.find`
(`packages/core/core_sources.js`). Contract of the verdict: [CORE_API.md](CORE_API.md) §6.
Decision record: [ADR-0025](adr/0025-core-implementation-0-1-0.md).

> **Everything here is a prediction from release titles, UNVERIFIED ON CAR.** Whether a given file
> really decodes on the MGU is only known after the player opens it. The engine never touches a car.

## 1. Inputs

- A normalized `SourceResult` (`packages/providers/common/source_result.js`): title, size, seeders,
  parsed quality (resolution, codec, HDR, audio codecs, 10-bit, remux), languages/voices, season and
  episode, uri (magnet / infohash / torrent URL; never sent to the UI).
- `ctx.prefs` from settings: `player.maxResolution` (720p / 1080p / 2160p), `player.allowHevc`,
  `player.audioLang` (auto / ru / en / original / any), `ui.language`.
- `ctx.caps.hevc`: true only when the player announced the `hevc` capability in its player-ctl hello.
- `ctx.want`: the item (`tmdbType`, `season?`, `episode?`).
- `ctx.mode`: see §3. Contract v1 has no `sources.mode` setting yet, so Core runs `auto`
  (requested from the contract area; Core picks it up as soon as the key exists).

## 2. Rules (preferences)

| Topic | Rule | Reason codes |
|---|---|---|
| Resolution | 720p preferred (SW decode budget, ADR-0003); 1080p ok; **never auto 4K**: 2160p is `unsupported` unless `maxResolution` = 2160p **and** mode `max_quality`, and then only `warn` | `res_ok`, `res_over_1080` |
| HDR / DV / 3D | always `unsupported` (no tone mapping, no HDR display path) | `hdr` … |
| Video codec | H.264 8-bit best; HEVC only when the user allowed it **and** the player caps say `hevc`, otherwise `unsupported`; AV1, VP9, MPEG-2, Xvid/DivX, VC-1, H.264 10-bit `unsupported`; unknown codec → `unknown` | `h264_ok`, `hevc_gated`, `codec_unknown` |
| Audio | AAC preferred (copied, no CPU; +30, +80 with an AAC-only player). With the player cap `audio_transcode` (0.1.6, ADR-0033; Core assumes it until the player's first hello) AC3 / E-AC3 / DTS / TrueHD are playable: `info` with detail `transcode` and a small cost (−10 / −10 / −20 / −40; a `minus` −100 in `compat`), never a reason to leave the first tier; FLAC, MP3, MP2, Opus, Vorbis: −10, no reason. A player without the cap (0.1.5): AC3 / E-AC3 / DTS / TrueHD are a minus (block in `compat`) and keep a release out of the first tier | `aac_ok`, `audio_ac3`, `audio_eac3`, `audio_dts`, `audio_truehd`, `audio_unknown` |
| Size | very large files are a minus (more in `data_saver`) | `size_huge` |
| Availability | 0 seeders: strong minus and never auto-picked; < 5 seeders minus; more seeders a small log bonus | `no_seeders`, `low_seeders` |
| Series | wrong season or episode: strong minus; matching episode: plus; season pack: info | `season_mismatch`, `episode_mismatch`, `episode_match`, `season_pack` |
| Language | the dubbing (§5) has the language of `player.audioLang` (auto = UI language; original = the original sound is named; any = always). A title written in Russian alone is no match | `lang_match`, `lang_other`, `lang_unknown` |
| Keyed link | a torrent URL with an indexer key needs the user's consent before Core hands it to TorrServer (ADR-0016) | `keyed_link` |

Level: any `block` reason → `unsupported`; else codec or audio unknown with nothing else negative →
`unknown`; else any `minus` → `warn`; else `ok`. Reasons are sorted block, minus, plus, info and
capped at 16. Every code has Russian and English text in `selection_reasons.js`
(`explain(reason, 'ru')`), e.g. «Видео H.264: поддерживается».

## 3. Modes

| Mode | Behaviour |
|---|---|
| `auto` | balanced; 720p first, then 1080p |
| `compat` (max compatibility) | only H.264 + AAC are good; non-AAC audio blocks; unknowns penalized |
| `data_saver` | 480p/720p first, small files rewarded, big ones punished |
| `max_quality` | 1080p first, big files fine; 2160p allowed only as described in §2 |
| `manual` | verdicts are shown, order is by seeders, nothing is picked automatically |

`rankOf(verdict, result, mode)` gives a global integer (lower = better) that does not depend on the
batch, so partial results from different parsers sort consistently in the UI. Tiers: the wanted
language in a copy worth watching (sound the player can take or not stated, at least 5 seeders, no huge remux, no
CAM/TS, which also loses 200 points); other playable matches; another season or
episode; `unsupported`. `pickAuto(list, mode)` returns the best playable entry with
seeders, or null in `manual`.

## 4. History of successful playback

`selection_history.js`, file `<stateDir>/playok` (ADR-0005 collection). A source counts as played
when the user watched at least 2 minutes of it (Core sees `library.progress.save` after a
`playback.prepare` of that source). Only the tracker name and the release group (`-GROUP` suffix)
are stored, never links, hashes or titles. Later results from the same tracker/group get a bounded
bonus (≤ 90 points, total history bonus ≤ 100), which survives restarts.

## 5. Dubbing

`packages/providers/common/dubbing.js` reads `{langs, kinds, original, studio}` from the title, the provider's languages
and voices and its category names (Jackett `CategoryDesc`, Prowlarr `categories[].name`). Kinds, best first: `dub`,
`license`, `mvo`, `dvo`, `avo`, `vo`. Subtitle parts are cut out first; language words count only behind the film's name;
never in an episode's name («S01E02.The.Russian.Job»), or as a bracket of their own («[RUS(int), JAP+Sub]»); short codes
(«| D», «/ 2 x ДБ, АП (Имя) /») only as a segment of their own. A kind or a provider's voice without a language is Russian
(Ukrainian) only in a title written in that language; «English Dub» is English. Beside a Ukrainian track each track counts for
itself: «Dub + MVO (Ukr)» in a Russian title is a Russian dub and a Ukrainian voice-over. «2xRus» is read like «Rus». Nothing stated = empty = «Озвучка не
указана». With TMDB's original language (`knownDub`) Core adds it to `langs` when the original sound is named, and calls
sound in it the original. **The one assumption:** a Russian film or series whose release names no language and no
translation has Russian sound. Core also takes the dubbing of the other copy when one torrent came from two
parsers. Titles can be wrong: what a file really has is known when the player opens it.

## 6. Tests

`packages/selection/test/selection.test.js` (rules, modes, ranking, reason texts, history) and the
end-to-end flows in `packages/core/test/core_flow*.test.js` (verdicts on MOCK parser results).
