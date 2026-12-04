# ADR-0040: Agentic Discovery, Authoring MCP Separation, Runtime Guardrails, and Extended Executors

## Context

Phase 1 ([ADR-0038](0038-unified-capability-ir-and-executor-spi.md) and [ADR-0039](0039-studio-server-single-authority-and-typescript-migration.md)) established `CapabilityIR` as the single contract source, the `CapabilityExecutor` SPI, modular `src/surfaces/` HTTP routing with `--role=all|control|data`, and a typed `EventBus` over Node 22 native erasable TypeScript.

To operate as an enterprise-grade Agentic API Platform across Phases 2–4, DataAPI Studio must solve four remaining agent-scale and safety gaps:

1. **Context-window bloat and opaque errors in Consumer MCP**: Returning dozens or hundreds of full tool schemas on every `tools/list` saturates agent context windows, while raw error messages lack machine-actionable recovery hints.
2. **Authoring vs. Consumption privilege separation**: AI coding/authoring agents need MCP tools to inspect datasource schemas, validate SQL definitions, run debug queries, and propose candidates without receiving consumer data credentials or gaining self-approval/activation authority ([ADR-0016](0016-ai-authoring-and-consumption.md), [ADR-0019](0019-approval-binds-content-and-reviewer.md)).
3. **Delegated user context & runtime blast-radius protection**: Consumer agents acting on behalf of end users need verifiable On-Behalf-Of (OBO) identity propagation without parameter spoofing, deterministic field masking beyond binary allow/deny, byte-bounded paginated payloads, and protection against tight retry loops.
4. **Non-read capability execution**: The `ExecutorRegistry` needs concrete `"http-upstream"` and `"sql-write"` executors alongside `"sql-read"` without duplicating SSRF protections, write impact gating, or audit trails.

## Decision

1. **Progressive Consumer MCP Discovery, MCP Resources, and Structured Remediation (`src/data-plane/discovery/`, `src/core/errors/`, `src/server/mcp/index.ts`).**
   - **MCP Resources**: Consumer MCP advertises `resources: { listChanged: true }` alongside `tools: { listChanged: true }` and implements `resources/list` and `resources/read` for:
     - `dataapi://catalog/summary` — compact summary of APIs permitted by the caller's active, unexpired Access Bindings.
     - `dataapi://apis/{apiId}/contract` — full `CapabilityIR`-derived contract, permitted fields, and typed schemas for a bound API.
   - **Progressive Discovery Mode**: `handleMessage` accepts `discoveryMode` (`"direct"` | `"progressive"`), `toolset` domain filtering, `agentSessionId`, and `maxResponseBytes`.
     - In `"progressive"` mode (selected explicitly or when bound APIs exceed `progressiveThreshold`), `tools/list` returns three compact meta-tools: `dataapi_discover_apis`, `dataapi_describe_api`, and `dataapi_invoke_api`.
     - `tools/call` always accepts both direct bound tool names and the three meta-tools so clients can migrate seamlessly.
   - **Agent Error Remediation**: `buildAgentRemediation(code, details)` (`src/core/errors/remediation.ts`) attaches `{ code, retryable, action, remediationHint, details }` to MCP `tools/call` error results while preserving `isError: true`, `content[0].text` (`${code}: ${message} (Trace: ${traceId})`), and [ADR-0007](0007-unified-error-codes.md) error codes.

2. **Dedicated Authoring MCP Surface (`/mcp-author`, `src/control-plane/authoring/`).**
   - `/mcp-author` is mounted exclusively on the Control Plane (`control` or `all` role; returns `404` on `--role=data`), isolated from `/mcp` on the Data Plane.
   - Authentication accepts **only** author/person tokens (`identity.authenticateAuthorToken`) or verified human actor sessions and explicitly rejects `dapi_` consumer credentials (`SQLAPI_UNAUTHENTICATED` / `SQLAPI_FORBIDDEN`).
   - All authoring actions pass through centralized `authorize()` (`src/server/authorization/index.ts`, [ADR-0037](0037-authorization-table-and-scopes.md)), enforcing team isolation for `developer-owner`.
   - `/mcp-author` exposes strictly six authoring-safe tools: `author_list_datasources`, `author_inspect_schema` (read-only `information_schema` / adapter introspection returning zero credentials), `author_validate_definition` (`analyzeSql` + param validation + risk evaluation), `author_debug_api` (`ExecutionService.executeDebug`), `author_propose_candidate` (`proposedVia: "authoring_mcp"`), and `author_get_candidate_impact`.
   - `/mcp-author` **never** exposes `approve`, `activate`, or `rollback` tools, preserving human/reviewer separation of duties.

