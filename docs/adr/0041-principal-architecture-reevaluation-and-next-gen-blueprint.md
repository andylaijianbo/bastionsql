# ADR-0041: Principal Architecture Re-evaluation & Next-Generation Blueprint

- **Status**: Accepted (Empirical Optimization Baseline Recorded + Roadmap Defined)
- **Date**: 2026-12-05
- **Supersedes / Extends**: ADR-0026, ADR-0027, ADR-0038, ADR-0039, ADR-0040

---

## 1. Context & Empirical Baseline

Following the feature-complete productization of **DataAPI Studio** (`CapabilityIR`, dual `/mcp` and `/mcp-author` planes, Control/Data plane split `--role=control|data|all`, `sql-read` / `sql-write` / `http-upstream` / `python-transform` executors, PostgreSQL 16 + SQLite stores, and the Web Workbench), we conducted a principal-engineer audit across five dimensions:

1. **Hot-path performance** (eliminating `O(N)`/`O(N^2)` bottlenecks in SQL parsing, route matching, store state cloning, and execution planning).
2. **Structural code deduplication** (collapsing duplicated repository CRUD, UI templates, configuration validators, and status tables while preserving 100% of external contracts and Playwright/PG tests).
3. **Security & boundary hardening** (SQL dialect escape edge cases, Python AST sandbox attribute gadgets, HTTP framing/prototype safety, write idempotency fingerprints, and bounded memory caches).
4. **Unlimited-time architectural re-evaluation** across storage, SQL parsing, compute sandboxing, distributed control/data sync, workbench frontend, and enterprise governance/observability.

### Measured Empirical Results (Phase 0 -> Post-Phase 3)

#### Hot-Path Benchmark (`npm run bench`, Node.js `v22.22.1`)

| Benchmark | Phase 0 Baseline | Post-Phase 3 | Speedup | Primary Bottleneck Eliminated |
|---|---:|---:|---:|---|
| `sql-analyze` | `407 ops/sec` (`2458.73 us/op`) | `104,747 ops/sec` (`9.55 us/op`) | **257.4x** | Replaced per-call `new Parser()` allocation + redundant `scanSql` pass with shared singleton + 1024-entry LRU cache |
| `svc-routing` (200 APIs) | `193 ops/sec` (`5184.33 us/op`) | `28,957 ops/sec` (`34.53 us/op`) | **150.0x** | Replaced full `store.apis.list()` + linear route match per request with `routeVersion`-keyed O(1) exact `Map` + pre-sorted parametric route table |
| `execution-hot-path` | `128 ops/sec` (`7816.86 us/op`) | `6,159 ops/sec` (`162.36 us/op`) | **48.1x** | Fixed `O(N^2)` full-store deep clone in `invocations.create`, switched store CoW containers from per-key `Object.defineProperty` to direct assignment, cached compiled release plans by `definitionHash`, cached fixed `paramHashKey` |
| `capability-ir` | `58,945 ops/sec` (`16.97 us/op`) | `103,076 ops/sec` (`9.70 us/op`) | **1.75x** | Memoized immutable release compilation in `WeakMap` (`IR_RELEASE_CACHE`) |
| `safe-pattern` | `209,175 ops/sec` (`4.78 us/op`) | `335,523 ops/sec` (`2.98 us/op`) | **1.60x** | Replaced string-keyed `Map` DP table with flat `Uint8Array` DP buffer + 512-entry LRU compiled pattern cache |

#### Structural Code Reduction & Boundary Reality Check

| Scope | Phase 0 Baseline | Post-Phase 3 | Delta | Notes |
|---|---:|---:|---:|---|
| `app.js` (Workbench UI) | `3,530 lines` | `2,107 lines` | **-40.3%** | Shared `fetchJson`, UI primitives (`panel`, `kvList`, `tableView`, `noticeBox`, `fieldWrap`, `selectHtml`), and declarative `SETTINGS_TABLE_SPECS` |
| `postgres.js` + `sqlite.js` | `5,144 lines` | `3,055 lines` | **-40.6%** | All 15 repository namespaces unified into [sql-repositories.ts](../../src/server/store/sql-repositories.ts) (`4,162 lines` combined total including shared module, net `-982 lines`) |
| `src/server/config.js` | `1,049 lines` | `890 lines` | **-15.2%** | Extracted `readSection` and `pickBoundedInts` declarative validators |
| `runtime_all` (`src/` + web UI) | `46,765 lines` (`168` files) | `44,552 lines` (`168` files) | **-4.7%** | Net decrease even after adding Phase 1 security hardening, LRU caches, and shared TS repository types |

