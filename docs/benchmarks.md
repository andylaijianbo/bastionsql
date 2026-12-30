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
