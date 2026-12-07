---
name: CINEDRIVE «Midnight Cinema»
description: Native video app for the BMW iDrive 7 centre display (1920x720, app layer 1790x638), drawn through mgu-render with baked glyph atlases. No HTML.
source: packages/ui/theme_midnight.js (normative); this file explains it
colors:
  bg: "#080A0E"
  surface: "#10141A"
  surface-raised: "#141820"
  surface-high: "#1B2029"
  outline: "#252B34"
  text: "#F5F7FA"
  text-dim: "#929CAA"
  text-disabled: "#5A6370"
  accent: "#278CFF"
  accent-hi: "#65B2FF"
  accent-tint: "#14294A"
  accent-tint-hi: "#1C3966"
  success: "#36C98F"
  warning: "#F5B94C"
  danger: "#F06464"
  scrim: "#080A0EDB"
typography:
  hero: { fontFamily: "Inter (baked, wght 600)", fontSize: "56px", fontWeight: 600, lineHeight: "68px" }
  section: { fontFamily: "Inter (baked, wght 600)", fontSize: "40px", fontWeight: 600, lineHeight: "48px" }
  body: { fontFamily: "Inter (baked, wght 400)", fontSize: "30px", fontWeight: 400, lineHeight: "36px" }
  body-strong: { fontFamily: "Inter (baked, wght 600)", fontSize: "30px", fontWeight: 600, lineHeight: "36px" }
  secondary: { fontFamily: "Inter (baked, wght 400)", fontSize: "24px", fontWeight: 400, lineHeight: "29px" }
  secondary-strong: { fontFamily: "Inter (baked, wght 600)", fontSize: "24px", fontWeight: 600, lineHeight: "29px" }
rounded:
  sm: "8px"
  md: "16px"
  lg: "24px"
  pill: "999px"
spacing:
  xxs: "4px"
  xs: "8px"
  sm: "16px"
  md: "24px"
  lg: "32px"
  xl: "48px"
  xxl: "64px"
components:
  button-primary: { backgroundColor: "{colors.accent}", textColor: "{colors.bg}", typography: "{typography.body-strong}", rounded: "{rounded.pill}", padding: "0 32px", height: "88px" }
  button-primary-focused: { backgroundColor: "{colors.accent-hi}", textColor: "{colors.bg}" }
  button-secondary: { backgroundColor: "{colors.surface-high}", textColor: "{colors.text}", typography: "{typography.body-strong}", rounded: "{rounded.pill}", padding: "0 32px", height: "88px" }
  button-secondary-focused: { backgroundColor: "{colors.outline}", textColor: "{colors.text}" }
  rail-item: { textColor: "{colors.text-dim}", typography: "{typography.body}", rounded: "{rounded.md}", padding: "0 16px", height: "72-88px" }
  rail-item-selected: { backgroundColor: "#3166B5", textColor: "{colors.text}", typography: "{typography.body-strong}" }   # kit.SELECTED (focused: #356DBD)
  list-row: { backgroundColor: "{colors.surface-high}", textColor: "{colors.text}", typography: "{typography.body}", rounded: "{rounded.md}", padding: "8px 24px", height: "88px" }
  poster-card: { backgroundColor: "{colors.surface-raised}", rounded: "{rounded.md}", width: "2:3 of height" }
  badge: { typography: "{typography.secondary}", rounded: "{rounded.sm}", padding: "4px 12px" }
---
<!-- SPDX-License-Identifier: MIT -->
# CINEDRIVE design system: «Midnight Cinema»

Status: desk review of the 0.1.0 UI, 2026-12-06, on emulator screenshots (`docs/screenshots/`) and the op-stream
snapshots. **Nothing here was looked at on a car display**: sunlight readability, the real panel's gamma and the
glance time are **unverified on car**. The checks a human should make (rail items at 77 px with gloves and on
rough roads, sunlight readability of text and of the rail selection tint, glance time) are **to be added** to
docs/CAR_TEST_PLAN.md by its owner; it does not list them yet.

The normative source is `packages/ui/theme_midnight.js`; screens never use raw colours or sizes except the few
listed in §9. Related: [UI.md](UI.md) (screens, focus rules), ADR-0002 (renderer), ADR-0011 (UI runtime),
ADR-0020 (driving modes), `packages/ui/README.md` (scene and ops).

## 1. Overview