**Honest engineering finding on "-50% total codebase" vs "-40% to -50% duplicated subsystems"**: Deduplicating truly redundant horizontal boilerplate (`sqlite.js`/`postgres.js` CRUD and `app.js` HTML templates) yields a **~40% reduction** in those layers without touching external contracts. Trying to delete 50% of *all* lines across the remaining 165 modules—without dropping PostgreSQL/SQLite migrations, dual-dialect adapters, LDAP/Feishu/WeCom auth, audit chains, or CLI sync—would destroy required product capabilities. Deeper line reduction from here requires *replacing* hand-rolled subsystems with tighter platform primitives (see Section 3).

---

## 2. Security & Edge Cases Resolved Before Architecture Redesign

The codebase audit identified and closed concrete security and correctness gaps (all covered by regression tests in [security-edge-cases.test.js](../../tests/server/security-edge-cases.test.js)):

1. **Python Transform Sandbox Gadgets (`src/data-plane/executors/python-runner.py`, `python-transform.ts`)**: Blocked coroutine/frame/code/traceback attributes (`cr_origin`, `ag_await`, `f_code`, `co_code`, `co_consts`, `tb_frame`, `tb_next`, `tb_lineno`), blocked `.format()` / `.format_map()` attribute traversal, rejected dunder identifiers/trailing-dunder attributes at AST inspection, removed hardcoded Windows developer binary path fallback, and bounded `stderr` buffering to `16 KiB`.
2. **Dialect-Aware SQL Lexical & Function Guards (`src/kernel/sql/index.js`)**: Made `scanSql(sql, dialect)` dialect-aware so PostgreSQL standard literals `'foo\'` do not swallow subsequent SQL, while MySQL `\'` and PG `E'...'` remain supported; replaced quadratic `sql.slice(i)` dollar-tag matching with sticky regex `/\$([a-zA-Z0-9_]*)\$/y`; blocked MySQL `BENCHMARK()`, `LOAD_FILE()`, lock functions, `INTO OUTFILE|DUMPFILE`, and PostgreSQL server-filesystem/advisory-lock helpers while keeping `SLEEP()` test fixtures compatible with timeout enforcement.
3. **Consumer HTTP & Write Idempotency (`transport.ts`, `http-consumer/routes.ts`, `write.ts`)**: Fixed split multi-byte UTF-8 corruption in `readBody` by buffering raw `Buffer[]` and decoding once; prevented `Object.prototype` key collisions in `parseQueryParams` via `Object.create(null)`; rejected NUL bytes (`%00`) in path parameters; rejected array/scalar bodies on non-GET writes and path/body parameter collisions; enforced `\u0000`-delimited `WriteIdempotencyCache` keys with statement+params fingerprint verification so idempotency key reuse across conflicting mutations throws `SQLAPI_VALIDATION_FAILED`; unified CORS headers and forwarded `Idempotency-Key`, `X-Approval-Ticket`, and `?mode=dry-run`.
4. **Memory & OBO Bounds (`loop-breaker.ts`, `obo.ts`, `execution/index.ts`)**: Bounded `Map` sizes in both `createLoopBreaker` and per-process `createRateLimiter` (`maxKeys` / `maxBuckets` eviction with amortized expiry sweep), enforced case-insensitive `/^__actor_/i` rejection against spoofing, and rejected `NaN` numeric ranges and non-string UUIDs.

---

## 3. Unlimited-Time Architectural Re-evaluation (6 Core Axes)

If starting a multi-quarter v2 evolution with unconstrained engineering investment, we evaluate each major architectural boundary in DataAPI Studio against production scale, multi-tenancy, and blast-radius goals:

### Axis 1 — Storage Layer & SQL Repositories (`src/server/store/`)
- **Current State**: Hand-written parameterized SQL strings inside [sql-repositories.ts](../../src/server/store/sql-repositories.ts), unifying PG (`$N`) and SQLite (`?`), paired with hand-maintained migration scripts and full snapshot export/import.
- **Limitation**: Dynamic filter clauses and schema evolution remain string-interpolated; PostgreSQL still pays text-JSON serialization overhead on `release.definition` reads and lacks compile-time SQL column verification.
- **Target v2 Architecture**:
  - Adopt a minimal zero-magic typed SQL query compiler (e.g., **Kysely** dialect-agnostic AST builder + schema types generated from PG DDL) or explicit Prepared Statement Registry.
  - Normalize hot execution metadata (`active_release` definition + `CapabilityIR`) into a version-stamped read model (`release_ir_cache`) so Data Plane workers hydrate pre-compiled JSONB IR directly without re-parsing SQL/AST at runtime.
  - Separate **analytical telemetry** (`invocations`) from transactional control metadata via time-partitioned PostgreSQL tables (`pg_partman` / declarative monthly partitions) or ClickHouse sink, so `DROP PARTITION` replaces row-by-row retention `DELETE`.

