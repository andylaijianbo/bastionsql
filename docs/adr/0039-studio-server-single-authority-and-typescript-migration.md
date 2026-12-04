# ADR-0039: Studio Server Single Authority and Progressive TypeScript Migration

## Context

ADR-0014 introduced local workspace files alongside `dataapi serve`
(`src/serve/server.js`) as a standalone prototyping workbench, while ADR-0018
established the central Studio Server (`src/server/`) as the only trusted
authority for publication, approval, execution, access bindings, and server-side
debug runs. Keeping two HTTP servers and two debug paths (`src/serve/server.js`
local synthetic rows vs. `src/server/` real datasource execution) creates
configuration confusion and invites drift between local previews and governed
runtime behavior.

At the same time, introducing `CapabilityIR` and the `CapabilityExecutor` SPI
requires static type contracts across module boundaries without disrupting the
existing CommonJS Node.js codebase, supply-chain lock checks, or zero-build test
workflow.

## Decision

1. **Studio Server (`src/server/`) is the single runtime and authoring authority.**
   - All lifecycle state transitions (propose, review, approve, activate,
     rollback), consumer access bindings, MCP/HTTP serving, and live data
     source debug runs (`ExecutionService.executeDebug`) belong exclusively to
     the Studio Server.
   - CLI and Git workflows (`dataapi` CLI + workspace Definition Files) act as
     local drafting and synchronization clients that validate drafts locally
     and propose/sync against Studio Server over authenticated APIs.
   - `src/serve/server.js` (local `dataapi serve` HTTP server) is deprecated as
     a product runtime surface. It remains temporarily only for backward
     compatibility with legacy local workbench tests and must not receive new
     governance, execution, or consumption features; new UI and debug flows
     target Studio Server directly.

2. **Progressive migration to Node 22 native erasable TypeScript.**
   - The repository adopts TypeScript (`typescript` + `@types/node` as
     `devDependencies`) with `tsconfig.json` enforcing `strict: true`,
     `allowJs: true`, `checkJs: false`, `noEmit: true`,
     `erasableSyntaxOnly: true`, `allowImportingTsExtensions: true`,
     `target: "ES2022"`, `module: "NodeNext"`, and `moduleResolution: "NodeNext"`.
   - Every `.ts` module must use **erasable TypeScript syntax only** — no
     `enum`, no `namespace`, and no constructor parameter properties — so Node
     22 (`>=22.0.0`) executes `.ts` files directly via native type stripping
     without a compilation or bundling step.
   - Existing CommonJS `.js` callers remain unaffected during progressive
     migration by placing thin CommonJS bridge files (`index.js` containing
     `module.exports = require("./index.ts");`) next to migrated module
     entrypoints.
   - New foundational modules (`src/core/contract/`, `src/data-plane/executors/`,
     and refactored `src/server/` services) are authored in erasable `.ts`,
     verified on every change via `npm run typecheck` (`tsc --noEmit`) and
     `node --test`.

## Consequences

- Zero build step is required in development, CI, or runtime: `node` runs `.ts`
  and `.js` together directly under Node 22 type stripping.
- Strict static checking (`tsc --noEmit` with `strict: true` and
  `erasableSyntaxOnly: true`) catches contract drift across `CapabilityIR`,
  executors, and server services before tests run.
- Because `allowJs: true` with `checkJs: false` is used initially, legacy `.js`
  files are not forced to migrate all at once; modules can be converted
  incrementally behind thin `.js` CJS bridges.
- Deprecating `src/serve/server.js` consolidates security boundaries, audit
  logging, and debug execution in one server codebase (`src/server/`).
