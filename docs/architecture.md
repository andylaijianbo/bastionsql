# DataAPI Studio Architecture

DataAPI Studio is an **Enterprise Governed Agentic API Platform**. It turns SQL queries and governed upstream operations into versioned HTTP APIs and MCP (Model Context Protocol) tools backed by a single contract compiler, a pluggable Data Plane executor SPI, runtime agent guardrails, and a tamper-evident audit chain.

This guide documents the implemented architecture across the Studio Kernel (`src/kernel/`), Contract Core (`src/core/`), Studio Server (`src/server/`), Modular Surfaces (`src/surfaces/`), Data Plane (`src/data-plane/`), Control Plane (`src/control-plane/`), and Infrastructure (`src/infra/`).

---

## 1. Control Plane vs. Data Plane Separation

Studio Server (`src/server/index.js`, `src/server/http/index.js`) can run as a unified process (`--role=all`, default) or split horizontally into dedicated **Control Plane** (`--role=control`) and **Data Plane** (`--role=data`) processes backed by a shared PostgreSQL metadata and coordination store.

```mermaid
flowchart LR
  subgraph Clients["External Callers & Agents"]
    WB["Human Workbench / CLI"]
    AA["Authoring Agent"]
    CA["Consumer Agent / App"]
    OPS["Prometheus / Probe"]
  end

  subgraph Control["Control Plane (--role=control)"]
    AUTH["Auth Surface (/auth/*)"]
    MGT["Manage Surface (/manage/*)"]
    AMCP["Authoring MCP (/mcp-author)"]
    STATIC["Static Workbench Assets"]
  end

  subgraph Data["Data Plane (--role=data)"]
    HTTP["HTTP Consumer (/svc/*)"]
    CMCP["Consumer MCP (/mcp)"]
    EXEC["ExecutionService + Guardrails"]
  end

  subgraph SharedOps["Ops Surface (Always Mounted)"]
    OPSR["/healthz, /readyz, /metrics"]
  end

  subgraph Store["Shared State & Coordination"]
    PG["PostgreSQL Store + Audit Chain"]
    BUS["EventBus (PG LISTEN/NOTIFY)"]
  end

  WB --> AUTH
  WB --> MGT
  WB --> STATIC
  AA --> AMCP
  CA --> HTTP
  CA --> CMCP
  OPS --> OPSR

  AUTH --> PG
  MGT --> PG
  AMCP --> PG
  AMCP --> EXEC
  HTTP --> EXEC
  CMCP --> EXEC
  EXEC --> PG
  MGT --> BUS
  BUS --> CMCP
```

### Role Surface Matrix

| Surface | Module | `--role=control` | `--role=data` | `--role=all` |
|---|---|---|---|---|
| Ops (`/healthz`, `/readyz`, `/metrics`) | [src/surfaces/ops/routes.ts](../src/surfaces/ops/routes.ts) | Mounted | Mounted | Mounted |
| Auth (`/auth/*`) | [src/surfaces/auth/routes.ts](../src/surfaces/auth/routes.ts) | Mounted | 404 | Mounted |
| Management (`/manage/*`) | [src/surfaces/http-manage/index.ts](../src/surfaces/http-manage/index.ts) | Mounted | 404 | Mounted |
| Workbench (`index.html`, `styles.css`, `app.js`) | [src/surfaces/http-common/transport.ts](../src/surfaces/http-common/transport.ts) | Mounted | 404 | Mounted |
| Authoring MCP (`/mcp-author`) | `src/control-plane/authoring/` | Mounted | 404 | Mounted |
| Consumer HTTP (`/svc/*`, `/svc/_catalog`, `/svc/_openapi`) | [src/surfaces/http-consumer/routes.ts](../src/surfaces/http-consumer/routes.ts) | 404 | Mounted | Mounted |
| Consumer MCP (`/mcp`) | [src/surfaces/mcp-consumer/transport.ts](../src/surfaces/mcp-consumer/transport.ts) | 404 | Mounted | Mounted |

---

## 2. Capability IR: Single Source of Truth

