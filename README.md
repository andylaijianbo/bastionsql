# DataAPI Studio

**Enterprise Governed Agentic API Platform** — Turn SQL queries and upstream services into governed HTTP APIs and MCP tools with least-privilege access bindings, SQL AST & SSRF protection, runtime agent guardrails, and a tamper-evident audit chain.

---

## Key Capabilities

- **Capability IR Single Source of Truth (`src/core/contract/`)**: Compiles API releases and draft definitions once into `CapabilityIR`, deriving `/svc/*` HTTP routes, consumer-scoped OpenAPI 3.1 catalogs (`/svc/_openapi`), MCP tool schemas (`inputSchema` + SQL-driver-aligned `outputSchema`), and MCP Resources without schema drift ([ADR-0038](docs/adr/0038-unified-capability-ir-and-executor-spi.md)).
- **Dual MCP Surfaces (`/mcp` + `/mcp-author`)**:
  - **Consumer MCP (`/mcp`)**: Supports MCP protocol revisions `2026-07-28` through `2024-11-05`, progressive discovery (`dataapi_discover_apis`, `dataapi_describe_api`, `dataapi_invoke_api`), MCP Resources (`dataapi://catalog/summary`, `dataapi://apis/{apiId}/contract`), `toolset` domain filtering, and structured error remediation hints ([ADR-0040](docs/adr/0040-agentic-discovery-authoring-mcp-and-guardrails.md)).
  - **Authoring MCP (`/mcp-author`)**: Author-token-only surface for schema introspection, definition validation, server debug runs, and candidate proposals — explicitly rejecting `dapi_` consumer credentials and never exposing `approve`, `activate`, or `rollback`.
- **Pluggable Data Plane Executor SPI (`src/data-plane/executors/`)**: Dispatches through `ExecutorRegistry` across `sql-read` (native PostgreSQL / MySQL drivers, environment-parity checked, read-only), `sql-write` (transactional PG/MySQL with `dry-run` impact preview, formal `wtk_*` approval tickets, durable restart/multi-instance idempotency, and rollback compensation warnings), `http-upstream` (SSRF-guarded URL templates, bounded timeouts, and W3C `traceparent` forwarding), and `python-transform` (AST-guarded, process-isolated Python 3 sandbox transforming SQL rows or standalone inputs).
- **Agent Runtime Guardrails (`src/data-plane/guardrails/`)**: Field-level `Allowed` / `Denied` / `mask` (`redact`, `partial`, `hash`) enforcement, query-time SQL Keyset cursor pagination (`api.pagination.mode: "keyset"`, HMAC-signed release-bound cursors), byte-budgeted response limits, per-session loop breaking (`SQLAPI_LOOP_DETECTED`), and verified On-Behalf-Of (OBO) identity propagation with declarative department/region row-level scope (`api.agentic.rowScope`).
- **Pre-Publish Compatibility & Acceptance Gates (`src/server/governance/`)**: Classifies candidate changes (`compatible` / `migration_required` / `parallel_version_required`), supports audited emergency revocation overrides, and validates repeatable HTTP + MCP acceptance suites prior to activation.
- **Control / Data Plane Isolation & Real-Time Sync (`--role=control|data|all`)**: Deploy unified instances or split Control Plane (`/manage/*`, `/auth/*`, `/mcp-author`, Workbench UI with `/manage/events` SSE live updates) from Data Plane (`/svc/*`, `/mcp`) backed by PostgreSQL shared coordination, batched `releases.listActive`, and a `LISTEN/NOTIFY` `EventBus`-invalidated O(1) compiled route cache ([ADR-0027](docs/adr/0027-postgresql-shared-coordination.md), [ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md)).
- **Enterprise Governance & Observability**: Exclusive Workspace Edit Locks, dialect-aware SQL AST safety checks (`node-sql-parser`), non-self-approval with distinct reviewers, immutable environment-scoped releases (`dev` / `test` / `prod`), LDAP/LDAPS / Feishu / WeCom / device-code auth, versioned envelope key rotation, W3C `traceparent` propagation with a zero-dependency `otlp-http` trace exporter, and an HMAC-chained audit log with external checkpoints.

---

## Architecture Overview

Studio Server (`src/server/`) is the single publication, governance, and execution authority. Local Workspaces (`apis/<id>/`) and the `dataapi` CLI draft and validate Definition Files (`api.yaml`, `query.sql`, `params.yaml`, `fields.yaml`) and propose immutable Candidates to Studio Server.

