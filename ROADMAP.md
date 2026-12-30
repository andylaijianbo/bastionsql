# Roadmap

This roadmap lists known gaps and planned work. It is a statement of direction, not a commitment to dates. Items move to [CHANGELOG.md](CHANGELOG.md) when they ship. Proposals and discussion go in GitHub issues.

## Next

**Security**
- Run SQL Server and Oracle reads in a read-only session or transaction where the driver allows it. Today these dialects, StarRocks/Doris and ClickHouse rely on the statement check and on a read-only datasource account (see [docs/ops/deployment.md](docs/ops/deployment.md#datasource-accounts)).
- Differential and fuzz testing of the SQL Server, Oracle and Trino analyzers against real engines. These dialects use a hand-written analyzer instead of a full parser.
- OAuth: refresh tokens, token revocation (RFC 7009), and a dedicated, rotatable signing key for access tokens instead of the parameter key.
- Bind OAuth data-plane audience to the specific surface origin (today a token for `<origin>/mcp` is also accepted at `<origin>` `/svc/*` on the same origin); require a dedicated access-token signing key and add refresh tokens.

**Agent experience**
- MCP prompts for common workflows (explore a catalog, draft an API from a table).
- Progress notifications and cancellation for long-running tool calls.

**API**
- A versioned Control Plane API (`/api/v2`) that makes route naming consistent and returns `201 Created` for creates. `/api/v1` stays available under the [deprecation policy](GOVERNANCE.md#deprecation-policy).

**Runtime correctness and scale**
- Renew SQL-write idempotency leases while a write is still running and measure lease deadlines against the database server clock rather than the app host clock (clock skew between replicas can otherwise expire a live lease).
- Enforce (or tie-break with a primary key) a unique order-by column for keyset pagination: `OrderBy` columns are not checked for uniqueness today, so rows sharing a sort key can be skipped or repeated across pages.

**Operations**
- Benchmarks on Linux with PostgreSQL 16 and several data-plane replicas, published next to the existing SQLite numbers in [docs/benchmarks.md](docs/benchmarks.md).
- Child spans for SQL analysis, datasource calls and MCP tool calls, and per-datasource circuit-breaker and rate-limit metrics.

## Later

- Additional authoring guardrails such as cost estimation before propose.
- Published SDK packages on npm and PyPI with automated releases.

## Recently shipped

See [CHANGELOG.md](CHANGELOG.md). Highlights of the current development cycle: official MCP Go SDK transport, the `bastionsql mcp-stdio` bridge, `/llms.txt`, RFC 9457 errors, Control Plane pagination, signed release provenance with multi-arch images, and the hardened Helm chart.
