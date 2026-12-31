# Changelog

All notable changes to BastionSQL are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Removed (2.0 breaking changes)
- Removed the pre-RFC 9457 `{"error": {...}}` envelope from HTTP error bodies
  (`httpx.Problem`). Clients must read top-level `code` and `detail` from
  `application/problem+json` bodies. OAuth RFC 6749 errors, SCIM errors and
  JSON-RPC/MCP error structures are unchanged.
- Removed `BastionError.remediation` from both the Python and TypeScript SDKs;
  use `action`, `remediation_hint` (Python) / `remediationHint` (TypeScript) and
  `retryable`. Python `BastionError` now takes `action=` / `remediation_hint=`
  keyword arguments instead of `remediation=`. SDK package versions move to 2.0.0.
- Removed legacy `bastionsql://contracts/...` MCP resource URIs; `apiId` in
  `bastion://contracts/{env}/{apiId}` is now URL path-escaped.
- OAuth endpoints now require an RFC 8707 `resource` on `/oauth/authorize` and
  `client_credentials` token grants (and on code exchanges lacking an
  authorization-time `resource`), and data-plane `/svc/*` and `/mcp` reject
  OAuth access tokens without an audience. Audience validation uses the
  configured `BASTION_DATA_PLANE_URL` origin when set rather than the request
  `Host` header. OAuth issuer URLs use configured `BASTION_CONTROL_PLANE_URL`
  or `BASTION_PUBLIC_BASE_URL` when set.
- See [docs/guides/migrating-to-2.0.md](docs/guides/migrating-to-2.0.md) for a
  step-by-step upgrade guide. Per `GOVERNANCE.md` policy 3, pre-release deprecations
  announced as `Unreleased` (never shipped in a tagged 1.x release) are removed in 2.0.

### Changed (2.0)
- Data-plane OAuth audiences are bound to a specific surface (2.0 breaking
  change): `/mcp` accepts only `aud` = `<base>/mcp` and `/svc/*` accepts only
  `aud` = `<base>` (based on `BASTION_DATA_PLANE_URL` when set, otherwise the
  request origin). Tokens for `<origin>/mcp` are no longer accepted on
  `/svc/*` and bare-origin tokens are no longer accepted on `/mcp`. Clients
  calling `/svc/*` must request `resource=https://<data-plane>` rather than
  `.../mcp`. `httpx.ResourceAudiences` is replaced by
  `MCPResourceAudiences` and `HTTPResourceAudiences`.
- Keyset pagination is now deterministic and never returns `truncated: true`
  with an empty cursor. Definitions may set `pagination.keyColumns` (e.g.
  `["id"]` for the primary key) as unique tie-breakers appended in ascending
  order to `orderBy` and to signed cursor tuples. Compilation rejects keyset
  pagination with empty `orderBy`, duplicate columns or non-`ASC`/`DESC`
  directions; at runtime a page that is truncated after response byte-budget
  trimming with 0 rows, or whose effective sort/tie-break column is masked,
  denied or `NULL` on the last row, returns a structured error instead of an
  unusable response (2.0 behavior change).
- `role=data` no longer runs schema migrations, bootstrap administrator
  creation or background control-plane workers (webhook delivery, email
  notifications, retention/auth-state/counter pruning and audit checkpoints).
  It refuses to start against an un-migrated metadata database and reads the
  applied migration count from `schema_migrations` for `/readyz`. Start
  `--role=control` (or `role=all`) first. (2.0 behavior change)
- Go module path is now `github.com/andylaijianbo/bastionsql/v2` in line with Go
  Semantic Import Versioning for the upcoming 2.0 major release. `Makefile`
  default build version and the Helm chart `version` / `appVersion` are set to
  `2.0.0`. No release tag is cut by this change.
- OAuth access tokens (`bsql_o_*`) are signed with a dedicated, rotatable
  subkey derived from `BASTION_MASTER_KEY` (`oauth-signing-v2`) instead of the
  parameter / keyset-cursor key (`BASTION_PARAM_HASH_KEY` or `param-hash-v1`).
  Tokens signed with a 1.x parameter key are rejected; clients re-authenticate.
  During master-key rotation, `BASTION_PREVIOUS_MASTER_KEY` keeps tokens
  signed with the retiring key verifiable until they expire.

- Performance: `/mcp` and `/mcp-author` serve every request from MCP
  servers built once at startup instead of building one per request, so a
  tool call no longer re-validates every tool schema or lists the caller's
  catalog before running. Caller-specific lists (direct-mode `tools/list`,
  `resources/list`) are computed per request with the same order, page size
  and cursors. API discovery looks up only the consumer's own bindings
  instead of scanning the whole catalog, and stops writing a negative cache
  entry per unbound route. Unmasked responses skip the per-row copy.
- MCP tool arguments keep integers beyond 2^53 exact instead of rounding
  them through float64.
- `bastionsql mcp-stdio` bridges MCP clients that only launch local stdio
  servers to a remote `/mcp` (or `/mcp-author` with `--author`), including
  OAuth and delegated-user tokens.
- Every instance serves `/llms.txt` listing the entry points of its role;
  the repository has a matching `llms.txt`.
