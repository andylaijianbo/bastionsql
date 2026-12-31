# Migrating to BastionSQL 2.0

BastionSQL 2.0 is a breaking major release. This page lists every behavior change and the exact client change needed.

## 1. HTTP error format (RFC 9457 only)

HTTP error responses (`/svc/*`, `/api/v1/*`) no longer contain the `error` object envelope. Read `code` and `detail` at the top level of the `application/problem+json` body.

Before (1.x compatible):
```json
{ "code": "BASTION_FORBIDDEN", "detail": "...", "error": { "code": "BASTION_FORBIDDEN", "message": "..." } }
```
After (2.0):
```json
{ "type": "https://github.com/andylaijianbo/bastionsql/blob/main/docs/errors.md#bastion_forbidden", "title": "Forbidden", "status": 403, "code": "BASTION_FORBIDDEN", "detail": "...", "retryable": false }
```

Unchanged:
- OAuth endpoints (`/oauth/token`, `/oauth/authorize`) return RFC 6749 `{"error": "invalid_grant", "error_description": "..."}` (string `error`, per OAuth spec).
- MCP JSON-RPC protocol errors still use JSON-RPC `{"jsonrpc":"2.0","error":{...}}`, and failed MCP tool calls still put the structured error in `structuredContent.error`.

## 2. SDK changes

- **Python (`sdk/python`)**: `BastionError.remediation` is removed. Use `err.action`, `err.remediation_hint` and `err.retryable`. The `remediation` keyword argument on `BastionError(...)` is replaced by `action=` and `remediation_hint=`.
- **TypeScript (`sdk/typescript`)**: `BastionError.remediation` is removed. Use `err.action`, `err.remediationHint` and `err.retryable`. `BastionErrorPayload.message` is derived from the RFC 9457 `detail` field.

## 3. MCP resource URIs

- The legacy `bastionsql://contracts/{env}/{apiId}` scheme is removed. Use `bastion://contracts/{env}/{apiId}`.
- `apiId` in resource URIs is URL path-escaped (e.g. `foo/bar` -> `foo%2Fbar`). Always read URIs from `resources/list` or encode `apiId` with `encodeURIComponent` / `urllib.parse.quote(api_id, safe="")` / Go `url.PathEscape`.

## 4. OAuth audience and `resource` (RFC 8707)

- `GET /oauth/authorize` and `POST /oauth/token` (`client_credentials` grant) now require `resource`. Send `resource=https://<your-data-plane>/mcp` (the `/mcp` URL advertised in `/.well-known/oauth-protected-resource/mcp`) for MCP `/mcp` calls, or `resource=https://<your-data-plane>` (the bare data-plane origin, without `/mcp`) for HTTP `/svc/*` calls.
- `authorization_code` exchanges inherit the `resource` from the authorization request; sending a different `resource` at token exchange is rejected with `invalid_target` without burning the code (as in 1.x).
- Data-plane `/svc/*` and `/mcp` reject access tokens without an audience (`aud`).
- Data-plane audiences are bound per surface: `/mcp` accepts only `aud` equal to `<base>/mcp`, and `/svc/*` accepts only `aud` equal to `<base>` (both relative to `BASTION_DATA_PLANE_URL` when set, otherwise the request origin). A token issued for `<origin>/mcp` now gets `401` on `/svc/*` and a token issued for `<origin>` gets `401` on `/mcp` — request separate tokens for MCP and HTTP clients (static `bsql_c_*` consumer credentials are unaffected).
- When `BASTION_DATA_PLANE_URL` is configured, data-plane audience validation only accepts audiences matching that configured origin (not arbitrary request `Host` headers). Configure `BASTION_DATA_PLANE_URL` on data-plane nodes and `BASTION_CONTROL_PLANE_URL` (or `BASTION_PUBLIC_BASE_URL`) on control-plane nodes for stable issuer/resource URLs.
- OAuth access tokens are now signed with a dedicated subkey derived from `BASTION_MASTER_KEY` (`oauth-signing-v2`) instead of `BASTION_PARAM_HASH_KEY`. Existing 1.x access tokens are rejected after upgrading — clients must obtain a new token via `/oauth/token` (consumer static `bsql_c_*` credentials and author sessions are unaffected). During future master-key rotation, set `BASTION_PREVIOUS_MASTER_KEY` so tokens signed before rotation remain valid until expiry. All replicas sharing token verification must share `BASTION_MASTER_KEY`.

