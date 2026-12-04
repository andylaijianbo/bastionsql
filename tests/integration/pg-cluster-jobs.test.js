"use strict";

/**
 * Real PostgreSQL verification for the G2 job coordinator.
 *
 * These tests use real PostgreSQL advisory locks and prove: one instance runs
 * a job at a time, a dropped lock connection releases the lock so another
 * instance can take over, a superseded run cannot overwrite the newer run's
 * state, run history/status live in the database, and shutdown stops taking
 * new work, cancels in-flight handlers and releases locks.
 *
 * No claim is made that a network failure can revoke effects already sent to
 * an external system; handlers are documented as idempotent with a fencing
 * token. What is guaranteed here is at-most-one-concurrent-run and that only
 * the current run may write job state.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { CODES, KernelError } = require("../../src/kernel/errors");
const {
  CLUSTER_MIGRATIONS,
  applyClusterMigrations,
  createPgJobCoordinator,
  jobLockKeys
} = require("../../src/server/cluster");
const {
  createSchema,
  dropSchema,
  getTestPostgresConnection,
  pgClientConfig,
  randomSchemaName,
  schemaExists
} = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const SECRETS = [
  "sup3r-secret",
  "hunter2",
  "db.internal",
  "token-abc123",
  "SECRETCODE",
  "sentinel-secret",
  "sentinel-token",
  "nested-secret"
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, message, options = {}) {
  const timeoutMs = options.timeoutMs ?? 3000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${message}`);
    await sleep(options.intervalMs ?? 10);
  }
}

async function lockHolders(executor, keys) {
  const result = await executor.query(
    "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid::bigint = $1 AND objid::bigint = $2 AND granted",
    keys
  );
  return result.rows.map((row) => Number(row.pid));
}

/**
 * Close coordinators with their own bounded waits and surface every failure
 * (review-129). A single rejection is rethrown; several become one AggregateError.
 * A primary error is preserved as the cause instead of being replaced, and no
 * rejection is ever swallowed.
 */
async function closeCoordinators(coordinators, primaryError, timeoutMs = 2000) {
  const results = await Promise.allSettled(coordinators.map((coordinator) => coordinator.close({ timeoutMs })));
  const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (failures.length === 0) return;
  const detail = failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; ");
  const reason = `job test cleanup failed while closing coordinators: ${detail}`;
  if (primaryError) throw new AggregateError([primaryError, ...failures], reason, { cause: primaryError });
  throw failures.length === 1 ? failures[0] : new AggregateError(failures, reason);
}

/**
 * Pool shutdown with a hard ceiling (review-129). A pool that never hands back a
 * checked-out client fails the run visibly instead of hanging the suite.
 */
