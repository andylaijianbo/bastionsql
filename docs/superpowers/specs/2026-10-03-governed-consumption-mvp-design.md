# Governed consumption MVP

Status: Proposed design, 2026-10-03. Implements the direction in [AI data service direction](2026-10-03-ai-data-service-direction.md) and ADR-0017 to ADR-0024. Implementation planning should follow this document. Items under "Open decisions" must be settled before the milestone that needs them.

DataAPI Studio becomes a governed data tool layer: developers and Authoring Agents define parameterized, reviewed SQL; business systems and Consumer Agents call the published result over HTTP or MCP, each under its own enforced permissions, with every call audited. The first delivery is read-only, runs on one central Studio Server, and is proven with one real internal service.

## Goals

- A published SQL API executes real, parameterized, read-only SQL against one authorized data source.
- Consumers (business system, Consumer Agent, person) call it over HTTP and MCP with individually enforced Access Bindings and field permission.
- Approval is bound to exact content and an authorized reviewer who is not the proposer.
- Releases are immutable; consumers always run the Active Release; editing a draft cannot change what consumers receive.
- Risk is computed from parsed SQL.
- Every consumption call writes an Invocation Record.
- The workbench shows real candidates, releases, bindings, and invocations, and labels anything not enforced.
- One named internal team uses one real service end to end, and the result is compared with their current delivery path.

## Non-goals

- Write execution (INSERT/UPDATE/DELETE), impact estimation, batch write audit (ADR-0017).
- Python post-processing, package registry enforcement, Trivy/pip-audit integration.
- More than one data source dialect.
- Department- or role-based field rules; per-consumer bindings only.
- Scheduled publishing (`schedule`).
- Multi-node deployment, HA, cross-region.
- In-product chat or text-to-SQL. Agents call published tools; they do not write ad hoc SQL against the data source.
- Response caching.

## Decisions this spec relies on

| ADR | Decision |
|---|---|
| [0017](../../adr/0017-initial-consumption-is-read-only.md) | Initial consumption is read-only |
| [0018](../../adr/0018-central-instance-owns-publication.md) | Central Studio Server owns publication; Workspaces are drafts |
| [0019](../../adr/0019-approval-binds-content-and-reviewer.md) | Approval binds to definition hash and authorized non-proposer reviewer |
| [0020](../../adr/0020-releases-are-immutable.md) | Releases are immutable; consumers run the Active Release only |
| [0021](../../adr/0021-risk-derives-from-parsed-sql.md) | Risk derives from parsed SQL |
| [0022](../../adr/0022-consumer-identity-and-access-bindings.md) | Consumer identity and Access Bindings enforced per call |
| [0023](../../adr/0023-http-and-mcp-share-one-execution-path.md) | HTTP and MCP share one execution path with Invocation Records |
| [0024](../../adr/0024-governance-shows-enforced-state-only.md) | Governance screens show enforced state only |

Unchanged: ADR-0006 (platform data source accounts), ADR-0007 (unified error codes), ADR-0012 (system role source), ADR-0014 (Definition Files + one Kernel), ADR-0015 (Edit Lock, drafting only).

## Architecture

```mermaid
flowchart LR
  subgraph Drafting["Drafting (untrusted)"]
    WS["Workspace: Definition Files"]
    LK["Local Kernel: validate, analyze, Edit Lock"]
    CLI["dataapi CLI"]
    WS --> LK
    CLI --> LK
  end

  subgraph Server["Studio Server (trusted, one logical instance)"]
    AUTH["Identity"]
    PUB["Publication Service: candidates, approvals, releases"]
    EXE["Execution Service"]
    META[("Metadata Store")]
    HTTPC["HTTP consumer adapter"]
    MCPC["MCP adapter"]
    WB["Workbench + management API"]
    PUB --> META
    EXE --> META
    HTTPC --> EXE
    MCPC --> EXE
    WB --> PUB
    AUTH --> PUB
    AUTH --> EXE
  end

  DS[("Business data source, read-only platform account")]
  CLI -- "propose / debug (author token)" --> PUB
  EXE --> DS
  SYS["Business system"] --> HTTPC
  AGT["Consumer Agent"] --> MCPC
```

