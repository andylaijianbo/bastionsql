# ADR-0026: PostgreSQL as the Production Store

## Status

Accepted. The module was reviewed as an independent store; review-106 wired it
into the server factory, the configuration loader and the CLI, so PostgreSQL is
now the configured default store type. ADR-0025 is revised by this decision.

## Context

ADR-0025 made embedded SQLite the default single-node store and listed
PostgreSQL as the migration path for multi-cluster production. Productization
now needs a real shared store: several server instances must see the same
publications, credentials and audit history, management changes must commit or
roll back together, and history must not be silently rewritten.

SQLite cannot serve multiple hosts, and its single-connection write model
cannot express cross-instance atomicity. The in-memory store exists only for
tests and explicit temporary use.

## Decision

1. **Production persistence is PostgreSQL 16 or newer.** The store lives in
   `src/server/store/postgres.js` as `createPostgresStore(config)` and is a peer
   of `createMemoryStore()` / `createSqliteStore()`: identical namespaces,
   method names and result shapes.
2. **Synchronous construction with a `ready` promise.** Construction returns
   immediately so the existing synchronous server factory keeps working;
   every store method awaits `ready` (or uses the caller's transaction client)
   before touching the database, so no statement can run before migrations
   finish. Startup must await `ready` and must not listen when it rejects.
3. **Versioned, ordered migrations.** `src/server/store/migrations/` holds
   immutable descriptors. Versions must be unique and contiguous from 1, and
   the code schema version must match the registry maximum. A database newer
   than the build refuses startup. Recorded history must be exactly a
   contiguous prefix of the registry; a gap, an unknown old version, a renamed
   migration or a changed descriptor checksum refuses startup.
4. **Single-writer migration lock.** The whole migration run is one
   transaction that first takes a transaction-scoped advisory lock keyed by
   (namespace, schema). Concurrent startups therefore run exactly one set of
   migrations; the lock is released by COMMIT/ROLLBACK and a failed migration
   releases it while rolling back both its DDL and its recorded version.
5. **Real referential integrity.** Identity and reference columns carry real
   foreign keys with `ON DELETE RESTRICT`: candidates/api, approvals/candidate,
   releases/api, releases/candidate, activations/api, credentials/consumer,
   bindings/consumer, bindings/api and author_tokens/account. History is never
   cascade-deleted. Append-only history rows (`invocations`, `audit_events`)
   deliberately keep api/consumer/actor references without foreign keys so they
   survive the removal of a consumer and can name a future external actor.
6. **Database-enforced immutability.** `releases` rejects UPDATE and DELETE.
   `audit_events` and `invocations` reject UPDATE always and DELETE unless the
   retention marker is set inside the controlling transaction. The marker is
   transaction-local (`set_config(..., true)`), so it cannot be left enabled,
   and only the store's controlled retention path sets it. This is defence in
   depth: the deployment boundary is the database role (see below).
7. **Transactions.** `transaction(fn)` runs on a dedicated client with an
   `AsyncLocalStorage` context. Nested calls reuse the same client. Every store
   method uses the current transaction client when one is active. Management
   transactions are serialized on one transaction-scoped advisory lock per
   (namespace, schema); this bounds management write throughput to one
   transaction at a time by design and is what makes activation
   allocate-or-fail atomic across instances. A committed transaction's context
   is marked finished, so floating promises that outlive it cannot touch the
   released connection.
8. **Secrets.** Datasource connection settings are encrypted with
   AES-256-GCM before they are written (`connection_enc`). No list method and no
   HTTP response returns connection details; `describe()` and `poolStats()`
   never expose the URL, password or connection options. Driver errors are
   redacted before they reach a caller or a log.

   Configuration fields that reference an environment variable
   (`store.urlEnv`, `secrets.secretKeyEnv`, `secrets.paramHashKeyEnv`) accept a
   variable **name** only, validated against a strict identifier pattern at
   parse time. A URL or password pasted into one of them is rejected before any
   pool exists, and the error names the field without echoing the value
   (review-112).
9. **Stable driver-error mapping, never guessed.** A failure is classified only
   when it is a structured PostgreSQL server error (a SQLSTATE plus a severity)
   or a known socket failure code; those map to stable `KernelError` codes
   (unique/foreign-key/not-null → validation, unavailable → 503, statement
   timeout → 504, our immutability triggers → validation). Every other error is
   rethrown unchanged. A business error thrown by a transaction body keeps its
   identity even when its message contains "timeout" or its `code` merely looks
   like a SQLSTATE. Client-side query timeouts are not used, so timeouts always
   arrive as a real server SQLSTATE.
    Mapping happens **only at the query boundary** (the connect call and the
    statement call). Anything raised by caller code — an `up` migration body, a
    transaction callback — is rethrown exactly as raised, whatever fields it
    carries (a severity, a SQLSTATE-shaped code, a socket code). A real driver
    failure raised *inside* a callback was already mapped when the statement
    failed, so it still reaches the caller as a stable store error.
10. **Bounded connections, checks and shutdown.** The pool has a strictly
    validated ceiling and bounded connect / statement / idle-in-transaction
    budgets; an explicit zero, negative, fractional, string or oversized value
    is rejected instead of silently falling back, and a conflicting
    `config.X` / `pool.Y` pair is rejected. A schema longer than PostgreSQL's
    63-byte identifier limit is rejected, and an explicit empty schema is an
    error rather than a silent default to `public`. Checked-out clients get
    their own `error`/`end` guard, because pg-pool removes its idle listener
    while a client is in use. A pool `error` listener turns an idle connection
    loss into recorded (redacted) state and a dropped readiness flag instead of
    an unhandled exception. The readiness probe never overlaps itself and
    recovers when the database is reachable again.

    **Close is real, not a log line.** `close()` marks the instance closed,
    refuses every new operation, and drains within its deadline. When the
    deadline expires it aborts this instance's own in-flight work: transaction
    contexts are flagged so later statements in them are refused, and its
    checked-out clients are destroyed, which makes the server roll back their
    open transactions. A close that still cannot drain rejects; a rejection is
    never cached as success, so `close()` can be retried, and a repeated close
    after success is a no-op. Another instance's connections are never touched.
11. **A client-side deadline on every statement.** A server-side
    `statement_timeout` cannot bound a connection that finished the handshake
    and then stops answering, so each statement runs under a real client-side
    deadline (the same one the migrations use). On expiry the connection is
    treated as untrusted: it is destroyed, never returned to the pool, and a
    late reply cannot continue a migration, reach a COMMIT or restore
    readiness. Every statement — including plain reads, the readiness probe,
    BEGIN, the lock wait, COMMIT and ROLLBACK — holds an explicitly tracked
    lease, so `close()` can abort exactly this instance's work. After every
    `ready`/checkout the closed/aborted state is re-checked, and it is checked
    again after a transaction callback returns and before COMMIT. Failure state
    and background logs keep only a stable code, category and phase; raw driver
    text (which can carry SQL, parameters, tokens or connection details) is
    never stored or logged.
    **A closed store never starts work.** The closed flag is re-checked after a
    connection is acquired and before every statement, so calling `close()`
    immediately after construction cannot leave migrations running: no table is
    created and the pool is released. The only statement allowed past the guard
    is the controlled `ROLLBACK` that unwinds an already-open transaction.

## Checksum boundary

Recorded migration checksums cover the descriptor text (version, name and the
`up` implementation). They detect an accidental edit, a rename or a
renumbering of an already-applied migration. They are **not** a cryptographic
proof that the DDL executed on the server matches what is recorded: an actor
with DDL privileges can rewrite both the schema and the `schema_migrations`
row. Detecting that requires an external integrity check, which is out of
scope for this module.

## Migration and backup/restore (review-107/134/139/142/145)

Moving an existing SQLite deployment onto PostgreSQL, and protecting a
PostgreSQL deployment, are handled by `scripts/store-tools/` — a small CLI that
composes the accepted pieces instead of re-implementing them:

1. **migrate** reads the SQLite source with the accepted read-only export
   (`exportSqliteSnapshotReadOnly`, review-126/133) inside a dedicated Node
   child, then imports the validated snapshot into an empty PostgreSQL schema
   through the store's own `importSnapshot` (one transaction, empty target
   checked). The source is only ever opened `readOnly: true`; the durable file
   and any existing WAL stay byte-identical, and a failed or cancelled run never
   starts the import.
