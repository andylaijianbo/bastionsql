# ADR-0025: Embedded SQLite as Default Single-Node Store

## Context

Previous architecture specifications (ADR-0017) designated PostgreSQL as the target persistent data store for the DataAPI Studio Server. However, in local pilot environments, standalone edge deployments, and developer workstations, requiring an external PostgreSQL instance adds operational overhead and friction.

Node.js v22 introduces `node:sqlite` as a standard, high-performance embedded database module.

## Decision

1. **Default Persistence**: The DataAPI Studio Server defaults to an embedded SQLite database (`dataapi.sqlite`) using `node:sqlite`.
2. **Interface Abstraction**: The Store interface (`apis`, `candidates`, `approvals`, `releases`, `activations`, `consumers`, `credentials`, `bindings`, `invocations`, `datasources`, `accounts`, `authorTokens`, `auditEvents`) remains strictly uniform between `createMemoryStore()` and `createSqliteStore()`.
3. **Node.js Engine Prerequisite**: `package.json` specifies `"engines": { "node": ">=22.0.0" }`. At runtime, the server verifies `node:sqlite` support and fails fast if unsupported.
4. **Architectural Trade-offs & Limitations**:
   - **Single-Process Execution**: SQLite operates within the server process; it does not support horizontal multi-replica clustering with concurrent write transactions.
   - **Concurrency Model**: High read concurrency is supported; write operations are serialized by SQLite's WAL mode and table locks.
   - **Secret Encryption**: Passwords and connection secrets are encrypted at rest using AES-256-GCM before writing to SQLite tables (ADR-0023).
5. **Migration Path to PostgreSQL**:
   - When scaling from pilot to multi-cluster production, the Store interface implementation can be swapped to a PostgreSQL-backed store without breaking or altering any server, identity, publication, or execution domain services.

## Revision (2026-10-04, ADR-0026)

ADR-0026 supersedes the deployment target of this decision while keeping its
development story:

1. **PostgreSQL 16+ is the production store.** SQLite stays the development and
   single-node pilot store; the in-memory store is test-only or an explicitly
   requested temporary mode. A production deployment must not silently fall
   back to SQLite or memory.
2. **The Store interface gained an explicit transaction boundary.** Every peer
   implementation provides `transaction(fn)` plus `kind`, and a persistent
   backend additionally provides `schemaVersion`, `isMigrated()` and `close()`.
   Management changes and their audit records must commit or roll back
   together on every backend.
3. **Production storage requires versioned migrations, real referential
   integrity, encrypted connection settings, append-only release history and
   controlled retention deletion.** Those are specified in ADR-0026 and are not
   optional for a production backend.
4. **Interface uniformity is enforced by one shared contract.** A single
   behavioural suite runs unchanged against memory, SQLite and PostgreSQL;
   backend-specific expectations and skips are not an accepted way to make it
   pass.

## Revision (2026-10-05, review-106)

The server factory and the CLI now implement the ADR-0026 target, so the
"default persistence" wording above is historical:

1. **The configured default store type is `postgres`.** A run with no store
   section uses PostgreSQL and requires a connection URL in
   `DATAAPI_STORE_PG_URL` (the name is configurable through `store.urlEnv`).
   A missing URL is a hard failure — there is no SQLite or in-memory fallback
   and no `NODE_ENV` shortcut.
2. **SQLite and memory are explicit selections**, which is what keeps the
   development story of this ADR: `store: { type: "sqlite", path: ... }` (or
   `dataapi server start --db <file>`) for a single-node pilot, and
   `store: { type: "memory" }` (or `--ephemeral`) for a temporary, test-only
   run. The in-memory store is never chosen implicitly.
3. **Startup awaits readiness.** `createStudioServer` still constructs
   synchronously, but `listen()` awaits the store's `ready` promise and the
   real migration version before binding, and retention only starts after that
   gate. A failed initialisation releases the store's own pool and datasources
   and never occupies the listen port.