Module boundaries (Node, CommonJS, same repository):

| Module | Responsibility | Notes |
|---|---|---|
| `src/kernel/` | Pure definition logic: load, validate, analyze SQL, hash, risk, diff | No I/O beyond reading a bundle; shared by CLI and server |
| `src/kernel/sql/` | Dialect parsing, placeholder extraction, statement classification | New; ADR-0021 |
| `src/server/identity/` | Authenticate humans, authors, consumers; resolve roles | New |
| `src/server/publication/` | Candidates, Approval Records, releases, activation, rollback | New; replaces local `review.json` authority |
| `src/server/execution/` | Binding check, param binding, query execution, field filtering, Invocation Records, rate limit | New |
| `src/server/datasource/` | Connection pools for registered data sources, read-only session setup | New; one dialect driver |
| `src/server/store/` | Metadata Store interface + implementation | New |
| `src/server/http/` | Management API (workbench), consumer routes | Replaces `src/serve/server.js` routing for server mode |
| `src/server/mcp/` | MCP Streamable HTTP endpoint | New |
| `src/cli/` | Local drafting commands + server-backed commands | Extended |

The existing `dataapi serve` local mode stays for drafting and demos. It is labelled "local, unverified" in the workbench and never executes real data.

## Definition File changes

New and changed keys. Validation rejects activation when required consumption keys are missing.

`api.yaml`

```yaml
id: customer-balances
name: Customer balances
description: >            # required for activation; becomes the MCP tool description
  Current ledger balance per customer account. Use for balance lookups, not for
  historical statements.
method: GET
operation: SELECT          # now a claim checked against parsed SQL
path: /customers/balances
owner: payments-data
dataSource: pg-payments    # required; must reference a registered data source id (replaces free-text `source`)
freshness: "Replicated from core ledger every 5 minutes"   # required for activation
limits:
  maxRows: 1000            # default 1000, hard cap 10000
  timeoutMs: 3000          # default 3000, max 10000 without approval (ADR-0013)
```

`params.yaml` gains `description` (required for activation) and optional constraints: `enum`, `min`, `max`, `pattern`, `maxLength`.

`fields.yaml` gains `description` (required for activation) and optional `sensitive: true`. `permission: Allowed | Denied` remains and sets maximum exposure.

`security`, `cache`, `schema`, and `group` remain informational in this version.

## SQL analysis (ADR-0021)

Implemented in `src/kernel/sql/` with a dialect-aware parser (candidate: `node-sql-parser`, which covers PostgreSQL, MySQL, T-SQL; final choice follows the pilot dialect).

Analysis output, stored on every candidate and release:

```json
{
  "dialect": "postgresql",
  "statementType": "SELECT",
  "isReadOnly": true,
  "tables": ["public.accounts", "public.customers"],
  "placeholders": ["customer_id", "as_of"],
  "hasWhere": true,
  "outputColumns": ["account_id", "customer_name", "balance"]
}
```

Validation rules (all produce `SQLAPI_SQL_REJECTED` or `SQLAPI_VALIDATION_FAILED` with a precise message):

1. Parse fails for the data source dialect: blocked.
2. More than one statement: blocked.
3. `statementType` differs from declared `operation`: validation failure.
4. Placeholders: every `:name` declared in `params.yaml`, every declared param used. `::type` casts are not placeholders.
5. Data-modifying statement or data-modifying CTE: classified as write; activation blocked (ADR-0017).
6. `outputColumns`, when statically resolvable (no `*`), must equal `fields.yaml` names. `SELECT *` is rejected for consumption.

Placeholder rewriting converts `:name` to the driver's positional form at execution. Values are always bound.

## Risk rules (refines ADR-0004)

Computed on the server for each candidate against the current Active Release. Default outcome is approval-free.