Every API definition or immutable Release is compiled once into a normalized `CapabilityIR` contract ([src/core/contract/](../src/core/contract/index.ts), [ADR-0038](adr/0038-unified-capability-ir-and-executor-spi.md)) before any consumer or management surface projects it. This eliminates schema drift across HTTP execution, OpenAPI 3.1 catalogs, and MCP tool definitions.

```mermaid
flowchart TD
  DEF["Release / Draft Definition (api, sql, params, fields)"] --> COMP["compileCapabilityIR(apiId, release)"]
  COMP --> IR["CapabilityIR (apiId, toolName, kind, sideEffect, limits, backend)"]
  BIND["Consumer Access Binding (allowedFields, rateLimitPerMin, env)"] --> INTER["projectEffectiveFields(ir, bindingAllowedFields)"]
  IR --> INTER

  INTER --> OAPI["OpenAPI 3.1 Catalog (/svc/_openapi)"]
  INTER --> MCPL["MCP tools/list + outputSchema (/mcp)"]
  INTER --> MCPR["MCP Resources (dataapi://apis/id/contract)"]
  INTER --> HTTPC["HTTP Catalog (/svc/_catalog)"]
  IR --> EXEC["ExecutionService + Guardrails"]
```

Key invariants enforced by `CapabilityIR`:
- **Deterministic Tool Naming**: `toolName` is derived reversibly as `apiId.replace(/-/g, "_")` ([ADR-0036](adr/0036-consumer-scoped-openapi-catalog.md)).
- **Least-Privilege Field Intersection**: `Denied` fields are excluded from `effectiveFields`, OpenAPI schemas, MCP `inputSchema.properties.fields` enums, and MCP `outputSchema`.
- **SQL Driver Alignment**: `projectMcpTool` maps SQL types (`NUMERIC`, `BIGINT`, `BOOLEAN`, `JSONB`, `DATE`, `UUID`) and `mask` policies to JSON Schema union types compatible with PostgreSQL/MySQL driver serialization.

---

## 3. Pluggable `CapabilityExecutor` SPI

Execution backends live in the Data Plane under [src/data-plane/executors/](../src/data-plane/executors/index.ts) behind a uniform `CapabilityExecutor` interface (`execute(context: ExecutionContext): Promise<ExecutionOutcome>`) dispatched by `ExecutorRegistry`.

```mermaid
flowchart LR
  ES["ExecutionService (Auth, Binding, Limits, Guardrails, Audit)"] --> REG["ExecutorRegistry.execute(ctx)"]
  REG -->|kind = sql-read| SQLR["sql-read Executor (Env Parity + Read-Only Query)"]
  REG -->|kind = sql-write| SQLW["sql-write Executor (Dry-Run + Idempotency + Batch Gate)"]
  REG -->|kind = http-upstream| HTTPUP["http-upstream Executor (SSRF Check + Timeout + Slice)"]
  REG -->|kind = python-transform| PY["python-transform Executor (AST Guard + Python 3 Subprocess)"]

  SQLR --> DS["DataSourceRegistry (PG / MySQL)"]
  SQLW --> DS
  HTTPUP --> NET["SSRF Guard (src/server/datasource/net.js)"]
  PY --> DS
  PY --> PYPROC["Python 3 Sandbox (python-runner.py)"]
```

