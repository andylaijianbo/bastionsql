# Contributing to DataAPI Studio

Thank you for contributing to DataAPI Studio! This guide covers our architecture boundaries, Node 22 erasable TypeScript conventions, ADR-first governance workflow, verification suites, and pull request checklist.

## 1. Architecture Overview

DataAPI Studio separates authoring governance from runtime consumption around a single central authority (**Studio Server**, `src/server/`) and a unified capability contract (**Capability IR**, `src/core/contract/`):

- **Control Plane (`--role=control`)**: Serves management APIs (`/manage/*`), authentication flows (`/auth/*`), static workbench assets (`index.html`, `styles.css`, `app.js`), and the Authoring MCP surface (`/mcp-author`). Owns Workspace-to-Candidate proposals, distinct-reviewer approvals, immutable Release activations/rollbacks, Consumer/Credential/Access Binding administration, and audit/key operations.
- **Data Plane (`--role=data`)**: Serves governed HTTP consumer endpoints (`/svc/*`, `/svc/_catalog`, `/svc/_openapi`) and the Consumer MCP surface (`/mcp`). Routes all executions through `ExecutionService` (`src/server/execution/`) and pluggable `CapabilityExecutor` backends (`src/data-plane/executors/`), enforcing least-privilege field permissions, masking, payload budgets, OBO delegation, and loop breaking.
- **Shared Core & Infrastructure**:
  - `src/kernel/`: Workspace Definition File parsing, Edit Lock lease management, SQL AST static safety analysis (`src/kernel/sql/`), risk evaluation, and error codes (`src/kernel/errors.js`).
  - `src/core/contract/`: Compiles API releases/definitions into `CapabilityIR` and projects HTTP, OpenAPI 3.1, and MCP schemas from one source of truth.
  - `src/infra/event-bus/`: Typed `DomainEvent` bus backed by PostgreSQL `LISTEN/NOTIFY` (`createStoreChangeEventBus`) or in-process memory (`createMemoryEventBus`).

For full diagrams and module boundaries, see [docs/architecture.md](docs/architecture.md) and our domain glossary in [CONTEXT.md](CONTEXT.md).

## 2. Development Setup

### Prerequisites

- **Node.js `>=22.0.0`** (tested on `v22.22.1`) — native TypeScript type stripping is used directly at runtime.
- **Python 3.12** (optional, required only for the dual-implementation Python MCP SDK interop suite `tests/server/mcp-python-sdk-interop.test.js`).
- **Docker** (optional, for container, MySQL TLS, and OpenLDAP real-bind gates in CI).

Install dependencies cleanly from the lockfile:

```bash
npm ci
```

To run the Studio Server locally in ephemeral dev mode:

```bash
DATAAPI_DEV_INSECURE=1 node src/cli/bin.js server start --ephemeral --allow-insecure-http
```

## 3. Node 22 Erasable TypeScript Rules

Per [ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md), this repository is progressively migrating core and server modules to **Node 22 native erasable TypeScript** with **zero build or bundle step**.

Every `.ts` file under `src/` must satisfy [tsconfig.json](tsconfig.json) (`strict: true`, `erasableSyntaxOnly: true`, `allowImportingTsExtensions: true`, `noEmit: true`):

- **Allowed**: `interface`, `type`, `import type`, type annotations, `as` assertions, generics, and `readonly` modifiers.
- **Forbidden (non-erasable syntax)**:
  - `enum` (use `const ... = Object.freeze({ ... }) as const` and union `type` aliases instead).
  - `namespace` (use standard module exports).
  - Constructor parameter properties (`constructor(private x: string)`) — declare fields explicitly.
- **CommonJS Interoperability**:
  - Use `require(...)` for runtime imports and `import type { ... } from "./types.ts"` for type-only imports so `node` executes `.ts` files directly without transpilation.
  - Keep a thin CommonJS bridge file (`index.js` containing `module.exports = require("./index.ts");`) next to migrated `.ts` module entrypoints so existing `.js` callers remain unaffected.