| Rule | Trigger | Outcome | Approver role |
|---|---|---|---|
| R1 Write statement | `isReadOnly = false` | Block activation | none |
| R2 Sensitive exposure | A field with `sensitive: true` is `Allowed` and was not exposed in the Active Release | Approval | reviewer |
| R3 Breaking contract | Active bindings exist and the candidate removes a field, changes a field or param type, adds a required param, or changes `method`/`path` | Approval | API Administrator |
| R4 Data source change | `dataSource` differs from Active Release | Approval | platform admin |
| R5 Elevated limits | `timeoutMs > 10000` or `maxRows > 10000` | Approval | platform admin |
| R6 New tables | `tables` includes a table not referenced by the Active Release | Warning | none |

Risk rules live in one Kernel module and are covered by table-driven tests. Configurable policy (enable, change outcome, change role) is stored on the server; the defaults above ship as code.

## Publication model (ADR-0018, 0019, 0020)

### Entities

```mermaid
erDiagram
  SQL_API ||--o{ CANDIDATE : has
  SQL_API ||--o{ RELEASE : has
  SQL_API ||--o| RELEASE : "active release"
  CANDIDATE ||--o{ APPROVAL_RECORD : receives
  CANDIDATE ||--o| RELEASE : "becomes"
  RELEASE ||--o{ INVOCATION_RECORD : "executed as"
  CONSUMER ||--o{ ACCESS_BINDING : holds
  SQL_API ||--o{ ACCESS_BINDING : grants
  CONSUMER ||--o{ CREDENTIAL : authenticates
  ACCESS_BINDING ||--o{ INVOCATION_RECORD : authorizes
```

| Entity | Key fields |
|---|---|
| SQL API | `id`, `ownerTeam`, `activeReleaseNo` |
| Candidate | `id`, `apiId`, `definitionHash`, `definition` (all four files, verbatim), `analysis`, `risk` (matched rules), `baseReleaseNo`, `proposedBy`, `proposedVia` (cli/web), `state`, `createdAt` |
| Approval Record | `candidateId`, `definitionHash`, `reviewer`, `role`, `rules` (ids satisfied), `decision` (approve/request-changes), `comment`, `at` |
| Release | `apiId`, `releaseNo`, `candidateId`, `definitionHash`, `definition`, `analysis`, `approvals[]`, `activatedBy`, `activatedAt` — immutable |
| Activation Event | `apiId`, `fromReleaseNo`, `toReleaseNo`, `kind` (publish/rollback), `actor`, `at` |

### Candidate state

```mermaid
stateDiagram-v2
  [*] --> Proposed: propose (server recomputes hash, validates, analyzes, evaluates risk)
  Proposed --> Blocked: validation failure or blocking rule
  Proposed --> Ready: no approval required
  Proposed --> AwaitingApproval: approval required
  AwaitingApproval --> Ready: all required approvals recorded for this hash
  AwaitingApproval --> ChangesRequested: reviewer requests changes
  Ready --> Released: activate (base release still current)
  Ready --> Stale: another release activated first
  AwaitingApproval --> Stale: another release activated first
  ChangesRequested --> [*]
  Blocked --> [*]
  Stale --> [*]
  Released --> [*]
```

Rules:

- `propose` takes Definition File contents from the author's Workspace. Client-sent hash is ignored; the server computes it with the Kernel's `definitionHash`.
- Proposing identical content to an existing open candidate returns that candidate (idempotent).
- Approve: reviewer must not equal `proposedBy`; reviewer must hold the role each satisfied rule requires; record stores `definitionHash`.
- Activate: requires `state = Ready`, `baseReleaseNo == activeReleaseNo` (else `SQLAPI_RELEASE_BASE_STALE`), approvals referencing the same hash. Creates Release `n+1`, sets Active Release, writes Activation Event. Only Developer Owners of the API (or platform admin) may activate.
- Rollback: `activate` of an existing release number. Re-evaluates the release against current policy using its stored analysis; if newly required approvals are missing, returns `SQLAPI_PUBLISH_NEEDS_APPROVAL`. Never touches Workspaces or data.