Mode: **Operate**. The person is in a parked car (or a passenger), arm's length from a 10.25" wide panel,
often in daylight, using touch or the iDrive knob. Success is: find a title, see where you are, start it,
stop it, in glances of about a second. The visual world is a dark cinema: near-black surfaces so posters and
video carry the colour, one blue accent for action and focus, nothing decorative.

Medium constraints that shape every rule (MGU_COMPATIBILITY.md §4):

- No text engine: text comes from Inter atlases baked at 24, 30, 40 and 56 px (`tools/bake_fonts.js`). Any
  character outside the baked set draws a box; `apps/cinedrive/test/glyph_coverage.test.js` fails then.
- No icon font. The UI is text first; only the player has icons, drawn for this project with renderer ops (LINE,
  ARC, QUAD, RRECT; `apps/cinedrive/player_icons.js`): no picture budget, no room in the shared glyph texture; marks such as «●/○» are baked glyphs, not an icon system.
- Retained scene, one frame per change, no compositor effects (no blur, no shadows). Depth is done with
  surface steps and the scrim; only the player, whose controls stand on the film, has two light gradients and dark
  edges made of plain ops (§6).
- 1920x720 screen; our layer is the app area the renderer reports (on the emulator 108,82 1790x638).
  Layout reads sizes from the viewport, never constants for 1920x720.

## 2. Colors

| Token | Hex | Role |
|---|---|---|
| bg | #080A0E | screen background, text on accent fills |
| surface | #10141A | navigation rail, panels, dialogs |
| surfaceRaised | #141820 | poster placeholders, skeletons, Details header |
| surfaceHigh | #1B2029 | secondary buttons, list rows, neutral badges |
| outline | #252B34 | hairlines, focused secondary button fill, progress track |
| text | #F5F7FA | primary text |
| textDim | #929CAA | secondary text, unselected rail items, disabled labels |
| textDisabled | #5A6370 | rail sections locked while moving (ADR-0020); exempt from 4.5:1 (WCAG 1.4.3 inactive components) |
| accent | #278CFF | primary action fill, selected chip/season/radio, progress fill |
| accentHi | #65B2FF | focus ring, focused primary fill, selected rail label, values |
| accentTint | #14294A | selected rail section, accent badge background |
| accentTintHi | #1C3966 | selected rail section while focused |
| success / warning / danger | #36C98F / #F5B94C / #F06464 | verdicts, status, errors (always with words) |
| scrim | #080A0EDB (bg at 219/255 = 85.9 %) | text backdrop over backdrops and video (hero, Details, player OSD, dialogs) |

Badge tones (`ui_widgets.tone`): ok #173A2C/success, warn #3A3017/warning, bad #3A1B1E/danger,
accent accentTint/accentHi, neutral surfaceHigh/textDim.

### Contrast (WCAG 2.x relative luminance; tested in `apps/cinedrive/test/design_review.test.js`)

| fg \ bg | bg | surface | surfaceRaised | surfaceHigh | outline | accent | accentHi | accentTint | accentTintHi |
|---|---|---|---|---|---|---|---|---|---|
| text | 18.46 | 17.21 | 16.56 | 15.22 | 13.28 | 3.12 | 2.09 | 13.53 | 10.71 |
| textDim | 7.13 | 6.65 | 6.40 | 5.88 | 5.13 | 1.20 | 1.24 | 5.23 | 4.14 |
| accentHi | 8.83 | 8.24 | 7.93 | 7.29 | 6.35 | 1.49 | 1.00 | 6.48 | 5.13 |
| success | 9.35 | 8.71 | 8.39 | 7.71 | 6.72 | 1.58 | 1.06 | 6.85 | 5.42 |
| warning | 11.25 | 10.49 | 10.10 | 9.28 | 8.09 | 1.90 | 1.27 | 8.25 | 6.53 |
| danger | 6.33 | 5.90 | 5.68 | 5.22 | 4.55 | 1.07 | 1.40 | 4.64 | 3.67 |
| bg | 1.00 | 1.07 | 1.11 | 1.21 | 1.39 | **5.93** | **8.83** | 1.36 | 1.72 |

Badges: ok 5.90, warn 7.38, bad 4.95, accent 6.48, neutral 5.88. Text over the scrim with the worst picture
under it (white): text 12.87, textDim 4.97 (it was 4.04 with the old 80 % scrim; raised to alpha 0xDB = 85.9 %
in this review). Rail and Settings-category selection (non-text, WCAG 1.4.11): the app's own selection fill
`kit.SELECTED` #3166B5 on surface 3.25 and on bg 3.49, focused #356DBD 3.58 / 3.84; the white bold label on
them 5.29 / 4.80 (tests in `design_review.test.js`). Until the 0.1.2 work the rail used accentTint (1.27 on
surface, below 3:1).