- Always verify static types and direct Node execution before committing:

```bash
npm run typecheck
node -e "require('./src/core/contract/index.js'); require('./src/server/execution/index.js')"
```

## 4. ADR-First Governance Workflow

Significant architectural, security, and governance policy decisions are recorded as Architecture Decision Records under `docs/adr/` (`NNNN-kebab-title.md`).

- **Approval Policy Binding**: Every policy file under `config/` (such as [config/approval-policy.yaml](config/approval-policy.yaml)) must declare a four-digit `adr` field pointing to an existing document in `docs/adr/`.
- Policy files may only **add or raise** approval requirements; they cannot weaken built-in `Block` rules or approver role constraints.
- Verify policy-to-ADR integrity locally with:

```bash
npm run check:policy-adr
```

- When adding or modifying authorization actions, update the centralized authorization table in [src/server/authorization/index.ts](src/server/authorization/index.ts) ([ADR-0037](docs/adr/0037-authorization-table-and-scopes.md)) rather than scattering inline role checks across routes.

## 5. Verification & Test Commands

Run the appropriate verification suites for your changes:

| Check | Command | Scope |
|---|---|---|
| TypeScript check | `npm run typecheck` | Strict `tsc --noEmit` + `erasableSyntaxOnly` across `src/**/*` |
| Policy / ADR check | `npm run check:policy-adr` | Validates `config/approval-policy*.yaml` ADR references |
| Unit tests | `npm run test:unit` | `tests/kernel/**`, `tests/cli/**`, `tests/server/**`, `tests/deploy/**` |
| End-to-end tests | `node --test tests/e2e/...` | Full control/data plane E2E workflows in `tests/e2e/` |
| Workbench browser E2E | `npx playwright test` | Playwright browser suite configured in [playwright.config.js](playwright.config.js) |
| Deploy / upgrade drill | `npm run drill:deploy` | Clean start, schema upgrade, backup/restore drill (`scripts/deploy-drill.js`) |
| Embedded PostgreSQL | `npm run test:postgres` | Self-contained PostgreSQL integration (`embedded-postgres`) |
| External PostgreSQL | `npm run test:integration` | Strict integration suite against `DATAAPI_TEST_PG_URL` |
| MySQL integration | `node scripts/run-mysql-tests.js` | Self-contained or `--strict-env` MySQL security tests |
| Supply-chain audit | `node scripts/supply-chain/run.js --main-only --audit-registry https://registry.npmjs.org --timeout-ms 15000` | Lockfile consistency, CycloneDX SBOM, and registry vulnerability audit |

> **Note for Windows contributors**: Use `;` instead of `&&` or `||` when chaining commands in PowerShell, and check `$LASTEXITCODE`. To run the full `tests/deploy/` and `tests/server/` suites on Windows without WSL/Git Bash on `PATH`, ensure `bash` is available or see [tests/deploy/workflow-syntax.test.js](tests/deploy/workflow-syntax.test.js).

## 6. Pull Request Checklist

Before opening a pull request, verify every item below:

- [ ] **Erasable TypeScript**: All new or modified `.ts` files pass `npm run typecheck` and load cleanly in Node 22 (`erasableSyntaxOnly: true`).
- [ ] **ADR & Policy Integrity**: Architectural or policy changes include an ADR in `docs/adr/`, and `npm run check:policy-adr` passes.
- [ ] **Tests Pass**: `npm run test:unit` passes with zero regressions; relevant `tests/e2e/`, `npx playwright test`, or `npm run drill:deploy` checks pass for runtime/UI/deployment changes.
- [ ] **No Secret Leakage**: No literal secrets, tokens, or connection URLs appear in code, configs, logs, or tests; secret inputs use `*Env` references only.
- [ ] **No Deprecated Runtime Growth**: No new product features added to the deprecated `src/serve/server.js` surface ([ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md)).
- [ ] **Documentation & Links**: Updated `README.md`, `docs/`, or `skills/` where behavior changed, with all relative Markdown links pointing to existing files.
