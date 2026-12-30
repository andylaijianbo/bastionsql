# BastionSQL Performance & Scalability Benchmarks

All benchmarks below are reproducible from source using the Go toolchain on zero-CGO builds (`CGO_ENABLED=0`) without mocks on the data plane SQL execution path (in-process HTTP/MCP routers backed by SQLite WAL metadata + SQLite business datasource).

**Hardware & Runtime Environment**:
- CPU: Intel(R) Core(TM) i5-6300HQ CPU @ 2.30GHz (4 cores, `GOMAXPROCS=4`)
- OS / Arch: `windows/amd64`, `CGO_ENABLED=0`
- Command:
  ```bash
  go test -run '^$' -bench . -benchmem -benchtime=500ms ./internal/app ./internal/engine/guardrails ./internal/kernel/... ./internal/store/crypto
  ```

---

## Measured Baseline vs. Wave 2 Engine Optimization Results

| Benchmark | Baseline (`ns/op` / allocs) | Optimized (`ns/op` / allocs) | Improvement / Notes |
|---|---|---|---|
| `BenchmarkDataPlaneHTTPInvoke` | `194,889 ns/op` (`311 allocs`) | — *(see parallel below)* | End-to-end `/svc/*` invoke with auth, CIDR, rate limit, AST cache, SQLite query, masking, JSON encode, ETag, async invocation batch |
| `BenchmarkDataPlaneHTTPInvokeParallel/CacheMiss` | — | `205,029 ns/op` (`292 allocs`) | Parallel `GOMAXPROCS=4` cold/uncached execution path |
| `BenchmarkDataPlaneHTTPInvokeParallel/CacheHit` | — | `80,312 ns/op` (`284 allocs`) | **2.55x faster** under parallel load via 16-shard LRU+TTL `ResponseCache` + zero-clone immutable `RawData` |
| `BenchmarkDataPlaneHTTPInvokeParallel/ETag304` | — | `79,961 ns/op` (`277 allocs`) | Precomputed streaming ETag allows early `304 Not Modified` without body transmission |
| `BenchmarkMCPConsumerToolCall` | `193,842 ns/op` (`339 allocs`) | `164,187 ns/op` (`317 allocs`) | **15.3% faster**, single `json.Marshal` in `mcptransport.ToolOK`, O(1) `GetByToolNameEnv` lookup |
| `BenchmarkMCPConsumerDirectModeParallel` | — | `76,791 ns/op` (`312 allocs`) | **13,000+ ops/s** on direct MCP tool dispatch |
| `BenchmarkCircuitBreakerAndRateLimiterContention` | — | `105.5 ns/op` (`0 B/op`, `0 allocs`) | Lock-free `nonClosed` atomic fast-path + 32-shard `WindowCounter` under 4-core contention |
| `BenchmarkSQLASTAnalyzeCacheHitPG` | `422.4 ns/op` (`0 allocs`) | `286.1 ns/op` (`0 B/op`, `0 allocs`) | **32.3% faster** via 16-shard lock-free-read Clock cache (`sync/atomic` ref bit) |
| `BenchmarkSQLASTAnalyzeCacheHitMySQL` | `451.9 ns/op` (`0 allocs`) | `244.2 ns/op` (`0 B/op`, `0 allocs`) | **46.0% faster** (`> 4M ops/sec` on 4 cores) |
| `BenchmarkKeysetCursorSignVerify` | `17,411 ns/op` (`32 allocs`) | `12,730 ns/op` (`32 allocs`) | **26.9% faster** HMAC cursor encode + verify |
| `BenchmarkApplyFieldGuardrails50Rows` | `50,146 ns/op` (`304 allocs`) | `59,040 ns/op` (`304 allocs`) | 50-row projection + PII masking; `ValidateRequestedFields` zero-map fast path for `<= 16` fields |
| `BenchmarkDataPlaneOpenAPI` | `12,883 ns/op` (`43 allocs`) | `15,604 ns/op` (`43 allocs`) | Cached consumer OpenAPI 3.1 bundle (`~64k req/s`) |
| `BenchmarkSQLASTRewritePlaceholders` | `1,364 ns/op` (`3 allocs`) | `1,355 ns/op` (`3 allocs`) | Zero-regex single-pass SQL placeholder scanner |
| `BenchmarkCanonicalJSON` | `7,046 ns/op` (`23 allocs`) | `6,856 ns/op` (`23 allocs`) | Deterministic definition hashing |
| `BenchmarkCoerceAndValidateRegex` | `1,542 ns/op` (`4 allocs`) | `1,618 ns/op` (`4 allocs`) | Bounded `RWMutex` RE2 cache |
| `BenchmarkKeyRingEncryptDecrypt` | `10,195 ns/op` (`7 allocs`) | `8,894 ns/op` (`7 allocs`) | Versioned AES-256-GCM envelope crypto |

