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
