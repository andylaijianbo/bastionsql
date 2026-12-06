# BastionSQL

**English** | [简体中文](./README.zh-CN.md)

**The Governed SQL-to-API & Dual-Plane MCP Gateway for AI Agents** — built as a zero-CGO Go 1.27 single static binary with an embedded React 19 Workbench UI, WASM PostgreSQL + TiDB MySQL AST firewall, cross-instance idempotency, and tamper-evident HMAC audit chain.

---

## Architecture Overview

BastionSQL compiles every authored capability into a canonical **CapabilityIR** single source of truth that simultaneously drives **Data Plane HTTP (`/svc/*`)**, **OpenAPI 3.1 (`/svc/_openapi`)**, **Consumer MCP (`/mcp`)**, and **Dual-Channel Acceptance Verification**. Control Plane and Data Plane run together (`--role=all`) or independently (`--role=control` / `--role=data`) backed by SQLite or PostgreSQL 16 (`LISTEN/NOTIFY`).

```mermaid
flowchart LR
  subgraph Control["Control Plane (--role=control | all)"]
    UI["React 19 Workbench UI (CodeMirror 6)"]
    CTRL["HTTP /api/v1/* + /auth/* + SSE"]
    MCPA["Authoring MCP /mcp-author (6 safe tools)"]
    GOV["ADR-0031 Governance + SoD + Edit Locks"]
  end

  subgraph Data["Data Plane (--role=data | all)"]
    HTTP["HTTP /svc/* + /svc/_openapi"]
    MCPC["Consumer MCP /mcp (Progressive / Direct / Resources)"]
    AST["SQL AST Firewall (go-pgquery WASM + TiDB Parser)"]
    GRD["Guardrails (Masking, Keyset HMAC, OBO RowScope, 3-State Write Lease)"]
  end

  STORE[("Store: SQLite / PostgreSQL 16\n(AES-256-GCM KeyRing + HMAC Audit Chain)")]
  DB[("Datasources: PG / MySQL / SQLite / HTTP\n(NetGuard IP Pinning + TLS/mTLS)")]

  UI --> CTRL --> GOV --> STORE
  MCPA --> GOV
  HTTP --> AST --> GRD --> DB
  MCPC --> AST
  STORE -. "PG LISTEN/NOTIFY O(1) Invalidation" .-> Data
```

---

## Quickstart (Zero Config Demo)

Build and start BastionSQL in interactive demo mode (embedded SQLite metadata store + seeded Commerce business database + 4 governed APIs + pending approval candidate):

```bash
npm --prefix web ci && npm --prefix web run build
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bastionsql ./cmd/bastionsql
./bastionsql demo --port 4174
```

Open **http://127.0.0.1:4174** and sign in with:
- Interactive roles (password `demo`): `admin`, `reviewer`, `author`, `alice`
- Consumer key: `bsql_c_demo_ai_assistant_01`
- Author key: `bsql_a_demo_author_01`
- Alice OBO delegated key (`sales/cn-east`): `bsql_a_demo_alice_01`

### Test Data Plane HTTP & Masked Output

```bash
curl -s "http://127.0.0.1:4174/svc/commerce/orders?env=prod&status=paid" \
  -H "Authorization: Bearer bsql_c_demo_ai_assistant_01"
```

---

## Screenshots

| Control Plane Overview | API Studio & Debug Run (CodeMirror 6) | Bilingual Governance Queue (ZH) |
|---|---|---|
| ![Overview EN](./docs/screenshots/workbench-overview-en.png) | ![Studio EN](./docs/screenshots/workbench-studio-en.png) | ![Governance ZH](./docs/screenshots/workbench-governance-zh.png) |

---

## Core Capabilities