- Project governance: [GOVERNANCE.md](GOVERNANCE.md) (decisions, SemVer
  scope, deprecation policy and the current deprecations),
  [MAINTAINERS.md](MAINTAINERS.md) and [ROADMAP.md](ROADMAP.md).
- Docs: SQL Server, Oracle and Trino are documented as using a hand-written
  analyzer, with a per-dialect table of runtime read-only guards and the
  read-only datasource account requirement; binary size figures match the
  real build (about 67 MiB, CI limit 72 MiB).
- Removed internal review drafts (`docs/review/`), the agent tool lockfile
  and the unused `apis/` sample directory from the repository.
- Releases: archives ship with per-archive SPDX SBOMs and SLSA build
  provenance (`gh attestation verify`); `main.date` is the commit date so
  rebuilds of a tag are byte-identical; reachable vulnerabilities
  (govulncheck) block a release. Tags also publish a multi-arch
  (`linux/amd64`, `linux/arm64`) image to `ghcr.io/andylaijianbo/bastionsql`
  with BuildKit SBOM and provenance. Dockerfile base images are pinned by
  digest and kept current by Dependabot.
- Observability: OTLP exports carry `service.name`, `service.version` and
  `bastion.role` resource attributes, `SPAN_KIND_SERVER`, and nanosecond
  timestamps as decimal strings (sub-millisecond spans no longer show as 0);
  `BASTION_OTLP_HEADERS` (or `OTEL_EXPORTER_OTLP_HEADERS`) adds collector
  auth headers. `/metrics` labels the latency histogram by `plane`, excludes
  SSE streams from it (counted in `bastionsql_http_stream_requests_total`),
  and adds `bastionsql_otlp_spans_dropped_total` and
  `bastionsql_otlp_export_failures_total`. Queries that sum the histogram
  `by (le)` keep working.
- Helm chart 1.1.0: PodDisruptionBudget (on by default), optional HPA,
  Ingress (split-plane aware), ServiceMonitor and NetworkPolicy; `otlp.*`,
  `env.corsOrigins`, `env.controlPlaneUrl`, `extraEnv` and `envFrom`.
  Data-plane pods now get `BASTION_DATA_PLANE_URL` and
  `BASTION_CONTROL_PLANE_URL`. The shared container environment is one
  template helper instead of three copies. CI lints the chart and validates
  rendered manifests with kubeconform.
- HTTP errors are RFC 9457 problem details (`application/problem+json`) with
  `type` linking to the new [error code reference](docs/errors.md), `title`,
  `status`, `detail`, `instance` and the BASTION_* `code`, `retryable`,
  `action`, `remediationHint`, `traceId` and `details` as extension members.
  The previous `{"error": {...}}` envelope is still included and is now
  deprecated. Both SDKs read the RFC 9457 members first. The data-plane
  OpenAPI documents the error response, and `202` approval-required on writes.
- Control Plane lists accept `limit` (1-500) and `cursor` and return
  `nextCursor` while more items follow. Without `limit` they return every
  item as before. `/api/v1/audit` pages by sequence number (default 200) and
  can now reach events older than the newest 200; `/api/v1/invocations`
  rejects an out-of-range `limit` instead of ignoring it.
- `api/openapi/control-v1.yaml` documents the OAuth (`/oauth/*`,
  `/.well-known/*`) and SCIM (`/scim/v2/*`) routes, a default problem response
  on every operation, and pagination on list operations. The route/spec
  consistency test now covers every mounted route instead of only `/api` and
  `/auth`.
- MCP: `/mcp` and `/mcp-author` now run on the official MCP Go SDK
  (`modelcontextprotocol/go-sdk` v1.9.1) instead of a hand-written JSON-RPC
  layer. The transport is stateless Streamable HTTP: no `Mcp-Session-Id`,
  `GET`/`DELETE` return `405`, and `listChanged` is advertised as `false`
  (it was advertised as `true` with no stream behind it). Clients must send
  `Accept: application/json, text/event-stream`; the CLI, Workbench sandbox,
  acceptance script and load test do. Cross-origin browser requests are
  rejected unless listed in `BASTION_CORS_ORIGINS`; `tools/list` and
  `resources/list` are paginated.
- MCP tools carry titles, model-oriented descriptions, `outputSchema` and
  `readOnlyHint`/`destructiveHint`/`idempotentHint` annotations. Direct-mode
  tools publish parameter descriptions, examples and constraints, the reserved
  `fields`/`mode`/`cursor`/`idempotencyKey`/`approvalTicketId` arguments, and an
  output schema of the consumer's effective fields; a declared parameter no
  longer loses to a reserved argument of the same name. Authoring tools
  publish the full `APIDefinition` JSON Schema for `definition`. Tool errors
  return `structuredContent.error` with code, retryable flag and remediation.
- API definitions accept `description` on `params[]` and `fields[]`.
- MCP resources use `bastion://contracts/{env}/{apiId}` (also a resource
  template); `bastionsql://contracts/...` URIs still resolve.
