<!-- SPDX-License-Identifier: MIT -->
# Report relay request schema v1

Normative for `POST <relay>/report` (ADR-0028). The relay's check is `src/validate.js`; Core's composer
is `packages/core/report_compose.js`. Change both and this file together; a breaking change means
`schema: 2` (the relay answers `400 bad_schema {field: "schema", reason: "unsupported"}` to others).

## Request

- Method `POST`, path exactly `/report`, header `Content-Type: application/json` (charset optional).
- Body: UTF-8 JSON (invalid UTF-8 → `bad_json`), at most **65 536 bytes** (Core keeps its bodies
  ≤ 48 KiB). No authentication header: the relay holds no client credentials.

```jsonc
{
  "schema": 1,                          // number, exactly 1                            required
  "kind": "cinedrive-report",           // exactly this string                          required
  "reportId": "3f9c0a7e12b44d01",       // /^[A-Za-z0-9_-]{8,64}$/, chosen by Core,     required
                                        //   the same on every resend (de-duplication)
  "createdAt": "2026-12-06T10:15:00.000Z", // string ≤ 40 (Core's clock, may be wrong)   required
  "origin": "sources",                  // "sources" | "player" | "settings" | "diagnostics"  required
  "versions": {                         // required; only these keys; strings, or null where marked
    "core": "0.1.3",                    //   string ≤ 64                                 required
    "app": "0.1.3",                     //   string ≤ 64 | null                          optional
    "player": "0.1.0",                  //   string ≤ 64 | null                          optional
    "platform": "mgu",                  //   string ≤ 32 | null                          optional
    "node": "v8.16.2",                  //   string ≤ 32 | null                          optional
    "openssl": "1.0.2s"                 //   string ≤ 64 | null                          optional
  },
  "error": {                            // required key; null for a report without an error
    "code": "prepare_failed",           //   non-empty string ≤ 64                       required
    "cause": "ETIMEDOUT",               //   string ≤ 200 | null                         optional
    "message": "Не удалось…",           //   string ≤ 500 | null (the text the user saw) optional
    "screen": "sources",                //   string ≤ 64 | null                          optional
    "operation": "play.prepare",        //   string ≤ 64 | null                          optional
    "at": "2026-12-06T10:14:58.000Z",   //   string ≤ 40 | null                          optional
    "title": "Название (2020)"          //   string ≤ 200 | null (failing item only)     optional
  },                                    //   no other keys
  "status":     { },                    // object | null, optional  (reduced diag.status)
  "net":        { },                    // object | null, optional  (diag.status.net without errors)
  "lastErrors": { },                    // object | null, optional  (last error per service)
  "drive":      { },                    // object | null, optional  (park / driving mode / screen)
  "logs": {                             // required; exactly these two keys
    "core": ["…"],                      //   array ≤ 250 of strings ≤ 1000 characters    required
    "ui":   ["…"]                       //   array ≤ 100 of strings ≤ 1000 characters    required
  },
  "truncated": false                    // boolean, optional: Core cut logs to fit
}
```

Any other top-level key, or any other key in `versions`, `error` or `logs`, is rejected
(`unknown_field`).

### Free-form parts (`status`, `net`, `lastErrors`, `drive`)

Plain JSON (objects, arrays, strings, finite numbers, booleans, null) with these limits:

| Limit | Value |
|---|---|
| nesting depth below the part (the part itself is depth 0; a value at depth 6 that is an object or array is rejected) | 6 |
| JSON nodes over all four parts together (every value counts, containers included) | 3000 |
| string length | 1000 characters |
| array length | 200 |
| object key length | 64 characters |

The relay does not interpret these parts; it forwards them (scrubbed again, see README "Scrubbing").

## Responses

All bodies are JSON; `Cache-Control: no-store`; no CORS headers.

| Status | Body | Client (Core) action |
|---|---|---|
| 200 | `{"ok":true,"id":"<reportId>"}` | delivered; done |
| 200 | `{"ok":true,"id":"<reportId>","duplicate":true}` | delivered earlier (resend after a lost reply); done |
| 400 | `{"ok":false,"error":"bad_json"}` | final, drop (a bug) |
| 400 | `{"ok":false,"error":"bad_schema","field":"versions.core","reason":"required"}` | final, drop (a bug) |
| 404 / 405 | `{"ok":false,"error":"not_found" \| "method_not_allowed"}` | final (wrong URL) |
| 413 | `{"ok":false,"error":"too_large","max":65536}` | final |
| 415 | `{"ok":false,"error":"unsupported_media_type"}` | final |
| 429 | `{"ok":false,"error":"rate_limited","scope":"ip"\|"global"\|"busy","retryAfter":<s>}` (busy: the same id is being sent now) + `Retry-After` | keep, retry later |
| 502 | `{"ok":false,"error":"upstream"}` | keep, retry later |
| 503 | `{"ok":false,"error":"not_configured"}` | keep, retry later |
| 500 | `{"ok":false,"error":"internal"}` | keep, retry later |

`reason` values: `object`, `required`, `unknown_field`, `unsupported`, `format`, `enum`, `string`,
`string_or_null`, `too_long`, `empty`, `array`, `too_many_items`, `object_or_null`, `too_deep`,
`too_many_nodes`, `key_too_long`, `number`, `json`, `boolean`. `field` is a path such as `logs.core[3]`
or `$` for the body itself.
