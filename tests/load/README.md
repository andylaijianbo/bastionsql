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

For a soak, also point the instance at a real PostgreSQL store so
`bastionsql_pg_pool_wait_seconds` is meaningful.

## Quick load test

```bash
k6 run tests/load/k6-consume.js \
  -e BASE_URL=http://127.0.0.1:4174 \
  -e CONSUMER_TOKEN=bsql_c_demo_ai_assistant_01 \
  -e API_PATH=/svc/commerce/orders \
  -e DURATION=5m -e VUS=20
```

The script fails when `http_req_failed >= 1%`, HTTP p95 exceeds 800 ms, or MCP
errors exceed 1%. Results include a P95 trend for both channels and the
connection pool wait is visible in `bastionsql_pg_pool_wait_seconds` on the
server's `/metrics` endpoint.

## Soak (2 hours)

```bash
k6 run tests/load/k6-consume.js \
  -e BASE_URL=http://127.0.0.1:4174 \
  -e CONSUMER_TOKEN=bsql_c_demo_ai_assistant_01 \
  -e DURATION=2h -e VUS=10
```

Watch `bastionsql_pg_pool_wait_seconds`, `bastionsql_http_request_duration_seconds`
and process RSS during the run. A soak is successful when error rate stays
under 1% and latency does not drift upward over the last 30 minutes.

## Make targets

```bash
make load    # requires k6 and a running demo on :4174
```