Rules that follow from the table:

- On `accent` / `accentHi` fills, text is **bg** (5.9 / 8.8), never `text` (3.1 / 2.1) and never textDim.
- textDim only on bg … outline and accentTint; never on accentTintHi for body text (4.14) or on fills.
- danger on accentTintHi (3.67) is not allowed; errors sit on bg or surface.
- Primary text pairs aim for ≥ 7:1 (meant as a sunlight margin, unverified on car); secondary ≥ 4.5:1; the
  focus ring ≥ 3:1 against what its 4 px offset gap shows (bg 8.83, surface 8.24) and the borders/cards next
  to it (outline 6.35, the lowest). It has no contrast against a focused primary button's own fill (accentHi,
  1.00): there the ring is seen only because of the bg gap between them. The sunlight margin does not apply
  to the rail selection tint (above).

## 3. Typography

One family, Inter (OFL-1.1), two baked weights, no runtime scaling outside the baked sizes.

| Style | Size / line | Use |
|---|---|---|
| hero | 56 bold / 68 | the title in the Home hero and Details header (one line, ellipsis); a Home hero title wider than its room takes section 40 on up to two lines instead of the overview line |
| section | 40 bold / 48 | screen titles, dialog titles, empty/error message titles |
| body | 30 regular / 36 | list rows, paragraphs, rail labels, keyboard keys |
| bodyStrong | 30 bold / 36 | button labels, the selected rail item |
| secondary | 24 regular / 29 | captions, meta lines, badges, hints (the smallest size in the UI) |
| secondaryStrong | 24 bold / 29 | row and group headings («Популярное за неделю», «Сезоны») |

Rules: body text is 30 px (brief: 28-32); nothing below 24 px; long strings get `maxLines` and an
ellipsis, never a smaller size; numbers that change (times, percents) use the same style as their label.
Any new character must be in `CHARSET` of `tools/bake_fonts.js` (re-bake, then the coverage test passes).

## 4. Layout

- 8 px grid (`theme.space(n)`), tokens xxs 4 … xxl 64.
- Frame: safe area → rail (16 % of the layer width, 200-280 px; 280 at 1790) + main column. Main pages pad
  24/32 px (Home 16/32 so that the hero, one full row and half of the next one are visible).
- **Rail**: all eight sections visible in the layer. Item height = layer height / 8, clamped to
  touch.compactMin 72 … touch.minTarget 88 (77 px at 638). Items touch each other (no gap, no dead zone);
  below 72 px per item the rail scrolls and focus scrolls it.
- **Home**: hero strip 27 % of the layer (172 px at 638; 160-200), the scrim panel over its full width, the
  buttons inline on the right (title room 909 px at 1790), rows of posters at 28 % of the layer
  (179 px tall, 2:3), one caption line (title). Year and rating are on Details.
- **Details**: header 52 % of the layer (≤ 360 px), poster 2:3 inside it, overview ≤ 2 lines; seasons, episodes
  and rows below scroll.
- Horizontal rows scroll by focus; vertical pages scroll by focus (`ScrollView`); nothing relies on a scrollbar.
- Every drawing op stays inside the safe area (snapshot test `assertInsideSafe`).

## 5. Touch targets

- `touch.minTarget` 88 px: every focusable is at least 88 px tall (snapshot test on every screen), except:
- `touch.compactMin` 72 px: **only** full-width list items whose hit areas touch each other, so the whole
  column is a target. Used by the rail (8 × 77 px in 638 px; each item is 264 px wide). This is the one
  documented deviation from the 88 px brief; it is needed to show «Настройки» without scrolling. On a car it
  is **unverified** whether 77 px is comfortable with a gloved hand or on bumpy roads (a CAR_TEST_PLAN check
  is still to be added).
- Player: back and next 88 px, seek buttons 128x88, play/pause 104 px; mode 3's off switch is drawn 56 px tall inside
  an 88 px target. What the eye sees (icons, texts, the off switch, the podcast poster) lines up 40 px from the layer's
  sides (`EDGE`); the hit boxes reach out to 16 px.
- Keyboard keys: 88 px tall, ≥ 140 px wide.

## 6. Elevation and depth