3. **On-Behalf-Of (OBO) Delegation & Anti-Spoofing (`src/data-plane/guardrails/`).**
   - `resolveOboContext` rejects any caller-supplied parameter starting with `__actor_` with `SQLAPI_PARAM_INVALID` so callers cannot forge actor context.
   - When `delegatedUser` is present, its `allowedFields` allowlist is intersected with the consumer Access Binding's `allowedFields` (narrowing access, never widening).
   - For declared `system` parameters, the runtime injects `__actor_id` and `__actor_team` exclusively from the verified `delegatedUser` context.

4. **Data Plane Runtime Guardrails (`src/data-plane/guardrails/`, `src/kernel/errors.js`).**
   - **Field Masking**: Capabilities declaring `exposure: "mask"` apply deterministic row transformation (`redact` -> `"***"`, `partial` -> preserved prefix/suffix with `"***"`, `hash` -> deterministic `sha256:` 12-hex prefix) after `Denied` columns are stripped, while `"allow"` fields pass unchanged.
   - **Payload Byte Budget & Cursor Pagination**: `enforcePayloadBudget(rows, { maxResponseBytes, cursor })` decodes an optional base64url numeric offset `cursor`, slices rows so `JSON.stringify(sliced).length <= maxResponseBytes`, returns `{ rows, truncated, byteLength, nextCursor }`, and fails closed with `SQLAPI_PAYLOAD_TOO_LARGE` when a single row exceeds a positive budget.
   - **Per-Session Loop Breaker**: When `agentSessionId` is supplied, `createLoopBreaker` tracks `(consumerId, agentSessionId, apiId, paramHash)` over a sliding window (`default: 8 calls / 10,000 ms`) and fails closed with `SQLAPI_LOOP_DETECTED` (`retry: false`) once exceeded.

5. **Extended Capability Executors (`src/data-plane/executors/`).**
   - **`http-upstream` (`kind: "http-upstream"`)**: Builds target URLs from `backend.baseUrl` + `backend.pathTemplate` with `encodeURIComponent` parameter substitution, validates target host and resolved IP against SSRF via `src/server/datasource/net.js` (blocking metadata/link-local addresses and disallowing loopback unless `allowPrivateNetworks` is enabled or the host is explicitly in `allowedHosts`), enforces `AbortSignal.timeout(timeoutMs)`, normalizes JSON array or `{ data: [...] }` responses, and slices to `maxRows`.
   - **`sql-write` (`kind: "sql-write"`)**: Supports `mode === "dry-run"` (returning `rows: []` plus `metadata.impactSummary` without mutating data) and `mode === "consume"` (requiring `idempotencyKey` and throwing `SQLAPI_APPROVAL_REQUIRED` when `estimatedRows > batchThreshold` without an `approvalTicketId`, aligning with [ADR-0010](0010-batch-write-audit-uses-summary-logs.md)).

## Consequences

- Consumer agents with large tool catalogs can discover capabilities progressively or via MCP Resources without exhausting token budgets, and receive actionable `remediation` hints when validation, permissions, payload size, or rate/loop limits trigger.
- Authoring agents gain safe schema discovery and pre-proposal validation on `/mcp-author` without crossing into consumer data execution or bypassing reviewer approval gates.
- All execution channels (HTTP `/svc/*`, Consumer MCP `/mcp`, and server Debug Runs) inherit masking, OBO anti-spoofing, payload budgeting, loop breaking, and extended executor safety through `ExecutionService` without duplicating governance logic.
- New error codes (`SQLAPI_LOOP_DETECTED`, `SQLAPI_PAYLOAD_TOO_LARGE`, `SQLAPI_APPROVAL_REQUIRED`) extend [ADR-0007](0007-unified-error-codes.md) and map cleanly to HTTP statuses and remediation metadata.
