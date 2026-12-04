"use strict";

// Connection, close and background-check boundaries (review-13 P03) against a
// real PostgreSQL server. Failures are injected only against connections that
// this test owns (`application_name`), never against another instance.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

const crypto = require("node:crypto");
const net = require("node:net");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { MIGRATIONS } = require("../../src/server/store/migrations");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

test("an unreachable server fails ready within the connect budget and still closes", async () => {
  const port = await closedPort();
  const store = createPostgresStore({
    host: "127.0.0.1",
    port,
    database: "dataapi_test",
    user: "postgres",
    password: "not-a-real-password",
    connectTimeoutMs: 2000,
    queryTimeoutMs: 2000,
    closeTimeoutMs: 5000,
    applicationName: "dataapi-resilience-unreachable"
  });

  const startedAt = Date.now();
  await assert.rejects(() => store.ready, isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
  assert.ok(Date.now() - startedAt < 5000, "connect must be bounded");
  assert.equal(store.isMigrated(), false);
  assert.equal(await store.probeMigrated(), false);

  const closeStartedAt = Date.now();
  await store.close();
  assert.ok(Date.now() - closeStartedAt < 5000, "close must not wait for an unreachable server");
});

test("close immediately after construction prevents migrations from running", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1, closeTimeoutMs: 2000 });

    const closeStartedAt = Date.now();
    await store.close();
    assert.ok(Date.now() - closeStartedAt < 10000, "close must not wait for migrations that were never started");
    await assert.rejects(() => store.ready);
    assert.equal(store.isMigrated(), false);
    assert.equal(store.poolStats().totalCount, 0);

    const tables = await executor.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
      [schema]
    );
    assert.deepEqual(tables.rows.map((row) => row.table_name), [], "a store closed before ready must create no table");

    await assert.rejects(() => store.transaction(async () => {}), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
    await assert.rejects(() => store.apis.list(), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
  });
});

test("a failing migration reports its own error and releases the pool", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const failing = {
      version: 1,
      name: "init-failure",
      async up() {
        throw new Error("init failure injection");
      }
    };
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [failing],
      codeSchemaVersion: 1
    });

    await assert.rejects(() => store.ready, /init failure injection/);
    assert.equal(store.isMigrated(), false);
    await store.close();
    assert.equal(store.poolStats().totalCount, 0);
    await assert.rejects(() => store.transaction(async () => {}), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
    await assert.rejects(() => store.apis.list(), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
  });
});

test("a query bound cancels a stuck migration instead of hanging ready", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const slow = {
      version: 1,
      name: "slow-migration",
      async up(client) {
        await client.query("SELECT pg_sleep(5)");
      }
    };
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [slow],
      codeSchemaVersion: 1,
      queryTimeoutMs: 700,
      connectTimeoutMs: 2000
    });

    const startedAt = Date.now();
    await assert.rejects(
      () => store.ready,
      isKernelError(CODES.SQLAPI_TIMEOUT),
      "a server-enforced statement timeout must be classified as a timeout"
    );
    assert.ok(Date.now() - startedAt < 4500, "the stuck statement must be cancelled well before pg_sleep(5) finishes");
    await store.close();
  });
});

test("background connection loss is contained and readiness recovers", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const applicationName = `dataapi-resilience-${crypto.randomBytes(4).toString("hex")}`;
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 2,
      applicationName
    });
    await store.ready;
    assert.equal(store.isMigrated(), true);
    await store.apis.list();

    // Resolve the exact pids first so the termination function is never
    // evaluated against the admin connection's own backend.
    const targets = await executor.query(
      "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()",
      [applicationName]
    );
    assert.ok(targets.rowCount >= 1, "the store must own at least one backend");
    for (const row of targets.rows) {
      await executor.query("SELECT pg_terminate_backend($1)", [row.pid]);
    }

    const dropped = await waitFor(() => store.isMigrated() === false, 4000);
    assert.equal(dropped, true, "an idle connection loss must drop readiness instead of crashing the process");

    assert.equal(await store.probeMigrated(), true, "readiness recovers once the database is reachable again");
    assert.equal(store.isMigrated(), true);
    await store.close();
  });
});

