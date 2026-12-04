# ADR-0038: Unified Capability IR and Executor SPI

## Context

DataAPI Studio exposes published capabilities across multiple surfaces: HTTP
routes (`/svc/...`), MCP (`tools/list` and `tools/call`), and consumer-scoped
OpenAPI 3.1 catalogs (ADR-0023, ADR-0036). Previously, each surface read raw
release definition shapes independently (`definition.api`, `definition.params`,
`definition.fields`, `definition.sql`), duplicating parameter schema mapping,
field permission intersection, tool naming, limit clamping, and freshness
formatting. Meanwhile, execution assumed a direct `datasources.executeQuery(...)`
SQL call inside `ExecutionService`, leaving no clean seam for future capability
kinds (`sql-write`, `http-upstream`, `python-transform`) or unified dry-run and
debug modes.

## Decision

1. **Unified `CapabilityIR` as the single source of truth (`src/core/contract/`).**
   Every published release (or draft definition) compiles through
   `compileCapabilityIR(apiId, release, options)` into an immutable, normalized
   `CapabilityIR` contract before any surface projects it:
   - **Identity & naming:** canonical `apiId` (lowercase dashed) and deterministic
     `toolName` (`apiId.replace(/-/g, "_")`, reversible per ADR-0036), `releaseNo`,
     `definitionHash`, `environment` (`dev` | `test` | `prod`), `name`, and
     `description`.
   - **Kind & side-effect classification:** `kind` is one of `"sql-read"`,
     `"sql-write"`, `"http-upstream"`, or `"python-transform"`. `sideEffect`
     is `"read"`, `"dry-run-write"`, or `"write"`, derived from the capability
     kind and SQL operation so callers and policies reason over one vocabulary.
   - **Normalized parameters & fields:** `params` (`CapabilityParamSpec[]`) carry
     typed parameter metadata, source (`path` | `query` | `body`), required
     flags, and validated constraints (`enum`, `min`, `max`, `maxLength`,
     `pattern`). `fields` (`CapabilityFieldSpec[]`) normalize release-level
     field permissions (`Allowed` -> `"allow"`, `Denied` -> `"deny"`, with
     `"mask"` reserved for future column masking).
   - **Runtime envelope:** clamped `limits` (`timeoutMs`, `maxRows`),
     `freshness`, backend/target metadata (such as `dataSource` and SQL text for
     `"sql-read"`), and optional `remediation` (`AgentRemediation`) hints.

2. **Projections derive from `CapabilityIR` + effective binding.**
   - `projectEffectiveFields(ir, bindingAllowedFields)` computes the runtime
     intersection of release-permitted fields (`policy !== "deny"`) and the
     consumer binding's `allowedFields` allowlist (empty grants nothing),
     producing both permitted and omitted fields. `Denied` fields never appear
     in consumer-facing schemas or descriptions.
   - `projectMcpTool(ir, bindingAllowedFields)` builds the MCP tool definition
     from the IR: `name`, `description` (including freshness and max-rows note),
     `inputSchema` (parameter constraints plus optional `fields` projection
     enum), and a typed `outputSchema` whose `data` array items carry typed
     `properties` and `description` for permitted fields alongside `meta`.
   - HTTP routes, OpenAPI projections, and server debug runs converge on the
     same IR rather than re-interpreting raw definition YAML/JSON.

3. **Pluggable `CapabilityExecutor` SPI in the Data Plane (`src/data-plane/executors/`).**
   Execution dispatches through an `ExecutorRegistry` keyed by `CapabilityKind`
   (`"sql-read"` as the initial default executor, with SPI slots for
   `"sql-write"`, `"http-upstream"`, and `"python-transform"`):
   - Every executor implements a uniform `execute(context)` contract receiving
     `ExecutionContext` (`capability` / `kind`, `mode`: `"consume"` | `"debug"` |
     `"dry-run"`, `environment`, `params`, `limits`, `traceId`, `actor`/`consumer`)
     and returning `ExecutionOutcome`.
   - Cross-cutting governance — authentication, active release resolution,
     binding authorization, rate limiting, parameter validation, field
     projection, limit clamping, invocation logging, and audit — stays in the
     control/execution orchestrator (`ExecutionService`), while backend-specific
     environment isolation and invocation live inside the executor.
   - `"sql-read"` verifies datasource environment parity (ADR-0030) before
     calling `datasources.executeQuery(...)`. Future `"sql-write"`,
     `"http-upstream"`, and `"python-transform"` (ADR-0002, ADR-0003)
     executors plug into the same registry without duplicating auth, rate
     limits, or audit trails.

## Consequences

- MCP `tools/list` gains a typed `outputSchema` derived from the exact same
  field intersection that `tools/call` and HTTP enforce, eliminating schema
  drift between runtime projection and tool metadata.
- Adding a new capability kind or projection surface requires implementing one
  executor or projection function over `CapabilityIR`, rather than modifying
  every transport adapter.
- Unrecognized capability kinds fail closed in `ExecutorRegistry` instead of
  falling back to raw SQL execution.
