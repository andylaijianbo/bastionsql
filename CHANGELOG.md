# Changelog

All notable changes to DataAPI Studio are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added — Native MySQL DataSource, Python Transform Sandbox, Kernel TS & OSS Polish
- **Native Built-In MySQL DataSource (`src/server/datasource/index.js`, `src/server/execution/index.ts`)**: Added lazy built-in `mysql` dialect support via `src/server/datasource/adapters/mysql.js` alongside PostgreSQL, propagating datasource dialect through `ExecutionService.execute` and `executeDebug`.
- **Governed `python-transform` Executor (`src/data-plane/executors/python-transform.ts`, `src/data-plane/executors/python-runner.py`)**: Implemented isolated Python 3 subprocess execution with strict AST module/builtin/dunder allowlisting, scrubbed environment, timeout (`SQLAPI_TIMEOUT`) and output-byte (`SQLAPI_PAYLOAD_TOO_LARGE`) guards, optional read-only SQL input queries, `/manage/settings` advertising, and Workbench editor wiring (`app.js`).
- **Complete Top-Level Kernel TypeScript Migration (`src/kernel/*.ts`)**: Migrated `bundle`, `governance`, `param-schema`, `risk`, `safe-pattern`, and `index` to strict erasable Node 22 TypeScript behind CommonJS `.js` bridges.
- **Open-Source Community & Split-Plane Compose (`CODE_OF_CONDUCT.md`, `.github/`, `deploy/docker-compose.split.yml`)**: Added Contributor Covenant v2.1 Code of Conduct, structured GitHub Issue/PR templates, and a dual-plane (`control` + `data` + PostgreSQL 16) Docker Compose deployment stack.

### Added — Transactional Writes, GitOps Sync, Agentic UI & Split-Plane Deployment
- **Transactional SQL Writes (`src/server/datasource/write.ts`, `src/server/datasource/index.js`, `src/server/datasource/adapters/mysql.js`)**: Implemented real PostgreSQL and MySQL `estimateWriteRows` (`EXPLAIN (FORMAT JSON)` / `EXPLAIN FORMAT=JSON`) and transactional `executeWrite` (`BEGIN`/`COMMIT`/`ROLLBACK` with bounded write idempotency replay cache), keeping `executeQuery` strictly read-only.
- **CLI GitOps Sync (`src/cli/sync.ts`, `src/cli/dataapi.js`)**: Added `dataapi pull`, `dataapi push`, and `dataapi sync` (`--dry-run`, `--apply`, `--prefer server|local`, `--include-candidates`, `--api`).
- **Web Workbench Agentic UI (`app.js`, `styles.css`, `src/surfaces/http-manage/audit-ops.ts`)**: Exposed `role` and `agentic` endpoint/guardrail status on `GET /manage/settings`; added Agentic capability authoring (`sql-read` / `sql-write` / `http-upstream`, `toolset`, `maxResponseBytes`, `batchThreshold`, OBO toggle, upstream template), Inspector MCP IR preview, and Debug Progressive Discovery hints.
- **Kernel TypeScript Primitives (`src/kernel/*.ts`)**: Migrated `roles`, `slug`, `hash`, and `errors` to strict erasable Node 22 TypeScript behind CommonJS bridges.
- **Helm Split Planes & CI E2E (`deploy/helm/dataapi-studio/`, `.github/workflows/ci.yml`)**: Added `config.role` and `splitPlanes.enabled` dual-Deployment templates to the Helm chart and wired `npm run test:e2e` into CI.

