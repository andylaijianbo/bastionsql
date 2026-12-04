# ADR-0032: MySQL Data Source Adapter Contract

## Context

ADR-0026 keeps PostgreSQL as the production store and review-06/07 require a
real MySQL data source adapter. The MySQL client (`mysql2` 3.24.5) is already
installed, and the isolated Windows MySQL 8.4.11 harness can run real safety
tests. The adapter must not be registered in the running server yet: the
registry still accepts only the `postgresql` dialect, and the G4 work package
owns service integration.

## Decision

1. **The adapter is independent and injectable.** `createMysqlAdapter(options)`
   returns `{ dialect: "mysql", testConnection(ds), executeQuery(ds, { sql,
   params, timeoutMs, maxRows }), close(), stats() }`, matching the injected
   `datasourceAdapters` contract. The registry is not modified; integration is
   later work.

2. **SQL is validated with the MySQL dialect, not PostgreSQL syntax.**
   `prepareMysqlReadOnlyQuery` scans MySQL lexical rules (`#` comments, the
   `--` whitespace rule, backtick identifiers, backslash escapes) and then uses
   the kernel's explicit MySQL dialect analysis (node-sql-parser with
   `database: "mysql"`). Only a single read-only `SELECT`/`WITH` is allowed.
   Multi-statement input, executable version comments (`/*!`), optimizer hints
   (`/*+`), `INTO OUTFILE`/`DUMPFILE`, `INTO @variable`,
   `LOCK IN SHARE MODE`/`FOR UPDATE`, write statements, `LOAD FILE`/`LOAD DATA`
   are refused. Ordinary comments and string literals are not misread.

3. **The connection is a strict whitelist.** Only `host`, `port`, `database`,
   `user`, `password`, `ssl`, and `connectionString` are accepted; unknown keys
   and mysql2-only options are refused so nothing is passed through to the
   driver. TLS accepts `true` or an object with `ca`/`cert`/`key`;
   `rejectUnauthorized: false` and caller-supplied `servername`/`verifyIdentity`
   are refused because they would weaken or fake the identity check.
   `ssl: true` and every `?ssl=`/`?sslmode=` connection-string mode are
   normalized to the strict object profile `{ verifyIdentity: true,
   rejectUnauthorized: true }`: mysql2 3.24.5 rejects a boolean profile inside
   `createPool`, so a boolean produced only a constructor `TypeError` and never
   reached TLS. A literal-IP host with TLS is refused before any credential is
   sent, because mysql2 derives the server name from the host and skips the
   identity check for IPs, so that connection cannot be verified before
   authentication. Hosts are validated with the existing `validateHost`
   whitelist and pinned with the existing `pinConnection` (original name
   preserved for TLS verification). Configuration objects are copied; no
   `process.env` fallback exists and secrets are never echoed in errors.

4. **Each query runs in a real read-only transaction with a server limit.** The
   adapter sets `SESSION max_execution_time` and then
   `START TRANSACTION READ ONLY` on the same connection, executes the bound
   query, and commits. The session limit is set before the transaction so the
   read-only state is not disturbed. `multipleStatements: false` and the
   `-LOCAL_FILES` flag (verified against mysql2 3.24.5 flag handling) are set on
   every pool.

5. **Row bounds are enforced at the SQL layer.** The validated statement is
   wrapped as `SELECT * FROM ( ... ) AS dataapi_bounded LIMIT ?` with
   `maxRows + 1` bound, so the server transfers at most one extra row and the
   inner `ORDER BY`/`LIMIT` semantics are preserved. `truncated` is derived from
   that extra row; the adapter never buffers an unbounded result and slices.

6. **One deadline covers the whole operation.** DNS, checkout, session setup,
   query, commit/rollback, and release all consume a single `timeoutMs` budget.
   The clock is monotonic and every stage creates its I/O lazily after the
   remaining budget is checked, so an expired budget never starts a checkout or
   the next statement. A stage that exceeds the budget yields `SQLAPI_TIMEOUT`
   and the connection is destroyed instead of returning to the pool;
   `SLEEP`-style statements are therefore still bounded by the client even
   though `max_execution_time` only governs read-only SELECTs.

7. **Pool ownership and shutdown are explicit.** Pools are bounded by
   `connectionLimit`, `queueLimit`, `maxIdle`, `idleTimeout`, and a global
   `maxPools` that counts live pools, pools still closing, and pools whose close
   already failed; the check-and-create is serialized, including the short-lived
   `testConnection` probe pool, so concurrent callers cannot cross the bound.
   `close()` is idempotent, returns the same promise to concurrent callers, is
   bounded by `closeTimeoutMs`, retries a pool whose `end()` failed, and never
   ends a caller-supplied foreign pool. Close and pool creation share one lock:
   a creator or probe that queued behind `close()` re-checks the closed flag and
   refuses, no stage starts new I/O once close began, and `close()` reports
   success only after every owned pool's `end()` was observed (each pool is
   ended at most once), so the bookkeeping cannot claim a closed adapter while a
   pool is still live.

8. **Errors are stable categories, never driver text.** Driver failures map to
   `SQLAPI_SQL_REJECTED`, `SQLAPI_PARAM_INVALID`, `SQLAPI_TIMEOUT`,
   `SQLAPI_DATASOURCE_UNAVAILABLE`, `SQLAPI_EXECUTION_FAILED`, or
   `SQLAPI_VALIDATION_FAILED`; MySQL error messages and credentials are never
   included.

9. **Identity and field permissions stay with the execution service.** This
   adapter authenticates nothing and applies no field policy; the formal
   ExecutionService remains the owner of consumer identity and field access.

10. **TLS identity is proven on the socket that authenticates.** When `ssl` is
    configured, the pooled connection's own socket must be `encrypted`,
    `authorized`, present a certificate, and pass `tls.checkServerIdentity`
    against the original host before the adapter issues any statement; there is
    no separate probe connection. The portable protocol fixture
    (`tests/fixtures/mysql/protocol-tls.test.js`) is run explicitly, not by
    default selection, against a real MySQL 8.4 server started from
    `tests/fixtures/mysql/tls` with `--require-secure-transport=ON`, and covers a
    trusted name, an untrusted CA, a wrong name, an IP-literal refusal, and a
    plaintext refusal. The CI `mysql-integration` job starts that server in a
    step (mysqld flags as the container *command*, checked-in certificate
    prepared by the earlier checkout) and always removes only its own container.

## Consequences

- The registry, HTTP, CLI, and execution integration remain untouched; the
  adapter is exercised through dedicated unit tests and the real MySQL 8.4.11
  harness.
- The production official image tag `mysql:8.4.11` was verified on Docker Hub
  and is used by the CI MySQL job.
- The TLS fixture and the CI job were exercised locally against the isolated
  MySQL 8.4.11 binaries and the checked-in certificate; the GitHub Actions run
  itself has not been executed from this machine, so the container start and the
  step limits there are config-reviewed only.
- `information_schema.innodb_trx` and `@@transaction_read_only` cannot prove the
  current transaction's read-only flag with the harness account (PROCESS is
  required and the variable shows the session default). Read-only enforcement is
  therefore evidenced by the ordered SQL flow (unit tests) and by MySQL
  refusing DML in a real `START TRANSACTION READ ONLY` connection.