```
  Human Workbench / CLI / Authoring Agent            Consumer Apps / Consumer AI Agents
        │                                                    │
        ▼  (Author Session / Author Token)                   ▼  (Consumer Credential dapi_*)
┌─────────────────────────────────────────┐        ┌─────────────────────────────────────────┐
│        Control Plane (--role=control)   │        │         Data Plane (--role=data)        │
│  /auth/*  /manage/*  /mcp-author  UI    │        │    /svc/*   /svc/_openapi   /mcp        │
└────────────────────┬────────────────────┘        └────────────────────┬────────────────────┘
                     │                                                  │
                     │     CapabilityIR  +  ExecutorRegistry SPI        │
                     │     Guardrails (OBO, Masking, Budget, Loop)      │
                     └──────────────────────┬───────────────────────────┘
                                            ▼
                     ┌─────────────────────────────────────────┐
                     │  PostgreSQL Store + Audit Hash Chain    │
                     │  EventBus (PG LISTEN/NOTIFY) + Cluster  │
                     └─────────────────────────────────────────┘
```

For full Mermaid architecture diagrams (Control/Data Plane, Capability IR, Executor SPI, Dual MCP, Guardrails, and PG `LISTEN/NOTIFY` EventBus), see [docs/architecture.md](docs/architecture.md).

---

## Quick Start

### Prerequisites

- **Node.js `>=22.0.0`** (tested on `v22.22.1`; executes erasable TypeScript `.ts` modules directly with zero build step).

### 1. Install Dependencies

```bash
npm ci
```

### 2. 60-Second Interactive Demo (Zero Config, Built-in SQLite Data)

Start a self-contained interactive demo backed by Node 22 built-in `node:sqlite` (`orders`, `customers`, `inventory` tables), pre-seeded with Keyset pagination, OBO department/region row isolation, field masking, compatibility gate v2 candidate, and controlled writes:

```bash
npm run demo
```

The command prints ready-to-use Workbench tokens (`demo-admin`, `demo-reviewer`, OBO users `alice`/`bob`), a Consumer credential (`dapi_...`), and copy-paste `/svc/*` + `/mcp` commands. Open `http://127.0.0.1:4174` to author APIs from schema introspection, test/bind consumers, and run live calls in the Workbench Playground.

### 3. Local Development Server (Ephemeral / SQLite)

Start Studio Server locally with in-memory storage for quick exploration:

```bash
DATAAPI_DEV_INSECURE=1 node src/cli/bin.js server start --ephemeral --allow-insecure-http
```

Or persist locally with SQLite:

```bash
DATAAPI_DEV_INSECURE=1 node src/cli/bin.js server start --db dataapi.sqlite --allow-insecure-http
```

Studio Server listens on `http://127.0.0.1:4174` by default (configurable via [studio-server.yaml](studio-server.yaml) or `--host` / `--port`). Open `http://127.0.0.1:4174` in your browser for the Workbench.

### 4. Production PostgreSQL Start & Admin Bootstrap

Production defaults to PostgreSQL (`store.type: "postgres"`). Supply secrets via environment variables (never in YAML files):

```bash
export DATAAPI_STORE_PG_URL="postgresql://<user>:<password>@<host>:5432/dataapi"
export DATAAPI_SECRET_KEY="<32+ char random secret>"
export DATAAPI_PARAM_HASH_KEY="<32+ char random secret>"

# Bootstrap initial platform-admin (prints one-time Author Token or writes 0600 file)
node src/cli/bin.js server bootstrap --config studio-server.yaml --admin admin --token-file ~/.dataapi/bootstrap-token

# Start Studio Server
node src/cli/bin.js server start --config studio-server.yaml
```

See [docs/server-startup.md](docs/server-startup.md) and [docs/ops/deployment.md](docs/ops/deployment.md) for full startup, TLS, and cluster coordination settings.

---

## HTTP & MCP Quick Examples

### Consumer HTTP (`/svc/*`)

```bash
# Discover consumer-permitted APIs and OpenAPI 3.1 contract
curl -H "Authorization: Bearer <consumerSecret>" http://127.0.0.1:4174/svc/_catalog
curl -H "Authorization: Bearer <consumerSecret>" http://127.0.0.1:4174/svc/_openapi

# Invoke a published API (defaults to prod; or use /svc/{dev|test|prod}/...)
curl -H "Authorization: Bearer <consumerSecret>" \
  "http://127.0.0.1:4174/svc/v1/customers/550e8400-e29b-41d4-a716-446655440000/balances?fields=account_id,balance"
```