Flat. Four surface steps (bg → surface → surfaceRaised → surfaceHigh/outline) and one scrim. No shadows or
blur. Dialogs: scrim over the screen + a surface panel with a 2 px outline border.

**The player is the exception** (owner's choice, variant «Float»: a bright film, hardly dimmed). Two gradients (CARD
ops, black so that they do not show on the bars beside the film): 40 % at the bottom edge of the layer, running out
36 px above the progress line, and 20 % at the top edge, running out 104 px below it. The middle of the film is not
touched. Stops lie on whole px, otherwise the bands show a hairline.

They do not make anything readable. That is the job of the **dark edge** every white or blue thing on the film brings
along:

| What | Edge | Beside it, on a white film |
|---|---|---|
| text | 8 black copies of its glyphs on a 2 px circle (40 % each) and 8 on a 4 px circle (11 %) | 95 % of the pixels ≥ 6.8:1, the worst one 3.4:1 |
| icons, the white button | the same shapes 1.5, 3 and 4.5 px wider (50, 30, 14 %) | 8:1 |
| progress line | the same shape 1.5 and 3 px wider (60, 18 %) | played part 3.4:1 |
| focus | a plate 10 and 12 px larger than the button (65, 18 %), under the blue pill and its ring | 4.0:1 |

Contrast rule here: **against the edge, over a pure white picture, without counting the gradients**; text and icons
4.5:1, the played part and the ring 3:1. Before 0.1.4's last redesign it was counted against a scrim of at least 69 %,
which dimmed a third of the film. This is weaker than WCAG's idea of a background: the edge is 2-4 px wide, not the
whole surface around a letter, so it only holds for big bold type (24 px bold and up; the player has no regular weight on
the film). `player_osd.test.js` draws the letters from the real atlases and checks the pixels beside them: 95 % at 4.5:1,
every one (tips, corners) at 3:1. Reading it in sunlight is **unverified on car**.

Cost: one GLYPHS op per circle; with every control shown about 1200 small quads instead of 120 and 37 KB per UI frame
instead of 4 (four a second while the panels are shown, nothing while hidden). The renderer draws them in the same batch
as the rest of the UI; its time on the car is **not measured**. The podcast view has no film and no edges.

## 7. Components and states

All components come from `packages/ui` (`Button`, `Text`, `Image`, `ScrollView`, `Grid`, `Badge`,
`ProgressBar`, `Skeleton`, `Dialog`) and `apps/cinedrive/screen_kit.js` (frame, rail, posterCard, cardRow,
choiceRow, chipRows, buttonRow, messageBox, dialog).

| State | How it looks | Notes |
|---|---|---|
| default | variant fill (primary accent, secondary surfaceHigh, rail none, card none) | label bodyStrong |
| focused | **focus ring**: 4 px accentHi, 4 px outside the target (on poster cards: around the poster only, U-18); fill lightens (primary → accentHi, secondary → outline, rail → surfaceHigh) | always ring + fill change; focus never acts |
| selected | chips / seasons: accent fill with bg text; radio rows: accent fill with a drawn radio (`kit.radio`: ring, ring with dot); rail section and settings category: `kit.SELECTED` fill (≥ 3:1), bold white label | selection is never colour alone: fill + weight or the radio mark |
| disabled | `kit.button({disabled})`: no fill, 2 px outline border, textDisabled label; not focusable | must not look like an enabled button |
| pressed | the action runs on release; screens change in the next frame | no press animation (frame budget, restraint); the player's bare buttons get a grey fill while the finger is down |
| disabled | `disabled: true`: not focusable, label and value textDim | file picker non-video files; settings while moving show a note instead; rail sections locked while moving: label textDisabled, still focusable, a press shows «Во время движения недоступно» |
| loading | Skeleton boxes in the final layout (rows, hero, episodes), «Загрузка…» message on whole-screen loads, Sources «Ищем…» with the count | no spinners (no animation) |
| error | danger text with words + «Повторить» per row or screen; offline rows keep the last page with a warning badge «Нет связи: показаны сохранённые данные» | Core down: message box with retry; never a blank screen |
| empty | a sentence in textDim («Источники не найдены», «Пусто»), empty library rows hidden on Home | |

Component notes:

- **Poster card**: poster 2:3 on surfaceRaised (title on the placeholder when there is no picture), progress bar
  inside the poster, caption below (secondary, one or two lines, ellipsis).
- **List row (choiceRow)**: label left (body), value right (body, accentHi; success/warning for set/unset
  secrets; textDim when disabled), 88 px.
