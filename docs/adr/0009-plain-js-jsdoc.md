# ADR-0009: Plain JavaScript with JSDoc types, no TypeScript build step

- Status: Proposed
- Date: 2026-12-05
- Related: [ADR-0001](0001-runtime-split.md), [ARCHITECTURE.md](../ARCHITECTURE.md) C1, §10.3;
  [MGU_COMPATIBILITY.md](../MGU_COMPATIBILITY.md) §2.1

## Context

- Every JS process of ours runs on Node 8: the OAP app on MainApp's Node 8.16.2 (8.9.4 on 2019
  units) and Core on the system `/usr/bin/node` (ADR-0001). VERIFIED, MGU_COMPATIBILITY §2.1.
- Node 8 lacks `?.`, `??`, class fields, object spread, ESM, `Array.prototype.flat`, `fs.rmSync`,
  recursive `mkdirSync`, optional catch binding, `Promise.prototype.finally`, `BigInt`, `globalThis`.
  VERIFIED, MGU_COMPATIBILITY §2.1.
- The kit build (`kit/tools/build.py`) copies the app's `*.js` files as they are; the MGU Store builds
  apps from source with the same tool (MGU_COMPATIBILITY §10.1). There is no place for a compile step
  on the Store side without our own pre-built artefact.
- Our earlier app (mgu-lampa) and the kit are plain Node 8 JS with a syntax gate and a minimal test
  runner; that setup is proven in CI and on cars (ML).
- A TypeScript build would need a down-levelling target (ES2017 at most for Node 8), a source-map
  story for logs from the car, and an extra build in every test run and in the Store build.

## Decision

- All JS is plain CommonJS JavaScript in Node 8 syntax. No TypeScript, no Babel, no bundler.
- Types are documented with JSDoc (`@param`, `@returns`, `@typedef`, `@type`) on every exported
  function and on IPC message shapes. Shared shapes live in one `@typedef` module per package.
- The Node 8 rule is enforced by `test/syntax_node8.test.js` (`node --check` + token scan) and by
  running the suite on real Node 8.16.2 and 8.9.4 (CI matrix, `test/node8.sh`).
- Optional, later: `tsc --noEmit --allowJs --checkJs` as a non-blocking CI job (TypeScript is a dev
  dependency only, never shipped and never required to run tests). Turning it blocking needs a new ADR.

## Consequences

- What runs on the car is exactly what is in the repository; stack traces from the car match source
  lines.
- No type safety at build time until the optional `checkJs` job exists; JSDoc and tests carry it.
- Contributors must write Node 8 syntax by hand; the syntax gate catches mistakes early.

## Alternatives considered

- TypeScript compiled to ES2017/CommonJS: real type checks, but adds a build step to every run, makes
  car logs refer to generated code, and the Store source build would ship generated files. Rejected.
- Babel down-levelling of modern JS: same build-step costs plus a large dev dependency tree. Rejected.