### Consumer MCP (`/mcp`)

```bash
# List permitted MCP tools (or progressive meta-tools when discoveryMode = "progressive")
curl -X POST http://127.0.0.1:4174/mcp \
  -H "Authorization: Bearer <consumerSecret>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# Call a bound tool directly (or call dataapi_discover_apis / dataapi_describe_api / dataapi_invoke_api)
curl -X POST http://127.0.0.1:4174/mcp \
  -H "Authorization: Bearer <consumerSecret>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"customer_balances","arguments":{"customerId":"550e8400-e29b-41d4-a716-446655440000"}}}'

# Read consumer-scoped MCP catalog resources
curl -X POST http://127.0.0.1:4174/mcp \
  -H "Authorization: Bearer <consumerSecret>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"uri":"dataapi://catalog/summary"}}'
```

### Authoring MCP (`/mcp-author`)

Authenticates with an **Author Token** (consumer `dapi_*` credentials are rejected):

```bash
# List authoring-safe tools (list_datasources, inspect_schema, validate_definition, debug_api, propose_candidate, get_candidate_impact)
curl -X POST http://127.0.0.1:4174/mcp-author \
  -H "Authorization: Bearer <authorToken>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# Inspect datasource schema read-only (zero credentials returned)
curl -X POST http://127.0.0.1:4174/mcp-author \
  -H "Authorization: Bearer <authorToken>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"author_inspect_schema","arguments":{"dataSourceId":"pg-main","schema":"public"}}}'
```

---

## Deployment Modes

Run unified or role-isolated Studio Server instances via `--role` or `role:` in configuration ([deploy/studio-server.example.yaml](deploy/studio-server.example.yaml)):

```bash
# Control Plane only: /manage/*, /auth/*, /mcp-author, Workbench UI, and /healthz /readyz /metrics
node src/cli/bin.js server start --config studio-server.yaml --role=control

# Data Plane only: /svc/*, /mcp, and /healthz /readyz /metrics
node src/cli/bin.js server start --config studio-server.yaml --role=data

# Combined (default)
node src/cli/bin.js server start --config studio-server.yaml --role=all
```

Container and Kubernetes deployment artifacts are included under `deploy/`:
- Docker image & Compose stacks: [deploy/Dockerfile](deploy/Dockerfile), single-host [deploy/docker-compose.yml](deploy/docker-compose.yml), and split Control/Data plane [deploy/docker-compose.split.yml](deploy/docker-compose.split.yml)
- Helm chart (supports single-role `--set config.role=control|data` or dual-plane `--set splitPlanes.enabled=true`): [deploy/helm/dataapi-studio/README.md](deploy/helm/dataapi-studio/README.md)
- Store migration, backup, and restore CLI: [docs/store-tools-migrate-backup-restore.md](docs/store-tools-migrate-backup-restore.md)

---

## CLI Reference

Invoke via `npx dataapi <command>` or `node src/cli/bin.js <command>` (`--json` supported for machine output).

| Group | Commands | Purpose |
|---|---|---|
| **Server** | `server start [--config --role all\|control\|data --port --host --db --ephemeral]`, `server bootstrap [--admin --token-file]` | Start Studio Server or bootstrap initial `platform-admin` |
| **Auth** | `login [--server]`, `logout`, `whoami` | Device-code CLI sign-in storing `0600` token |
| **API Lifecycle** | `api list\|show\|init\|save\|validate\|debug\|diff`, `api propose <id>`, `api approve <cid>`, `api activate <cid>`, `api rollback <id> [--to N]` | Draft local Definition Files (`apis/<id>/`), validate, debug, and sync with Studio Server |
| **GitOps Sync** | `pull [--include-candidates --dry-run]`, `push [--dry-run]`, `sync [--apply --prefer server\|local --api id]` | Bidirectional workspace synchronization against Studio Server releases and candidates |
| **Candidates** | `candidate list [--state]`, `candidate show <cid>`, `candidate approve <cid>`, `candidate activate <cid>` | Inspect, approve, and activate immutable Server Candidates |
| **Edit Locks** | `lock acquire\|renew\|release\|break\|status <id>` | Manage exclusive Workspace Edit Lock leases |
| **Governance** | `gov packages\|policies\|errors` | Inspect approved Python package registry, policy defaults, and error codes |
| **Audit & Keys** | `audit checkpoint\|verify\|export`, `keys status\|rotate` | Tamper-evident audit verification and envelope encryption key rotation |
| **Tokens & Jobs** | `tokens issue --account <id>`, `tokens rotate <id>`, `jobs status`, `jobs run <name>` | Author token lifecycle and cluster maintenance jobs |