- Breaking (Go importers): the module path is now
  `github.com/andylaijianbo/bastionsql`, matching the repository, so
  `go install github.com/andylaijianbo/bastionsql/cmd/bastionsql@latest` and Go
  Report Card resolve. The Helm chart's default image is
  `ghcr.io/andylaijianbo/bastionsql`.
- Security: the read-only SQL analyzer for SQL Server, Oracle and Trino now
  rejects linked-server four-part names, `sys` at any qualifier position, the
  `TABLOCK`/`SERIALIZABLE`/`REPEATABLEREAD` hints, Oracle `@dblink` and
  `V_$`/`GV_$`/`X$`/`CDB_` views, Trino pass-through table functions
  (`system.query`, `query`, `raw_query`) and `catalog.system.*` relations.
- Security: OAuth tokens bound to an RFC 8707 resource are now only accepted by
  the resource server they were issued for (request origin, its `/mcp`
  resource, or `BASTION_DATA_PLANE_URL`). Tokens issued without a resource keep
  working. The authorization server accepts the Data Plane URL as a `resource`
  in split-plane deployments, and the advertised `api:*` scope now expands to
  the consumer's current grants instead of being rejected.
- Security: sql-write `Idempotency-Key`s are scoped to the calling consumer and
  OBO account, so callers that pick the same key no longer replay each other's
  results; write audit events record that caller instead of the instance lease
  owner. Keys still in flight across an upgrade are not matched by the new
  namespace; retries of those writes execute once more.
- SDKs (TypeScript, Python): `getOpenAPI`/`get_openapi` read `/svc/_openapi`,
  errors read the server's flat `retryable`/`action`/`remediationHint` fields,
  a 202 `BASTION_WRITE_APPROVAL_REQUIRED` raises instead of returning empty
  data, retries use jittered backoff on 429/502/503/504 or server-flagged
  errors, and non-GET requests are retried only with an `Idempotency-Key`.
- Dependencies are refreshed: i18next 27 with react-i18next 18, lucide-react
  1.x, libopenapi 0.46, jsdom 31.3, Playwright 1.66 and the GitHub Actions
  toolchain at v7. Dependabot now groups minor and patch updates per ecosystem
  so routine bumps arrive as one pull request.
- Catalog header selects (application, environment, version) can no longer
  widen the page on narrow viewports; long application names wrap instead of
  forcing horizontal scrolling.
- Data sources add SQL Server (`go-mssqldb`) and Oracle (`go-ora`) as read-only
  connectors; Hive is documented as reached through Trino. The dialect layer
  now distinguishes SQL Server/Oracle quoting and placeholder styles.
- Browser SSO: OIDC authorization code + PKCE login with discovery, nonce/state,
  deterministic accounts and IdP group-to-role mapping (`BASTION_OIDC_*`).
- MCP OAuth 2.1: protected-resource and authorization-server metadata, dynamic
  client registration, authorization code + PKCE and `client_credentials`,
  stateless HMAC-signed `bsql_o_*` tokens, binding-derived scopes enforced on
  HTTP and MCP, and `WWW-Authenticate` challenges. Data-plane-only nodes serve
  the discovery documents using `BASTION_CONTROL_PLANE_URL`.
- Declarative query whitelists: contracts can declare filterable columns,
  operators and sort keys (`api.query`); values are bound as parameters and
  masked/denied columns are rejected. Studio Settings edits the whitelist and
  OpenAPI/MCP schemas expose it.
- Notifications: Feishu/Slack/Teams/WeCom webhook payloads are rendered from
  curated event metadata; SMTP email fallback; expiry reminders at 30/7/1 days
  are idempotent; usage anomaly rules publish `usage.anomaly` events.
- External key providers: Vault Transit and AWS KMS (SigV4, explicit
  credentials or EC2 instance role) resolve the data key at startup, fail
  closed when unavailable, support previous-key rotation and audit the loaded
  key version.
- Quotas and usage: bindings accept daily/monthly request quotas, a per-request
  row cap and daily/monthly row and byte budgets with `Retry-After` and quota
  window headers; invocations record response bytes and agent session IDs;
  `GET /api/v1/usage/consumers` returns per-consumer 7/30-day usage and CSV;
  the Workbench Activity page adds a usage-by-consumer panel.
- Client SDKs: zero-dependency TypeScript and Python clients with auth, typed
  `BASTION_*` errors, retry/`Retry-After`, keyset pagination and rate-limit
  metadata. Catalog snippets add Python and error handling; OpenAPI tab exports
  Postman v2.1 collections and Bruno collection zips with bearer auth preset.

- Datasource connectors add StarRocks, Doris, ClickHouse and Trino. The first
  two use the MySQL wire protocol and default to port 9030; ClickHouse uses its
  own grammar parser and Trino uses the PostgreSQL-compatible analyzer with
  `?` placeholders. All four are read-only for now. ClickHouse consumer SQL
  rejects the `system` database, table functions, `SETTINGS` and `FORMAT`;
  Trino rejects `system.*` tables.
- Full audit checks update the Workbench verification status independently of missing evidence. The control API documents both results.
- Candidate impact reports flag incomplete invocation history. The overview translates denied calls consistently with the activity view.
- Invocation refreshes honor cancellation and a two-second deadline. Webhook queue overflows increment a Prometheus counter and emit rate-limited warnings.