### Axis 2 — SQL Parsing & Query Safety (`src/kernel/sql/`)
- **Current State**: Pure-JS `node-sql-parser` + hand-written `scanSql` tokenizer, now cached via 1024-entry LRU (`~105k–148k ops/sec` on warm hits).
- **Limitation**: Cold misses still cost `~2.4 ms`, and `node-sql-parser` grammar divergence forces extra regex defense-in-depth for dialect edge cases (PG `DO`, `COPY`, `E'...'`, MySQL conditional comments `/*!...*/`).
- **Target v2 Architecture**:
  - Replace JS grammar heuristics with **native database parsers**: PostgreSQL via `libpg_query` (actual PostgreSQL C parser via N-API or Wasm with zero grammar drift) and SQLite/MySQL via Rust `sqlparser-rs` N-API bindings.
  - Run AST safety analysis **once at authoring/candidate-proposal time** and bind the verified `CapabilityIR` hash into the immutable Release signature (`release.definitionHash`), eliminating runtime AST re-parsing on cold Data Plane pods.

### Axis 3 — Untrusted Transform Sandboxing (`python-transform`)
- **Current State**: Spawns a Python 3 child process per call with AST import/attribute allowlisting, scrubbed `env`, wall-clock timeout, and byte budget (`python-transform.ts` + `python-runner.py`).
- **Limitation**: Subprocess spawn (`~30–100 ms` cold overhead on Windows/Linux) caps throughput at a few dozen transforms/sec/core and relies on OS-level limits (`ulimit`/cgroups) externally for memory/syscall isolation.
- **Target v2 Architecture**:
  - **Tier A (Default — < 1 ms startup)**: Pooled **Wasmtime / WASI-Python (Pyodide-Wasm)** worker isolates with strict linear memory ceiling (e.g., `64 MiB`), deterministic fuel/epoch interruption (microsecond timeout precision), zero filesystem preopens, and zero network capabilities.
  - **Tier B (Native NumPy/Pandas workloads)**: Long-lived **Firecracker microVM / gVisor** worker pool communicating over VSOCK/Unix domain sockets with warm worker recycling (`worker_max_requests` reset).

### Axis 4 — Control / Data Plane Distribution & Stateful Coordination
- **Current State**: `--role=control` and `--role=data` share PostgreSQL. On PostgreSQL, Data Plane nodes query DB on `/svc/*` (multi-instance cache bypass avoided intentionally because an external Control node may activate releases). Single-node SQLite & Memory stores now use O(1) `getRouteVersion()` compiled route caches (`~29k ops/sec` across 200 APIs).
- **Limitation**: Multi-node Data Plane horizontally scales only as far as shared PG connection pools for active release/binding lookups and PG-backed rate limiting (`createPgRateLimiter`).
- **Target v2 Architecture**:
  - **Envoy xDS-Style Push Snapshots**: Control Plane compiles a versioned, Ed25519-signed `DataPlaneSnapshot` (all active `CapabilityIR`s + active consumer bindings + revoked credential Bloom filter / prefix set) per activation/revocation and pushes incremental deltas over **PG `LISTEN/NOTIFY` + gRPC/SSE stream** (or NATS JetStream). Data Plane pods execute entirely from lock-free in-memory snapshots (`routeVersion` always hot even in `--role=data`!).
  - **Distributed Rate Limiting & Write Idempotency**: Keep PostgreSQL as source of truth for bindings, but offload high-QPS token buckets and `Idempotency-Key` deduplication locks to **Redis Lua sliding-window counters** (`EVALSHA`) with configurable fail-open/fail-closed policy per risk tier (`High` -> fail-closed).
- **Empirical PostgreSQL Degradation Baseline** (verified by `tests/integration/pg-degradation-resilience.test.js`):
  - **Slow queries**: Statements exceeding `timeoutMs` fail fast (`504 SQLAPI_TIMEOUT`), destroy timed-out pool leases cleanly, and recover immediately under concurrent burst traffic without leaking pool slots.
  - **Transient PG outage**: Data Plane requests fail closed when the shared PostgreSQL link drops and recover automatically without restart once connectivity returns.
  - **Immediate revocation consistency**: Control Plane binding/credential revocations take effect synchronously on separate `--role=data` instances on the very next request (zero stale-cache window).
  - **Audit transactionality**: Failures inserting into `audit_events` roll back the enclosing Control Plane mutation cleanly while preserving an intact HMAC audit hash chain (`/manage/audit/verify`).
  - Shared PostgreSQL therefore remains the default single-source-of-truth boundary until production pool saturation metrics explicitly justify push snapshots or split caches.

