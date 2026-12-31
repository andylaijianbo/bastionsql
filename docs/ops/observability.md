# Observability: spans and datasource metrics

This page covers the trace spans BastionSQL exports and the per-datasource
circuit-breaker and rate-limit metrics on `/metrics`. Environment variables are
listed in [deployment.md](deployment.md).

## Trace spans

Spans are exported as OTLP/HTTP JSON to `BASTION_OTLP_ENDPOINT`. When it is
unset no spans are recorded or exported. The incoming W3C `traceparent`
header is honoured, and the response carries the server span's `traceparent`.

### Span tree

Every HTTP request produces one server span. Work inside it produces internal
child spans that share its trace ID:

```text
POST /mcp                          server    (HTTP request)
└── mcp.tool bastion_invoke_api    internal  (one tools/call)
    ├── sql.analyze                internal  (AST firewall: parse, validate, rewrite)
    └── datasource.call            internal  (query against the datasource)
```

An HTTP invoke such as `GET /svc/v1/orders` has the same shape without the
`mcp.tool` level: `sql.analyze` and `datasource.call` are direct children of
the server span. Direct-mode MCP tools (`/mcp?mode=direct`) produce
`mcp.tool <tool name>` spans with the same children. Authoring MCP tools on
`/mcp-author` produce `mcp.tool` spans with `mcp.surface = author`.

A request served over the stdio MCP bridge has no HTTP server span and exports
no child spans.

### Span reference

| Span name | Kind | Emitted by | Attributes |
|---|---|---|---|
| `<METHOD> <route pattern>` | server (2) | every HTTP request | `http.response.status_code` |
| `mcp.tool <tool name>` | internal (1) | each MCP `tools/call` on `/mcp` and `/mcp-author` | `mcp.tool.name`, `mcp.surface` (`consumer` or `author`) |
| `sql.analyze` | internal (1) | `sql-read`, `python-transform`, `starlark-transform` and `sql-write` executors | `bastion.datasource.id`, `db.system` (dialect), `bastion.sql.kind` (`read` or `write`) |
| `datasource.call` | internal (1) | each SQL read or write sent to a datasource | `bastion.datasource.id`, `bastion.db.operation` (`read` or `write`), `db.system` (once the datasource is resolved), `db.row_count` (on success) |

Status: a server span is an error when the response status is 5xx. An internal
span is an error when its operation failed, including client errors such as a
rejected SQL statement or a missing parameter. A failed internal span carries
`bastion.error.code` with the BastionError code (for example
`BASTION_TIMEOUT`), or `ERROR` when the failure is unclassified.

Spans never carry SQL text, bound parameter values, rows, error messages or
credentials. Only identifiers, dialects, statement classes, row counts and
error codes are recorded.

## Datasource metrics

`/metrics` reports one series per datasource for each family below, labelled
`datasource="<datasource ID>"` and sorted by ID.

| Metric | Type | Meaning |
|---|---|---|
| `bastionsql_datasource_circuit_state` | gauge | Circuit breaker state: `0` = closed, `1` = half-open, `2` = open |
| `bastionsql_datasource_circuit_rejections_total` | counter | Calls refused without reaching the datasource because the circuit was open or a half-open probe was already in flight |
| `bastionsql_datasource_circuit_trips_total` | counter | Times the circuit opened, counting a failed half-open probe as a new trip |
| `bastionsql_datasource_rate_limit_rejections_total` | counter | API calls on this datasource refused by a binding's request rate, request quota or row/byte budget |

A datasource appears once it has had a datasource failure (timeout or
unavailable), a circuit rejection or a rate-limit rejection since the process
started. A datasource with none of these has no series; treat a missing series
as closed with zero counts. Counters reset when the process restarts and are
per instance, so aggregate with `sum by (datasource)` across replicas.

The circuit breaker opens after 5 consecutive timeout or unavailable errors on
a datasource and stays open for 15 seconds before allowing one probe. A call
the client canceled is not a datasource error: it neither counts toward
opening the circuit nor ends a half-open probe with a verdict. Only SQL
datasource calls are covered. HTTP-upstream APIs have their own breaker keyed
by upstream host, which these metrics do not report.

A rate-limit rejection is counted against the datasource of the API being
invoked, so many consumers hitting their own limits on one API all add to the
same datasource series.

### Example queries

```promql
# Datasources whose circuit is not closed
max by (datasource) (bastionsql_datasource_circuit_state) > 0

# Circuit trips in the last 15 minutes
increase(bastionsql_datasource_circuit_trips_total[15m]) > 0

# Calls refused by an open circuit, per second
sum by (datasource) (rate(bastionsql_datasource_circuit_rejections_total[5m]))

# Rate-limit rejections per second, per datasource
sum by (datasource) (rate(bastionsql_datasource_rate_limit_rejections_total[5m]))
```
