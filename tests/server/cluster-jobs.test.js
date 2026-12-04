"use strict";

/**
 * Contract tests for src/server/cluster/jobs.js (review-16 K01/K03/K04).
 *
 * Real mutex behaviour (session advisory locks, takeover after a dropped
 * connection, fenced state writes, shutdown) is verified against a real
 * PostgreSQL server in tests/integration/pg-cluster-jobs.test.js. These tests
 * pin the public contract, the local concurrency budget, cancellation and the
 * failure handling that must not depend on a database being reachable.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { createPgJobCoordinator, jobLockKeys, sanitizeErrorText } = require("../../src/server/cluster");

const NOW = 1_700_000_000_000;
const SECRETS = [
  "sup3r-secret",
  "hunter2",
  "db.internal",
  "token-abc123",
  "SECRETCODE",
  "client-secret-value"
];

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

function createFakePool(options = {}) {
  const poolQueries = [];
  const clients = [];
  const timeline = [];
  const state = {
    acquired: options.acquired ?? true,
    unlockFails: options.unlockFails ?? false,
    jobRows: options.jobRows ?? [],
    runRows: options.runRows ?? []
  };

  async function respond(text, params) {
    const sql = String(text).replace(/\s+/g, " ").trim();
    if (/pg_try_advisory_lock/i.test(sql)) {
      return { rows: [{ acquired: state.acquired, pid: 4242 }], rowCount: 1 };
    }
    if (/pg_advisory_unlock/i.test(sql)) {
      if (state.unlockFails) {
        const error = new Error("Connection terminated unexpectedly");
        error.code = "57P01";
        throw error;
      }
      return { rows: [{ unlocked: true }], rowCount: 1 };
    }
    if (/^INSERT INTO .*cluster_job_runs/i.test(sql)) {
      return { rows: [{ id: "7", started_at: new Date(NOW) }], rowCount: 1 };
    }
    if (/^UPDATE .*cluster_job_runs/i.test(sql)) {
      return { rows: [{ started_at: new Date(NOW), finished_at: new Date(NOW + 5), duration_ms: "5" }], rowCount: 1 };
    }
    if (/^INSERT INTO .*cluster_jobs/i.test(sql)) {
      return { rows: [{ name: params[0], run_count: "1", last_started_at: new Date(NOW) }], rowCount: 1 };
    }
    if (/^UPDATE .*cluster_jobs/i.test(sql)) {
      return { rows: [{ name: params[0], last_status: params[1], current_run_id: null }], rowCount: 1 };
    }
    if (/^DELETE FROM .*cluster_job_runs/i.test(sql)) {
      return { rows: [], rowCount: options.deletedRuns ?? 2 };
    }
    if (/cluster_jobs/i.test(sql) && /SELECT/i.test(sql)) {
      return { rows: state.jobRows, rowCount: state.jobRows.length };
    }
    if (/cluster_job_runs/i.test(sql) && /SELECT/i.test(sql)) {
      return { rows: state.runRows, rowCount: state.runRows.length };
    }
    return { rows: [], rowCount: 0 };
  }

  function gateFor(text) {
    if (!options.gates) return null;
    for (const [pattern, promise] of Object.entries(options.gates)) {
      if (new RegExp(pattern).test(String(text))) return promise;
    }
    return null;
  }

  function attachClientListeners(client) {
    const listeners = new Map();
    client.listeners = listeners;
    client.on = (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return client;
    };
    client.removeListener = (event, handler) => {
      const list = listeners.get(event) || [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
      return client;
    };
    client.listenerCount = (event) => (listeners.get(event) || []).length;
    client.emit = (event, payload) => {
      for (const handler of [...(listeners.get(event) || [])]) handler(payload);
      return true;
    };
  }

  const pool = {
    options: { max: options.poolMax ?? 5 },
    queries: poolQueries,
    clients,
    timeline,
    listeners: new Map(),
    on(event, handler) {
      if (!pool.listeners.has(event)) pool.listeners.set(event, []);
      pool.listeners.get(event).push(handler);
      return pool;
    },
    listenerCount(event) {
      return (pool.listeners.get(event) || []).length;
    },
    async connect() {
      if (options.connectPending) return options.connectPending;
      if (options.connectError) throw options.connectError;
      const client = {
        queries: [],
        released: false,
        releaseArg: null,
        async query(text, params) {
          client.queries.push({ text, params });
          timeline.push({ scope: "lock", text: String(text).replace(/\s+/g, " ").trim(), params });
          if (options.failOn && options.failOn(text, params)) throw options.failOn(text, params);
          const gate = gateFor(text);
          if (gate) await gate;
          return respond(text, params);
        },
        release(arg) {
          client.released = true;
          client.releaseArg = arg === undefined ? null : arg;
          timeline.push({ scope: "lock", text: "RELEASE" });
        }
      };
      attachClientListeners(client);
      clients.push(client);
      return client;
    },
    async query(text, params) {
      poolQueries.push({ text, params });
      timeline.push({ scope: "pool", text: String(text).replace(/\s+/g, " ").trim(), params });
      if (options.failOn && options.failOn(text, params)) throw options.failOn(text, params);
      const gate = gateFor(text);
      if (gate) await gate;
      return respond(text, params);
    }
  };
  return pool;
}

function timelineIndex(timeline, pattern) {
  return timeline.findIndex((entry) => pattern.test(entry.text));
}

test("job coordinator validates its configuration", () => {
  assert.throws(() => createPgJobCoordinator(), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(
    () => createPgJobCoordinator({ pool: {}, schema: "public" }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  assert.throws(
    () => createPgJobCoordinator({ pool: createFakePool(), schema: "bad schema" }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  assert.throws(
    () => createPgJobCoordinator({ pool: createFakePool(), schema: "public", maxConcurrent: 0 }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  assert.throws(
    () => createPgJobCoordinator({ pool: createFakePool(), schema: "public", maxConcurrent: 1.5 }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  for (const overrides of [
    { statementTimeoutMs: 0 },
    { statementTimeoutMs: "5000" },
    { connectTimeoutMs: 0 },
    { connectTimeoutMs: -5 }
  ]) {
    assert.throws(
      () => createPgJobCoordinator({ pool: createFakePool(), schema: "public", ...overrides }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED),
      `${JSON.stringify(overrides)} must be rejected`
    );
  }
});

test("job coordinator refuses a budget that would starve request traffic", () => {
  assert.throws(
    () => createPgJobCoordinator({ pool: createFakePool({ poolMax: 3 }), schema: "public", maxConcurrent: 3 }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  assert.throws(
    () => createPgJobCoordinator({ pool: createFakePool({ poolMax: 2 }), schema: "public", maxConcurrent: 2 }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  const ok = createPgJobCoordinator({ pool: createFakePool({ poolMax: 3 }), schema: "public", maxConcurrent: 2 });
  assert.deepEqual(ok.budget(), { poolMax: 3, maxConcurrent: 2, active: 0, available: 2 });
});

test("job coordinator validates runOnce arguments", async () => {
  const coordinator = createPgJobCoordinator({ pool: createFakePool(), schema: "public" });
  await assert.rejects(() => coordinator.runOnce("", () => {}), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  await assert.rejects(() => coordinator.runOnce("a b", () => {}), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  await assert.rejects(() => coordinator.runOnce("x".repeat(129), () => {}), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  await assert.rejects(() => coordinator.runOnce("retention", null), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
});

test("job coordinator runs a job, fences its state and unlocks last", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });
  let handlerContext = null;

  const outcome = await coordinator.runOnce("retention-purge", async (context) => {
    handlerContext = context;
    return { removed: 3 };
  });

  assert.equal(outcome.status, "ran");
  assert.deepEqual(outcome.result, { removed: 3 });
  assert.equal(outcome.name, "retention-purge");
  assert.equal(handlerContext.name, "retention-purge");
  assert.ok(handlerContext.runId);
  assert.ok(handlerContext.signal instanceof AbortSignal);
  assert.equal(handlerContext.signal.aborted, false);

  const lockClient = pool.clients[0];
  assert.ok(lockClient.queries.some((entry) => /pg_try_advisory_lock/i.test(entry.text)));
  assert.ok(lockClient.queries.some((entry) => /pg_advisory_unlock/i.test(entry.text)));
  assert.equal(lockClient.released, true);

  const allSql = [...pool.queries, ...pool.clients.flatMap((client) => client.queries)].map((entry) =>
    entry.text.replace(/\s+/g, " ")
  );
  assert.ok(allSql.some((text) => /INSERT INTO .*cluster_jobs/i.test(text)), "job state must be written");
  assert.ok(allSql.some((text) => /INSERT INTO .*cluster_job_runs/i.test(text)), "run history must be written");
  assert.ok(allSql.some((text) => /UPDATE .*cluster_job_runs/i.test(text)));
  assert.ok(allSql.some((text) => /UPDATE .*cluster_jobs/i.test(text)));
  assert.ok(
    !allSql.some((text) => /CREATE TABLE/i.test(text)),
    "the coordinator must never create tables at request time"
  );

  const startRun = timelineIndex(pool.timeline, /cluster_job_runs/i);
  const startJob = timelineIndex(pool.timeline, /cluster_jobs/i);
  assert.ok(startRun >= 0 && startJob >= 0, "start must write the run row and the fenced job row");
  const finishJob = pool.timeline.findIndex((entry) => /UPDATE .*cluster_jobs/i.test(entry.text));
  const unlock = timelineIndex(pool.timeline, /pg_advisory_unlock/i);
  assert.ok(finishJob >= 0 && unlock > finishJob, "the session lock must be released only after the state is committed");
  assert.deepEqual(coordinator.budget().active, 0);
});

test("job coordinator skips a job another instance is already running", async () => {
  const pool = createFakePool({ acquired: false });
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  const outcome = await coordinator.runOnce("retention-purge", async () => ({ removed: 1 }));

  assert.equal(outcome.status, "skipped");
  assert.equal(outcome.reason, "locked");
  assert.equal(outcome.name, "retention-purge");
  const lockClient = pool.clients[0];
  assert.ok(!lockClient.queries.some((entry) => /pg_advisory_unlock/i.test(entry.text)), "nothing to unlock");
  assert.equal(lockClient.released, true, "a skipped run must not leak its connection");
  assert.equal(lockClient.listenerCount("error"), 0, "a skipped run must not leave listeners behind");
  assert.ok(
    !pool.timeline.some((entry) => /cluster_job_runs/i.test(entry.text)),
    "a skipped run must not be written as a run"
  );
});

test("job coordinator reports a failed run without throwing by default", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  const outcome = await coordinator.runOnce("idp-sync", async () => {
    throw new Error("directory unreachable");
  });

  assert.equal(outcome.status, "failed");
  assert.match(outcome.error, /directory unreachable/);
  assert.equal(outcome.errorCategory, "handler-error");
  assert.equal(outcome.lockLost, false);
  const runUpdate = pool.timeline.filter((entry) => /UPDATE .*cluster_job_runs/i.test(entry.text));
  assert.ok(runUpdate.length >= 1);
  const jobUpdate = pool.timeline.filter((entry) => /UPDATE .*cluster_jobs/i.test(entry.text));
  assert.ok(jobUpdate.length >= 1);
  assert.equal(pool.clients[0].released, true);
});

test("job coordinator can be asked to rethrow a failed handler after persisting it", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  await assert.rejects(
    () =>
      coordinator.runOnce(
        "idp-sync",
        async () => {
          throw new Error("directory unreachable");
        },
        { throwOnError: true }
      ),
    /directory unreachable/
  );
  assert.ok(pool.timeline.some((entry) => /UPDATE .*cluster_job_runs/i.test(entry.text)));
});

test("job coordinator never claims success when the lock connection was lost", async () => {
  const pool = createFakePool({ unlockFails: true });
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  const outcome = await coordinator.runOnce("retention-purge", async () => ({ removed: 2 }));

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.lockLost, true);
  assert.match(outcome.error, /lock/i);
  assert.equal(pool.clients[0].releaseArg, true, "a dead lock connection must be destroyed");
});

test("job coordinator removes its lock-connection listeners after every run", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  await coordinator.runOnce("retention-purge", async () => "ok");
  await coordinator.runOnce("retention-purge", async () => "ok");

  for (const client of pool.clients) {
    assert.equal(client.listenerCount("error"), 0, "error listeners must be removed");
    assert.equal(client.listenerCount("end"), 0, "end listeners must be removed");
  }
  assert.ok(pool.listenerCount("error") >= 1, "an idle pool error must not become an unhandled exception");
});

test("job coordinator aborts the handler signal when the lock connection fails", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });
  let aborted = false;
  let releaseHandler;
  const gate = new Promise((resolve) => {
    releaseHandler = resolve;
  });

  const running = coordinator.runOnce("idp-sync", async ({ signal }) => {
    signal.addEventListener("abort", () => {
      aborted = true;
      releaseHandler();
    });
    await gate;
    return "finished after cancellation";
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  pool.clients[0].emit("error", new Error("Connection terminated unexpectedly"));
  const outcome = await running;

  assert.equal(aborted, true, "the handler must be told to cancel");
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.lockLost, true);
  assert.equal(pool.clients[0].listenerCount("error"), 0);
  assert.equal(pool.clients[0].listenerCount("end"), 0);
});

test("job coordinator keeps credentials out of outcomes, details and stored state", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  const outcome = await coordinator.runOnce("idp-sync", async () => {
    throw new Error(
      "cannot reach postgresql://sync:sup3r-secret@db.internal:5432/directory?password=hunter2 " +
        "token=token-abc123 code=SECRETCODE client_secret=client-secret-value"
    );
  });

  assert.equal(outcome.status, "failed");
  const serializedOutcome = JSON.stringify(outcome);
  const storedError = pool.timeline
    .filter((entry) => /UPDATE .*cluster_job_runs/i.test(entry.text))
    .map((entry) => JSON.stringify(entry))
    .join(" ");
  const jobError = pool.timeline
    .filter((entry) => /UPDATE .*cluster_jobs/i.test(entry.text))
    .map((entry) => JSON.stringify(entry))
    .join(" ");
  for (const secret of SECRETS) {
    assert.ok(!serializedOutcome.includes(secret), `outcome leaked ${secret}`);
    assert.ok(!storedError.includes(secret), `run history leaked ${secret}`);
    assert.ok(!jobError.includes(secret), `job state leaked ${secret}`);
  }
});

test("job coordinator failures expose only a stable classification", async () => {
  const pool = createFakePool({
    connectError: new Error(
      "connect ECONNREFUSED for postgresql://sync:sup3r-secret@db.internal:5432/directory?password=hunter2"
    )
  });
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  await assert.rejects(
    () => coordinator.runOnce("idp-sync", async () => "never"),
    (error) => {
      assert.ok(error instanceof KernelError);
      assert.equal(error.code, CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
      assert.equal(error.details.failClosed, true);
      assert.ok(typeof error.details.category === "string" && error.details.category.length > 0);
      assert.deepEqual(Object.keys(error.details).sort(), ["category", "failClosed", "phase"]);
      const serialized = JSON.stringify(error.toJSON());
      for (const secret of ["sup3r-secret", "hunter2", "db.internal", "ECONNREFUSED"]) {
        assert.ok(!serialized.includes(secret), `details leaked ${secret}`);
      }
      return true;
    }
  );
});

test("job coordinator reserves a budget slot before any asynchronous work", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public", maxConcurrent: 1 });

  const [first, second] = await Promise.all([
    coordinator.runOnce("job-a", async () => "a"),
    coordinator.runOnce("job-b", async () => "b")
  ]);

  assert.equal(first.status, "ran");
  assert.equal(second.status, "skipped");
  assert.equal(second.reason, "budget");
  assert.equal(coordinator.budget().active, 0);
});

test("job coordinator budget refusal happens before opening a lock connection", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public", maxConcurrent: 1 });
  let releaseFirst;
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const first = coordinator.runOnce("retention-purge", async () => {
    await gate;
    return "done";
  });
  const second = await coordinator.runOnce("other-job", async () => "should not run");

  assert.equal(second.status, "skipped");
  assert.equal(second.reason, "budget");
  assert.equal(pool.clients.length, 1, "a budget refusal must not open another lock connection");
  assert.equal(coordinator.budget().active, 1);
  releaseFirst();
  assert.equal((await first).status, "ran");
  assert.equal(coordinator.budget().active, 0);
});

test("job coordinator gives up on a pool that never hands out a connection", async () => {
  let lateClient = null;
  const pending = new Promise((resolve) => {
    lateClient = resolve;
  });
  const pool = createFakePool({ connectPending: pending });
  const coordinator = createPgJobCoordinator({ pool, schema: "public", connectTimeoutMs: 30 });

  await assert.rejects(
    () => coordinator.runOnce("retention-purge", async () => "never"),
    isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );
  assert.equal(coordinator.budget().active, 0, "a timed-out run must release its budget slot");

  const client = {
    queries: [],
    released: false,
    releaseArg: null,
    async query() {
      return { rows: [], rowCount: 0 };
    },
    release(arg) {
      client.released = true;
      client.releaseArg = arg === undefined ? null : arg;
    }
  };
  lateClient(client);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.released, true, "a connection that arrives after the deadline must be returned");
});

test("job coordinator shutdown waits for in-flight work and refuses new runs", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });
  let releaseHandler;
  const gate = new Promise((resolve) => {
    releaseHandler = resolve;
  });
  const running = coordinator.runOnce("retention-purge", async () => {
    await gate;
    return "finished";
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  const first = coordinator.close({ timeoutMs: 2000 });
  const second = coordinator.close({ timeoutMs: 2000 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseHandler();
  const [closed, concurrentClose] = await Promise.all([first, second]);
  const outcome = await running;

  assert.equal(outcome.status, "ran");
  assert.equal(closed.closed, true);
  assert.equal(closed.aborted, false);
  assert.deepEqual(concurrentClose, closed, "two concurrent closes must share one completion");
  assert.equal(pool.clients[0].releaseArg, null, "a graceful close must return the lock connection to the pool");

  const refused = await coordinator.runOnce("retention-purge", async () => "nope");
  assert.equal(refused.status, "skipped");
  assert.equal(refused.reason, "shutdown");

  const again = await coordinator.close();
  assert.equal(again.closed, true);
});

test("job coordinator shutdown aborts a stuck run, signals it and destroys its lock connection", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });
  let aborted = false;
  const running = coordinator.runOnce("stuck-job", async ({ signal }) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    return new Promise(() => {});
  });
  running.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));

  const closed = await coordinator.close({ timeoutMs: 20 });

  assert.equal(closed.aborted, true);
  assert.equal(aborted, true, "an aborted run must be cancelled through its signal");
  assert.equal(pool.clients[0].released, true);
  assert.equal(pool.clients[0].releaseArg, true, "the lock connection must be destroyed, releasing the advisory lock");
  const refused = await coordinator.runOnce("stuck-job", async () => "nope");
  assert.equal(refused.status, "skipped");
  assert.equal(refused.reason, "shutdown");
});

test("job coordinator exposes read-only status, history and pruning", async () => {
  const pool = createFakePool({
    jobRows: [{ name: "retention-purge", last_status: "ok", run_count: "3", consecutive_failures: 0 }],
    runRows: [{ id: "9", name: "retention-purge", status: "ok" }]
  });
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });

  const rows = await coordinator.status();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "retention-purge");

  const single = await coordinator.status("retention-purge");
  assert.equal(single.name, "retention-purge");

  const history = await coordinator.history("retention-purge", { limit: 5 });
  assert.equal(history.length, 1);

  const pruned = await coordinator.pruneHistory({ olderThanMs: 1000 });
  assert.equal(pruned.deleted, 2);
  await assert.rejects(() => coordinator.pruneHistory({ olderThanMs: 0 }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  await assert.rejects(() => coordinator.history("retention-purge", { limit: 0 }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
});

test("job lock keys are stable per schema and differ across schemas", () => {
  const first = jobLockKeys("tenant_a", "retention-purge");
  const second = jobLockKeys("tenant_a", "retention-purge");
  const otherJob = jobLockKeys("tenant_a", "idp-sync");
  const otherSchema = jobLockKeys("tenant_b", "retention-purge");
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, otherJob);
  assert.notDeepEqual(first, otherSchema, "same job name in another schema must not skip each other");
  for (const key of [...first, ...otherJob, ...otherSchema]) {
    assert.ok(Number.isInteger(key));
    assert.ok(key >= 1 && key <= 0x7fffffff, `${key} must be a positive int4 advisory lock value`);
  }
});

test("job coordinator never runs a connection that arrives after close", async () => {
  let deliver = null;
  const pending = new Promise((resolve) => {
    deliver = resolve;
  });
  const pool = createFakePool({ connectPending: pending });
  const coordinator = createPgJobCoordinator({ pool, schema: "public", connectTimeoutMs: 5000 });
  let handlerCalls = 0;

  const running = coordinator.runOnce("job-a", async () => {
    handlerCalls += 1;
    return "never";
  });
  const closed = await coordinator.close({ timeoutMs: 0 });
  assert.equal(closed.aborted, true);

  const lateClient = (() => {
    const client = {
      queries: [],
      released: false,
      releaseArg: null,
      listeners: new Map(),
      async query(text, params) {
        client.queries.push({ text, params });
        return { rows: [], rowCount: 0 };
      },
      release(arg) {
        client.released = true;
        client.releaseArg = arg === undefined ? null : arg;
      },
      on(event, handler) {
        if (!client.listeners.has(event)) client.listeners.set(event, []);
        client.listeners.get(event).push(handler);
        return client;
      },
      removeListener(event, handler) {
        const list = client.listeners.get(event) || [];
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
        return client;
      }
    };
    return client;
  })();
  deliver(lateClient);

  const outcome = await running;
  assert.equal(outcome.status, "skipped");
  assert.equal(outcome.reason, "shutdown");
  assert.equal(handlerCalls, 0, "a late connection must never run the handler");
  assert.equal(lateClient.queries.length, 0, "a late connection must never take the lock");
  assert.equal(lateClient.released, true);
  assert.equal(lateClient.releaseArg, true, "the late connection must be destroyed, not returned idle");
  assert.equal(coordinator.budget().active, 0, "the reservation must retire");
});

test("job coordinator records a failure, not a success, for a handler cancelled by close", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });
  let releaseHandler;
  const gate = new Promise((resolve) => {
    releaseHandler = resolve;
  });
  let observedAbort = false;

  const running = coordinator.runOnce("idp-sync", async ({ signal }) => {
    signal.addEventListener("abort", () => {
      observedAbort = true;
    });
    await gate;
    return "finished anyway";
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const closed = await coordinator.close({ timeoutMs: 0 });
  assert.equal(closed.aborted, true);
  assert.equal(observedAbort, true);
  releaseHandler();

  const outcome = await running;
  assert.equal(outcome.status, "failed", "a cancelled run must never be recorded as ran");
  assert.equal(outcome.cancelled, true);
  const runUpdate = pool.timeline.find((entry) => /UPDATE .*cluster_job_runs/i.test(entry.text));
  assert.ok(runUpdate, "the cancelled run must still be recorded");
});

test("job coordinator destroys a connection whose statement exceeded its client deadline", async () => {
  const hang = () => new Promise(() => {});
  const pool = createFakePool();
  const originalConnect = pool.connect.bind(pool);
  pool.connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query.bind(client);
    client.query = (text, params) =>
      /pg_try_advisory_lock|cluster_jobs/i.test(String(text)) ? hang() : originalQuery(text, params);
    return client;
  };
  const coordinator = createPgJobCoordinator({ pool, schema: "public", statementTimeoutMs: 30 });

  await assert.rejects(
    () => coordinator.runOnce("idp-sync", async () => "never"),
    isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );
  assert.equal(pool.clients[0].released, true);
  assert.equal(pool.clients[0].releaseArg, true, "a black-holed connection must be destroyed");
  assert.equal(coordinator.budget().active, 0, "the reservation must retire after a deadline");
});

test("job coordinator records a failed run when the start commit lands after close", async () => {
  let releaseCommit;
  const commitGate = new Promise((resolve) => {
    releaseCommit = resolve;
  });
  const pool = createFakePool({ gates: { "^COMMIT$": commitGate } });
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });
  let handlerCalls = 0;

  const running = coordinator.runOnce("idp-sync", async () => {
    handlerCalls += 1;
    return "never";
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const closed = await coordinator.close({ timeoutMs: 0 });
  assert.equal(closed.aborted, true);

  releaseCommit();
  const outcome = await running;

  assert.equal(handlerCalls, 0, "a start that commits after close must not run the handler");
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.errorCategory, "cancelled");
  const runUpdate = pool.timeline.find((entry) => /UPDATE .*cluster_job_runs/i.test(entry.text));
  assert.ok(runUpdate, "the started run must be finalized");
  assert.equal(runUpdate.params[1], "failed", "the run must never stay permanently running");
  assert.equal(coordinator.budget().active, 0, "the reservation must retire");
});

test("cluster error sanitization removes credentials from free text and json", () => {
  const payload = JSON.stringify({
    password: "sentinel-secret",
    token: "sentinel-token",
    connection: { password: "nested-secret" }
  });
  const samples = [
    payload,
    `cannot reach postgresql://sync:sup3r-secret@db.internal:5432/directory?password=hunter2&token=token-abc123&code=SECRETCODE`,
    "auth failed: Authorization: Bearer abc.def.ghi",
    '{"client_secret":"shh-1","note":"keep me"}',
    'password="quoted value with spaces" token=bare-value-with-space-boundary',
    "password%3Dpercent%2Dencoded-secret&token%3Dencoded-token",
    "{\uFF30\uFF21\uFF33\uFF33\uFF37\uFF2F\uFF32\uFF24\":\"fullwidth-secret\"}"
  ];
  const secrets = [
    "sentinel-secret",
    "sentinel-token",
    "nested-secret",
    "sup3r-secret",
    "hunter2",
    "token-abc123",
    "SECRETCODE",
    "abc.def.ghi",
    "shh-1",
    "quoted value with spaces",
    "bare-value-with-space-boundary",
    "percent-encoded-secret",
    "encoded-token",
    "fullwidth-secret"
  ];

  for (const sample of samples) {
    const sanitized = sanitizeErrorText(sample);
    for (const secret of secrets) {
      assert.ok(!sanitized.includes(secret), `sanitized text leaked ${secret}: ${sanitized}`);
    }
  }
  assert.match(sanitizeErrorText('{"client_secret":"shh-1","note":"keep me"}'), /keep me/);
  assert.match(sanitizeErrorText(payload), /\[redacted\]/);
  assert.ok(sanitizeErrorText("lorem ipsum ".repeat(200)).length <= 500);
  assert.ok(!sanitizeErrorText("blob " + "A".repeat(120)).includes("A".repeat(120)));
});

test("job coordinator stores only a sanitized classification for json handler errors", async () => {
  const pool = createFakePool();
  const coordinator = createPgJobCoordinator({ pool, schema: "public" });
  const payload = JSON.stringify({
    password: "sentinel-secret",
    token: "sentinel-token",
    connection: { password: "nested-secret" }
  });

  const outcome = await coordinator.runOnce("idp-sync", async () => {
    throw new Error(payload);
  });

  const stored = pool.timeline
    .filter((entry) => /cluster_job_runs|cluster_jobs/i.test(entry.text))
    .map((entry) => JSON.stringify(entry.params || []))
    .join(" ");
  for (const secret of ["sentinel-secret", "sentinel-token", "nested-secret"]) {
    assert.ok(!stored.includes(secret), `stored state leaked ${secret}`);
    assert.ok(!JSON.stringify(outcome).includes(secret), `outcome leaked ${secret}`);
  }
  assert.match(outcome.error, /handler-error\(Error\)/);
  assert.match(outcome.error, /trace=[0-9a-f]{8}/);
  assert.match(outcome.traceId, /^[0-9a-f]{8}$/);
});