> **Deprecation Notice**: `dataapi serve` ([src/serve/server.js](src/serve/server.js)) is deprecated as a runtime surface per [ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md); use `dataapi server start` instead.

---

## Verification & Testing

```bash
# Static TypeScript check (Node 22 erasableSyntaxOnly + strict)
npm run typecheck

# Verify approval-policy ADR references (config/approval-policy.yaml)
npm run check:policy-adr

# Unit & deploy-artifact tests (kernel, cli, server, deploy)
npm run test:unit

# Hot-path microbenchmarks (SQL AST analysis, route matching, execution pipeline)
npm run bench

# Agentic platform end-to-end tests (Authoring MCP, Consumer MCP SDK, Control/Data split)
npm run test:e2e

# End-to-end Playwright workbench suite
npx playwright test

# Self-contained PostgreSQL integration suite (embedded-postgres)
npm run test:postgres

# Clean deploy / upgrade / backup / restore drill
npm run drill:deploy

# Supply-chain lockfile consistency, CycloneDX SBOM, and registry audit
node scripts/supply-chain/run.js --main-only --audit-registry https://registry.npmjs.org --timeout-ms 15000
```

---

## Documentation & ADR Index

- **Architecture & Domain**: [docs/architecture.md](docs/architecture.md) · [CONTEXT.md](CONTEXT.md) · [PRD.md](PRD.md)
- **Governance & Community**: [CONTRIBUTING.md](CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) · [SECURITY.md](SECURITY.md) · [CHANGELOG.md](CHANGELOG.md) · [LICENSE](LICENSE)
- **Security & Operations**: [docs/security/threat-model.md](docs/security/threat-model.md) · [docs/security/supply-chain-threat-model.md](docs/security/supply-chain-threat-model.md) · [docs/server-startup.md](docs/server-startup.md) · [docs/ops/deployment.md](docs/ops/deployment.md) · [docs/testing-postgres.md](docs/testing-postgres.md) · [docs/testing-mysql.md](docs/testing-mysql.md)
- **Agent Skills**: [skills/author-sql-api/SKILL.md](skills/author-sql-api/SKILL.md) · [skills/debug-run/SKILL.md](skills/debug-run/SKILL.md) · [skills/publish-review/SKILL.md](skills/publish-review/SKILL.md) · [skills/governed-consumption/SKILL.md](skills/governed-consumption/SKILL.md)
- **Key Architecture Decision Records (`docs/adr/`)**:
  - [ADR-0016](docs/adr/0016-ai-authoring-and-consumption.md) — AI authoring and consumption separation
  - [ADR-0023](docs/adr/0023-http-and-mcp-share-one-execution-path.md) — HTTP and MCP single execution path
  - [ADR-0027](docs/adr/0027-postgresql-shared-coordination.md) — PostgreSQL shared coordination
  - [ADR-0033](docs/adr/0033-audit-integrity-and-external-checkpoints.md) — Audit chain integrity and external checkpoints
  - [ADR-0037](docs/adr/0037-authorization-table-and-scopes.md) — Centralized authorization table and scopes
  - [ADR-0038](docs/adr/0038-unified-capability-ir-and-executor-spi.md) — Unified Capability IR and Executor SPI
  - [ADR-0039](docs/adr/0039-studio-server-single-authority-and-typescript-migration.md) — Studio Server single authority and Node 22 erasable TypeScript migration
  - [ADR-0040](docs/adr/0040-agentic-discovery-authoring-mcp-and-guardrails.md) — Progressive MCP discovery, Authoring MCP (`/mcp-author`), OBO, runtime guardrails, and extended executors
  - [ADR-0041](docs/adr/0041-principal-architecture-reevaluation-and-next-gen-blueprint.md) — Principal architecture re-evaluation, hot-path optimization benchmarks (`48x–363x`), repository unification, and next-gen blueprint

---

## License

Licensed under the [ISC License](LICENSE).