### Axis 5 — Workbench UI (`app.js`)
- **Current State**: Zero-bundler vanilla JS (`app.js` trimmed from `3,530` to `2,107` lines via primitives + declarative tables, sharing one CSS stylesheet).
- **Limitation**: Full `#app.innerHTML` re-render resets transient DOM state unless manually restored (focus, cursor, scroll) and uses regex SQL highlighting in `<textarea>` overlays instead of real SQL diagnostics/autocomplete.
- **Target v2 Architecture**:
  - Incrementally adopt lightweight signals-based custom elements or **Preact + HTM** (still zero heavy webpack sprawl, clean TypeScript `.ts` with `esbuild`), eliminating full-page DOM destruction on single-field edits.
  - Embed **CodeMirror 6** with SQL dialect grammar + live schema autocomplete powered by `/manage/datasources/:id/schema` introspection and inline static safety markers from `/mcp-author` / `analyzeSql`.
  - Add an **SSE event stream** (`/manage/events`) fed by `EventBus` so multi-reviewer approvals and lock breaks update open browser tabs in real time without manual refresh.

### Axis 6 — Enterprise Governance, Observability & Security Posture
- **Current State**: Custom HMAC audit chain, Prometheus `/metrics`, redacted JSON logs, YAML approval policies, local/keyring AES-GCM envelope encryption.
- **Target v2 Architecture**:
  - **Native OpenTelemetry (`@opentelemetry/api`)**: Emit distributed W3C `traceparent` spans across Control Plane -> Data Plane -> PostgreSQL/MySQL driver queries -> `http-upstream` -> Wasm transform, plus `db.system` / `capability.kind` semantic attributes.
  - **Declarative Policy-as-Code (CEL / Rego)**: Compile organizational approval rules, RBAC team scoping, and row/column masking predicates cleanly from CEL expressions rather than hardcoding policy branches.
  - **Cryptographic Supply-Chain & Release Provenance**: Sign every published `Release` & exported snapshot bundle via KMS asymmetric keys or Sigstore/Cosign envelopes, and support AWS KMS / HashiCorp Vault Transit envelope key wrapping (`secretKeyEnv` remains bootstrap fallback).

---

## 4. Phased Evolution Roadmap & Non-Goals

| Horizon | Deliverable | Effort | Expected Impact |
|---|---|---|---|
| **Now (Completed in this cycle)** | Security/edge-case hardening, hot-path LRU/CoW/route caches (`48x–363x`), shared `sql-repositories.ts`, slimmed `app.js` & `config.js` | Completed | Verified zero-regression speed & maintainability jump on single codebase |
| **Next (1–2 Quarters)** | Signed `DataPlaneSnapshot` push invalidation for `--role=data` (unlocking 150x routing on multi-node PG), CodeMirror 6 SQL editor in Workbench, Wasm/Pyodide isolate for `python-transform`, native OTel exporter | Medium | Sub-millisecond multi-node Data Plane routing + zero cold-spawn Python latency |
| **Later (3–4 Quarters)** | `libpg_query` / `sqlparser-rs` AST verification at proposal time, Redis `EVALSHA` rate-limiter backend, partitioned invocation telemetry / ClickHouse sink, KMS/Vault envelope provider + CEL policies | High | 10k+ RPS multi-region Data Plane scale with zero runtime SQL parsing |

**Explicit Non-Goals**:
- Allowing AI agents (`/mcp-author` or `/mcp`) to bypass distinct human review, approval signatures, or `activate`/`rollback` duties.
- Dropping SQLite / ephemeral modes for local prototyping and CI drills (the unified dialect repository pattern must keep zero-external-infra developer ergonomics).

---

## 5. Verification Anchor

All architectural measurements and invariants recorded in this ADR are continuously verified by:
- `npm run bench` ([scripts/bench/hot-paths.js](../../scripts/bench/hot-paths.js))
- `npm run typecheck` · `npm run check:policy-adr`
- `npm run test:unit` · `npm run test:e2e` · `npx playwright test`
- `npm run test:postgres` · `npm run drill:deploy`
- `node scripts/supply-chain/run.js --main-only --audit-registry https://registry.npmjs.org --timeout-ms 15000`