### Added — Agentic API Platform Phase 2: Consumer MCP Discovery, Resources & Remediation
- **Agent Error Remediation (`src/core/errors/`)**: Added `buildAgentRemediation(code, details)` providing structured `{ code, retryable, action, remediationHint, details }` guidance for platform error codes (`SQLAPI_PARAM_INVALID`, `SQLAPI_FIELD_DENIED`, `SQLAPI_RATE_LIMITED`, `SQLAPI_NO_ACTIVE_RELEASE`, `SQLAPI_FORBIDDEN`, `SQLAPI_TIMEOUT`, `SQLAPI_LOOP_DETECTED`, `SQLAPI_PAYLOAD_TOO_LARGE`, `SQLAPI_APPROVAL_REQUIRED`, `SQLAPI_EXECUTION_FAILED`).
- **Capability Discovery & MCP Resources (`src/data-plane/discovery/`)**: Implemented `discoverCapabilities`, `describeCapability`, `listCatalogResources`, and `readCatalogResource` serving `dataapi://catalog/summary` and `dataapi://apis/{apiId}/contract` strictly scoped to active, unexpired consumer Access Bindings.
- **Progressive MCP Discovery (`src/server/mcp/index.ts`)**: Migrated Consumer MCP to erasable TypeScript, advertised `resources: { listChanged: true }`, implemented `resources/list` and `resources/read`, added `"progressive"` discovery mode with meta-tools (`dataapi_discover_apis`, `dataapi_describe_api`, `dataapi_invoke_api`) and `toolset` domain filtering, and attached structured `remediation` hints to `tools/call` errors.

### Added — Agentic API Platform Phase 3: Authoring MCP Separation & Schema Introspection
- **Authoring MCP Service (`src/control-plane/authoring/`)**: Introduced `createAuthoringMcpService` and `introspectDatasourceSchema` mounted on the dedicated `/mcp-author` Control Plane surface.
- **Strict Role & Duty Separation**: Authenticates only author/person credentials (explicitly rejecting `dapi_` consumer tokens), enforces centralized `authorize()` team isolation, and exposes 6 authoring-safe tools (`author_list_datasources`, `author_inspect_schema`, `author_validate_definition`, `author_debug_api`, `author_propose_candidate`, `author_get_candidate_impact`) while never exposing `approve`, `activate`, or `rollback`.

### Added — Agentic API Platform Phase 3–4: Runtime Guardrails & Unified Executors
- **Error Codes (`src/kernel/errors.js`)**: Added `SQLAPI_LOOP_DETECTED`, `SQLAPI_PAYLOAD_TOO_LARGE`, and `SQLAPI_APPROVAL_REQUIRED`.
- **Agent Runtime Guardrails (`src/data-plane/guardrails/`)**:
  - Field masking (`applyFieldMasking`) supporting `redact` (`"***"`), `partial`, and deterministic `hash` (`sha256:` 12-hex prefix) policies.
  - Payload byte budget and base64url cursor pagination (`enforcePayloadBudget`) returning `{ rows, truncated, byteLength, nextCursor }`.
  - Per-session sliding-window loop breaker (`createLoopBreaker`) tracking `(consumerId, agentSessionId, apiId, paramHash)`.
  - On-Behalf-Of delegation (`resolveOboContext`) blocking caller-supplied `__actor_` spoofing, intersecting `delegatedUser.allowedFields`, and injecting `__actor_id` / `__actor_team` for declared system parameters.
- **Extended Data Plane Executors (`src/data-plane/executors/`)**:
  - `http-upstream` executor (`createHttpUpstreamExecutor`) with safe URL template substitution, SSRF validation (`src/server/datasource/net.js`), `AbortSignal.timeout`, and row bounds.
  - `sql-write` executor (`createSqlWriteExecutor`) supporting `dry-run` impact summaries, `idempotencyKey` requirements, and `batchThreshold` approval gating (`approvalTicketId`).

### Added — Governance, Documentation & CI
- Added open-source governance and documentation files: `LICENSE` (ISC), `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/architecture.md`, and [ADR-0040](docs/adr/0040-agentic-discovery-authoring-mcp-and-guardrails.md).
- Rewrote `README.md` with platform positioning, architecture diagrams, HTTP/MCP quick examples, `--role=control|data` deployment modes, and CLI/verification references.
- Added `npm run typecheck` step to the `unit` job in `.github/workflows/ci.yml`.

