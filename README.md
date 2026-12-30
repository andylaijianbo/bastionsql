# BastionSQL

[![CI](https://github.com/andylaijianbo/bastionsql/actions/workflows/ci.yml/badge.svg)](https://github.com/andylaijianbo/bastionsql/actions/workflows/ci.yml)
[![Release](https://github.com/andylaijianbo/bastionsql/actions/workflows/release.yml/badge.svg)](https://github.com/andylaijianbo/bastionsql/actions/workflows/release.yml)
[![Go Report Card](https://goreportcard.com/badge/github.com/andylaijianbo/bastionsql)](https://goreportcard.com/report/github.com/andylaijianbo/bastionsql)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

**The Governed SQL-to-API & Dual-Plane MCP Gateway for AI Agents** — built as a zero-CGO Go 1.27 single static binary with an embedded React 19 Workbench UI, WASM PostgreSQL + TiDB MySQL AST firewall, cross-instance idempotency, and tamper-evident HMAC audit chain.

---

## Install the CLI and publish your first API

Choose the release archive for your OS (`linux`, `darwin`, or `windows`) and CPU (`amd64` or `arm64`). Compare its SHA-256 digest with the matching filename in `checksums.txt`, extract the archive, and put `bastionsql` or `bastionsql.exe` on your PATH. Use `sha256sum` on Linux, `shasum -a 256` on macOS, or `Get-FileHash -Algorithm SHA256` in PowerShell. Run `bastionsql version` to confirm the installation. [Release downloads](https://github.com/andylaijianbo/bastionsql/releases)

Start a local demo in one terminal and leave it running:

```sh
bastionsql demo --host 127.0.0.1 --port 4174
```

In a second terminal, use Bash and `jq` to publish a new orders API. The author, reviewer, administrator and consumer below are separate demo identities.

```bash
export BASTION_SERVER=http://127.0.0.1:4174 BASTION_DATA_SERVER=http://127.0.0.1:4174
bastionsql init orders-project
cd orders-project
bastionsql project lint
export BASTION_TOKEN=bsql_a_demo_author_01
bastionsql api apply -f apis/orders.yaml
bastionsql api debug starter-orders --env prod
candidate=$(bastionsql api propose starter-orders --env prod -o json | jq -er '.candidate.id')
bastionsql review acceptance "$candidate"
export BASTION_TOKEN=bsql_a_demo_reviewer_01
bastionsql review impact "$candidate"
bastionsql review approve "$candidate"
bastionsql review activate "$candidate"
BASTION_TOKEN=bsql_a_demo_admin_01 bastionsql consumer binding create --consumer demo-orders-reader --api starter-orders --env prod --fields id,status
export BASTION_CONSUMER_TOKEN=bsql_c_demo_orders_reader_01
bastionsql discover --env prod
bastionsql describe starter-orders --env prod
bastionsql call starter-orders --env prod --params '{"status":"paid"}'
```

The consumer receives only `id` and `status`. The reviewer can run `bastionsql trace get <meta.traceId>` using the ID in the response. For batch changes in Git, run `project plan` and `project apply` from the manifest directory. [GitOps starter](./examples/gitops-starter/README.md)

## Architecture Overview

BastionSQL compiles every authored capability into a canonical **CapabilityIR** single source of truth that simultaneously drives **Data Plane HTTP (`/svc/*`)**, **OpenAPI 3.1 (`/svc/_openapi`)**, **Consumer MCP (`/mcp`)**, and **Dual-Channel Acceptance Verification**. Control Plane and Data Plane run together (`--role=all`) or independently (`--role=control` / `--role=data`) backed by SQLite or PostgreSQL 16 (`LISTEN/NOTIFY`).

```mermaid
flowchart LR
  subgraph Control["Control Plane (--role=control | all)"]
    UI["React 19 Workbench UI (CodeMirror 6)"]
    CTRL["HTTP /api/v1/*, /api/v2/* + /auth/* + SSE"]
    MCPA["Authoring MCP /mcp-author (6 safe tools + prompts)"]
    GOV["ADR-0031 Governance + SoD + Edit Locks"]
  end

  subgraph Data["Data Plane (--role=data | all)"]
    HTTP["HTTP /svc/* + /svc/_openapi"]
    MCPC["Consumer MCP /mcp (Progressive / Direct / Prompts / Progress / Resources)"]
    AST["SQL AST Firewall (go-pgquery WASM + TiDB + ClickHouse Parser)"]
    GRD["Guardrails (Masking, Keyset HMAC, OBO RowScope, 3-State Write Lease)"]
  end

  STORE[("Store: SQLite / PostgreSQL 16\n(AES-256-GCM KeyRing + HMAC Audit Chain)")]
  DB[("Datasources: PG / MySQL / StarRocks / Doris / ClickHouse / Trino / SQLite / HTTP\n(NetGuard IP Pinning + TLS/mTLS)")]

  UI --> CTRL --> GOV --> STORE
  MCPA --> GOV
  HTTP --> AST --> GRD --> DB
  MCPC --> AST
  STORE -. "PG LISTEN/NOTIFY O(1) Invalidation" .-> Data
```

---

## Build from source and open the Workbench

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

- **True Single Binary (`~67 MiB`, CI limit 72 MiB)**: Zero-CGO binary embedding React 19 UI (zero sourcemaps), SQL migrations, `config/approval-policy.yaml`, and ADR-0031 via `//go:embed`.
- **SQL AST Firewall**: `:param` lexical scanner + bounded `wasilibs/go-pgquery` WASM pool + `tidb/pkg/parser` MySQL parser + ClickHouse grammar parser + 1024-entry LRU cache. Rejects multi-statements, locking clauses (`FOR UPDATE`), `SELECT ... INTO`, data-modifying CTEs, and side-effect functions (`pg_sleep`, `LOAD_FILE`). ClickHouse consumer SQL also rejects the `system` database, table functions (except bounded `numbers`/`zeros`/`ones`), `SETTINGS`, and `FORMAT`; Trino rejects `system.*` tables. Writes are supported for PostgreSQL, MySQL/MariaDB/TiDB, and SQLite; StarRocks, Doris, ClickHouse, and Trino are read-only.
- **Dual-Plane Credential Isolation**:
  - Control Plane (`/api/v1/*`, `/mcp-author`) accepts human sessions + CSRF or `bsql_a_*` tokens, strictly rejecting `bsql_c_*`.
  - Data Plane (`/svc/*`, `/mcp`) accepts consumer `bsql_c_*` credentials only, strictly rejecting `bsql_a_*`.
- **AI Authoring Without Self-Approval (`/mcp-author`)**: Exposes strictly 6 authoring tools (`list_datasources`, `introspect_schema`, `save_draft`, `debug_run`, `propose_candidate`, `run_acceptance`) and rejects `approve`/`activate`/`rollback` with `BASTION_FORBIDDEN`.
- **Enterprise Guardrails**: Field masking (`Allowed`/`Masked`/`Denied` -> `BASTION_FIELD_DENIED`), OBO Row-Level Isolation (`X-Delegated-User-Token`), HMAC-signed Keyset pagination cursors, 3-state distributed write idempotency (`IN_FLIGHT`/`COMPLETED`/`UNCERTAIN`), NetGuard DNS-pinning SSRF protection, configurable CORS (`--cors-origins`), security headers (`nosniff`, `X-Frame-Options: DENY`), standard `X-RateLimit-*` + `X-Bastion-Trace-Id` headers, and TLS 1.2+/mTLS.
- **Enterprise Access & Integrations**: OIDC authorization-code + PKCE browser login with IdP group→role mapping, MCP OAuth 2.1 (RFC 9728 protected-resource metadata, AS metadata, dynamic client registration, authorization code + PKCE, `client_credentials`) with binding-derived scopes, and declarative per-contract query filter/sort whitelists (`eq/ne/gt/gte/lt/lte/in/between/like/isnull/notnull`, `?amount_gte=100&sort=-created`).
- **Governance Operations**: multi-window request quotas plus per-request row caps and daily/monthly row/byte budgets, per-consumer usage accounting (7/30-day error rate, P95, rows, bytes, denial reasons) with CSV export and anomaly alerts, Feishu/Slack/Teams/WeCom webhook cards and SMTP email fallback, 30/7/1-day expiry reminders, and Vault Transit / AWS KMS envelope key providers.
- **Client SDKs & Exports**: zero-dependency TypeScript and Python SDKs (auth, `BASTION_*` errors, retry/`Retry-After`, keyset pagination), runnable cURL/TypeScript/Python/MCP catalog snippets, and one-click Postman v2.1 / Bruno collection exports with preconfigured bearer auth.
- **Native GitOps & Developer CLI**: Local `~/.bastionsql/config.json` auth (`login` Device Flow / `--token`, `whoami`), offline `bastionsql api lint` & `api diff --exit-code` drift checks, `bastionsql init` scaffolding, reusable `component` profiles, RBAC `role`/`user`/`consumer` management, and shell `completion`.
- **Tamper-Evident Operations**: Microsecond-canonical HMAC-SHA256 audit hash chain, AES-256-GCM KeyRing envelope rotation (`bastionsql key rotate`), lossless portable snapshots (`sync export/import` including components and custom roles), Prometheus `/metrics` with request latency histograms and plane breakdown, and W3C `traceparent` + async OTLP tracing.

---

## Positioning & Architectural Trade-Offs

| Capability | BastionSQL | Traditional API Gateways (Kong / APISIX) | Auto-CRUD Engines (PostgREST / Hasura) | Generic DB MCP Servers |
|---|---|---|---|---|
| **SQL-to-API + MCP Dual Plane** | Single `CapabilityIR` compiles HTTP + OpenAPI 3.1 + MCP | HTTP proxying only | GraphQL / REST only | Raw SQL execution |
| **SQL AST Firewall (Zero CGO)** | Built-in PG WASM + MySQL parser (`~235 ns` cached) | N/A | Schema introspection only | Often unguarded LLM SQL |
| **SoD & Human Approval Policy** | Native ADR-0031 risk engine + edit locks + access queue | External CI/CD plugins | None / external | None |
| **Footprint** | Single static binary (`~67 MiB`), embedded SQLite | LuaJIT/Nginx + etcd/PG + plugins | Haskell/Rust + PG required | Node/Python runtime |

**Deliberate Trade-Offs (What BastionSQL Excludes on Purpose):**
- **No arbitrary L4/L7 proxy routing or WAF plugin runtime**: BastionSQL focuses strictly on governed database capabilities, parameterized HTTP upstreams, and AI agent MCP tools; put Envoy/Nginx in front for edge WAF/SSL termination if desired.
- **No unparameterized ad-hoc SQL from AI consumers**: Consumer agents invoke compiled contracts, never arbitrary SQL strings.
- **No embedded multi-node Raft/Redis cluster dependency**: Horizontal scaling relies on stateless `--role=data` instances backed by PostgreSQL 16 (`LISTEN/NOTIFY`, shared rate-limit windows, and write-idempotency leases).

---

## CLI Operations Reference

```bash
# Bootstrap & GitOps workflow
bastionsql version [--output json]
bastionsql init my-api-repo
bastionsql context set|use|ls
bastionsql project lint|plan|apply
bastionsql api lint my-api-repo/apis/orders.yaml --dialect sqlite
bastionsql api diff -f my-api-repo/apis --env prod --exit-code

# Developer & Admin Control Plane CLI
bastionsql doctor
bastionsql login [--token bsql_a_...]
bastionsql whoami
bastionsql datasource ls|create|test|schema
bastionsql api ls|get|apply|debug|propose|rollback|cache purge
bastionsql catalog ls|openapi|request-access
bastionsql component ls|apply|delete
bastionsql review ls|acceptance|impact|approve|reject|activate|approve-access|reject-access
bastionsql discover [--env prod]
bastionsql describe <api-id>
bastionsql call <api-id>
bastionsql mcp-stdio [--env prod] [--author]
bastionsql trace get <trace-id>
bastionsql user ls|create|enable|disable
bastionsql user token ls|issue|revoke
bastionsql role ls|create|delete
bastionsql consumer ls|create|enable|disable
bastionsql consumer key issue|revoke
bastionsql consumer binding ls|create|revoke
bastionsql snapshot export|import

# Server, Operations & Disaster Recovery
bastionsql demo [--host 127.0.0.1 --port 4174]
bastionsql server [--role all|control|data --listen 0.0.0.0:4174 --cors-origins https://app.example.com]
bastionsql healthcheck --url http://127.0.0.1:4174/readyz
bastionsql sync export --out bundle.json
bastionsql sync import --file bundle.json
bastionsql key rotate --new-key-id k2 --new-secret <secret>
bastionsql store migrate|backup|restore
bastionsql audit verify
```

See [examples/gitops-starter](./examples/gitops-starter/README.md) for a complete GitOps quickstart.

---

### Interpreting operational results

- `bastionsql review impact <candidate-id>` warns when the last 30 days overlap known gaps in invocation history. With `incomplete: true`, the observed consumer list may omit callers.
- `GET /api/v1/audit?full=true` reports chain verification in `verified` and missing evidence in `missingGovernanceAudit`. Check both even on HTTP 200.
- Webhook delivery is best effort. Monitor `bastionsql_webhook_events_dropped_total` on each instance. An event dropped from a full queue never enters that instance's retry loop.

## Benchmarks & Deployment

Observed on Windows/amd64 (`Intel Core i5-6300HQ`, 4 cores, `CGO_ENABLED=0 go test -run '^$' -bench=. -benchmem -benchtime=500ms`):

| Benchmark | Speed | Allocations |
|---|---|---|
| `BenchmarkCircuitBreakerAndRateLimiterContention` | **105.5 ns/op** | 0 allocs / 0 B |
| `BenchmarkSQLASTAnalyzeCacheHitMySQL` | **244.2 ns/op** | 0 allocs / 0 B |
| `BenchmarkSQLASTAnalyzeCacheHitPG` | **286.1 ns/op** | 0 allocs / 0 B |
| `BenchmarkSQLASTRewritePlaceholders` | **1,355 ns/op** | 3 allocs / 320 B |
| `BenchmarkKeysetCursorSignVerify` | **12,730 ns/op** | 32 allocs / 2,534 B |
| `BenchmarkDataPlaneHTTPInvokeParallel/CacheHit` | **80.3 µs/op** | parallel 4-core cached `/svc/*` |
| `BenchmarkMCPConsumerDirectModeParallel` | **76.8 µs/op** | parallel 4-core direct `/mcp` |

- **Full Benchmarks & Methodology**: [docs/benchmarks.md](./docs/benchmarks.md)
- **Makefile Automation**: `make web`, `make build`, `make test`, `make bench`, `make demo`, `make docker`, `make acceptance` (clean build → empty DB → administrator login)
- **Distroless Container**: [deploy/Dockerfile](./deploy/Dockerfile) (`gcr.io/distroless/static-debian12:nonroot`, built-in `/bastionsql healthcheck`)
- **Docker Compose**: [deploy/docker-compose.demo.yml](./deploy/docker-compose.demo.yml), [deploy/docker-compose.yml](./deploy/docker-compose.yml), [deploy/docker-compose.split.yml](./deploy/docker-compose.split.yml)
- **Helm Chart**: [deploy/helm/bastionsql/](./deploy/helm/bastionsql/Chart.yaml)
- **MCP & OBO Guide**: [docs/guides/mcp-and-obo-integration.md](./docs/guides/mcp-and-obo-integration.md) (tools, prompts, progress notifications, cancellation, stdio bridge, OAuth)
- **Observability**: [docs/ops/observability.md](./docs/ops/observability.md) (child trace spans and per-datasource circuit-breaker/rate-limit metrics)
- **Error Code Reference (RFC 9457)**: [docs/errors.md](./docs/errors.md)
- **Migrating to 2.0**: [docs/guides/migrating-to-2.0.md](./docs/guides/migrating-to-2.0.md) (error format, SDKs, MCP resource URIs, OAuth audience & signing key, `role=data` startup, strict keyset pagination, `/api/v2`, read-only guards and row limits)
- **Control Plane API v2**: [docs/guides/control-api-v2.md](./docs/guides/control-api-v2.md) (`/api/v2`: consistent route naming, `201 Created` for creates; `/api/v1` remains fully supported; OpenAPI: [api/openapi/control-v2.yaml](./api/openapi/control-v2.yaml))
- **Agent index**: [llms.txt](./llms.txt); a running instance also serves `/llms.txt` for its own endpoints
- **Governance, versioning & roadmap**: [GOVERNANCE.md](./GOVERNANCE.md), [MAINTAINERS.md](./MAINTAINERS.md), [ROADMAP.md](./ROADMAP.md)
- **Enterprise Integration Guide**: [docs/guides/enterprise-integration.md](./docs/guides/enterprise-integration.md) (OIDC, MCP OAuth 2.1, query filters, notifications, Vault/KMS, quotas, usage, SDKs)
- **Consumer SDKs**: [sdk/README.md](./sdk/README.md)

---

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) for the
architecture boundaries, verification commands, and pull request checklist.
Please report security issues privately as described in [SECURITY.md](./SECURITY.md).

Node.js 22 is required only to build the React workbench in `web/` and to run the
Playwright browser E2E in `tests/e2e-go/`. The server, CLI, and all Go tests need
only the Go toolchain.

## License

BastionSQL is released under the [ISC License](./LICENSE).