test("concurrent probes share one in-flight check", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    await store.ready;

    const first = store.probeMigrated();
    const second = store.probeMigrated();
    assert.equal(first, second, "a second probe must reuse the in-flight check");
    assert.equal(await first, true);

    await store.close();
    assert.equal(await store.probeMigrated(), false, "a closed store never reports migrated");
  });
});

test("the configured connection budget is honoured", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1 });
    await store.ready;
    assert.equal(store.poolStats().max, 1);

    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let signalFirst;
    const firstStarted = new Promise((resolve) => {
      signalFirst = resolve;
    });
    let secondStarted = false;

    let first = null;
    let second = null;
    try {
      first = store.transaction(async () => {
        await store.consumers.create({ id: "budget-1", name: "Budget 1" });
        signalFirst();
        await firstGate;
      });
      await firstStarted;
      assert.ok(store.poolStats().totalCount <= 1, "one client for a budget of one");

      second = store.transaction(async () => {
        secondStarted = true;
        await store.consumers.create({ id: "budget-2", name: "Budget 2" });
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(secondStarted, false, "a second transaction must wait for the only client");
      assert.ok(store.poolStats().waitingCount >= 1, "the second transaction waits in the pool queue");

      releaseFirst();
      await Promise.all([first, second]);
      assert.ok(store.poolStats().totalCount <= 1);
    } finally {
      releaseFirst();
      await Promise.all([first && first.catch(() => {}), second && second.catch(() => {})]);
      await store.close();
    }
  });
});

test("close during an in-flight transaction aborts it and cannot commit", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 2,
      closeTimeoutMs: 200
    });
    await store.ready;

    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });

    const transaction = store.transaction(async () => {
      await store.consumers.create({ id: "close-abort", name: "Abort" });
      signalStarted();
      await gate;
    });

    try {
      await started;
      assert.equal(store.poolStats().totalCount, 1, "the transaction holds one client");
      assert.equal(store.poolStats().idleCount, 0);

      // The close deadline is shorter than the gate wait, so close must abort
      // the in-flight client instead of returning while a commit is possible.
      const closeStartedAt = Date.now();
      await store.close();
      assert.ok(Date.now() - closeStartedAt < 5000, "close must be bounded");
      assert.equal(store.poolStats().totalCount, 0, "the pool must be drained");
      assert.equal(store.poolStats().idleCount, 0);
      assert.equal(store.isMigrated(), false);

      releaseGate();
      await assert.rejects(() => transaction, undefined, "the aborted transaction must not commit");
    } finally {
      releaseGate();
      await transaction.catch(() => {});
    }

    // The row must have been rolled back, and repeating close must stay safe.
    const probe = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1 });
    try {
      await probe.ready;
      assert.equal(await probe.consumers.get("close-abort"), null, "the aborted write must not be visible");
    } finally {
      await probe.close();
    }
    await store.close();
    await assert.rejects(() => store.transaction(async () => {}), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
  });
});

test("a failed close is not cached and a retry can succeed", async () => {
  // A local socket that accepts the connection but never completes the
  // PostgreSQL handshake keeps the pool's connect pending.
  const sockets = new Set();
  const blackhole = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    blackhole.once("error", reject);
    blackhole.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
  const port = blackhole.address().port;

  const store = createPostgresStore({
    host: "127.0.0.1",
    port,
    database: "dataapi_test",
    user: "postgres",
    password: "not-a-real-password",
    connectTimeoutMs: 1500,
    closeTimeoutMs: 150,
    applicationName: "dataapi-resilience-blackhole"
  });

  try {
    const firstClose = store.close();
    await assert.rejects(
      () => firstClose,
      isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE),
      "a close that cannot drain must reject instead of reporting success"
    );
    // Wait for the pending connect to give up, then retry: the failure was not
    // cached as a permanent success and a second close can complete.
    await store.ready.catch(() => {});
    await store.close();
    assert.equal(store.poolStats().closed, true);
    assert.equal(store.poolStats().totalCount, 0);
  } finally {
    await store.close().catch(() => {});
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => blackhole.close(resolve));
  }
});

