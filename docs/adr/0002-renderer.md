# ADR-0002: Renderer — mgu-render/1 in layer mode with a retained scene in the app

- Status: Proposed
- Date: 2026-12-05
- Related: [ARCHITECTURE.md](../ARCHITECTURE.md) §6, [MGU_COMPATIBILITY.md](../MGU_COMPATIBILITY.md) §3-5, §11

## Context

- No Chromium/WebView/HTML. Without a renderer an app can only push PNGs into the HMI at 4-15 fps.
  VERIFIED, MGU_COMPATIBILITY §3.
- The Store's mgu-render (target 0.6.21) offers draw ops 1-19, glyph atlases, pictures, pixmaps, video
  (op 19), touch claims and controller gate over `/run/mgu-render/render.sock`. VERIFIED for the
  mgu-store `1d9dfec` copy in idrive7-apps; INFERRED for 0.6.21.
- Layer mode is proven on cars (RideTube, IA apps); embed mode is not (all embed checklist rows
  unticked). VERIFIED, MGU_COMPATIBILITY §4.6.
- The idrive7-apps kit runtime client (`kit/runtime/renderd.js`, `record.js`, `fonts.js`, MIT) is
  usable; it lacks `VIDEO`/op 19 (VERIFIED by grep at `15736131`). `kit/renderd` itself is GPL-3.0
  (LICENSE_AUDIT §2.2).
- The renderer redraws video frames by itself; the app only sends frames for its own changes, plus
  one message per second to stay visible. VERIFIED, `PROTOCOL.md` "Video".

## Decision

- Target the Store's `mgu-render` via the native dialect `proto=mgu-render/1`, **layer** placement,
  full-screen 1920x720 logical layout. `requires` mgu-render ≥ the version we test (0.6.21 if Phase 0
  confirms it); minimum known floor 0.6.11.
- Vendor the MIT kit runtime client at a pinned commit; add `VIDEO` (type 13), `DROP_VIDEO` (14) and
  op 19 in our own module written from protocol facts.
- Build a **retained scene** in the UI with per-node cached op buffers, dirty propagation, `LAYER`
  caching of static parts, frames sent only when dirty plus a 1 s keep-alive.
- Do not depend on `idrive7-renderd`, `cluster-render`, `mgu-inputgate` or `mgu-render-id7-touch`
  (the last two optional).
- Text from baked Latin+Cyrillic atlases; atlases > 2048 rows split into 512-row pieces.

## Consequences

- No text engine: we own glyph baking, wrapping, fallback; no RTL/CJK in v1.
- 32 MiB per-app picture budget forces poster LRU eviction.
- Renderer behaviour in 0.6.21 must be checked on the car (U-P4).
- "Dirty-region" savings are at recording and transmission level; the protocol has no partial FRAME.

## Alternatives considered

- PNG frames into the HMI image component: too slow for UI and impossible for video. Rejected.
- Our own GPU renderer (EGL/GLES2): would conflict with the HMI compositor and the Store renderer;
  large effort. Rejected.
- Embed mode: unproven on cars. Deferred.