## 5. `role=data` startup requirements

`role=data` replicas no longer run database migrations, create a bootstrap admin or run background webhook/retention workers. Start a `role=control` or `role=all` replica first so migrations run, or run `bastionsql store migrate`. A `role=data` node started against an un-migrated schema exits with a clear startup error.

## 6. Release activation (from 1.x follow-ups)

Activating an API release fails with `409 BASTION_COMPATIBILITY_BLOCKED` if its MCP tool name (or API ID) collides with another active API's tool name in the same environment (for example `foo-bar` vs `foo_bar`).

## 7. Keyset pagination strictness

- `pagination.orderBy` for `mode: "keyset"` must be non-empty, contain unique valid identifiers and use only `ASC`/`DESC` directions. Invalid contracts now fail compilation with `BASTION_VALIDATION_FAILED`.
- Set `pagination.keyColumns` (for example `["id"]`) to unique tie-breaker columns when `orderBy` is not unique; tie-breakers are included in `ORDER BY` and in cursor values.
- A truncated keyset page that cannot emit a cursor now returns an error instead of `meta.truncated: true` with an empty `meta.nextCursor`: `BASTION_VALIDATION_FAILED` (HTTP 400) when a sort/tie-break column is masked or denied for the caller or missing from the row, or `BASTION_EXECUTION_FAILED` (`NULL` sort values are valid cursor positions; use `keyColumns` tie-breakers when sort columns are nullable or non-unique), or when response byte-budget trimming keeps 0 rows. Include sort/tie-break columns in `binding.allowedFields` (or return an untruncated page via `pageSize`) for consumers that paginate.

## 8. OAuth refresh tokens and revocation

- `authorization_code` exchanges now also return `refresh_token` (`bsql_r_...`, 30-day TTL). `client_credentials` grants still return only access tokens. Dynamic client registration advertises `"authorization_code"`, `"refresh_token"` (plus `"client_credentials"` for confidential clients).
- Clients with refresh tokens should use `POST /oauth/token` with `grant_type=refresh_token`, `refresh_token=<token>` and their client credentials (`client_secret_basic` or `client_secret_post` for confidential clients; `client_id` for public PKCE clients). Optional `scope` may only narrow the original grant; `resource`, if sent, must match the original resource or a matching configured target.
- Refresh tokens rotate on every use: the response returns a new `refresh_token` that replaces the old one. Re-presenting an already-rotated token for the same client revokes the entire rotation family and returns `invalid_grant` — your app must store the newly returned `refresh_token` atomically and re-run authorization when `invalid_grant` is returned. Errors such as `invalid_scope` or `invalid_target` do not consume the refresh token.
- Upgrading to 2.0 does not affect existing `bsql_o_*` access tokens beyond the other 2.0 rules above; any already-running client simply starts receiving refresh tokens on its next `authorization_code` exchange.
- `POST /oauth/revoke` (RFC 7009) accepts form fields `token` and optional `token_type_hint`. Clients authenticate with HTTP Basic (`client_secret_basic`), form credentials (`client_secret_post` / `client_id` for public clients) or `client_id` + `bsql_c_*` consumer credential. Revoking a refresh token revokes its whole rotation family; revoking an access token (`bsql_o_...`) deny-lists its `jti` so data-plane `/mcp` and `/svc/*` reject it immediately (previously tokens lived until `exp`, up to 1h). Responses are always `200 {}` with `Cache-Control: no-store` for unknown, foreign-owned or non-OAuth tokens.

## 9. Control Plane API v2 (additive)