- The CLI can publish a new API from a saved draft, run HTTP and MCP acceptance
  cases from the contract file, and inspect consumer impact before activation.
  `api debug` and `api propose` also support an explicit file or environment
  release number. Both report the source and definition hash.
- `context` selects a named control plane, data plane and default environment.
  `project lint|plan|apply` operates on manifest-defined contracts and components.
  `api diff --exit-code` and `project plan --exit-code` return 2 for drift and
  1 for errors. A failed `review acceptance` now returns 1.
- `discover`, `describe` and `call` use a dedicated consumer credential.
  `catalog ls` lists published releases per environment and `trace get` looks
  up retained invocations by exact ID. Migration 0011 adds a trace lookup index.
- The CLI starter generates a checksum-verified, version-pinned install step
  for GitHub Actions. Release archives cover Linux, macOS and Windows on
  AMD64 and ARM64.
- Candidate acceptance previews mutating HTTP upstream operations locally.
  A dry run returns the method and `dispatched: false`. Response assertions for
  real upstream writes need a dedicated integration environment.
- Both MCP endpoints (`/mcp` and `/mcp-author`) now report authentication and
  authorization failures through one mapping. The HTTP status is derived from
  the structured `BASTION_*` error, matching the HTTP API, and the JSON-RPC
  error object repeats the code in `error.data.code`, with the trace ID in
  `X-Bastion-Trace-Id` and `error.data.traceId`. Error messages carry the
  `BASTION_*:` prefix on both endpoints, and `GET` failures on both endpoints
  now use the same JSON-RPC error body as `POST`.
  - **Externally visible:** a store failure while authenticating a token now
    returns HTTP `500` (`-32603`, `BASTION_EXECUTION_FAILED`) with a generic
    `Internal server error` message instead of `401`; the underlying store
    error is logged server-side and is no longer sent to the client.
  - **Externally visible:** `Forbidden` on `/mcp-author` now uses JSON-RPC code
    `-32001`, the code `/mcp` already used, instead of `-32003`. `401` and
    `403` share `-32001` on both endpoints; clients distinguish them by HTTP
    status and `error.data.code`. See
    [docs/guides/mcp-and-obo-integration.md](docs/guides/mcp-and-obo-integration.md#5-error-responses).

### Security
- Access and response-cache isolation fixes (multi-replica revocations and OAuth scope narrowing):
  - `bastion_describe_api` now enforces the OAuth token's scopes (`ScopeAllows`) like `bastion_discover_apis`, `resources/read` and `bastion_invoke_api`, so a narrowed-scope token can no longer read contracts of APIs outside its granted scopes.
  - `ResponseCache` keys now include the effective `maxRows` (after `binding.maxRowsPerRequest` tightening), preventing a consumer with a looser row cap from reading a cached response wider than its binding allows.
  - Access-cache invalidation events (`account.*`, `author_token.*`, `consumer.*`, `credential.*`, `binding.*`) bump an `accessGen` generation and all access caches stamp `(seq, gen)` before querying the store (including OBO identities and `VisibleContracts` binding lists), closing a multi-replica race where an in-flight read could re-cache revoked credentials or bindings for up to 15s.
  - `CreateConsumerCredential` now publishes `consumer.credential_created` instead of `consumer_credential.created`, which previously bypassed the SSE viewer permission filter (`default: allow`), skipped `AccessMutationSeq` and flushed all cached responses. `canReceiveSSEEvent` also restricts the legacy `consumer_credential.` prefix to editors.
- Hand-written SQL analyzer hardening (SQL Server, Oracle, Trino), each fix with a regression test that fails without it:
  - SQL Server block comments nest in T-SQL; nested comments are now rejected and placeholder rewriting follows engine nesting, closing an injection bypass where `/* /* */ ' */ … ; DELETE …` desynchronized the analyzer from the engine.
  - SQL Server statement-starter keywords that need no semicolon (`SHUTDOWN`, `WAITFOR`, `DBCC`, `DECLARE`, `KILL`, `BACKUP`, `DENY`, and similar) are rejected in read-only SQL (`USE` stays allowed for `OPTION (USE HINT …)`).
  - Oracle `seq.NEXTVAL` and SQL Server `NEXT VALUE FOR` are rejected as side effects, matching PostgreSQL `nextval`.
  - The analyzer's quadratic scan (2.5–7.7 s for ~200 KB of repeated `SELECT `) is fixed (~20 ms).
- Oracle read-only APIs now execute inside a transaction whose first statement is `SET TRANSACTION READ ONLY` (go-ora rejects `TxOptions{ReadOnly: true}`; setup failure fails closed, never falling back to an unguarded query). SQL Server has no read-only transaction and remains on the statement check plus a read-only account; `docs/ops/deployment.md` documents both, including Oracle `ORA-01466` after very recent DDL.
- MCP tool calls on protocol versions before 2026-07-28 now cancel their server-side SQL query when the client abandons the HTTP request; `bastionsql mcp-stdio` translates a client `notifications/cancelled` into cancellation of the matching in-flight HTTP request instead of forwarding it to a stateless server that cannot correlate it.
- In-memory event bus: a slow subscriber whose queue overflows now receives an
  explicit `eventbus.overflow` invalidation marker (coalescing the backlog)
  instead of silently dropping permission/route events, so cache revocation
  cannot be lost under write bursts.
- **Breaking for dev setups that started the server with only
  `BASTION_ALLOW_PRIVATE_IP`:** `BASTION_ALLOW_PRIVATE_IP=true` (and
  `--allow-private-ip`) no longer waives `BASTION_MASTER_KEY`. Without a master
  key the server generated a random key on every start, leaving stored
  datasource credentials undecryptable after a restart and breaking audit/HMAC
  continuity. Startup now fails closed in every mode, not only the default
  `server` (`BASTION_MODE=dev` no longer bypasses the check), unless
  `BASTION_MASTER_KEY` is set or `BASTION_ALLOW_EPHEMERAL_KEYS=true` is set
  explicitly (`bastionsql demo` opts into ephemeral keys itself and is
  unaffected). Set `BASTION_MASTER_KEY` (recommended, keeps credentials and
  audit continuity across restarts) or `BASTION_ALLOW_EPHEMERAL_KEYS=true` for
  throwaway development keys.
- Enforce control-plane read permissions and redact release/candidate
  definitions for actors without `api:edit`, `api:approve`, or
  `api:activate`.
- Add inbound TLS (`--tls-cert` / `--tls-key`, TLS 1.2 minimum) and require
  explicit secrets and loopback binding in the Compose deployment.
- **Breaking for existing split-plane Compose deployments:**
  `deploy/docker-compose.split.yml` now requires `POSTGRES_PASSWORD` instead of
  falling back to `bastionsql_change_me`, publishes both planes on `127.0.0.1`
  only, and uses `sslmode=prefer` for PostgreSQL. Set `POSTGRES_PASSWORD` to a
  strong password (on an existing `pgdata` volume, also rotate the role
  password with `ALTER USER bastionsql PASSWORD '…'` to match, since PostgreSQL
  ignores `POSTGRES_PASSWORD` after initialization). To expose a plane
  deliberately, replace the `127.0.0.1` prefix in its `ports` entry (for
  example `"0.0.0.0:4174:4174"`) or replace the `ports` list in a Compose
  override file; a plain override mapping is appended, not substituted.
- Classify uncertain writes from driver and network errors instead of
  matching message text, so only genuinely unknown outcomes enter the
  `UNCERTAIN` idempotency state.
- Persist device authorization codes with sealed tokens, 10-minute expiry,
  and single-use polling; resolved codes cannot mint a second token.
- Sign exported snapshots with a domain-separated HMAC and refuse unsigned or
  tampered bundles on import.
- Carry stable event IDs and per-hook delivery leases so replicas receiving
  the same domain event deliver each webhook once.
- Constrain Python transforms with a separate process, hard timeout, output
  cap, and Unix CPU/memory/file-size rlimits; the feature is opt-in.

### Added
- Versioned Control Plane API `/api/v2` alongside `/api/v1` (v1 routes,
  handlers and status codes are unchanged and remain supported):
  `POST` creates return `201 Created` with the same JSON body, and two
  inconsistent routes are normalized — `POST /api/v2/accounts/{id}/revoke-sessions`
  (was `/iam/accounts/{id}/revoke-sessions`) and
  `DELETE /api/v2/accounts/{id}/tokens/{tokenId}` (was `/author-tokens/{id}`,
  and now refuses to revoke a token owned by another account). `Location` is
  set for `POST /apis` and `POST /accounts/{id}/tokens`. The v2 contract is
  documented in `api/openapi/control-v2.yaml` (generated from `control-v1.yaml`,
  drift-tested) and [docs/guides/control-api-v2.md](docs/guides/control-api-v2.md).
- MCP prompts for common workflows: `explore_catalog` on `/mcp` (progressive and
  direct modes) and `draft_api_from_table` on `/mcp-author`. Prompts return
  static workflow guidance plus the caller's own bounded arguments, no catalog
  or schema data (`prompts` capability with `listChanged: false`). A
  `tools/call` carrying `_meta.progressToken` is answered with
  `text/event-stream` progress notifications followed by the final result
  (requests without a token stay `application/json`). `bastionsql mcp-stdio`
  now streams SSE events incrementally and maps stdio cancellation to the
  in-flight HTTP request.
- Child trace spans under the HTTP server span: `mcp.tool <name>`, `sql.analyze`
  and `datasource.call` (identifiers, dialects, row counts and error codes
  only; never SQL text or parameter values). `/metrics` adds per-datasource
  `bastionsql_datasource_circuit_state` (0 closed, 1 half-open, 2 open),
  `bastionsql_datasource_circuit_rejections_total`,
  `bastionsql_datasource_circuit_trips_total` and
  `bastionsql_datasource_rate_limit_rejections_total`; see
  [docs/ops/observability.md](docs/ops/observability.md).
- Real-engine differential tests and native Go fuzzing for the hand-written SQL
  Server, Oracle and Trino analyzers (`FuzzHandWrittenReadOnlyAnalyzers` and
  non-executing `SET PARSEONLY` / `EXPLAIN PLAN` / `EXPLAIN (TYPE VALIDATE)`
  differential runs), plus `sqlast.BoundRowLimit` top-level row limiting for
  SQL Server and Trino: `TOP (n)` / `OFFSET 0 ROWS FETCH NEXT n ROWS ONLY` /
  `LIMIT n` are applied at the query's top level, preserving `ORDER BY` and
  CTEs and fixing SQL Server unnamed/duplicate columns (`SELECT COUNT(*)`).
- Linux + PostgreSQL 16 multi-replica benchmark job (`benchmarks-linux-pg16` in
  `.github/workflows/integration-nightly.yml`) with measured 1-vs-3-replica
  results published in [docs/benchmarks.md](docs/benchmarks.md).
- OAuth refresh tokens and RFC 7009 token revocation: `authorization_code` and
  `refresh_token` grants issue hashed-at-rest `bsql_r_` refresh tokens (30-day
  TTL, persisted in `oauth_refresh_tokens` via migration `0022`). Every refresh
  rotates both access and refresh tokens in one rotation family; presenting an
  already-rotated token under its owning client revokes the entire family.
  Failed validation (`invalid_target`, `invalid_scope`, revoked consumer or
  account) never burns the refresh token, and account revocation
  (`tokens_revoked_before`) blocks tokens issued before it. `client_credentials`
  grants never issue refresh tokens. `POST /oauth/revoke` revokes refresh-token
  families and deny-lists access tokens by `jti` (`revoked_oauth_access_tokens`)
  until `exp` — resource servers reject revoked access tokens immediately.
  Both tables are cleaned by `PurgeExpiredAuthState`. Authorization-server
  metadata advertises `grant_types_supported: [..., "refresh_token"]`,
  `revocation_endpoint` and `revocation_endpoint_auth_methods_supported`.
- Write approval tickets are issued, listed, approved, revoked, and consumed
  through the control plane and the `bastionsql ticket` CLI.
- Structured risk reasons (`{code, params, text}`) rendered through the
  workbench i18n layer.
- Configurable invocation retention (`BASTION_INVOCATION_RETENTION_DAYS`,
  default 90 days) with a daily batched purge.
- PostgreSQL 16 and MySQL 8.4 integration tests, a 60% `internal/` coverage
  floor, a Playwright browser E2E job, and non-blocking `govulncheck` /
  Syft SBOM scans in CI.
- `tests/e2e-go` is a self-contained Playwright project; the legacy Node
  application, its test suites, scripts, and historical process documents
  have been removed.
- External audit checkpoints: `bastionsql audit checkpoint` writes the chain
  tip and `audit verify --checkpoint` detects truncation or rewriting. The
  server can refresh a local file daily and/or POST the anchor to
  `BASTION_AUDIT_CHECKPOINT_URL` with an optional bearer token.
- Optional Redis rate-limit backend (`BASTION_REDIS_URL`) alongside the
  PostgreSQL and in-memory counters.
- `python-transform` capabilities that run a read-only SQL query and pass the
  rows through a sandboxed Python `transform(payload)` function.
- Vitest + Testing Library coverage for permission rendering, draft save,
  debug runs, error banners, and the command palette; StudioView is split
  into hooks and panels under 300 lines per file.
- k6 load and soak scripts for `/svc/*` and `/mcp`.

### Changed
- Cancellation and circuit-breaker semantics: cancelling a read query or HTTP upstream call (closing the client connection or sending MCP `notifications/cancelled`) no longer counts as a timeout or a circuit-breaker failure. Canceled read queries return `BASTION_EXECUTION_FAILED` with message `"Query canceled by the caller"` instead of `BASTION_TIMEOUT` (write calls that are canceled after dispatch keep their `UNCERTAIN` idempotency semantics). Half-open circuit probes are now tracked by permit tokens so stale in-flight calls cannot release or close another probe.
- Keyset pagination supports `NULL` values in sort/tie-break columns with null-safe predicates and explicit `NULLS FIRST`/`NULLS LAST` where the dialect supports them (ClickHouse uses its matching defaults). On SQLite, keyset comparisons on normalized UTC timestamps use `julianday` so text timestamps stored with a space separator are compared as instants.
- SQL Server derived-table wrappers used by `query` filters, OBO row scopes and keyset pagination hoist top-level `WITH` CTEs above the outer `SELECT` (instead of generating syntax errors for CTEs inside derived tables) and fail closed with `BASTION_SQL_REJECTED` for `FOR XML`/`FOR JSON`/`OPTION` queries.
- Write API responses now return the caller's original idempotency key in `metadata.idempotencyKey` rather than the internal consumer/API-scoped key (which contained a `\x1f` separator).
- Event type for consumer credential creation is now `consumer.credential_created` (was `consumer_credential.created`).
- Default write approval ticket prefix is `bsql_wtk_`; the default store
  verifier validates approval state and consumes tickets exactly once.
- Write approval tickets follow `BASTION_ALLOW_SELF_APPROVAL`, matching
  candidate review and access requests: by default the requester still cannot
  approve their own ticket. `sql-write` execution uses one store-backed ticket
  verifier, so an expired, consumed, or wrong-API/environment ticket is
  rejected with `BASTION_FORBIDDEN` (403) everywhere.
- HTTP and MCP error messages for server-side failures no longer include
  driver, store or network text (for example `Write execution failed:
  <driver error>` now reads `Write execution failed`). The cause is logged
  server-side; error codes and HTTP statuses are unchanged.

### Fixed
- Circuit-breaker stability and SQL row limiting:
  - Trino `BoundRowLimit` only matches `LIMIT`/`FETCH` clauses at the end of the statement, no longer mistaking non-reserved column identifiers like `t.fetch` or `limit` for limit clauses (which could corrupt literal values or skip tightening `LIMIT`).
  - SQL Server `BoundRowLimit` no longer wraps unordered set operations or parenthesized queries into unnamed derived tables (avoiding `Msg 8155`/`8156` on unnamed or duplicate columns; client-side row cap still applies). MySQL and ClickHouse bounded reads apply top-level `LIMIT` where safely parseable instead of derived-table wrappers that could drop inner `ORDER BY`.
- Datasource driver and connection-pool hygiene:
  - MySQL reads restore `max_execution_time` (`= DEFAULT`) on the connection afterwards (discarding the connection if reset fails) so pool reuse does not leak a short timeout into schema introspection or write pre-checks, and close `rows` before committing.
  - Non-`roDB` SQLite read timeouts report the actual timeout in ms instead of `0 ms`.
  - Deterministic SQLite write errors (`CONSTRAINT`, `ERROR`, `MISMATCH`, `RANGE` primary codes) are classified as definite failures rather than `UNCERTAIN`, releasing write tickets and aborting the idempotency lease so callers can retry safely.
  - Trino custom driver clients get unique registration keys and are deregistered when a pool closes; `datasource.Registry` rejects newly built pools after `Close()` instead of leaking them.
- MCP transport and `mcp-stdio` bridge hardening:
  - `mcp-stdio` no longer blocks reading stdin when all 8 in-flight slots are busy (previously blocking `notifications/cancelled` behind a full queue); requests queue in a bounded buffer and overloads are rejected immediately with `-32603`.
  - `mcp-stdio` honors per-request `_meta["io.modelcontextprotocol/protocolVersion"]` and `server/discover` for protocol `2026-07-28` (sending matching `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers without caching `_meta` versions).
  - `mcp-stdio` emits at most one JSON-RPC response per request (stops reading on non-JSON frames instead of writing duplicate responses), rejects oversized responses (>32 MiB, configurable via `Options.MaxResponseBytes`) with an explicit error instead of dispatching truncated events, parses `Content-Type` case-insensitively, ignores `null`/non-message frames, and replaces the 120s whole-body timeout with a 150s response-header and resettable idle timeout for streamed calls.
  - HTTP upstream calls cancelled by the caller no longer count as upstream circuit failures.
  - `ToolError` now populates `structuredContent.error.traceId` consistently for all MCP tools, not only `bastion_invoke_api`.
  - Load benchmark tool rejects `--seed-rows <= 200` up front instead of dividing by zero (`seedRows - pageRows*4`).
- OAuth code tests now pass matching `clientID`/`redirectURI` when asserting expiry and purge (previously the empty strings made the assertions pass for the wrong reason), and OIDC verifier tests explicitly assert rejection of wrong `iss` and wrong `aud`.

### Fixed (earlier Unreleased items)
- SQL write idempotency leases now renew in the background (heartbeat every
  `min(ttl/3, 5s)`, clamped to 20ms minimum) from claim acquisition until the
  terminal `Complete`/`Abort`/`MarkUncertain` transition, so a slow write with
  an explicit short lease TTL no longer loses its lease and gets marked
  `UNCERTAIN` by a concurrent retry. On PostgreSQL lease timestamps and expiry
  checks use the database server clock (`clock_timestamp()`) instead of the
  application host clock, eliminating clock-skew false expirations.
- Python SDK: every `202` response raises `BastionError`; an RFC 9457
  `BASTION_WRITE_APPROVAL_REQUIRED` body without the legacy `error` object was
  returned as a successful write that never ran.
- Python and TypeScript SDKs: `get_openapi` / `getOpenAPI` use the same
  timeout and retry policy as other requests. TypeScript `request()` now
  sends `fields`, `pageSize`, `cursor` and `maxResponseBytes`, and repeats
  array parameters (`tag=a&tag=b`) like `invoke()`.
- The CLI, Workbench and Data Plane sandbox read RFC 9457 top-level `code`,
  `detail` and `remediationHint` before the legacy `error` object, and show
  OAuth errors such as `{"error":"invalid_grant"}` as readable messages.
- Catalog snippets read RFC 9457 error members, and the Python snippet is
  valid Python (JSON `true`/`false`/`null` bodies and the `Authorization`
  header no longer raise `NameError`/`SyntaxError`).
- `bastionsql mcp-stdio` answers JSON-RPC batches with one array line instead
  of dropping them, uses a 120s HTTP timeout, and exits within 2s of stdin
  closing even when a request is still pending.
### Security
- Read-only SQL firewall: `--` line comments now end at `CR` as well as `LF` in
  every lexer path (previously a lone `CR` hid trailing SQL from SQL Server,
  Oracle and Trino checks and from placeholder rewriting); qualified names can
  no longer be stripped as CTE names (e.g. a quoted CTE named `"sys.objects"`),
  and system-table checks run before CTE stripping; SQL Server functions and
  table functions in `sys` or `master` (such as `sys.dm_exec_sql_text`) are blocked.
- Native positional placeholders (`$1` on PostgreSQL, `:N` on Oracle) are rejected
  in favour of named `:param` placeholders so they cannot collide with rewritten
  parameters or wrapper `LIMIT` binds.
- OAuth `client_credentials` now only accepts static consumer credentials
  (`bsql_c_*`) as `client_secret`, never an OAuth access token (`bsql_o_*`).
- `sql-write`: an approved write ticket's `MaxEstimatedRows` is now the hard
  row limit even when smaller than the batch threshold; a ticket used by a write
  that failed and rolled back definitively is returned to unused state; write
  leases live at least as long as the write timeout plus a 30s margin.
- JSON request bodies on `/svc/*` are decoded with `json.Number` so integers
  above 2^53 do not round to the wrong ID; integer coercion rejects int64
  overflow consistently across amd64 and arm64, and keyset cursors no longer
  wrap values above `MaxInt64` to negative integers.
- Audit metadata must be a single valid JSON value so the HMAC chain commits to
  everything stored; post-commit `audit.Record` no longer loses events when the
  request context is canceled.

### Fixed
- Activating a release now rejects API IDs whose normalized MCP tool name (or
  raw API ID) collides with another active API in the same environment with
  `409 BASTION_COMPATIBILITY_BLOCKED` instead of silently overwriting the other
  API's MCP tool. The check is serialized across concurrent activations on
  PostgreSQL and also applies within one batch activation.
- Added migration `0021_counter_window_expiry` (PostgreSQL and SQLite) adding an
  `expires_at` timestamp and index to `rate_limit_windows` and
  `loop_breaker_hits`; the periodic maintenance job now deletes expired counter
  buckets so those tables no longer grow without bound on PostgreSQL. Pre-0021
  rows with `NULL` expiry remain untouched until refreshed or removed manually.
- OAuth `authorization_code` exchange verifies client binding, PKCE verifier
  (43-128 unreserved characters per RFC 7636, S256 challenges of 43 chars) and
  RFC 8707 `resource` before consuming the code, and consumes it with a
  conditional delete so concurrent redemptions yield one winner. Previously a
  wrong verifier or resource burned the legitimate authorization code.
- Null filters (`col_isnull=false` / `col_notnull=0`) no longer emit `IS NULL` /
  `IS NOT NULL` for falsy values.
- Workflow `when.equals` compares numbers exactly, so `int64` values above 2^53
  differing by 1 no longer compare equal through float64 rounding.
- Keyset cursors no longer disappear when a sort column's case differs from the
  declared field name (`cursorColumnsSafe` matches case-insensitively in both
  branches), which previously returned `Truncated: true` with an empty
  `nextCursor`.
- `rate_limit.*`, `candidate.*`, `grant.expiring` and `usage.anomaly` domain
  events no longer fall into the catalog's default handler and clear the entire
  response cache and snapshot on every node.
- SQLite datasource pools rebuild when the configured file path changes on a
  node that did not handle the update itself, and replaced or evicted SQLite
  pools close after a 30s retirement grace instead of closing handles in use.

### Fixed
- Candidate reviews on PostgreSQL lock the candidate row (`FOR UPDATE`) and use
  a conditional state transition, preventing concurrent votes from overwriting
  a decided review state.
- `ExtractClientIP` skips intermediate proxy hops in multi-proxy
  `X-Forwarded-For` chains instead of attributing requests to the previous proxy.
- CI stability: `TestExecutionServiceCacheIsolationAndPurge` allows the
  asynchronous setup-event invalidation queue to drain before asserting the
  first cache HIT, removing a flake on loaded CI runners.


## [1.0.0] - 2026-12-08

### Added
- Zero-CGO Go 1.27 single binary embedding the React 19 Workbench, SQL
  migrations, approval policy, and ADR-0031.
- CapabilityIR single source driving Data Plane HTTP (`/svc/*`), OpenAPI 3.1,
  consumer MCP (`/mcp`), and dual-channel acceptance.
- SQL AST firewall backed by `go-pgquery` WASM and the TiDB MySQL parser.
- Field masking, keyset pagination, OBO row scope, three-state write
  idempotency, rate limiting, and an HMAC audit chain.
- SQLite and PostgreSQL 16 stores with AES-256-GCM key ring and
  `LISTEN/NOTIFY` invalidation.
- Control/data plane roles, `bsql_a_*` / `bsql_c_*` credential isolation,
  and a versioned approval policy with separation of duties.

[Unreleased]: https://github.com/andylaijianbo/bastionsql/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/andylaijianbo/bastionsql/releases/tag/v1.0.0