### Local Kernel changes

- [`saveDefinition`](../../../src/kernel/index.js) clears `approved` and `changesRequested` on any content change, and `approve` records `approvedHash`; `publish` compares it with the current hash. This is M0 and fixes the current bypass in local demos.
- [`computeRisk`](../../../src/kernel/index.js) is replaced by the shared risk module operating on SQL analysis.
- [`rollback`](../../../src/kernel/index.js) in local mode stops overwriting Definition Files; it restores into a new draft only when the user passes `--restore-draft`.
- Local `approve`, `publish`, `rollback`, `schedule` print `local, unverified` and are hidden from skills once server mode exists.

## Identity (ADR-0022, ADR-0012)

| Principal | Authenticates with | Used for |
|---|---|---|
| Person (workbench) | OIDC against enterprise IdP; fallback: platform-local account with password + session | Review, activate, admin |
| Author token | Personal access token issued to a person, scope `author` | CLI `propose`, `debug` from Workspaces, including on behalf of an Authoring Agent |
| Consumer | Consumer credential (opaque bearer token, `dapi_` prefix, stored as SHA-256), scope `consume` | HTTP and MCP calls |

Roles: `developer-owner` (per API owner team), `reviewer`, `api-admin`, `platform-admin`. A consumer has a `kind`: `system`, `agent`, or `person`. Agent consumers record the responsible person but receive no authoring or approval rights.

Credentials: shown once at issue, revocable, optional expiry, last-used timestamp. The `x-dataapi-actor` header is ignored in server mode.

## Execution Service

Request pipeline, identical for both channels:

1. **Authenticate** consumer credential → consumer, or `SQLAPI_UNAUTHENTICATED` (401).
2. **Resolve API** by route (HTTP) or tool name (MCP) → Active Release, or `SQLAPI_NO_ACTIVE_RELEASE` (404).
3. **Authorize** active, unexpired Access Binding for (consumer, API, environment), or `SQLAPI_FORBIDDEN` (403).
4. **Rate limit** per binding (default 100/min, ADR-0013), token bucket in process, or `SQLAPI_RATE_LIMITED` (429, `retry: true`, `retryAfterMs`).
5. **Validate params** against `params.yaml` types and constraints; reject unknown params; or `SQLAPI_PARAM_INVALID` (400) listing each failing param.
6. **Resolve fields**: requested fields must be subset of `release Allowed ∩ binding.allowedFields`, else `SQLAPI_FIELD_DENIED` (403). No request → that intersection; `meta.omittedFields` lists everything excluded.
7. **Execute** on a pooled connection with the data source's platform account:
   - read-only transaction (`BEGIN READ ONLY` or dialect equivalent),
   - statement timeout = `limits.timeoutMs`,
   - fetch at most `maxRows + 1` rows; if exceeded, return `maxRows` and `meta.truncated: true`.
   - Errors map to `SQLAPI_TIMEOUT` (504, retry), `SQLAPI_DATASOURCE_UNAVAILABLE` (503, retry), `SQLAPI_EXECUTION_FAILED` (500, no driver text leaked to consumer; full text in server log under trace ID).
8. **Check contract**: result column names/types must match release fields, else `SQLAPI_CONTRACT_MISMATCH` (500).
9. **Project** to resolved fields.
10. **Record** one Invocation Record (always, including failures from step 2 onward; step 1 failures go to a security log without consumer identity).

### HTTP consumer channel

- Base: `https://<studio-server>/svc`. Route = `method` + `/svc` + release `path`. GET reads params from query string; POST reads a JSON body. `source` in `params.yaml` must agree with the method.
- Header: `Authorization: Bearer dapi_...`. Optional `X-Request-Id` is echoed and stored.
- Success:

```json
{
  "data": [{ "account_id": "a8f3...", "balance": "1250.75" }],
  "meta": {
    "api": "customer-balances",
    "release": 7,
    "rowCount": 1,
    "truncated": false,
    "omittedFields": ["customer_tax_id"],
    "freshness": "Replicated from core ledger every 5 minutes",
    "traceId": "4f9c2a1b"
  }
}
```

- Failure (ADR-0007): `{ "code", "message", "traceId", "details", "retry" }` with the HTTP status listed above.
- `GET /svc/_catalog` returns APIs the consumer is bound to, with descriptions and schemas (discovery only).

### MCP channel

- Endpoint: `https://<studio-server>/mcp`, MCP Streamable HTTP transport, bearer consumer credential.
- `tools/list`: one tool per API the consumer has an active binding for.
  - `name`: API id with `-` replaced by `_` (e.g. `customer_balances`).
  - `description`: `api.yaml description` + freshness + row limit.
  - `inputSchema`: JSON Schema from `params.yaml` (types, `required`, constraints, descriptions) plus optional `fields` array enum of permitted fields.
  - `outputSchema`: object with `data` array of permitted fields and `meta`.
- `tools/call`: runs the same pipeline; returns `structuredContent` (same shape as HTTP success) and a text JSON copy. Failures return `isError: true` with `{ code, message, traceId, retry }`.
- Tool list changes when bindings or Active Releases change; the server emits `notifications/tools/list_changed` to connected sessions.

### Invocation Record

```json
{
  "id": "inv_01J...",
  "traceId": "4f9c2a1b",
  "at": "2026-11-02T08:15:30.120Z",
  "consumerId": "sys-order-center",
  "consumerKind": "system",
  "bindingId": "bind_...",
  "apiId": "customer-balances",
  "releaseNo": 7,
  "channel": "http",
  "paramHash": "hmac-sha256:...",
  "fieldsReturned": ["account_id", "balance"],
  "rowCount": 1,
  "truncated": false,
  "outcome": "OK",
  "durationMs": 42,
  "requestId": "client-123"
}
```

`paramHash` uses an HMAC with a server secret over canonicalized params, so identical calls are correlatable without storing values. Retention: 90 days detail, 1 year daily aggregates (ADR-0013).

## Server-side Debug Run

`dataapi api debug <id> --server` and the workbench Debug tab send current draft content to `POST /manage/apis/{id}/debug`. The server validates, analyzes, and executes it with the pipeline from step 5, with these differences:

- Caller is an author token or person session with `developer-owner` on the API; no consumer binding needed.
- `maxRows` capped at 20, timeout capped at 3000 ms.
- Field filtering uses `fields.yaml` maximum exposure; `sensitive` fields are masked as `"***"` unless the caller is platform admin.
- Recorded as an Invocation Record with `channel: "debug"`.

Local `dataapi api debug` without `--server` returns validation and analysis only and states that no data was executed. The fixed sample rows and `"74 ms"` in the current Kernel are removed.

## Management API (workbench and CLI, server mode)

All under `/manage`, session or author token required. Kernel errors keep ADR-0007 shape.

| Method + path | Purpose | Role |
|---|---|---|
| `GET /manage/apis` | Catalog with active release, owner, open candidates | any person |
| `GET /manage/apis/{id}` | Active release, history, bindings summary | any person |
| `POST /manage/apis/{id}/candidates` | Propose Definition File contents | developer-owner |
| `GET /manage/candidates?state=AwaitingApproval` | Review inbox | reviewer, api-admin, platform-admin |
| `GET /manage/candidates/{cid}` | Diff vs base release, analysis, matched rules | any person |
| `POST /manage/candidates/{cid}/approve` / `request-changes` | Record decision for this hash | per rule |
| `POST /manage/candidates/{cid}/activate` | Create release and activate | developer-owner |
| `POST /manage/apis/{id}/activate` `{ releaseNo }` | Rollback | developer-owner |
| `POST /manage/apis/{id}/debug` | Server Debug Run | developer-owner |
| `GET/POST/DELETE /manage/consumers`, `/manage/consumers/{id}/credentials` | Consumers and credentials | api-admin |
| `GET/POST/PATCH /manage/bindings` | Access Bindings | api-admin |
| `GET /manage/invocations?api=&consumer=&outcome=` | Invocation log | developer-owner (own APIs), api-admin |
| `GET/POST /manage/datasources` | Register data source (credentials write-only) | platform-admin |