- `/api/v2` is available alongside `/api/v1` and follows the same authentication, RBAC, pagination and RFC 9457 errors. `/api/v1` is **not** deprecated and keeps its paths, handlers and status codes; clients can adopt `/api/v2` incrementally.
- `/api/v2` returns `201 Created` for the 13 resource-creating `POST` endpoints (same JSON body as v1's `200`), and normalizes two routes: `POST /api/v2/accounts/{id}/revoke-sessions` (v1: `/api/v1/iam/accounts/{id}/revoke-sessions`) and `DELETE /api/v2/accounts/{id}/tokens/{tokenId}` (v1: `DELETE /api/v1/author-tokens/{id}`, now verifying the token belongs to the account in the path).
- See [docs/guides/control-api-v2.md](control-api-v2.md) for the full v1→v2 route table and [api/openapi/control-v2.yaml](../../api/openapi/control-v2.yaml) for the v2 OpenAPI contract.

## 10. Read-only guards, analyzer hardening and row limits

- **Oracle read-only transactions:** Oracle read-only API calls now run inside a transaction whose first statement is `SET TRANSACTION READ ONLY`. DML inside that transaction is refused by Oracle. A read-only transaction cannot see DDL committed after it starts, so a query against a table created or altered within roughly the last second can fail with `ORA-01466`; retry it. SQL Server is unchanged: `go-mssqldb` has no read-only transaction and it stays on the statement check plus a read-only datasource account.
- **Hand-written analyzer rejections (SQL Server, Oracle, Trino):**
  - SQL Server block comments nest (`/* /* */ */`); validation and placeholder rewriting now follow engine nesting, and SQL Server statement-starter keywords that need no semicolon (`SHUTDOWN`, `WAITFOR`, `DBCC`, `DECLARE`, `KILL`, `BACKUP`, `DENY`, …) are rejected in read-only SQL.
  - Sequence writers are rejected as side effects in read-only queries: Oracle `seq.NEXTVAL` and SQL Server `NEXT VALUE FOR`, matching PostgreSQL `nextval`. Use a `sql-write` API if the operation must change data.
- **Row limiting for SQL Server and Trino:** bounded reads now apply `TOP (n)` / `OFFSET 0 ROWS FETCH NEXT n ROWS ONLY` / `LIMIT n` at the query's top level instead of wrapping the query in a derived table. This preserves `ORDER BY` and CTEs and fixes SQL Server query shapes with unnamed or duplicate columns (for example `SELECT COUNT(*) FROM t`). Query limits that cannot be lowered (a bind placeholder, `PERCENT`, `WITH TIES`, `OFFSET` without `FETCH`, or SQL Server `FOR XML/JSON` or `OPTION` without `ORDER BY`) are left unchanged and the client-side `maxRows` cap still bounds the result. `driverSql` in debug output shows the rewritten statement.


## 11. Runtime, cache and MCP transport hardening

- **Caller cancellation is no longer reported as a timeout**: cancelling an in-flight read (client disconnect, HTTP request cancel, MCP `notifications/cancelled` over HTTP or via `bastionsql mcp-stdio`) stops the query and returns `BASTION_EXECUTION_FAILED` with message `"Query canceled by the caller"` rather than `BASTION_TIMEOUT`. Callers that retry on `BASTION_TIMEOUT` only should check cancellation explicitly. Canceled reads never count toward datasource or HTTP-upstream circuit breakers.
- **Response cache reset on upgrade**: response cache keys now include the effective per-binding `maxRows`, so cached entries from before an upgrade miss once (only relevant when running mixed versions sharing a store — in-memory caches are per-process anyway). Event subscribers see `consumer.credential_created` for new credentials instead of `consumer_credential.created`.
- **Write `metadata.idempotencyKey`**: now echoes the caller's original `Idempotency-Key` value instead of BastionSQL's internal scoped key (do not parse scope prefixes out of this field).
- **SQL Server wrappers with `FOR XML`/`FOR JSON` or `OPTION`:** if `query` filters, OBO row scopes or keyset pagination wrap such a query, compilation/execution now rejects it with `BASTION_SQL_REJECTED` instead of emitting a SQL Server syntax error. Unordered SQL Server set operations (`UNION`/`EXCEPT`/`INTERSECT`) and parenthesized queries are truncated on the client side (`maxRows`) rather than wrapped as derived tables.
- **`mcp-stdio` bridge behavior:** overload requests beyond 8 in-flight + 256 queued receive a `-32603` error immediately; `Options` gains `IdleTimeout` (default 150s) and `MaxResponseBytes` (default 32 MiB), and the default `HTTPClient` no longer applies a 120s whole-body timeout.