2. **Datasource ciphertext** is explicit: the target instance key must already
   decrypt the source material, or `--source-key-env` names the key that
   produced it so the tool re-encrypts under the target key. A wrong key is a
   refusal, never an empty connection.
3. **backup / restore** reuse the accepted `pg_dump`/`pg_restore` helpers
   (review-58/64/70/145). A backup targets one explicitly named database and
   refuses to overwrite an existing file; a restore requires a genuinely empty
   target and runs as one transaction, so a corrupted dump leaves no partial
   structure. Passwords travel only through the child's `PGPASSWORD`, and the
   instance secret key is never part of a dump — the key is restored
   independently.
4. **Bounded children with real closes.** Every child the tools spawn (the
   read-only export worker, the client-tool probe, `pg_dump`, `pg_restore`) is
   observed from spawn time: the async `error` and the real `close` are recorded
   separately, one absolute close grace bounds the whole wind-down, and a
   settlement that cannot confirm the close is a failure, not a completion
   (review-137/139/142/145).
5. **Cross-platform client discovery.** The bundled EDB archive is a Windows
   build, so cache mode keeps that platform limitation and only verifies an
   already prepared cache. Other platforms, or a different client installation,
   use the explicit `--pg-dump`/`--pg-restore` local mode, which requires the
   platform-correct executable name, a real `--version` probe for both tools and
   the same major version (>= 16).

