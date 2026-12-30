# Load and soak tests

These [k6](https://k6.io/) scripts exercise the data plane (`/svc/*`) and the
consumer MCP endpoint (`/mcp`). They are not part of CI because they need a
running server, a consumer token, and a sufficiently large host.

## Prerequisites

- `k6` 0.49+ on `PATH`
- A running `bastionsql demo` (or a real instance) reachable from the load
  generator
- A consumer token bound to the API under test

The stock demo binds each consumer to **120 requests/minute**, so a load run
quickly turns into `429`s and fails the `http_req_failed` threshold. Raise the
binding for the token under test before a run (admin token shown):

```bash
bastionsql --server http://127.0.0.1:4174 --token "$ADMIN_TOKEN" \
  consumer binding create --id bind_ai_commerce --consumer demo-ai-assistant \
  --api commerce-orders --env prod --rate 100000
```

Use PostgreSQL for metadata to measure connection pool contention. The server
exposes the number of successful acquisitions that waited for a connection in
`bastionsql_pg_pool_wait_count_total` and their cumulative wait time in
`bastionsql_pg_pool_wait_seconds_total` at `/metrics`.

## Quick load test

```bash
k6 run tests/load/k6-consume.js \
  -e BASE_URL=http://127.0.0.1:4174 \
  -e CONSUMER_TOKEN=bsql_c_demo_ai_assistant_01 \
  -e API_PATH=/svc/commerce/orders \
  -e DURATION=5m -e VUS=20
```

This profile runs an HTTP query and MCP `tools/list`. k6 checks the transport
error rate, response times and successful responses. HTTP ramps up for 30 s,
holds for `DURATION`, then ramps down for 15 s. MCP runs for `DURATION` with
one virtual user per four configured HTTP users, with a minimum of one.

## Compare HTTP and MCP queries

To measure actual MCP `tools/call` latency, supply a JSON array of read
operations. Each channel cycles through the same cases. For example, save
the following as `tests/load/workload.json` when using the demo orders API.

```json
[
  {
    "name": "paid-orders",
    "apiId": "commerce-orders",
    "httpPath": "/svc/commerce/orders?env=prod",
    "params": { "status": "paid" }
  }
]
```

```bash
k6 run tests/load/k6-consume.js \
  -e BASE_URL=http://127.0.0.1:4174 -e CONSUMER_TOKEN="$CONSUMER_TOKEN" \
  -e WORKLOAD_FILE=./workload.json -e MCP_PATH='/mcp?env=prod' \
  -e DURATION=30s -e VUS=8
```

`WORKLOAD_FILE` resolves relative to the k6 script. Set the environment in
each `httpPath` and in `MCP_PATH`. Add `expectedFields` to require at least one
row and check the exact field set of every row. For a cache-miss case, set
`uniqueParam` to a declared integer query parameter that accepts a different
value on each call. For a cache-hit case, warm the release with the same
consumer and parameters. A published workflow can be included by its own API
ID and path. Read the per-case P95 values from `http_consume_duration` and
`mcp_rpc_duration`, grouped by the `workload` tag.

## Linux PostgreSQL 16 multi-replica benchmark (CI)

`tests/load/bench` is a self-contained Go harness (no k6) that measures the data
plane on PostgreSQL 16 for the metadata store and the business datasource, with
one and with three `bastionsql` replicas sharing the same metadata schema. The
`benchmarks-linux-pg16` job in `.github/workflows/integration-nightly.yml` runs it
on `ubuntu-latest` with a `postgres:16-alpine` service, writes
`bench-results/results.json` and `bench-results/benchmarks.md`, appends the table
to the job summary and uploads `bench-results` as an artifact. Published numbers
are in [docs/benchmarks.md](../../docs/benchmarks.md).

For each topology the harness resets a metadata schema (`bench_r1`, `bench_r3`),
starts replica 1 (`role=all`), provisions a datasource, a read-only SQL API, a
consumer, a credential and a 100,000,000/min binding through the Control Plane
HTTP API, then starts the remaining replicas (`role=data`). It checks every
replica directly, then drives HTTP `GET /svc/bench/orders` and MCP `tools/call`
(`bastion_invoke_api`) through a round-robin reverse proxy built into the harness.
Each request varies `afterId`; the API has no response cache, so every request
runs its SQL on PostgreSQL. Any transport error, non-2xx status or empty result
fails the run. A slower three-replica result does not.

All processes share one runner, so the replica comparison shows shared-store
correctness and coordination overhead, not scale-out speedup.

Run it on GitHub (workflow dispatch runs the file on the chosen ref):

```bash
gh workflow run integration-nightly.yml --ref <branch>
```

Reproduce locally against any PostgreSQL 16 database (the harness creates
`bench_orders` in `public` and the `bench_r<N>` schemas):

```bash
CGO_ENABLED=0 go build -o bench-bin/bastionsql ./cmd/bastionsql
CGO_ENABLED=0 go run ./tests/load/bench \
  --bin ./bench-bin/bastionsql \
  --pg-dsn "postgres://bench:bench@127.0.0.1:5432/bench?sslmode=disable" \
  --out-dir bench-results --replicas 1,3 --concurrency 16 --warmup 3s --duration 12s
```

## Soak (2 hours)

```bash
k6 run tests/load/k6-consume.js \
  -e BASE_URL=http://127.0.0.1:4174 \
  -e CONSUMER_TOKEN=bsql_c_demo_ai_assistant_01 \
  -e DURATION=2h -e VUS=10
```

Watch the increase in `bastionsql_pg_pool_wait_seconds_total`, `bastionsql_http_request_duration_seconds`
and process RSS during the run. A soak is successful when error rate stays
under 1% and latency does not drift upward over the last 30 minutes.

## Make targets

```bash
make load    # requires k6 and a running demo on :4174
```