test("business errors are never reclassified as driver errors", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    await store.ready;

    const businessError = new Error("query timeout while computing business rules");
    businessError.code = "57014";
    await assert.rejects(
      () =>
        store.transaction(async () => {
          throw businessError;
        }),
      (error) => error === businessError,
      "a business error with a timeout message and a SQLSTATE-shaped code must keep its identity"
    );
    await store.close();
  });
});

test("callback errors keep their identity whatever driver-shaped fields they carry", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    await store.ready;

    const variants = [];
    const fakeUnique = new Error("synthetic unique violation");
    fakeUnique.code = "23505";
    fakeUnique.severity = "ERROR";
    variants.push(fakeUnique);
    const fakeSocket = new Error("synthetic reset");
    fakeSocket.code = "ECONNRESET";
    variants.push(fakeSocket);
    const fakeTimeout = new Error("query timeout in business logic");
    fakeTimeout.code = "57014";
    fakeTimeout.severity = "ERROR";
    variants.push(fakeTimeout);

    for (const error of variants) {
      await assert.rejects(
        () =>
          store.transaction(async () => {
            throw error;
          }),
        (thrown) => thrown === error,
        `callback error ${error.code} must keep its identity`
      );
    }

    // A real driver error raised inside the callback is still classified,
    // because the query boundary maps it before it reaches the callback error.
    await assert.rejects(
      () =>
        store.transaction(async () => {
          await store.consumers.create({ id: "mapped-driver", name: "Mapped" });
          await store.consumers.create({ id: "mapped-driver", name: "Mapped again" });
        }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
    );

    await store.close();
  });
});

test("the public constructor rejects unbounded or malformed budgets", async () => {
  const base = { host: "127.0.0.1", port: 1 };
  const attempt = (extra) => createPostgresStore({ ...base, ...extra });

  for (const bad of [0, -1, 1.5, "5", 1000, Number.NaN, Infinity]) {
    assert.throws(() => attempt({ max: bad }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED), `max ${JSON.stringify(bad)}`);
  }
  for (const key of ["connectTimeoutMs", "queryTimeoutMs", "idleInTransactionTimeoutMs", "closeTimeoutMs"]) {
    for (const bad of [0, -1, "1000", Number.NaN]) {
      assert.throws(
        () => attempt({ [key]: bad }),
        isKernelError(CODES.SQLAPI_VALIDATION_FAILED),
        `${key} ${JSON.stringify(bad)}`
      );
    }
  }

  assert.throws(() => attempt({ schema: "a".repeat(64) }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(() => attempt({ schema: "Bad-Schema" }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(() => attempt({ schema: "" }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(() => attempt({ pool: { ...base, max: 0 } }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(() => attempt({ pool: { ...base, idleTimeoutMillis: -1 } }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(() => attempt({ pool: { ...base, query_timeout: 1000 } }), /query_timeout is not supported/);
  assert.throws(() => attempt({ max: 6, pool: { ...base, max: 7 } }), /Conflicting budget configuration/);
  assert.throws(() => attempt({ queryTimeoutMs: 1000, pool: { ...base, statement_timeout: 2000 } }), /Conflicting/);
  assert.throws(
    () => attempt({ connectTimeoutMs: 1000, pool: { ...base, connectionTimeoutMillis: 2000 } }),
    /Conflicting/
  );

  const valid = attempt({
    max: 3,
    connectTimeoutMs: 2000,
    queryTimeoutMs: 5000,
    idleInTransactionTimeoutMs: 9000,
    closeTimeoutMs: 1000,
    pool: { ...base, idleTimeoutMillis: 0 }
  });
  assert.equal(valid.describe().poolMax, 3);
  assert.deepEqual(valid.describe().budgets, {
    connectTimeoutMs: 2000,
    queryTimeoutMs: 5000,
    idleInTransactionTimeoutMs: 9000,
    closeTimeoutMs: 1000
  });
  await valid.close();
});
