# ADR-0027: PostgreSQL as the Shared Coordination System for Clustered Deployments

## Context

ADR-0025 keeps SQLite as the single-node store. A clustered deployment (more
than one server process serving the same install) needs coordination that every
instance agrees on:

- one shared rate limit per execution binding and environment,
- a scheduled job (retention purge, identity sync, health checks) that runs on
  one instance at a time,
- durable job state and run history.

The alternatives were a new mandatory dependency (Redis and similar) or reusing
PostgreSQL, which is already the production store target. A second datastore
means a second failure mode, a second backup story and a second set of
credentials to hold, so it was rejected for the first cluster release.

## Decision

1. **PostgreSQL is the shared coordination system.** Cluster-wide rate limits
   and single-execution jobs live in the same PostgreSQL server and schema as
   the store. No new mandatory service is introduced.

2. **Everything shared is a database decision.** No instance keeps a local
   leader, quota or cache to decide who may run or how much budget is left.

3. **The database clock decides time.** Window arithmetic and job timestamps
   come from `clock_timestamp()` inside the transaction that already holds the
   relevant row lock, so instances with drifting clocks still agree.

4. **Rate limiting is an exact sliding window.** One row per key stores the
   timestamps of admitted calls. A call takes the row lock, prunes timestamps
   older than the window, refuses the request when the live count has reached
   the limit, and otherwise records its own timestamp. Parallel calls for one
   key serialize on the row lock, so the configured limit is never exceeded.
   Stored state is bounded by the limit. Each row records `expires_at` for its
   own window, so an idle janitor can only remove windows that really expired;
   a shorter window can never reset a longer one.

5. **Single execution uses PostgreSQL session advisory locks.** A job acquires
   `pg_try_advisory_lock(classid, objid)` on a dedicated connection and holds it
   for the whole run. The lock key hashes the schema and the job name, so two
   installs on one server never skip each other's same-named jobs. A second
   instance either skips the job or, when the previous holder's connection is
   gone, takes the lock over: PostgreSQL releases a session lock with its
   connection.

6. **State is fenced by the current run.** `cluster_jobs.current_run_id` names
   the run that owns the job row. Starting a run writes the run row and the
   fenced job row in one transaction; finishing writes both in one transaction,
   and the job row only changes while it still points at that run. The outcome
   is committed **before** the session lock is released. A superseded run keeps
   its own history but cannot overwrite the state of the run that took over.

7. **Failure is closed and bounded.** A coordinator that cannot reach
   PostgreSQL refuses the work; there is no local fallback that would grant
   unlimited budget or allow a second concurrent run. Connection acquisition,
   statements, lock waits, the job budget and shutdown all have explicit,
   configurable timeouts, and the job budget is reserved before any
   asynchronous work so same-tick callers cannot all pass the check.

8. **Handlers are cancellable and idempotent.** The handler receives
   `{ name, runId, keys, signal }`. The signal aborts as soon as the lock
   connection errors or ends, and on shutdown timeout. Cancellation is
   re-checked after **every** asynchronous boundary - after the connection is
   acquired, after the lock is taken, and after the start transaction commits -
   so a `close()` that already returned can never be followed by a lock
   acquisition or a handler call, and a run that started is recorded as failed
   rather than left permanently `running`. Integrators must treat `runId` as a
   fencing token for downstream writes and must make external effects
   idempotent.

9. **Every wait is bounded, including the network.** Besides the server-side
   `statement_timeout` and `lock_timeout`, each statement has a Node-side
   deadline with configurable `connectTimeoutMs`, `statementTimeoutMs` and
   `lockTimeoutMs`. A statement that exceeds its deadline leaves the connection
   in an unknown state, so the connection is destroyed instead of being
   returned to the pool; a connection that arrives after its deadline is
   destroyed as well. Shutdown has its own deadline and concurrent `close()`
   calls share one completion.

10. **Failures are reported as a stable classification, never as raw driver
    text.** Module errors carry `{ failClosed, category, phase }` plus the
    `KernelError` trace id; driver messages never reach callers, stored state
    or logs. Handler failures are recorded as `handler-error(<type>)
    trace=<id>: <detail>`, where the detail is sanitised structurally: embedded
    JSON is redacted by key at every nesting level (case- and width-insensitive
    keys), then URLs, bearer tokens, quoted/bare `key=value` pairs,
    percent-encoded variants and long unbroken blobs are removed, and the
    result is length-capped. The raw exception stays with the caller that
    caught it.