- **Fail-Closed Dispatch**: Unrecognized `CapabilityKind` values throw an error instead of falling back to raw SQL execution.
- **Native PostgreSQL & MySQL Drivers**: `DataSourceRegistry` natively manages both `postgresql` (`pg`) and `mysql` (`mysql2`) connections, lazily initializing dialect adapters with SSRF host validation, connection pooling, read-only query guarantees (`sql-read`), and transactional `BEGIN`/`COMMIT`/`ROLLBACK` writes (`sql-write`).
- **Environment Parity**: `sql-read`, `sql-write`, and SQL-backed `python-transform` verify that the target datasource's configured `environment` matches the execution environment (`dev`, `test`, `prod`).
- **Write Safety (`sql-write`)**: `mode: "dry-run"` returns `rows: []` with `metadata.impactSummary` without mutating data; `mode: "consume"` requires `idempotencyKey` and throws `SQLAPI_APPROVAL_REQUIRED` if `estimatedRows > batchThreshold` without an `approvalTicketId`.
- **Upstream Safety (`http-upstream`)**: Substitutes `{param}`/`:param` placeholders with `encodeURIComponent`, validates host/IP via [src/server/datasource/net.js](../src/server/datasource/net.js) (blocking link-local and cloud metadata `169.254.169.254` / `fd00:ec2::254`), enforces `AbortSignal.timeout(timeoutMs)`, and bounds returned rows to `maxRows`.
- **Python Sandbox (`python-transform`)**: Parses user `transform(rows, params)` code via Python `ast` in [src/data-plane/executors/python-runner.py](../src/data-plane/executors/python-runner.py), enforces a strict module/builtin allowlist (`math`, `statistics`, `decimal`, `datetime`, `json`, `re`, `itertools`, `functools`, `collections`, plus approved `allowedPackages`), blocks dunder/frame/IO escapes, scrubs environment variables (`PYTHONNOUSERSITE=1`, no `DATAAPI_*` secrets), kills on `timeoutMs`, and bounds output via `maxOutputBytes` and `maxRows`.

---

## 4. Dual MCP Surfaces (`/mcp` vs. `/mcp-author`)

DataAPI Studio separates **Consumer Agents** from **Authoring Agents** with distinct endpoints, credentials, tool inventories, and authorization scopes ([ADR-0016](adr/0016-ai-authoring-and-consumption.md), [ADR-0040](adr/0040-agentic-discovery-authoring-mcp-and-guardrails.md)).

```mermaid
flowchart LR
  subgraph ConsumerMcp["Data Plane: /mcp (Consumer Credentials dapi_*)"]
    PROTO["Protocol Matrix: 2026-07-28 .. 2024-11-05"]
    DISC["Progressive Discovery: dataapi_discover_apis, dataapi_describe_api, dataapi_invoke_api"]
    RES["MCP Resources: dataapi://catalog/summary, dataapi://apis/id/contract"]
    DIRECT["Direct Bound Tools + Remediation Hints"]
  end

  subgraph AuthorMcp["Control Plane: /mcp-author (Author Tokens Only)"]
    AUTHZ["Centralized authorize() + Team Scope"]
    TOOLS["6 Safe Tools: list_datasources, inspect_schema, validate_definition, debug_api, propose_candidate, get_candidate_impact"]
    FORBID["Forbidden on MCP: approve, activate, rollback"]
  end
```

### Consumer MCP (`/mcp`)
- Supports official MCP protocol revisions `2026-07-28` (per-request metadata + `server/discover` + `subscriptions/listen`), `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05` (session + SSE streams).
- Supports `"direct"` mode (bound tools listed directly) and `"progressive"` mode (3 compact meta-tools + `toolset` domain filters) plus `resources/list` and `resources/read` via `src/data-plane/discovery/`.
- Errors carry machine-actionable `remediation` objects (`{ code, retryable, action, remediationHint, details }`) from `src/core/errors/remediation.ts`.

### Authoring MCP (`/mcp-author`)
- Rejects `dapi_` consumer credentials; accepts only author/person credentials verified through `identity.authenticateAuthorToken` or human sessions.
- Enforces `authorize()` from [src/server/authorization/index.ts](../src/server/authorization/index.ts) with team isolation for `developer-owner`.
- Never exposes `approve`, `activate`, or `rollback` — human reviewers must approve high-risk candidates out-of-band via Workbench, CLI, or `/manage/candidates/:id/approve`.

---

## 5. Unified Execution & Runtime Guardrails Pipeline

Both `/svc/*` HTTP calls and `/mcp` tool calls execute through `ExecutionService` ([src/server/execution/index.ts](../src/server/execution/index.ts)), while server-side Debug Runs share the same pipeline via `ExecutionService.executeDebug`.