The tools do not claim more than they verify: the external audit checkpoint
(ADR-0034 / G5) is not wired into the migration, so no checkpoint continuity is
claimed, and a PostgreSQL client installed outside the workspace is used only
when the operator names it explicitly.

## Deployment boundary

- The application role should own the schema objects it needs but should not be
  a database superuser. The release/audit/invocation triggers reject mutation
  for every role, including the owner, but a superuser can always disable them.
- Retention purge runs as the application role and relies on the
  transaction-local marker. A deployment that wants a stricter split can grant
  DELETE on `audit_events`/`invocations` only to a dedicated retention role.
- The connection URL and password come from a protected environment variable or
  a protected configuration value. They are never written to the store, echoed
  in an error, or returned from a method.

## Baseline and migration policy

This baseline has not been deployed anywhere yet; migration 0001 was still
adjustable while this module was being reviewed. Once a version is deployed,
migrations are append-only: a released version's number, name and
implementation must never change — a new corrective migration is added instead.

## Not in this decision

- ~~Wiring the store into `src/server/store/index.js`, the server factory, the
  configuration loader and the CLI~~ — done in review-106. The store factory is
  exported from `src/server/store/index.js`, `createStoreFromConfig` reads the
  URL from the injected environment and hands the store its own instance
  `createSecretBox`, and `createStudioServer` / `server start` /
  `server bootstrap` use the configured type (default PostgreSQL).
- The SQLite→PostgreSQL migration tool and the backup/restore scripts.
- Shared rate limiting, job coordination and session storage (a later cluster
  work package).

## Consequences

- Production gains cross-instance consistency, referential integrity and
  immutable history at the cost of running and securing a PostgreSQL instance.
- Management write throughput is serialized by one advisory lock. That is an
  accepted limitation for the current scale; finer resource-level locking must
  not weaken the atomicity guarantees above.
- SQLite remains available for development and single-node pilots, and the
  in-memory store remains test-only.
