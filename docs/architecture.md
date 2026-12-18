# BastionSQL Architecture

See the [module ownership and verification map](architecture/entropy-2026-12/round-4.md) and [consumer catalog decisions](adr/0046-consumer-catalog-and-lifecycle.md).

BastionSQL is a **Governed SQL-to-API & Dual-Plane MCP Gateway** delivered as a zero-CGO single static Go binary (`cmd/bastionsql`) embedding a React 19 Workbench (`web/dist`), SQL migrations (`internal/store/migrations/`), and ADR-0031 approval policies (`config/approval-policy.yaml`).

---

## 1. Control Plane vs. Data Plane Separation

BastionSQL can run as a unified process (`--role=all`, default) or split horizontally into stateless **Control Plane** (`--role=control`) and **Data Plane** (`--role=data`) processes backed by a shared PostgreSQL 16 metadata and coordination store (`LISTEN/NOTIFY`).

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
    MGT["Control API (/api/v1/* + SSE)"]
    AMCP["Authoring MCP (/mcp-author)"]
    UI["Embedded React 19 Workbench"]
  end

  subgraph Data["Data Plane (--role=data)"]
    HTTP["Consumer HTTP (/svc/* + /svc/_openapi)"]
    CMCP["Consumer MCP (/mcp)"]
    EXEC["ExecutionService + ResponseCache + Guardrails"]
  end

  subgraph SharedOps["Ops Surface"]
    OPSR["/healthz, /readyz, /metrics"]
  end

  subgraph Store["Store & Coordination"]
    DBMETA[("SQLite WAL / PostgreSQL 16\n(AES-256-GCM KeyRing + HMAC Audit Chain)")]
    BUS["EventBus (Memory / PG LISTEN NOTIFY)"]
  end

  WB --> AUTH
  WB --> MGT
  WB --> UI
  AA --> AMCP
  CA --> HTTP
  CA --> CMCP
  OPS --> OPSR

  AUTH --> DBMETA
  MGT --> DBMETA
  AMCP --> DBMETA
  AMCP --> EXEC
  HTTP --> EXEC
  CMCP --> EXEC
  EXEC --> DBMETA
  MGT --> BUS
  BUS --> EXEC
```

### Surface Isolation Matrix

| Surface | Package | `--role=control` | `--role=data` | `--role=all` |
|---|---|---|---|---|
| Ops (`/healthz`, `/readyz`, `/metrics`) | [ops](../internal/surface/ops/routes.go) | Mounted | Mounted | Mounted |
| Auth (`/auth/*`) | [httpcontrol](../internal/surface/httpcontrol/routes.go) | Mounted | 404 | Mounted |
| Control API (`/api/v1/*`, `/api/v1/events`) | [httpcontrol](../internal/surface/httpcontrol/routes.go) | Mounted | 404 | Mounted |
| Workbench SPA (`/*`) | [webui](../internal/surface/webui/) | Mounted | 404 | Mounted |
| Authoring MCP (`/mcp-author`) | [mcpauthor](../internal/surface/mcpauthor/handler.go) | Mounted | 404 | Mounted |
| Consumer HTTP (`/svc/*`, `/svc/_catalog`, `/svc/_openapi`) | [httpconsumer](../internal/surface/httpconsumer/routes.go) | 404 | Mounted | Mounted |
| Consumer MCP (`/mcp`) | [mcpconsumer](../internal/surface/mcpconsumer/handler.go) | 404 | Mounted | Mounted |

---

## 2. Core Packages

- **`internal/contract/` (`CapabilityIR`)**: Compiles every API definition or immutable release once into a canonical IR used simultaneously by HTTP routing, OpenAPI 3.1 generation, MCP tool projection, and dual-channel acceptance verification.
- **`internal/kernel/`**:
  - `sqlast`: Dialect-aware AST firewall (`wasilibs/go-pgquery` WASM pool + `tidb/pkg/parser`) with 16-shard lock-free-read second-chance clock cache and singleflight deduplication.
  - `params`: Strict parameter type coercion, length/range/enum checks, and bounded `RWMutex` RE2 regex cache.
  - `bundle`: Portable SnapshotBundle export (with header redaction) and hash/CIDR/RBAC-validated import.
- **`internal/engine/`**:
  - `CompiledCatalog`: Atomic copy-on-write snapshot routing (`exact`, parametric segment buckets, `byAPIEnv`, `byToolNameEnv`), granular `dataSeq` invalidation, and pre-parsed CIDR consumer cache.
  - `ResponseCache`: 16-shard LRU+TTL cache with sharded `DoContext` singleflight deduplication and deterministic `ETag` (`304 Not Modified`).
  - `guardrails`: Zero-map-fast-path field masking (`Allowed`/`Masked`/`Denied`), byte-budgeted JSON encoding, HMAC-signed keyset cursors, OBO row-scope injection, OIDC JWKS verifier, and circuit breaker with lock-free closed fast-path.
  - `ratelimit`: 32-shard in-memory fixed-window counter + PostgreSQL shared counter mode.
- **`internal/store/`**: Unified SQL repository layer (`internal/store/sqlstore/`) shared by SQLite (dedicated read-only pool `roDB` + WAL write pool) and PostgreSQL 16 (`pgxpool` + `LISTEN/NOTIFY`).