- **True Single Binary (`<= 48 MB` target)**: Zero-CGO binary (`~42.6 MB` Linux/Windows) embedding React 19 UI (zero sourcemaps), SQL migrations, `config/approval-policy.yaml`, and ADR-0031 via `//go:embed`.
- **SQL AST Firewall**: `:param` lexical scanner + bounded `wasilibs/go-pgquery` WASM pool + `tidb/pkg/parser` MySQL parser + 1024-entry LRU cache. Rejects multi-statements, locking clauses (`FOR UPDATE`), `SELECT ... INTO`, data-modifying CTEs, and side-effect functions (`pg_sleep`, `LOAD_FILE`).
- **Dual-Plane Credential Isolation**:
  - Control Plane (`/api/v1/*`, `/mcp-author`) accepts human sessions + CSRF or `bsql_a_*` tokens, strictly rejecting `bsql_c_*`.
  - Data Plane (`/svc/*`, `/mcp`) accepts consumer `bsql_c_*` credentials only, strictly rejecting `bsql_a_*`.
- **AI Authoring Without Self-Approval (`/mcp-author`)**: Exposes strictly 6 authoring tools (`list_datasources`, `introspect_schema`, `save_draft`, `debug_run`, `propose_candidate`, `run_acceptance`) and rejects `approve`/`activate`/`rollback` with `BASTION_FORBIDDEN`.
- **Enterprise Guardrails**: Field masking (`Allowed`/`Masked`/`Denied` -> `BASTION_FIELD_DENIED`), OBO Row-Level Isolation (`X-Delegated-User-Token`), HMAC-signed Keyset pagination cursors, 3-state distributed write idempotency (`IN_FLIGHT`/`COMPLETED`/`UNCERTAIN`), NetGuard DNS-pinning SSRF protection, and TLS 1.2+/mTLS.
- **Tamper-Evident Operations**: Microsecond-canonical HMAC-SHA256 audit hash chain, AES-256-GCM KeyRing envelope rotation (`bastionsql key rotate`), Prometheus `/metrics`, and W3C `traceparent` + async OTLP tracing.

---

## CLI Operations Reference

```bash
bastionsql demo [--host 127.0.0.1 --port 4174]
bastionsql server [--role all|control|data --listen 0.0.0.0:4174 --store sqlite|postgresql --pg-url ...]
bastionsql healthcheck --url http://127.0.0.1:4174/readyz
bastionsql sync export --out bundle.json
bastionsql sync import --file bundle.json
bastionsql key rotate --new-key-id k2 --new-secret <secret>
bastionsql store migrate|backup|restore
bastionsql audit verify
```

---

## Benchmarks & Deployment

Observed on Windows/amd64 (`Intel Core i5-6300HQ`, `CGO_ENABLED=0 go test -bench=. -benchmem`):

| Benchmark | Speed | Allocations |
|---|---|---|
| `BenchmarkSQLASTAnalyzeCacheHitPG` | **234.5 ns/op** | 1 alloc / 112 B |
| `BenchmarkSQLASTAnalyzeCacheHitMySQL` | **250.2 ns/op** | 1 alloc / 96 B |
| `BenchmarkSQLASTRewritePlaceholders` | **3,675 ns/op** | 18 allocs / 1,192 B |
| `BenchmarkKeysetCursorSignVerify` | **12,498 ns/op** | 37 allocs / 2,655 B |
| `BenchmarkApplyFieldGuardrails50Rows` | **46,213 ns/op** | 203 allocs / 19,335 B |

- **Distroless Container**: [deploy/Dockerfile](./deploy/Dockerfile) (`gcr.io/distroless/static-debian12:nonroot`, built-in `/bastionsql healthcheck`)
- **Docker Compose**: [deploy/docker-compose.demo.yml](./deploy/docker-compose.demo.yml), [deploy/docker-compose.yml](./deploy/docker-compose.yml), [deploy/docker-compose.split.yml](./deploy/docker-compose.split.yml)
- **Helm Chart**: [deploy/helm/bastionsql/](./deploy/helm/bastionsql/Chart.yaml)
- **MCP & OBO Guide**: [docs/guides/mcp-and-obo-integration.md](./docs/guides/mcp-and-obo-integration.md)