---

## Key Architecture Drivers

1. **Dedicated SQLite Read Pool (`roDB`) & Batched WAL Writes**: Metadata reads route to an isolated `?mode=ro` connection pool while `ExecutionService` batches async invocation records up to `128` rows (or `15 ms` linger) into multi-row SQLite `INSERT`s.
2. **Pre-Compiled Routing & Pre-Parsed CIDRs**: `CompiledCatalog` indexes exact paths, parametric segments, and `byToolNameEnv` atomically while `AuthenticateConsumerDetailCached` caches parsed `netip.Prefix` slices per credential.
3. **Cache-Line Padded Prometheus Counters & Non-STW Heap Metrics**: `ops.Metrics` pads hot `atomic.Uint64` counters to 64 bytes and reads Go `runtime/metrics` instead of calling stop-the-world `runtime.ReadMemStats`.

---

## Hot-Path Optimization Round (2026-12-30)

Hardware & runtime:
- CPU: AMD Ryzen 7 8840U (16 logical CPUs), OS/Arch: `windows/amd64`, `CGO_ENABLED=0`, `-benchtime=1s`.
- Pre-change numbers measured on this machine at commit `b3beb49` (before PR #33); current numbers at `main` after PRs #33/#34/#35.

| Benchmark | Pre-change | Optimized | Speedup / Change |
|---|---|---|---|
| `BenchmarkMCPConsumerToolCall` | `628,213 ns/op` | `215,187 ns/op`, `46,171 B/op`, `457 allocs/op` | **2.92x faster** (ns/op -65.8%); shared MCP server, per-caller visibility middleware |
| `BenchmarkMCPConsumerDirectModeParallel` | `190,303 ns/op` | `68,504 ns/op`, `46,377 B/op`, `449 allocs/op` | **2.78x faster** (ns/op -64.0%) |
| `BenchmarkVisibleContracts10kRoutes5Bindings` | `1,021,324 ns/op` | `1,188 ns/op`, `1,624 B/op`, `7 allocs/op` | **~860x faster** via binding-driven lookup instead of full-catalog scan |
| `BenchmarkApplyFieldGuardrails50RowsUnmasked` | `15,866 ns/op` | `1,109 ns/op`, `48 B/op`, `1 alloc/op` | **14.3x faster** (identity fast-path skips per-row map copies) |
| `BenchmarkDataPlaneHTTPInvoke` | — | `90,663 ns/op`, `28,106 B/op`, `309 allocs/op` | End-to-end `/svc/*` path (includes SQLite query and in-process HTTP) |

Note: pre-change rows list `ns/op` only where back-to-back pre/post runs recorded latency reliably; the pre-change MCP server built and schema-validated every tool on each request, which is why `ns/op` dropped 2.8-2.9x. End-to-end `/svc/*` SQL invocation is bound by datasource and SQLite I/O, not gateway CPU — gateway-side gains on SQL execution itself come from response caching (`CacheHit` path above), not from faster SQL execution.

Command used for the table above:
```bash
CGO_ENABLED=0 go test -run '^$' -bench 'BenchmarkMCPConsumerToolCall$|BenchmarkMCPConsumerDirectModeParallel$|BenchmarkDataPlaneHTTPInvoke$|BenchmarkVisibleContracts10kRoutes5Bindings|BenchmarkApplyFieldGuardrails50RowsUnmasked' -benchmem -benchtime=1s ./internal/app/ ./internal/engine/ ./internal/engine/guardrails/
```

---

## Linux, PostgreSQL 16 and Multi-Replica Data Plane (GitHub Actions)

The sections above run in-process on SQLite. This section runs real `bastionsql server` processes on Linux, with PostgreSQL 16 as both the metadata store and the business datasource, and compares one replica with three replicas that share the same metadata schema. The harness is `tests/load/bench` and runs as the `benchmarks-linux-pg16` job of `.github/workflows/integration-nightly.yml` (see [tests/load/README.md](../tests/load/README.md)).

**Environment** (GitHub-hosted `ubuntu-latest`, run [52779532186](https://github.com/andylaijianbo/bastionsql/actions/runs/52779532186), commit `9088bcd`):

| Item | Value |
|---|---|
| OS / kernel | Ubuntu 26.04.1 LTS (amd64), Linux 7.0.0-1024-azure |
| CPU / memory | AMD EPYC 9V74 80-Core Processor, 4 logical CPUs, 15,983 MB |
| Go | go1.27.5, `CGO_ENABLED=0` |
| PostgreSQL | 16.16 (`postgres:16-alpine` service container, `max_connections=100`, `shared_buffers=128MB`) |
| Build | `go build ./cmd/bastionsql` with no version flags (reports `dev`) |

**Topology and workload**

- Metadata store: PostgreSQL 16, one schema per topology (`bench_r1`, `bench_r3`), reset before each topology. Business datasource: the same PostgreSQL 16 server, table `bench_orders` (2,000 seeded rows, index on `(status, id)`), registered as a `postgresql` datasource.
- Replica 1 runs `role=all` and provisions through the Control Plane HTTP API (datasource, API, candidate, acceptance, approval, activation, consumer, credential, binding). Replicas 2 and 3 run `role=data` and start after activation. The harness calls every replica directly before measuring to confirm each serves both channels.
- API: `GET /bench/orders`, SQL `SELECT id, order_no, status, region, amount_cents FROM bench_orders WHERE status = :status AND id > :afterId ORDER BY id LIMIT 50`, `maxRows` 50, no response cache, so every request runs its SQL on PostgreSQL. Each request sets `status=paid` and a different `afterId` (a request counter modulo 1,800, so values repeat after 1,800 requests). With the seeded data, every `afterId` in that range has at least 50 matching `paid` rows, so each call fills the 50-row page.
- Binding rate limit: 100,000,000 requests per minute, so no case is rate limited.
- Channels: HTTP `GET /svc/bench/orders?env=prod&status=paid&afterId=N` and MCP `POST /mcp?env=prod` with `tools/call` `bastion_invoke_api`. Both use a static consumer credential (`bsql_c_*`). MCP is stateless, so requests need no session affinity.
- Load: 16 concurrent keep-alive workers, 3 s unmeasured warm-up, then a 12 s measured window per case. Client requests go through a round-robin reverse proxy inside the harness, in front of all topologies (also with one replica), so the proxy cost is the same everywhere. Latencies are client-side, per request, from the proxy listener.
- A request counts as an error on a transport failure, a non-2xx status, an empty result, or an MCP `isError` result.

**Results** (run 52779532186)

| Replicas | Channel | Requests | Errors | Throughput (req/s) | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Requests per replica |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | HTTP `/svc` invoke | 14,989 | 0 | 1,247.6 | 12.81 | 7.60 | 25.74 | 84.97 | 1,053.89 | 14,989 |
| 1 | MCP `/mcp` `tools/call` | 19,027 | 0 | 1,585.0 | 10.06 | 8.36 | 21.51 | 34.42 | 205.46 | 19,027 |
| 3 | HTTP `/svc` invoke | 21,286 | 0 | 1,772.8 | 9.02 | 7.63 | 16.17 | 28.19 | 339.23 | 7,096 / 7,095 / 7,095 |
| 3 | MCP `/mcp` `tools/call` | 16,153 | 0 | 1,345.1 | 11.85 | 8.98 | 22.92 | 66.50 | 237.40 | 5,384 / 5,385 / 5,384 |

**How to read these numbers**

- The client, the load balancer, three `bastionsql` processes and PostgreSQL share one 4-vCPU runner. The three-replica rows therefore show that replicas serve the same published catalog from the shared PostgreSQL store, accept the same credential, and behave correctly without session stickiness (0 errors, even request split). They do not show scale-out speedup, because the replicas compete for the same CPUs.
- Results move between runs on shared runners. An earlier run of the same harness at commit `da8ea0f` (run [52778823082](https://github.com/andylaijianbo/bastionsql/actions/runs/52778823082)) measured 1 replica at 909.8 req/s (HTTP) and 1,350.5 req/s (MCP), and 3 replicas at 1,101.5 req/s (HTTP) and 1,311.4 req/s (MCP). That run also recorded one transport error among 15,747 requests in the three-replica MCP case; the harness did not keep the error text, so the cause is unknown (it did not recur in run 52779532186, which has 0 errors across 71,455 requests). Treat differences of 20-40% between cases as noise, and compare replica counts only through repeated runs.
- The tail latencies (p99 and max) include warm connection-pool growth and neighbor noise on the shared runner.

**Reproduce**

```bash
CGO_ENABLED=0 go build -o bench-bin/bastionsql ./cmd/bastionsql
CGO_ENABLED=0 go run ./tests/load/bench \
  --bin ./bench-bin/bastionsql \
  --pg-dsn "postgres://bench:bench@127.0.0.1:5432/bench?sslmode=disable" \
  --out-dir bench-results --replicas 1,3 --concurrency 16 --warmup 3s --duration 12s
```

To run it on GitHub, dispatch `integration-nightly.yml` on the branch to test and open the `benchmarks-linux-pg16` job summary or its `bench-results` artifact (`results.json`, `benchmarks.md`).