async function boundedPoolEnd(closePool, label, timeoutMs = 5000) {
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => closePool()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not close within ${timeoutMs} ms`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("real PostgreSQL cluster job coordinator", async (t) => {
  // Bounded server-side deadlines for schema DDL, migrations and probe queries: an
  // admin statement that would wait forever on a leftover transaction is cancelled
  // and reported instead of hanging the suite (review-129). Coordinators override
  // statement_timeout per session where their own deadline applies.
  const admin = new Pool(
    pgClientConfig(connection, { max: 4, connectionTimeoutMillis: 8000, statement_timeout: 15_000 })
  );
  const pool = new Pool(
    pgClientConfig(connection, { max: 8, connectionTimeoutMillis: 8000, statement_timeout: 15_000 })
  );
  pool.on("error", () => {});
  const schemas = [];

  // Each case owns one random schema. The drop is bounded by the admin
  // statement_timeout and is never hidden: a cleanup failure fails the case, and
  // a primary error survives as the AggregateError cause (review-129).
  const withSchema = async (name, run) => {
    const schema = randomSchemaName(name);
    await createSchema(admin, schema);
    schemas.push(schema);
    let primaryError = null;
    try {
      return await run(schema);
    } catch (error) {
      primaryError = error;
    } finally {
      try {
        await dropSchema(admin, schema);
      } catch (cleanupError) {
        if (primaryError) {
          throw new AggregateError([primaryError, cleanupError], `dropping schema '${schema}' failed`, {
            cause: primaryError
          });
        }
        throw cleanupError;
      }
    }
    if (primaryError) throw primaryError;
  };

  // Generous deadlines for the functional cases: the module's own deadline
  // behaviour is exercised explicitly, and a busy shared test server must not
  // turn a functional assertion into a flaky fail-closed result.
  const coordinatorFor = (schema, overrides = {}) =>
    createPgJobCoordinator({ pool, schema, statementTimeoutMs: 30_000, connectTimeoutMs: 15_000, ...overrides });

  let bodyError = null;
  try {
    await t.test("runs a job once and persists history, status and database timestamps", async () => {
      await withSchema("dataapi_it_jobs", async (schema) => {
        const applied = await applyClusterMigrations({ pool, schema });
        assert.deepEqual(applied.applied, CLUSTER_MIGRATIONS.map((migration) => migration.version));

        const coordinator = coordinatorFor(schema);
        const next = await admin.query("SELECT (clock_timestamp() + interval '1 minute')::timestamptz AS next");
        let handlerContext = null;

        const outcome = await coordinator.runOnce(
          "retention-purge",
          async (context) => {
            handlerContext = context;
            return { removed: 2 };
          },
          { nextRunAt: next.rows[0].next }
        );

        assert.equal(outcome.status, "ran");
        assert.deepEqual(outcome.result, { removed: 2 });
        assert.ok(outcome.runId);
        assert.equal(handlerContext.runId, outcome.runId);
        assert.ok(handlerContext.signal instanceof AbortSignal);
        assert.equal(handlerContext.signal.aborted, false);
        assert.ok(Number.isFinite(Date.parse(outcome.startedAt)));
        assert.ok(Number.isFinite(Date.parse(outcome.finishedAt)));
        assert.ok(Date.parse(outcome.finishedAt) >= Date.parse(outcome.startedAt));
        assert.ok(outcome.durationMs >= 0);

        const status = await coordinator.status("retention-purge");
        assert.equal(status.runCount, 1);
        assert.equal(status.failureCount, 0);
        assert.equal(status.consecutiveFailures, 0);
        assert.equal(status.lastStatus, "ok");
        assert.ok(Date.parse(status.lastFinishedAt) >= Date.parse(status.lastStartedAt));
        assert.ok(Date.parse(status.nextRunAt) > Date.parse(status.lastStartedAt));

        const history = await coordinator.history("retention-purge", { limit: 10 });
        assert.equal(history.length, 1);
        assert.equal(history[0].name, "retention-purge");
        assert.equal(history[0].status, "ok");
        assert.ok(history[0].durationMs >= 0);
        assert.equal(history[0].error, null);

        const fence = await admin.query(
          `SELECT current_run_id, last_status FROM "${schema}".cluster_jobs WHERE name = $1`,
          ["retention-purge"]
        );
        assert.equal(fence.rows[0].current_run_id, null, "a finished run must clear its fence");

        const keys = jobLockKeys(schema, "retention-purge");
        assert.deepEqual(await lockHolders(admin, keys), [], "the session lock must be released after the run");
      });
    });

    await t.test("one instance runs while the other skips, then the other takes over", async () => {
      await withSchema("dataapi_it_jobs_mutex", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const instanceA = coordinatorFor(schema);
        const instanceB = coordinatorFor(schema);
        const keys = jobLockKeys(schema, "idp-sync");

        let releaseA;
        const gate = new Promise((resolve) => {
          releaseA = resolve;
        });
        let handlerStarted = false;
        const runA = instanceA.runOnce("idp-sync", async () => {
          // The advisory lock is granted before the start transaction commits, so
          // this flag is the proof that A's run row exists and is visible to other
          // sessions. Asserting the row count on lock visibility alone raced the
          // commit and read 0 rows (review-129).
          handlerStarted = true;
          await gate;
          return "a";
        });
        // Observe runA from creation: an early rejection must not become an
        // unhandledRejection, and it is still asserted rather than swallowed.
        let earlyRunAFailure = null;
        runA.catch((error) => {
          earlyRunAFailure = error;
        });

        try {
          await waitFor(async () => handlerStarted, "instance A's handler to start", { timeoutMs: 5000 });
          await waitFor(
            async () => (await lockHolders(admin, keys)).length === 1,
            "instance A to hold the session lock"
          );

          const skipped = await instanceB.runOnce("idp-sync", async () => "b");
          assert.equal(skipped.status, "skipped");
          assert.equal(skipped.reason, "locked");

          const whileHeld = await admin.query(
            `SELECT count(*)::int AS total FROM "${schema}".cluster_job_runs WHERE name = $1`,
            ["idp-sync"]
          );
          assert.equal(whileHeld.rows[0].total, 1, "a skipped instance must not add a run row");

          releaseA();
          if (earlyRunAFailure) throw earlyRunAFailure;
          assert.equal((await runA).status, "ran");
          await waitFor(async () => (await lockHolders(admin, keys)).length === 0, "the lock to be released");

          const outcomeB = await instanceB.runOnce("idp-sync", async () => "b");
          assert.equal(outcomeB.status, "ran");
          const total = await admin.query(
            `SELECT count(*)::int AS total FROM "${schema}".cluster_job_runs WHERE name = $1`,
            ["idp-sync"]
          );
          assert.equal(total.rows[0].total, 2);
        } finally {
          // Always release this case's gate and close both coordinators before the
          // schema is dropped, so a failed assertion can never leave an open
          // transaction or a held lock for DROP SCHEMA to wait on.
          releaseA();
          await closeCoordinators([instanceA, instanceB]);
        }
      });
    });

    // Two distinct failure modes (review-122). A connection lost *before* the
    // handler starts is a job-start failure: runOnce rejects fail-closed and the
    // run never reaches the handler (unit coverage in tests/server/cluster-jobs.test.js).
    // A connection lost *while* the handler runs is a run-time cancellation: the
    // run is recorded failed and another instance takes over. This case must land
    // in the run-time window, so it waits on a dedicated handler-start barrier
    // instead of trusting the advisory lock being visible in pg_locks: the lock is
    // granted before the start transaction commits, so terminating on lock
    // visibility alone can hit job-start instead.
    await t.test("a dropped lock connection cancels the old handler and lets another instance take over", async () => {
      await withSchema("dataapi_it_jobs_drop", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const instanceA = coordinatorFor(schema);
        const instanceB = coordinatorFor(schema);
        const keys = jobLockKeys(schema, "idp-sync");

        let releaseA;
        const gate = new Promise((resolve) => {
          releaseA = resolve;
        });
        let handlerStarted = false;
        let handlerCancelled = false;
        const runA = instanceA.runOnce("idp-sync", async ({ signal }) => {
          signal.addEventListener("abort", () => {
            handlerCancelled = true;
          });
          // Raised only after the abort listener is installed and the start
          // transaction has committed, so the connection drop below is proven to
          // happen while this handler is running.
          handlerStarted = true;
          await gate;
          return "a";
        });
        // Observe runA from creation so an early rejection (a job-start failure)
        // surfaces as a recorded outcome instead of an unhandledRejection. This
        // records the failure without swallowing it: the awaited result below
        // still asserts the real outcome.
        let earlyRunAFailure = null;
        runA.catch((error) => {
          earlyRunAFailure = error;
        });

        let primaryError = null;
        try {
          await waitFor(async () => handlerStarted, "instance A's handler to start", { timeoutMs: 5000 });
          await waitFor(
            async () => (await lockHolders(admin, keys)).length === 1,
            "instance A to hold its session lock while the handler runs"
          );

          const [holderPid] = await lockHolders(admin, keys);
          assert.ok(Number.isInteger(holderPid), "the running handler must hold its own advisory-lock backend");
          await admin.query("SELECT pg_terminate_backend($1)", [holderPid]);
          await waitFor(async () => (await lockHolders(admin, keys)).length === 0, "the dead session to release the lock", {
            timeoutMs: 5000
          });
          await waitFor(async () => handlerCancelled, "the old handler to be cancelled");

          const outcomeB = await instanceB.runOnce("idp-sync", async () => "b");
          assert.equal(outcomeB.status, "ran", "another instance must be able to take over");

          releaseA();
          // Surface a real job-start rejection rather than swallowing it, then
          // require the awaited outcome to be the run-time lock-lost failure.
          if (earlyRunAFailure) throw earlyRunAFailure;
          const outcomeA = await runA;
          assert.equal(outcomeA.status, "failed", "a run that lost its lock must never be reported as successful");
          assert.equal(outcomeA.lockLost, true);
          assert.equal(handlerCancelled, true);

          const runs = await admin.query(
            `SELECT status FROM "${schema}".cluster_job_runs WHERE name = $1 ORDER BY id`,
            ["idp-sync"]
          );
          assert.deepEqual(runs.rows.map((row) => row.status), ["failed", "ok"]);
          const job = await admin.query(
            `SELECT last_status, current_run_id FROM "${schema}".cluster_jobs WHERE name = $1`,
            ["idp-sync"]
          );
          assert.equal(job.rows[0].last_status, "ok", "a superseded run must not overwrite the newer state");
          assert.equal(job.rows[0].current_run_id, null);
        } catch (error) {
          primaryError = error;
        } finally {
          // Never leave a blocked handler or an open coordinator behind: always
          // release the gate first so a still-waiting handler can return, then
          // close both coordinators with their already-bounded waits. Every close
          // result is inspected: a cleanup failure must fail this case instead of
          // being hidden, and it must not replace the primary assertion failure.
          releaseA();
          await closeCoordinators([instanceA, instanceB], primaryError);
        }
        // A cleanup failure above would have thrown first; otherwise report the
        // real assertion failure instead of swallowing it.
        if (primaryError) throw primaryError;
      });
    });

    await t.test("persists failures, resets the streak and keeps credentials out of stored state", async () => {
      await withSchema("dataapi_it_jobs_failure", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const coordinator = coordinatorFor(schema);

        const failed = await coordinator.runOnce("idp-sync", async () => {
          throw new Error(
            "cannot reach postgresql://sync:sup3r-secret@db.internal:5432/directory " +
              "?password=hunter2&token=token-abc123&code=SECRETCODE " +
              JSON.stringify({
                password: "sentinel-secret",
                token: "sentinel-token",
                connection: { password: "nested-secret" }
              })
          );
        });
        assert.equal(failed.status, "failed");
        assert.equal(failed.lockLost, false);
        assert.equal(failed.errorCategory, "handler-error");

        const rows = await admin.query(
          `SELECT status, error FROM "${schema}".cluster_job_runs WHERE name = $1 ORDER BY id`,
          ["idp-sync"]
        );
        assert.equal(rows.rows[0].status, "failed");
        const storedState = JSON.stringify(rows.rows) + JSON.stringify(failed);
        for (const secret of SECRETS) {
          assert.ok(!storedState.includes(secret), `stored state leaked ${secret}`);
        }
        assert.match(rows.rows[0].error, /\[redacted\]/);

        const jobRow = await admin.query(
          `SELECT last_error FROM "${schema}".cluster_jobs WHERE name = $1`,
          ["idp-sync"]
        );
        for (const secret of SECRETS) {
          assert.ok(!String(jobRow.rows[0].last_error).includes(secret), `job state leaked ${secret}`);
        }

        let status = await coordinator.status("idp-sync");
        assert.equal(status.lastStatus, "failed");
        assert.equal(status.consecutiveFailures, 1);
        assert.equal(status.failureCount, 1);
        assert.equal(status.runCount, 1);

        const recovered = await coordinator.runOnce("idp-sync", async () => "done");
        assert.equal(recovered.status, "ran");
        status = await coordinator.status("idp-sync");
        assert.equal(status.lastStatus, "ok");
        assert.equal(status.consecutiveFailures, 0);
        assert.equal(status.failureCount, 1, "a recovered job still records the earlier failure");
        assert.equal(status.runCount, 2);
      });
    });

    await t.test("shutdown waits for in-flight work, refuses new runs and is idempotent", async () => {
      await withSchema("dataapi_it_jobs_shutdown", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const coordinator = coordinatorFor(schema);

        let releaseHandler;
        const gate = new Promise((resolve) => {
          releaseHandler = resolve;
        });
        const running = coordinator.runOnce("retention-purge", async () => {
          await gate;
          return "finished";
        });
        running.catch(() => {});
        try {
          // The visible 'running' row is the commit proof: an uncommitted start
          // transaction would not be counted from this session (review-129).
          await waitFor(
            async () =>
              (
                await admin.query(
                  `SELECT count(*)::int AS total FROM "${schema}".cluster_job_runs WHERE status = 'running'`
                )
              ).rows[0].total === 1,
            "the run to be marked running"
          );

          const firstClose = coordinator.close({ timeoutMs: 2000 });
          const secondClose = coordinator.close({ timeoutMs: 2000 });
          await sleep(20);
          assert.equal(coordinator.budget().active, 1);
          releaseHandler();
          const [closed, concurrentClose] = await Promise.all([firstClose, secondClose]);
          assert.equal(closed.closed, true);
          assert.equal(closed.aborted, false);
          assert.deepEqual(concurrentClose, closed, "two concurrent closes must share one completion");
          assert.equal((await running).status, "ran");
          assert.equal(coordinator.budget().active, 0);

          const refused = await coordinator.runOnce("retention-purge", async () => "nope");
          assert.equal(refused.status, "skipped");
          assert.equal(refused.reason, "shutdown");

          const again = await coordinator.close();
          assert.equal(again.closed, true);
        } finally {
          // Bounded, visible cleanup: release the gate first so a blocked handler
          // can return, then close the coordinator before the schema is dropped.
          releaseHandler();
          await closeCoordinators([coordinator]);
        }
      });
    });

    await t.test("shutdown cancels a stuck run and releases the server-side lock", async () => {
      await withSchema("dataapi_it_jobs_abort", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const coordinator = coordinatorFor(schema);
        const keys = jobLockKeys(schema, "stuck-job");

        let handlerStarted = false;
        let handlerCancelled = false;
        const stuck = coordinator.runOnce("stuck-job", async ({ signal }) => {
          signal.addEventListener("abort", () => {
            handlerCancelled = true;
          });
          // Proof that the handler is running before shutdown aborts it, so the
          // cancellation is asserted against a started handler (review-129).
          handlerStarted = true;
          return new Promise(() => {});
        });
        stuck.catch(() => {});
        try {
          await waitFor(async () => handlerStarted, "the stuck handler to start", { timeoutMs: 5000 });
          await waitFor(async () => (await lockHolders(admin, keys)).length === 1, "the stuck run to hold the lock");

          const closed = await coordinator.close({ timeoutMs: 100 });
          assert.equal(closed.aborted, true);
          assert.equal(handlerCancelled, true, "the stuck handler must be cancelled through its signal");
          await waitFor(async () => (await lockHolders(admin, keys)).length === 0, "the lock to be released on abort");

          const probe = await admin.connect();
          try {
            const acquired = await probe.query("SELECT pg_try_advisory_lock($1, $2) AS acquired", keys);
            assert.equal(acquired.rows[0].acquired, true, "a fresh session must be able to take the lock");
            await probe.query("SELECT pg_advisory_unlock($1, $2)", keys);
          } finally {
            probe.release();
          }

          const refused = await coordinator.runOnce("stuck-job", async () => "nope");
          assert.equal(refused.status, "skipped");
          assert.equal(refused.reason, "shutdown");
        } finally {
          // Bounded shutdown even when an assertion above failed early.
          await closeCoordinators([coordinator]);
        }
      });
    });

    await t.test("enforces the job budget with a real pool", async () => {
      await withSchema("dataapi_it_jobs_budget", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const maximal = pool.options.max;
        assert.throws(
          () => createPgJobCoordinator({ pool, schema, maxConcurrent: maximal }),
          (error) => error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED,
          "the job budget must leave at least one connection for request traffic"
        );

        const coordinator = coordinatorFor(schema, { maxConcurrent: 1 });
        assert.deepEqual(coordinator.budget(), {
          poolMax: maximal,
          maxConcurrent: 1,
          active: 0,
          available: 1
        });

        const [parallelA, parallelB] = await Promise.all([
          coordinator.runOnce("job-a", async () => "a"),
          coordinator.runOnce("job-b", async () => "b")
        ]);
        const outcomes = [parallelA, parallelB];
        assert.equal(
          outcomes.filter((outcome) => outcome.status === "ran").length,
          1,
          "calls reserved in the same tick must share the budget"
        );
        const skipped = outcomes.find((outcome) => outcome.status === "skipped");
        assert.equal(skipped.reason, "budget");

        let releaseFirst;
        const gate = new Promise((resolve) => {
          releaseFirst = resolve;
        });
        const first = coordinator.runOnce("job-c", async () => {
          await gate;
          return "c";
        });
        // Observe the gated run from creation: an early rejection must not surface
        // as an unhandledRejection, and it is still asserted below.
        first.catch(() => {});
        try {
          await waitFor(
            async () => (await lockHolders(admin, jobLockKeys(schema, "job-c"))).length === 1,
            "job-c to start"
          );

          const second = await coordinator.runOnce("job-d", async () => "d");
          assert.equal(second.status, "skipped");
          assert.equal(second.reason, "budget");
          assert.equal(coordinator.budget().active, 1);

          releaseFirst();
          assert.equal((await first).status, "ran");
          assert.equal(coordinator.budget().active, 0);
          assert.equal((await coordinator.runOnce("job-d", async () => "d")).status, "ran");
        } finally {
          // Release the gate and close the coordinator even when a budget
          // assertion fails, so DROP SCHEMA never waits on a held run.
          releaseFirst();
          await closeCoordinators([coordinator]);
        }
      });
    });

    await t.test("prunes finished run history", async () => {
      await withSchema("dataapi_it_jobs_prune", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const coordinator = coordinatorFor(schema);
        assert.equal((await coordinator.runOnce("cleanup-a", async () => 1)).status, "ran");
        await sleep(20);
        const pruned = await coordinator.pruneHistory({ olderThanMs: 10 });
        assert.ok(pruned.deleted >= 1, `expected at least one pruned run, got ${pruned.deleted}`);
        assert.equal((await coordinator.history("cleanup-a")).length, 0);
      });
    });

    await t.test("gives up on a black-holed status query, destroys the connection and stays usable", async () => {
      await withSchema("dataapi_it_jobs_blackhole", async (schema) => {
        await applyClusterMigrations({ pool, schema });
        const dedicated = new Pool(pgClientConfig(connection, { max: 1, connectionTimeoutMillis: 5000 }));
        dedicated.on("error", () => {});
        const blackHole = {
          options: { max: 4 },
          on: (...args) => dedicated.on(...args),
          listenerCount: (event) => dedicated.listenerCount(event),
          async connect() {
            const client = await dedicated.connect();
            return {
              async query(text, params) {
                if (/SELECT \* FROM .*cluster_jobs/i.test(String(text))) {
                  client.query("SELECT pg_sleep(30)").catch(() => {});
                  return new Promise(() => {});
                }
                return client.query(text, params);
              },
              release(arg) {
                return client.release(arg);
              }
            };
          },
          async query(text, params) {
            return dedicated.query(text, params);
          }
        };
        const coordinator = createPgJobCoordinator({
          pool: blackHole,
          schema,
          statementTimeoutMs: 200,
          connectTimeoutMs: 1000
        });

        try {
          const started = process.hrtime.bigint();
          await assert.rejects(
            () => coordinator.status("idp-sync"),
            (error) => error instanceof KernelError && error.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            "a status read whose answer never arrives must fail closed"
          );
          const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
          assert.ok(elapsedMs < 5000, `the client deadline must end the read, took ${Math.round(elapsedMs)} ms`);

          await waitFor(
            () => dedicated.totalCount === 0 && dedicated.idleCount === 0,
            "the connection carrying the unfinished read to be destroyed"
          );

          const closed = await coordinator.close();
          assert.equal(closed.closed, true, "shutdown must end even after a black-holed read");

          // Retryable: a fresh coordinator reads on a new connection.
          const fresh = createPgJobCoordinator({ pool: dedicated, schema, poolMax: 4 });
          assert.deepEqual(await fresh.status(), []);
        } finally {
          // Bounded, visible teardown of this case's own coordinator and pool, even
          // when an assertion above failed: a stuck dedicated pool must fail the
          // run instead of hanging the suite (review-129).
          await closeCoordinators([coordinator]);
          await boundedPoolEnd(() => dedicated.end(), "the dedicated black-hole pool");
        }
      });
    });
  } catch (error) {
    bodyError = error;
  } finally {
    // Cleanup must be bounded and visible (review-129): a schema that cannot be
    // dropped, a schema still present afterwards, or a pool that never closes
    // fails the run instead of hanging or passing silently, and a primary error
    // is preserved as the cause rather than replaced.
    const cleanupErrors = [];
    for (const schema of schemas) {
      try {
        await dropSchema(admin, schema);
        if (await schemaExists(admin, schema)) {
          cleanupErrors.push(new Error(`random schema ${schema} must be removed`));
        }
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    for (const [label, closePool] of [
      ["the job pool", () => pool.end()],
      ["the admin pool", () => admin.end()]
    ]) {
      try {
        await boundedPoolEnd(closePool, label);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        bodyError ? [bodyError, ...cleanupErrors] : cleanupErrors,
        "job integration test cleanup failed",
        bodyError ? { cause: bodyError } : undefined
      );
    }
  }
  if (bodyError) throw bodyError;
});
