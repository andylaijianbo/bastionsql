# Roadmap

This roadmap lists known gaps and planned work. It is a statement of direction, not a commitment to dates. Items move to [CHANGELOG.md](CHANGELOG.md) when they ship. Proposals and discussion go in GitHub issues.

## Next

**Security**
- Run SQL Server and Oracle reads in a read-only session or transaction where the driver allows it. Today these dialects, StarRocks/Doris and ClickHouse rely on the statement check and on a read-only datasource account (see [docs/ops/deployment.md](docs/ops/deployment.md#datasource-accounts)).
- Differential and fuzz testing of the SQL Server, Oracle and Trino analyzers against real engines. These dialects use a hand-written analyzer instead of a full parser.
- OAuth: refresh tokens, token revocation (RFC 7009), and a dedicated, rotatable signing key for access tokens instead of the parameter key.
- Require an RFC 8707 audience on OAuth tokens (opt-in setting first, default in 2.0 per the deprecation policy). Today data-plane verification calls `VerifyOAuthToken` (`expectedAud=""`) rather than `VerifyOAuthTokenForAudience`, so a token minted for the `/mcp` audience also authenticates to `/svc/*` and another environment's data plane. Wire the opt-in flag to `VerifyOAuthTokenForAudience` with a configured resource URL rather than deriving the expected audience from the request `Host` header.

**Agent experience**
- MCP prompts for common workflows (explore a catalog, draft an API from a table).
- Progress notifications and cancellation for long-running tool calls.

**API**
- A versioned Control Plane API (`/api/v2`) that makes route naming consistent and returns `201 Created` for creates. `/api/v1` stays available under the [deprecation policy](GOVERNANCE.md#deprecation-policy).
- Remove the deprecated `{"error": {...}}` envelope in 2.0.

**Runtime correctness and scale**
- Renew SQL-write idempotency leases while a write is still running and measure lease deadlines against the database server clock rather than the app host clock (clock skew between replicas can otherwise expire a live lease).
- Reject colliding MCP tool names at publish time: `foo-bar` and `foo_bar` both normalize to `foo_bar` today, so one API silently overwrites the other's `byToolNameEnv` entry and `tools/list` can list the same tool name twice.
- Enforce (or tie-break with a primary key) a unique order-by column for keyset pagination: `OrderBy` columns are not checked for uniqueness today, so rows sharing a sort key can be skipped or repeated across pages.
- Store `win_secs` or `expires_at` on `rate_limit_windows` and `loop_breaker_hits` rows and delete expired rows in the periodic prune job so those tables do not grow without bound on PostgreSQL.
- Run migrations, admin bootstrap and background maintenance workers only on control-plane replicas (`role=data` should not migrate the metadata schema on startup).
- Move MCP resource URIs to a URL-escaped form so `apiId` values containing `/`, `%`, `#` or `?` round-trip unambiguously (2.0, alongside the existing `bastionsql://` -> `bastion://` migration).

**Operations**
- Benchmarks on Linux with PostgreSQL 16 and several data-plane replicas, published next to the existing SQLite numbers in [docs/benchmarks.md](docs/benchmarks.md).
- Child spans for SQL analysis, datasource calls and MCP tool calls, and per-datasource circuit-breaker and rate-limit metrics.

## Later

- Additional authoring guardrails such as cost estimation before propose.
- Published SDK packages on npm and PyPI with automated releases.

## Recently shipped

See [CHANGELOG.md](CHANGELOG.md). Highlights of the current development cycle: official MCP Go SDK transport, the `bastionsql mcp-stdio` bridge, `/llms.txt`, RFC 9457 errors, Control Plane pagination, signed release provenance with multi-arch images, and the hardened Helm chart.
