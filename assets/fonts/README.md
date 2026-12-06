# UI font sources

## Inter (`inter/`)

- `Inter-V.ttf`: Inter variable font, name table "Inter V", version 3.015 (git-7f5c04026), axes
  `wght` 100-900 (default 400) and `slnt`. Copyright © 2016-2020 The Inter Project Authors. Licence:
  SIL Open Font License 1.1, no Reserved Font Name (`inter/OFL.txt`; docs/LICENSE_AUDIT.md §3.3).
  SHA-256 `ab348def7a91b2ae43926c6c08fc90bf77fa8c7091f7e9e9549185eb3fbeb3d5`.
- Provenance: copied from a third-party application installed on the development machine (the
  1Password macOS app bundle carries this OFL font file as `Inter-V.ttf`); not downloaded during this
  work. Its name table says Inter 3.015 under the OFL 1.1, which allows redistribution, but the file is
  **NOT verified byte-identical to an upstream Inter release** (no upstream copy was available to compare
  against). **Replace it with the file from a pinned upstream Inter release** once a download is
  approved, check the name table and licence, record the release and its SHA-256 here and in
  docs/LICENSE_AUDIT.md (row 16), then run `node tools/bake_fonts.js` and commit the regenerated
  `packages/ui/fonts/*.js` (their `fontSha256` changes).
- `inter/OFL.txt`: the OFL 1.1 text with Inter's copyright line. The licence body was checked to be
  identical (apart from trailing spaces) in two independent copies (the kit's `OFL-NotoSansSC.txt` and
  a Manrope `OFL.txt`).

## What ships

Only the baked atlases (`packages/ui/fonts/ui_font_regular.js`, `ui_font_bold.js`), a derivative of
Inter under the OFL; their SPDX line says `OFL-1.1`. The OFL text must ship with the app: the app
bundle (`tools/app_bundle.js`) carries only `*.js`, so the release package must add
`assets/fonts/inter/OFL.txt` as `licenses/Inter-OFL.txt` next to the notices. **A release without it
breaks the OFL; this blocks the release.** The TTF itself is not shipped.

## Rebuild

```sh
node tools/bake_fonts.js            # writes packages/ui/fonts/ui_font_{regular,bold}.js
node tools/bake_fonts.js --check    # exit 1 if they are stale (pixels compared, not deflate bytes)
```

Faces: `ui-regular` (wght 400: 24, 30 px) and `ui-bold` (wght 600, SemiBold: 24, 30, 40, 56 px), the
type scale of `packages/ui/theme_midnight.js`. Charset: ASCII, Latin-1, Cyrillic U+0400-045F, dashes,
quotes, ellipsis, №, ₽, €, arrows; plus the font's .notdef box for missing glyphs.