## CLI changes

Server target from `studio.yaml` `server:` or `--server`, author token from `DATAAPI_TOKEN`.

| Command | Mode | Change |
|---|---|---|
| `dataapi api validate <id>` | local | Adds SQL analysis and consumption-key checks |
| `dataapi api propose <id>` | server | New. Sends Definition Files; prints candidate id, hash, matched rules, state |
| `dataapi api debug <id> --server` | server | New real execution path |
| `dataapi candidate show <cid>` / `list` | server | New |
| `dataapi api activate <cid>` / `rollback <id> --to <n>` | server | Replace local publish/rollback in skills |
| `dataapi api approve` / `request-changes` | server | Reviewer token; local variants print `local, unverified` |
| `dataapi lock ...` | local | Unchanged (ADR-0015) |

Skills (`skills/author-sql-api`, `debug-run`, `publish-review`) are updated to: edit files → `validate` → `debug --server` → `propose` → stop. Agents do not approve or activate.

## Workbench changes

Builds on the [workbench IA](2026-08-19-workbench-ia-design.md).

- Workbench home: review inbox from server candidates; my open candidates; recent activations and rollbacks; failing invocations on my APIs (last 24 h).
- SQL API tabs: Overview (active release, freshness, bindings count, 7-day calls/error rate), Author (local draft, unchanged), Debug (server execution), Publish Review (candidate diff vs base, hash, analysis, matched rules, approvals with reviewer and role), Releases (history, rollback), Access (bindings), Invocations.
- Governance: Consumers & credentials, Access Bindings, Data Sources, Risk policy (read-only view of active rules). Package registry and CRUD policy screens labelled "not enforced in this version" (ADR-0024).
- Mode banner: `Server: <url>` or `Local, unverified`.

## Metadata Store

Behind a `Store` interface (`candidates`, `releases`, `approvals`, `activations`, `consumers`, `credentials`, `bindings`, `invocations`, `datasources`, `policy`). Default implementation: a dedicated PostgreSQL database for the Studio Server, separate from any business data source. Migrations are plain SQL files run at startup. A SQLite implementation is permitted for tests and single-user evaluation only.

Data source credentials are encrypted at rest with a server key from the environment and are never returned by any API.

## Error codes

New codes added to [`errors.js`](../../../src/kernel/errors.js) and the error catalog:

| Code | HTTP | Retry |
|---|---|---|
| `SQLAPI_UNAUTHENTICATED` | 401 | no |
| `SQLAPI_FORBIDDEN` | 403 | no |
| `SQLAPI_FIELD_DENIED` (existing) | 403 | no |
| `SQLAPI_PARAM_INVALID` | 400 | no |
| `SQLAPI_SQL_REJECTED` | 400 | no |
| `SQLAPI_NO_ACTIVE_RELEASE` | 404 | no |
| `SQLAPI_RATE_LIMITED` | 429 | yes |
| `SQLAPI_TIMEOUT` | 504 | yes |
| `SQLAPI_DATASOURCE_UNAVAILABLE` | 503 | yes |
| `SQLAPI_EXECUTION_FAILED` | 500 | no |
| `SQLAPI_CONTRACT_MISMATCH` | 500 | no |
| `SQLAPI_APPROVAL_STALE` | 409 | no |
| `SQLAPI_SELF_APPROVAL` | 403 | no |
| `SQLAPI_RELEASE_BASE_STALE` | 409 | no |

`SQLAPI_PUBLISH_NEEDS_APPROVAL` keeps its meaning and moves to 409.