### Changed — Agentic API Platform Phase 1: Foundation & Modular Surfaces
- **Progressive Node 22 Erasable TypeScript (`tsconfig.json`, [ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md))**: Enabled `strict: true`, `erasableSyntaxOnly: true`, `allowImportingTsExtensions: true`, and `npm run typecheck` (`tsc --noEmit`) with thin CommonJS `.js` bridges for zero-build Node 22 execution.
- **Unified `CapabilityIR` (`src/core/contract/`, [ADR-0038](docs/adr/0038-unified-capability-ir-and-executor-spi.md))**: Added `compileCapabilityIR`, `projectEffectiveFields`, and `projectMcpTool` (generating SQL-driver-compatible typed MCP `outputSchema`) as the single contract source across HTTP, OpenAPI 3.1, and MCP.
- **Data Plane Executor SPI (`src/data-plane/executors/`, `src/server/execution/index.ts`)**: Introduced `ExecutorRegistry` + `createSqlReadExecutor` and unified server-side `ExecutionService.executeDebug`.
- **Modular HTTP Surfaces (`src/surfaces/`)**: Split the 2,974-line `src/server/http/index.js` monolith into modular TypeScript surfaces (`ops`, `auth`, `mcp-consumer`, `http-consumer`, `http-manage`, `http-common`), reducing `src/server/http/index.js` to a `< 200`-line composition root supporting `--role=all|control|data`.
- **Centralized Authorization (`src/server/authorization/index.ts`, [ADR-0037](docs/adr/0037-authorization-table-and-scopes.md))**: Migrated the fail-closed `ACTIONS` table to TypeScript and expanded actions for debug, consumers, credentials, bindings, accounts, tokens, and datasources.
- **Typed `EventBus` (`src/infra/event-bus/`)**: Added `createMemoryEventBus` and `createStoreChangeEventBus` (wrapping PostgreSQL `LISTEN/NOTIFY`) for `release.activated`, `binding.changed`, `credential.revoked`, `policy.updated`, and `tools.changed` domain events.
- **Skills Alignment (`skills/governed-consumption/SKILL.md`)**: Aligned governed consumption examples with `/svc/*` routes and `rateLimitPerMin` binding fields.

### Deprecated
- **`dataapi serve` (`src/serve/server.js`)**: Deprecated as a product runtime surface in favor of Studio Server (`dataapi server start`) per [ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md); emits a one-time deprecation warning to `stderr` when invoked.

## [1.0.0] - Productization Baseline

### Added
- **Studio Kernel & Workspace (`src/kernel/`)**: On-disk API Definition Files (`api.yaml`, `query.sql`, `params.yaml`, `fields.yaml`), exclusive Edit Lock leases (`acquire`/`renew`/`release`/`break`), dialect-aware SQL AST safety analysis (`node-sql-parser`), and R1–R6 risk rules.
- **Central Studio Server (`src/server/`)**: Publication lifecycle (`propose`, distinct-reviewer `approve`/`request-changes`, immutable `activate`, non-overwriting `rollback`), Consumer identity & Access Bindings, unified Execution Service for `/svc/*` and `/mcp`, and consumer-scoped OpenAPI 3.1 validation.
- **Persistence & Shared Coordination (`src/server/store/`, `src/server/cluster/`)**: PostgreSQL primary production store with versioned migrations and shared coordination (session advisory-locked jobs, shared rate limiting, auth-failure limiting, datasource health tracking), plus explicit SQLite and in-memory options.
- **Enterprise Identity, Audit & Key Ring**: LDAP/LDAPS, Feishu, WeCom, and CLI device-code login flows (`src/server/auth/`); tamper-evident HMAC audit hash chain with external checkpoints (`dataapi audit`); versioned envelope encryption key ring rotation (`dataapi keys`); Prometheus `/metrics` and redacted structured JSON logging (`src/server/operations/`).
- **Deployment & Supply Chain**: Production `deploy/Dockerfile`, `deploy/docker-compose.yml`, Helm chart (`deploy/helm/dataapi-studio/`), `scripts/store-tools/` (`migrate`/`backup`/`restore`), `scripts/deploy-drill.js`, and `scripts/supply-chain/` (lockfile consistency, CycloneDX SBOM, registry audit).