- **Badge / chip**: status only, not focusable; provider chips wrap into rows inside the column
  (`kit.chipRows`), a label wider than a row is ellipsized.
- **Player OSD** («Float»): title at the top; a thin line with the position on the left and the duration on the
  right; under it back at the far left, «◂◂ 30», «◂ 10», a white round play/pause, «10 ▸», «30 ▸▸» in the middle and
  subtitles, next episode, audio track at the right. No boxes. Blue means two things: the played part and the focus.
  Focus = a solid accentHi pill with dark content and the ring 4 px outside it, so shape and polarity change, not only
  colour. While the player is used by touch the focus is not drawn (it stays where it is; `quietTouch`), the next knob
  input shows it. A long title or track name is cut, the episode and the track's number are not. ±30 stay as buttons:
  the knob's long press is Back, and one press is one seek. The played part ends in a white 18 px dot, because played and
  buffered differ little in brightness. Mode 3's off switch is a quiet icon and text while parked and an outlined pill
  while moving. In an error or a stall the line stands beside back, clear of the card. Panels cut in
  and out (§8). Waiting messages sit in a pill in the middle, errors and stalls in a dialog-like card;
  a toast goes above the controls, or under that card.
- **Player audio list**: 640 px panel (surface, 2 px outline, radius lg) 16 px from the right, as high as its content, cut inside
  a row when it scrolls, «Найти другую озвучку» fixed below the list; under the off switch in mode 3. Rows 88 px: radio mark, language (body), details (secondary). Unplayable: no fill, no mark, textDim.
- **Sources dubbing badge**: first in the row; accent when it is the wanted language, else `text` (textDim when not stated)
  on a `bg` plate, because a neutral badge vanishes on the row. Its text is at most 520 px. Seeders are text in the last line.
- **Player progress line**: 6 px thin inside an 88 px touch band that ends 4 px above play/pause. Focus: the ring and its
  dark plate around the whole line. Choosing a place: the white dot grows from 18 to 30 px and stands at the target
  while the blue part stays at the film; a 200x56 bubble above it has the time (by touch dark with white digits, by knob
  accentHi with dark ones). In the knob's seek mode a line of text replaces the buttons.
- **Rail**: see §4/§5; the rail highlights the section the screen was opened from (Details from Search →
  «Поиск»; `app.open` records it on the screen as `fromSection`, so it survives a full stack that dropped the
  section screen); pressing that section again returns to the section screen with its state. While moving,
  Поиск, Фильтр and Настройки (ADR-0020) are drawn in textDisabled.
- **Filter cell** («Фильтр»): name (secondary) over value (secondaryStrong), 88 px, radius md, widths by the room the
  values need (every value fits, tested). Narrowed: accentTint fill, value accentHi; fixed by the type: outline only, not
  focusable.
- **Side list** («Фильтр»): 800 px at the right edge on surface, full height, options in 2 columns (years 5), chosen =
  accent fill and bold. A switch above the list (all / any genres) has the `kit.SELECTED` fill. Its scrim is lighter than a
  dialog's (#080A0E at 60 %), because the posters behind it show what a choice does.
- **Sources «Порядок»**: pressing it keeps focus on it even when the first results arrive afterwards (the
  host only moves an automatic focus pick to `src:0`).
- **Focus entry**: a screen's initial focus is in its content (first source, first video file, «Смотреть»),
  never the rail; until the content exists the first content control has `autofocus`.

## 8. Motion

None in the UI layer: focus, selection and screen changes take effect in the next frame. Reasons: glance use
in a car (no movement in the peripheral view), the renderer's frame cost, and nothing to animate with (no
compositor). Video is the only moving picture. If motion is ever added it must be ≤ 150 ms, opacity or
position only, and never on focus.

## 9. Do's and don'ts

Do:

- Use theme tokens; the only literal colours allowed are the badge tone backgrounds, the banner backdrop
  (#3A3017, = warn tone), the side list's scrim (§7), the TMDB brand colour on «О программе» and the player's shades, edges and track (§6).
- Keep every target ≥ 88 px (rail: §5), every text ≥ 24 px, body 30 px.
- Pair every status colour with words (verdict badge text, error sentence).
- Put new characters into the baked CHARSET (glyph coverage test).
- Give every screen an `initialFocus` in its content.
- Re-shoot `docs/screenshots` (README there) and update snapshots after a visual change.

Don't:

- Text on accent/accentHi fills in any colour but bg.
- Side stripes or bars on rounded boxes to mark state (use a tint fill, weight, or a baked mark).
- Unicode pictographs or emoji as an icon system; only baked marks with a meaning («●/○», «←», «↑»).
- Shrink type to fit; truncate or wrap instead.
- Rely on the rail scrolling to reach a section.

## 10. Review findings (2026-12-06) and what was done

Method: the screenshots were reviewed like a native-app audit (impeccable critique/audit, accessibility
audit adapted: no DOM, so axe/pa11y do not apply; contrast computed from tokens; target sizes and focus order
from the op-stream tests). Fixed in this review (tests in `design_review.test.js`, `glyph_coverage.test.js`):

| # | Finding | Fix |
|---|---|---|
| 1 | Rail ran off the 638 px layer; «Настройки» invisible | compact items (§5), all eight fit |
| 2 | Rail selection barely visible (surfaceRaised on surface, 1.07:1) | accentTint fill + bold accentHi label |
| 3 | Rail showed «Главная» on screens opened from Search / sections | `kit.sectionOf`: nearest section below on the stack |
| 4 | Home: one row under a 306 px hero | hero strip 172 px, posters 179 px, one caption line |
| 5 | «●/○» not baked (placeholder box) | CHARSET + re-bake; coverage test over all UI strings |
| 6 | Sources and file picker focused the rail | initial focus in the list (`src:0` / first video; `autofocus` fallback) |
| 7 | Provider chips ran into the right edge | own wrapped line, ellipsis |
| 8 | TV Details without poster: empty box | card's poster/backdrop, else the title on a placeholder |
| 9 | Hero/OSD textDim over a bright backdrop: 4.04:1 | scrim 80 % → alpha 0xDB, 85.9 % (4.97:1) |
| 10 | File picker: folder repeated on every row, E10 before E02, sizes of disabled rows in accent | base names, natural order, disabled values textDim; «Назад» button |
| 11 | Details header 383 px left little room | 52 % of the layer, overview 2 lines |
| 12 | (QA) Inline hero buttons cut titles at 703 px («Властелин колец: Брат…») | panel over the full strip (909 px); a longer title: section size, 2 lines, no overview line |
| 13 | (QA) Hero scrim stopped at 1240 px: raw backdrop with a hard edge | panel width = strip width |
| 14 | (QA) Pressing «Порядок» before the first result: focus then jumped to `src:0` (next press starts a source) | the press makes the focus the user's own |
| 15 | (QA) Rail highlight fell back to «Главная» when a deep chain evicted the section screen | `fromSection` on screens opened by `app.open` |
| 16 | (QA) While moving, the highlighted «Поиск» looked usable but only showed a toast | locked sections in textDisabled while moving |
| 17 | Rail selection tint below 3:1 (non-text) | `kit.SELECTED` fill #3166B5 / focused #356DBD, white bold label |
| 18 | Settings categories had a weaker selection than the rail | same `kit.SELECTED` fill |
| 19 | «○» read like a Latin «O» before «Только звук» | drawn radio (36 px ring, 18 px dot), textDim ring when off |
| 20 | Settings title clipped when the category list scrolled | title above the category ScrollView |
| 21 | Disabled buttons («Выше» on the first parser) looked enabled | `kit.button`: no fill, outline, textDisabled |
| 22 | (car, 0.1.1) Editors focused the rail «Главная»; the parser editor's buttons were under the 638 px edge | initialFocus on the first field; buttons in the title row |
| 23 | (car, 0.1.1) «Проверка: Сервер недоступен» cut at the pane's right edge, no cause | own line under the buttons, 2 lines, cause words + code (contract 1.1) |

Open (not fixed; proposals):

- Neutral badges (surfaceHigh) vanish on a surfaceHigh row; they read as plain text. Acceptable; a darker
  neutral tone would vanish on the focused row instead.
- Settings: tilting right from a category does not enter the pane (controller only; touch works). Needs a
  focus-engine look (packages/ui/focus.js «left/right only reach rects that overlap»).
- Poster captions at 119 px width truncate most titles («The Gen…»); the hero and Details carry the full title.
- Search chip «Всё» vs Browse chip «Все»: both correct Russian, but one word would be calmer.
- Wizard shows an unset TMDB key in accentHi, Settings in warning; align when the wizard is next touched.
- The new selection fill (#17-18) is **unverified on a car** (sunlight).