```mermaid
sequenceDiagram
  participant Caller as "HTTP (/svc) or MCP (/mcp)"
  participant Exec as "ExecutionService"
  participant Guard as "Guardrails (src/data-plane/guardrails)"
  participant Reg as "ExecutorRegistry"
  participant Store as "Store (Audit + Invocations)"

  Caller->>Exec: "execute({ credentialToken, apiId, params, agentSessionId, delegatedUser, cursor, maxResponseBytes })"
  Exec->>Exec: "1. Authenticate Consumer & Load Active Release"
  Exec->>Exec: "2. Verify Binding, Environment, Expiry & Shared Rate Limit"
  Exec->>Guard: "3. Loop Breaker Check (consumerId, agentSessionId, apiId, paramHash)"
  Exec->>Guard: "4. OBO Context Resolution (reject __actor_*, intersect allowedFields)"
  Exec->>Exec: "5. Validate Parameters & Intersect Effective Fields"
  Exec->>Reg: "6. Dispatch CapabilityExecutor (sql-read / sql-write / http-upstream)"
  Reg-->>Exec: "ExecutionOutcome (rows, rowCount, truncated)"
  Exec->>Guard: "7. Apply Field Masking (redact / partial / hash) & Strip Denied"
  Exec->>Guard: "8. Enforce Payload Byte Budget & Cursor Pagination"
  Exec->>Store: "9. Record Invocation + Hash-Chained Audit Event"
  Exec-->>Caller: "{ data, meta: { api, release, rowCount, truncated, omittedFields, nextCursor, byteLength, traceId } }"
```

---

## 6. Cross-Instance Coordination & PostgreSQL `LISTEN/NOTIFY` EventBus

In multi-instance deployments backed by PostgreSQL ([ADR-0026](adr/0026-postgresql-production-store.md), [ADR-0027](adr/0027-postgresql-shared-coordination.md)), all Studio Server instances share rate limits, auth-failure buckets, advisory-locked background jobs, and real-time domain events.

```mermaid
sequenceDiagram
  participant Admin as "Control Plane Instance A"
  participant PG as "PostgreSQL (Store + LISTEN/NOTIFY)"
  participant BusB as "EventBus (Instance B)"
  participant McpB as "MCP Stream / Subscription (Instance B)"

  Admin->>PG: "Activate Release or Update Binding (Transaction Commit)"
  Admin->>PG: "SELECT pg_notify('dataapi_changes', DomainEvent)"
  PG-->>BusB: "LISTEN dataapi_changes -> normalizeDomainEvent()"
  BusB->>McpB: "notifyMcpToolsChanged(consumerId)"
  McpB-->>McpB: "Push notifications/tools/list_changed to matching SSE/subscription streams"
```

- **Typed Domain Events ([src/infra/event-bus/index.ts](../src/infra/event-bus/index.ts))**: `release.activated`, `binding.changed`, `credential.revoked`, `policy.updated`, and `tools.changed` (with backward-compatible normalization for legacy `mcp-tools-changed` payloads).
- **Zero-Fallback Coordination**: When configured with `store.type: "postgres"`, `createStudioServer` (`src/server/index.js`) constructs a dedicated coordination pool (`store.createCoordinationPool()`) for shared rate limits (`cluster/rate-limit.js`), auth-failure limiting (`auth-failure-limiter.js`), session advisory-locked jobs (`cluster/jobs.js`), and bounded datasource health probes (`cluster/health.js`). Single-instance `sqlite` and `memory` stores use `createMemoryEventBus()`.

---

## Further Reading

- Domain Glossary: [CONTEXT.md](../CONTEXT.md)
- Security & Threat Model: [SECURITY.md](../SECURITY.md) & [docs/security/threat-model.md](security/threat-model.md)
- Operations & Deployment: [docs/ops/deployment.md](ops/deployment.md) & [docs/server-startup.md](server-startup.md)
- Architecture Decision Records: [docs/adr/0038](adr/0038-unified-capability-ir-and-executor-spi.md), [docs/adr/0039](adr/0039-studio-server-single-authority-and-typescript-migration.md), [docs/adr/0040](adr/0040-agentic-discovery-authoring-mcp-and-guardrails.md)