## Milestones

Each milestone ends green on `npm test` plus its listed acceptance tests.

| # | Scope | Acceptance |
|---|---|---|
| M0 | Local Kernel fixes: approval cleared on content change, `approvedHash` check, rollback no longer overwrites drafts, Debug Run labelled sample-only | Test: approve → edit SQL → publish high-risk fails with `SQLAPI_APPROVAL_STALE`. Test: rollback leaves Definition Files untouched |
| M1 | `src/kernel/sql/` analysis, consumption keys in validation, risk module R1–R6 | Table tests: `operation: SELECT` with `DELETE` SQL fails; undeclared placeholder fails; data-modifying CTE classified write; `SELECT *` rejected for consumption |
| M2 | Studio Server skeleton: Store, identity (local accounts + tokens), Publication Service, management API, CLI `propose`/`activate`/`rollback` | Tests: proposer cannot approve; approval for hash A does not activate hash B; stale base rejected; rollback re-points without touching Workspace; editing a Workspace after activation does not change the release |
| M3 | Data source registry + one dialect driver, Execution Service, server Debug Run | Integration tests against a containerized database: params bound (injection attempt in a param returns no extra rows); timeout → `SQLAPI_TIMEOUT`; write SQL never executes even if analysis is bypassed in test (read-only transaction rejects) |
| M4 | Consumers, credentials, Access Bindings, HTTP consumer channel, Invocation Records, rate limit | Tests: no binding → 403; field outside binding → `SQLAPI_FIELD_DENIED`; default response lists `omittedFields`; every call writes exactly one Invocation Record without result values |
| M5 | MCP channel | Test with an MCP client: tool list shows only bound APIs; schemas match definitions; tool error carries code and trace ID; binding revoke removes tool after `list_changed` |
| M6 | Workbench screens for server mode, ADR-0024 labels, skills update | Playwright: review inbox → approve → activate → invocation appears |
| M7 | Pilot | Completion evidence below |

M0 and M1 need no server and can start immediately.

## Pilot completion evidence

Taken from the direction brief; the MVP is not "applied" until all hold:

- A named internal owner and a real consuming workflow.
- A published service executes against an authorized real data source with parameterized input.
- One business-system consumer and one Consumer Agent use that service with individually enforced bindings.
- Unauthorized data access and unauthorized activation are denied by the platform, independent of agent instructions.
- Editing a draft cannot alter the Active Release; changed content cannot use a previous approval.
- Expected business results and explicit failure behaviour are checked against agreed examples.
- Rollback and its limits (definitions only, not data) are demonstrated.
- Delivery and maintenance effort are compared with the team's current approach.

## Testing strategy

- Kernel and SQL analysis: `node --test`, table-driven, no I/O.
- Server: `node --test` with the in-memory or SQLite Store for publication and identity logic; PostgreSQL Store covered by a smaller contract suite.
- Execution: integration suite against a disposable database container seeded with fixtures; skipped with a clear message when Docker is unavailable, required in CI.
- MCP: protocol-level tests using the official MCP TypeScript SDK client.
- Security regression list kept as named tests: self-approval, stale approval, stale base, header spoofing ignored, write via CTE, injection via param, field outside binding, revoked credential.

## Open decisions

| Decision | Needed by | Recommendation |
|---|---|---|
| Pilot team, service, and consuming workflow | M3 | Pick a read-heavy lookup currently served by a hand-written Java endpoint |
| Data source dialect | M3 | Whatever the pilot service uses; PostgreSQL if free choice |
| Identity provider | M2 (fallback), M6 (OIDC) | Start with platform-local accounts and tokens; add OIDC when the IdP client is approved |
| Metadata Store hosting | M2 | Dedicated PostgreSQL database on the platform team's existing infrastructure |
| Target MCP clients for the pilot agent | M5 | One internal agent framework plus one desktop client for manual verification |
| Environments (dev/prod) per binding | M4 | Single `prod` environment in the pilot; field kept in the schema |
