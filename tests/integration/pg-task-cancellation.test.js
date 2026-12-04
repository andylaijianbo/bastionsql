"use strict";

// Real cancellation of scheduled task work (review-198) and of the health
// result write (review-199).
//
// Both defects have the same root cause: a client-side deadline tells this
// process to stop waiting, but a statement that is blocked inside PostgreSQL
// keeps running on the server, and destroying the socket does not end it. The
// fix arms the *server-enforced* `statement_timeout` for the transaction from
// the same monotonic remainder (`SET LOCAL`), so the database itself cancels
// the blocked statement and the local budget is undone at COMMIT/ROLLBACK.
//
// Every test here observes the real backend: the statement must be seen
// waiting on a lock held by the test, the call must fail within its bounded
// budget while that lock is still held, and the exact own backend must end
// without the test releasing the lock.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { migrationLockKeys } = require("../../src/server/store/migrations");
const { createDatasourceHealthStore, createHealthRoundDeadline } = require("../../src/server/cluster");
const { KernelError } = require("../../src/kernel/errors");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const JOB = "retention-purge";
// The budget a blocked task statement must end inside, measured both for the
// failing call and for the disappearance of its own backend (review-198/199).
const BOUNDED_OBSERVATION_MS = 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, message, timeoutMs = 5000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${message}`);
    await sleep(intervalMs);
  }
}

/** The pid of the one own backend that is waiting on a lock right now. */
async function waitForWaitingBackend(executor, applicationName, fragment, message) {
  let pid = null;
  await waitFor(async () => {
    const rows = await executor.query(
      `SELECT pid FROM pg_stat_activity
        WHERE application_name = $1
          AND pid <> pg_backend_pid()
          AND state = 'active'
          AND wait_event_type = 'Lock'
          AND query LIKE '%' || $2 || '%'`,
      [applicationName, fragment]
    );
    if (rows.rows.length === 1) {
      pid = rows.rows[0].pid;
      return true;
    }
    return false;
  }, message);
  return pid;
}

/** True once the exact own backend is no longer executing anything. */
async function ownBackendIdleOrGone(executor, pid) {
  const rows = await executor.query(
    "SELECT count(*)::int AS total FROM pg_stat_activity WHERE pid = $1 AND state <> 'idle'",
    [pid]
  );
  return rows.rows[0].total === 0;
}

async function waitForOwnBackendEnd(executor, pid, startedAt, message) {
  const returnedAt = Date.now();
  await waitFor(() => ownBackendIdleOrGone(executor, pid), message, BOUNDED_OBSERVATION_MS);
  const endedAfterMs = Date.now() - returnedAt;
  assert.ok(
    endedAfterMs < BOUNDED_OBSERVATION_MS,
    `${message}: the own backend took ${endedAfterMs}ms to end (call started ${Date.now() - startedAt}ms ago)`
  );
  return endedAfterMs;
}

/** The test's own lock is still held, so a failure cannot be excused by it. */
async function lockStillHeld(executor, pid) {
  const rows = await executor.query(
    "SELECT count(*)::int AS total FROM pg_locks WHERE pid = $1 AND granted",
    [pid]
  );
  return rows.rows[0].total > 0;
}

async function backendPid(client) {
  return (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
}

async function insertRunningJob(executor, schema, runId) {
  await executor.query(
    `INSERT INTO "${schema}".cluster_jobs (name, last_status, run_count, current_run_id) VALUES ($1, 'running', 1, $2)`,
    [JOB, runId]
  );
}

test("a task transaction that cannot borrow a connection fails at its budget and releases the late borrow", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 1,
      applicationName: "dataapi-198-pool-wait"
    });
    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    let holderStarted;
    const started = new Promise((resolve) => {
      holderStarted = resolve;
    });
    const holder = store.transaction(async () => {
      holderStarted();
      await gate;
    });
    let bodyCalls = 0;
    try {
      await store.ready;
      await started;
      // The only pooled connection is held, so the task can only wait for it.
      const startedAt = Date.now();
      const outcome = await store
        .taskTransaction({ jobName: JOB, runId: 1, timeoutMs: 250, description: "pool wait" }, async () => {
          bodyCalls += 1;
        })
        .then(
          () => null,
          (error) => error
        );
      const elapsed = Date.now() - startedAt;
      assert.ok(outcome instanceof KernelError, `a task transaction without a connection must be refused: ${outcome}`);
      assert.ok(/total budget of 250 ms/.test(outcome.message), outcome.message);
      assert.equal(bodyCalls, 0, "the body must not start without a connection");
      assert.ok(elapsed < 1500, `the task must fail at its own budget, took ${elapsed}ms`);
      releaseGate();
      await holder;
      // The connection that arrived after the deadline is destroyed, not leaked.
      await waitFor(() => store.poolStats().totalCount === 0, "the late borrowed connection to be released", 5000);
    } finally {
      releaseGate();
      await holder.catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a task fence blocked on the job row is cancelled by the database while the test lock is held", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      applicationName: "dataapi-198-fence-row"
    });
    let blocker = null;
    let blockerPool = null;
    let blockerPid = null;
    try {
      await store.ready;
      await insertRunningJob(executor, schema, 5);
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      blockerPid = await backendPid(blocker);
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM "${schema}".cluster_jobs WHERE name = $1 FOR UPDATE`, [JOB]);

      let bodyCalls = 0;
      const startedAt = Date.now();
      const pending = store
        .taskTransaction({ jobName: JOB, runId: 5, timeoutMs: 400, description: "fence wait" }, async () => {
          bodyCalls += 1;
        })
        .then(
          () => null,
          (error) => error
        );
      // The own statement must really be waiting on the row the test holds.
      const pid = await waitForWaitingBackend(
        executor,
        "dataapi-198-fence-row",
        "cluster_jobs",
        "the task fence to wait on the locked job row"
      );
      const outcome = await pending;
      const elapsed = Date.now() - startedAt;
      assert.ok(outcome instanceof KernelError, `a blocked fence must be refused: ${outcome}`);
      assert.ok(/total budget of 400 ms/.test(outcome.message), outcome.message);
      assert.equal(bodyCalls, 0, "the body must not start while the fence cannot be taken");
      assert.ok(elapsed < BOUNDED_OBSERVATION_MS, `the blocked fence must end in ${BOUNDED_OBSERVATION_MS}ms, took ${elapsed}ms`);
      assert.equal(await lockStillHeld(executor, blockerPid), true, "the test lock must still be held");
      await waitForOwnBackendEnd(executor, pid, startedAt, "the own fence statement to end while the job row is locked");
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a task transaction blocked on the serialization lock is cancelled by the database", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      applicationName: "dataapi-198-serialized"
    });
    let blocker = null;
    let blockerPool = null;
    let blockerPid = null;
    try {
      await store.ready;
      await insertRunningJob(executor, schema, 6);
      const lockKeys = migrationLockKeys(schema);
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      blockerPid = await backendPid(blocker);
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock($1, $2)", lockKeys);

      let bodyCalls = 0;
      const startedAt = Date.now();
      const pending = store
        .taskTransaction({ jobName: JOB, runId: 6, timeoutMs: 400, description: "serialized wait" }, async () => {
          bodyCalls += 1;
        })
        .then(
          () => null,
          (error) => error
        );
      const pid = await waitForWaitingBackend(
        executor,
        "dataapi-198-serialized",
        "pg_advisory_xact_lock",
        "the task transaction to wait on the serialization lock"
      );
      const outcome = await pending;
      const elapsed = Date.now() - startedAt;
      assert.ok(outcome instanceof KernelError, `a blocked serialization lock must be refused: ${outcome}`);
      assert.ok(/total budget of 400 ms/.test(outcome.message), outcome.message);
      assert.equal(bodyCalls, 0, "the body must not start while the serialization lock is held");
      assert.ok(elapsed < BOUNDED_OBSERVATION_MS, `the blocked lock wait must end in ${BOUNDED_OBSERVATION_MS}ms, took ${elapsed}ms`);
      assert.equal(await lockStillHeld(executor, blockerPid), true, "the test lock must still be held");
      await waitForOwnBackendEnd(executor, pid, startedAt, "the own serialization wait to end while the lock is held");
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a body statement blocked on a row lock ends at the budget and never commits", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      applicationName: "dataapi-198-body"
    });
    let blocker = null;
    let blockerPool = null;
    let blockerPid = null;
    try {
      await store.ready;
      await insertRunningJob(executor, schema, 7);
      await executor.query(`CREATE TABLE "${schema}".task_body_lock (id int PRIMARY KEY)`);
      await executor.query(`INSERT INTO "${schema}".task_body_lock (id) VALUES (1)`);
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      blockerPid = await backendPid(blocker);
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM "${schema}".task_body_lock WHERE id = 1 FOR UPDATE`);

      const startedAt = Date.now();
      const pending = store
        .taskTransaction({ jobName: JOB, runId: 7, timeoutMs: 400, description: "body wait" }, async (context) => {
          await store.auditEvents.create({
            actor: { id: "system", roles: [] },
            action: "fenced.body-blocked",
            targetType: "system",
            targetId: "fenced",
            summary: "must never be committed"
          });
          // The body's own statements go through the bounded capability the
          // context hands over, never a raw driver client.
          await context.client.query(`SELECT * FROM "${schema}".task_body_lock WHERE id = 1 FOR UPDATE`);
        })
        .then(
          () => null,
          (error) => error
        );
      const pid = await waitForWaitingBackend(
        executor,
        "dataapi-198-body",
        "task_body_lock",
        "the body statement to wait on the locked row"
      );
      const outcome = await pending;
      const elapsed = Date.now() - startedAt;
      assert.ok(outcome instanceof KernelError, `a blocked body statement must end the task: ${outcome}`);
      assert.ok(/total budget of 400 ms/.test(outcome.message), outcome.message);
      assert.ok(elapsed < BOUNDED_OBSERVATION_MS, `the blocked body must end in ${BOUNDED_OBSERVATION_MS}ms, took ${elapsed}ms`);
      assert.equal(await lockStillHeld(executor, blockerPid), true, "the test lock must still be held");
      await waitForOwnBackendEnd(executor, pid, startedAt, "the own body statement to end while the row is locked");
      assert.equal(
        (await store.auditEvents.list({ action: "fenced.body-blocked" })).length,
        0,
        "a body statement that never finished must not commit its protected write"
      );
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a task transaction cancelled by store close never commits its protected write", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      closeTimeoutMs: 1500,
      applicationName: "dataapi-198-close"
    });
    let blocker = null;
    let blockerPool = null;
    try {
      await store.ready;
      await insertRunningJob(executor, schema, 9);
      await executor.query(`CREATE TABLE "${schema}".task_close_lock (id int PRIMARY KEY)`);
      await executor.query(`INSERT INTO "${schema}".task_close_lock (id) VALUES (1)`);
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM "${schema}".task_close_lock WHERE id = 1 FOR UPDATE`);

      let bodyCalls = 0;
      const pending = store
        .taskTransaction({ jobName: JOB, runId: 9, timeoutMs: 1500, description: "close during body" }, async (context) => {
          bodyCalls += 1;
          await store.auditEvents.create({
            actor: { id: "system", roles: [] },
            action: "fenced.close-blocked",
            targetType: "system",
            targetId: "fenced",
            summary: "must never be committed"
          });
          await context.client.query(`SELECT * FROM "${schema}".task_close_lock WHERE id = 1 FOR UPDATE`);
        })
        .then(
          () => null,
          (error) => error
        );
      const pid = await waitForWaitingBackend(
        executor,
        "dataapi-198-close",
        "task_close_lock",
        "the body statement to wait on the locked row"
      );
      // Shutdown cancels the run while its body is genuinely in flight.
      const closePromise = store.close().then(
        () => "closed",
        (error) => error
      );
      const outcome = await pending;
      assert.ok(outcome instanceof KernelError, `a closed task must be refused: ${outcome}`);
      assert.equal(bodyCalls, 1, "the body must have been in flight");
      // The destroyed connection's server-side statement is still bounded by
      // the task's own budget, so the own backend ends without the test
      // releasing its unrelated lock.
      const closedAt = Date.now();
      await waitFor(() => ownBackendIdleOrGone(executor, pid), "the closed task's own statement to end", 4000);
      const endedAfterCloseMs = Date.now() - closedAt;
      assert.ok(
        endedAfterCloseMs < 3000,
        `the closed task's own statement must end inside its task budget, took ${endedAfterCloseMs}ms`
      );
      assert.equal(
        (
          await executor.query(
            `SELECT count(*)::int AS total FROM "${schema}".audit_events WHERE action = 'fenced.close-blocked'`
          )
        ).rows[0].total,
        0,
        "a task cancelled by close must not commit its protected write"
      );
      assert.equal(await closePromise, "closed", "close must settle the cancelled run and its own resources");
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a successful task transaction does not shorten the ordinary store budget", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      // One connection only: the ordinary statement below must reuse the very
      // session the short task transaction armed a budget on.
      max: 1,
      // The ordinary statement budget is deliberately far above the task's own.
      queryTimeoutMs: 5000,
      applicationName: "dataapi-198-budget"
    });
    let blocker = null;
    let blockerPool = null;
    try {
      await store.ready;
      await insertRunningJob(executor, schema, 8);
      await store.datasources.create({
        id: "budget-198",
        name: "Budget 198",
        dialect: "postgresql",
        status: "connected",
        connection: { connectionString: connection.url }
      });
      // A successful task with a very short budget.
      await store.taskTransaction({ jobName: JOB, runId: 8, timeoutMs: 300, description: "short task" }, async () => {
        await store.auditEvents.create({
          actor: { id: "system", roles: [] },
          action: "fenced.short-task",
          targetType: "system",
          targetId: "fenced",
          summary: "committed by the short task"
        });
      });
      assert.equal((await store.auditEvents.list({ action: "fenced.short-task" })).length, 1);

      // The same store now runs an ordinary statement that has to wait on a
      // row lock. It must keep waiting well past the task's 300 ms budget.
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM "${schema}".datasources WHERE id = $1 FOR UPDATE`, ["budget-198"]);
      let settled = false;
      const update = store.datasources
        .update("budget-198", { name: "Budget 198 renamed" })
        .then(
          (value) => {
            settled = true;
            return value;
          },
          (error) => {
            settled = true;
            throw error;
          }
        );
      await sleep(800);
      assert.equal(settled, false, "the ordinary store statement must not inherit the task's short budget");
      await blocker.query("ROLLBACK");
      const updated = await update;
      assert.equal(updated.name, "Budget 198 renamed");
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a health write blocked on the health row is cancelled at its round deadline without committing", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      applicationName: "dataapi-199-health-row"
    });
    let pool = null;
    let blocker = null;
    let blockerPool = null;
    let blockerPid = null;
    try {
      await store.ready;
      pool = store.createCoordinationPool({ max: 2 });
      const health = createDatasourceHealthStore({ pool: pool.pool, schema });
      await store.datasources.create({
        id: "cancel-199",
        name: "Cancel 199",
        dialect: "postgresql",
        status: "connected",
        connection: { connectionString: connection.url }
      });
      const fingerprint = await health.readFingerprint("cancel-199");
      const first = await health.record({
        datasourceId: "cancel-199",
        fingerprint: fingerprint.fingerprint,
        status: "unhealthy",
        errorCategory: "unreachable",
        runId: 1
      });
      assert.equal(first.recorded, true, "the initial health result must be stored");

      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      blockerPid = await backendPid(blocker);
      await blocker.query("BEGIN");
      await blocker.query(
        `SELECT * FROM "${schema}".cluster_datasource_health WHERE datasource_id = $1 FOR UPDATE`,
        ["cancel-199"]
      );

      const controller = new AbortController();
      const round = createHealthRoundDeadline(400, { signal: controller.signal, label: "health write round" });
      const startedAt = Date.now();
      const pending = health
        .record(
          { datasourceId: "cancel-199", fingerprint: fingerprint.fingerprint, status: "healthy", runId: 2 },
          { deadline: round, signal: controller.signal }
        )
        .then(
          () => null,
          (error) => error
        );
      const pid = await waitForWaitingBackend(
        executor,
        "dataapi-199-health-row-coordination",
        "INSERT INTO",
        "the health write to wait on the locked health row"
      );
      const outcome = await pending;
      const elapsed = Date.now() - startedAt;
      assert.ok(outcome instanceof KernelError, `a blocked health write must be refused: ${outcome}`);
      assert.ok(/round deadline/.test(outcome.message), outcome.message);
      assert.ok(
        elapsed < BOUNDED_OBSERVATION_MS,
        `the health write must end inside its round, took ${elapsed}ms instead of waiting for the lock`
      );
      assert.equal(await lockStillHeld(executor, blockerPid), true, "the test lock must still be held");
      await waitForOwnBackendEnd(executor, pid, startedAt, "the own health INSERT to end while the row is locked");
      const view = await health.get("cancel-199");
      assert.equal(view.recordedStatus, "unhealthy", "the cancelled write must not replace the stored result");
      assert.notEqual(view.recordedStatus, "healthy");
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      if (pool) await pool.close().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a health write blocked on the job fence row is cancelled at its round deadline", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      applicationName: "dataapi-199-health-fence"
    });
    let pool = null;
    let blocker = null;
    let blockerPool = null;
    let blockerPid = null;
    try {
      await store.ready;
      pool = store.createCoordinationPool({ max: 2 });
      const health = createDatasourceHealthStore({ pool: pool.pool, schema });
      await store.datasources.create({
        id: "cancel-199-fence",
        name: "Cancel 199 fence",
        dialect: "postgresql",
        status: "connected",
        connection: { connectionString: connection.url }
      });
      const fingerprint = await health.readFingerprint("cancel-199-fence");
      await insertRunningJob(executor, schema, 3);
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      blockerPid = await backendPid(blocker);
      await blocker.query("BEGIN");
      await blocker.query(`SELECT * FROM "${schema}".cluster_jobs WHERE name = $1 FOR UPDATE`, [JOB]);

      const controller = new AbortController();
      const round = createHealthRoundDeadline(400, { signal: controller.signal, label: "health fence round" });
      const startedAt = Date.now();
      const pending = health
        .record(
          {
            datasourceId: "cancel-199-fence",
            fingerprint: fingerprint.fingerprint,
            status: "healthy",
            runId: 3,
            fenceJob: JOB
          },
          { deadline: round, signal: controller.signal }
        )
        .then(
          () => null,
          (error) => error
        );
      const pid = await waitForWaitingBackend(
        executor,
        "dataapi-199-health-fence-coordination",
        "cluster_jobs",
        "the health job fence to wait on the locked job row"
      );
      const outcome = await pending;
      const elapsed = Date.now() - startedAt;
      assert.ok(outcome instanceof KernelError, `a blocked job fence must be refused: ${outcome}`);
      assert.ok(/round deadline/.test(outcome.message), outcome.message);
      assert.ok(elapsed < BOUNDED_OBSERVATION_MS, `the blocked job fence must end in ${BOUNDED_OBSERVATION_MS}ms, took ${elapsed}ms`);
      assert.equal(await lockStillHeld(executor, blockerPid), true, "the test lock must still be held");
      await waitForOwnBackendEnd(executor, pid, startedAt, "the own job fence to end while the job row is locked");
      const view = await health.get("cancel-199-fence");
      assert.equal(view === null || view.recordedStatus !== "healthy", true, "a fenced health write must not be stored");
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      if (pool) await pool.close().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a cancelled health round ends its blocked write without committing", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      applicationName: "dataapi-199-health-cancel"
    });
    let pool = null;
    let blocker = null;
    let blockerPool = null;
    let blockerPid = null;
    try {
      await store.ready;
      pool = store.createCoordinationPool({ max: 2 });
      const health = createDatasourceHealthStore({ pool: pool.pool, schema });
      await store.datasources.create({
        id: "cancel-199-signal",
        name: "Cancel 199 signal",
        dialect: "postgresql",
        status: "connected",
        connection: { connectionString: connection.url }
      });
      const fingerprint = await health.readFingerprint("cancel-199-signal");
      const first = await health.record({
        datasourceId: "cancel-199-signal",
        fingerprint: fingerprint.fingerprint,
        status: "unhealthy",
        errorCategory: "unreachable",
        runId: 1
      });
      assert.equal(first.recorded, true);

      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      blockerPid = await backendPid(blocker);
      await blocker.query("BEGIN");
      await blocker.query(
        `SELECT * FROM "${schema}".cluster_datasource_health WHERE datasource_id = $1 FOR UPDATE`,
        ["cancel-199-signal"]
      );

      const controller = new AbortController();
      const round = createHealthRoundDeadline(800, { signal: controller.signal, label: "health cancel round" });
      const startedAt = Date.now();
      const pending = health
        .record(
          {
            datasourceId: "cancel-199-signal",
            fingerprint: fingerprint.fingerprint,
            status: "healthy",
            runId: 2
          },
          { deadline: round, signal: controller.signal }
        )
        .then(
          () => null,
          (error) => error
        );
      const pid = await waitForWaitingBackend(
        executor,
        "dataapi-199-health-cancel-coordination",
        "INSERT INTO",
        "the health write to wait on the locked health row"
      );
      // The cancellation arrives while the SQL is genuinely waiting: it must
      // not be reported as done because the statement had not started yet.
      controller.abort();
      assert.equal(await ownBackendIdleOrGone(executor, pid), false, "the statement must still be waiting right after the abort");
      const outcome = await pending;
      const elapsed = Date.now() - startedAt;
      assert.ok(outcome instanceof KernelError, `a cancelled health round must be refused: ${outcome}`);
      assert.ok(/(cancel|round deadline)/i.test(outcome.message), outcome.message);
      assert.ok(elapsed < 2000, `the cancelled write must end inside its round, took ${elapsed}ms`);
      assert.equal(await lockStillHeld(executor, blockerPid), true, "the test lock must still be held");
      await waitFor(() => ownBackendIdleOrGone(executor, pid), "the cancelled own statement to end", BOUNDED_OBSERVATION_MS);
      const view = await health.get("cancel-199-signal");
      assert.equal(view.recordedStatus, "unhealthy", "a cancelled round must not commit its health result");
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      if (pool) await pool.close().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});

test("a successful health write leaves the coordination statement budget intact", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      queryTimeoutMs: 5000,
      applicationName: "dataapi-199-budget"
    });
    let pool = null;
    let blocker = null;
    let blockerPool = null;
    try {
      await store.ready;
      // One coordination connection only: the later plain statement must reuse
      // the very session the short round armed a budget on.
      pool = store.createCoordinationPool({ max: 1 });
      const health = createDatasourceHealthStore({ pool: pool.pool, schema });
      await store.datasources.create({
        id: "budget-199",
        name: "Budget 199",
        dialect: "postgresql",
        status: "connected",
        connection: { connectionString: connection.url }
      });
      const fingerprint = await health.readFingerprint("budget-199");
      const round = createHealthRoundDeadline(400, { label: "short health round" });
      const written = await health.record(
        { datasourceId: "budget-199", fingerprint: fingerprint.fingerprint, status: "healthy", runId: 1 },
        { deadline: round }
      );
      assert.equal(written.recorded, true, "the short round must still commit a real result");

      // A later ordinary coordination statement must keep the pool's own
      // budget: the round's 400 ms must not have been left on the session.
      blockerPool = new Pool(pgClientConfig(connection, { max: 1 }));
      blocker = await blockerPool.connect();
      await blocker.query("BEGIN");
      await blocker.query(
        `SELECT * FROM "${schema}".cluster_datasource_health WHERE datasource_id = $1 FOR UPDATE`,
        ["budget-199"]
      );
      const client = await pool.pool.connect();
      let settled = false;
      const blockedRead = client
        .query(`SELECT * FROM "${schema}".cluster_datasource_health WHERE datasource_id = $1 FOR UPDATE`, ["budget-199"])
        .then(
          (value) => {
            settled = true;
            return value;
          },
          (error) => {
            settled = true;
            throw error;
          }
        );
      try {
        await sleep(800);
        assert.equal(settled, false, "the coordination pool must not inherit the short round budget");
        await blocker.query("ROLLBACK");
        const result = await blockedRead;
        assert.equal(result.rowCount, 1);
      } finally {
        client.release();
        await blockedRead.catch(() => {});
      }
    } finally {
      if (blocker) await blocker.query("ROLLBACK").catch(() => {});
      if (blocker) blocker.release();
      if (blockerPool) await blockerPool.end().catch(() => {});
      if (pool) await pool.close().catch(() => {});
      await store.close().catch(() => {});
    }
  });
});