11. **Migrations stay in the store registry.** The cluster modules export their
   DDL as migration steps with no hard-coded version. The single store registry
   imports `createClusterMigrations({ startVersion: <next free> })`, so a real
   deployment creates the coordination tables (`cluster_rate_limit_windows`,
   `cluster_jobs`, `cluster_job_runs`, `cluster_auth_failure_buckets`,
   `cluster_datasource_health`) with everything else, and nothing creates tables
   while serving a request. The initial migration descriptor and its checksum
   are never rewritten: the coordination tables are appended as later versions.
   `applyClusterMigrations()` exists for isolated schemas (tests, local
   bootstrap) and numbers from 1 there; it is never replayed on a store schema.

12. **The store hands out the coordination pool.** A PostgreSQL store exposes
   `createCoordinationPool({ max, connectTimeoutMs, statementTimeoutMs,
   closeTimeoutMs })`: a new `pg.Pool` built from the connection settings the
   store already resolved, so an *injected* store coordinates through the same
   PostgreSQL without a caller-supplied URL. A caller may only override those
   budgets - never the target, its credentials or its TLS policy - the pool is
   owned and closed by the server, and a closing/closed store refuses to hand
   out another one. There is deliberately no path that turns a PostgreSQL
   deployment into per-process limits.

13. **Authentication failures are shared and bounded.** The trusted source
   identifier is hashed into at most `maxBuckets` fixed buckets and is never
   stored, so rotating identifiers can neither create unbounded state nor reset
   a window. The counter keeps the window start, the count and the
   already-reported marker, so the first-denied audit semantics of the
   single-instance limiter survive. A database that cannot decide refuses the
   attempt instead of granting it.

14. **Scheduled work is run-fenced, not just recorded.** A job's protected
   writes use `store.taskTransaction({ jobName, runId, signal, timeoutMs }, fn)`:
   one serialized transaction that takes the job row `FOR SHARE` inside it and
   refuses the body unless the row still points at that run with
   `last_status = 'running'`. Holding that row lock makes the decision
   linearizable - a takeover waits for the transaction instead of racing it -
   and cancellation or an exhausted budget rolls the whole body back, so a late
   handler cannot delete, audit or write health after its run stopped being
   current. The ordinary `transaction()` and the 13 collections are unchanged.

15. **Health results are version-guarded and read as such.** A probe result is
   tied to the fingerprint (`md5(connection_enc | status)`) of the connection it
   actually used. The write locks the source row `FOR SHARE` first, re-reads the
   fingerprint, then locks the job row and only then writes: a connection that
   changed, was disabled or was deleted during the probe wins, and a superseded
   run cannot write. Reads join the live data source row, so a stored result
   whose connection has changed is reported as `stale`, a disabled source as
   `disabled` and a deleted one as `deleted` - never as current health. Round
   candidates are read as a bounded, fair page (least-recently-checked first),
   so a large fleet is never read into memory and every source rotates into a
   later round.

## Explicit non-guarantees

- **No exactly-once external effects.** A job that already sent a notification
  or wrote to an external system cannot be un-sent by a network failure. The
  guarantee is at-most-one-concurrent-run plus fencing: a superseded run cannot
  update the job's recorded state.
- **No promise that jobs never overlap for any possible failure.** The lock is
  released by PostgreSQL when a connection dies, so a new instance may start
  while the old handler is still running until it observes cancellation.
  Handlers must be written for that.
- **No capacity claim.** Rate limits and jobs add database round trips; the
  numbers that matter are per-deployment decisions recorded outside this ADR.
- **A `running` row can outlive the process.** When a job reaches the `running`
  state and its process dies before committing an outcome, history keeps that
  `running` row until an operator or the janitor deals with it; the session lock
  itself is released by PostgreSQL when the connection goes away.
- **SQLite and memory stores remain single-instance.** They provide no shared
  coordination, and nothing in the cluster modules claims otherwise.

## Consequences

- The database is on the critical path for limiting and scheduling. A database
  outage now also stops new execution rather than degrading to "unlimited",
  which is the intended fail-closed behaviour.
- Coordination state lives with the data it protects, so backups, migrations
  and access control are the same as the store's.
- A PostgreSQL deployment now really is shared: execution awaits the shared
  limiter (keyed by binding and environment), authentication failures are
  counted once per fleet, and retention, data source health and the janitor run
  through the job coordinator. `GET /manage/settings` reports the real mode,
  pool budget and effective intervals, and `GET /manage/system/jobs`
  (platform administrators only) reports the durable job state and history.
- Deployments that only ever run one instance keep using the store's existing
  single-instance behaviour and simply never start a job coordinator.
