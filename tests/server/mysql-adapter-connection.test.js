"use strict";

// Connection whitelist, pool ownership, deadlines, and error mapping for the
// MySQL adapter. A fake driver keeps these runs deterministic and database free.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { CODES, KernelError } = require("../../src/kernel/errors");
const { createMysqlAdapter, normalizeMysqlConnection } = require("../../src/server/datasource/adapters/mysql");

function codeOf(err) {
  return err instanceof KernelError ? err.code : null;
}

function makeConnection(state, handlers = {}) {
  const conn = {
    queries: [],
    destroyed: false,
    released: false,
    destroy() {
      conn.destroyed = true;
      state.destroyed += 1;
    },
    release() {
      conn.released = true;
      state.released += 1;
    },
    query(sql, values) {
      conn.queries.push({ sql, values });
      if (handlers.query) return Promise.resolve(handlers.query(sql, values, conn));
      if (/^(START TRANSACTION|SET SESSION|COMMIT|ROLLBACK)/i.test(sql)) return Promise.resolve([{}, []]);
      return Promise.resolve([[{ id: 1 }], []]);
    }
  };
  state.connections.push(conn);
  return conn;
}

function makePool(handlers = {}) {
  const state = { connections: [], endCalls: 0, destroyed: 0, released: 0 };
  const pool = {
    state,
    getConnection: handlers.getConnection || (async () => makeConnection(state, handlers)),
    end: handlers.end || (async () => {
      state.endCalls += 1;
    })
  };
  return pool;
}

function adapterWith(pool, options = {}) {
  return createMysqlAdapter({
    allowedHosts: ["127.0.0.1"],
    mysql: { createPool: () => pool },
    ...options
  });
}

function makeDriver(handlers = {}) {
  const configs = [];
  const pools = [];
  return {
    configs,
    pools,
    createPool(config) {
      configs.push(config);
      const pool = makePool(handlers);
      pools.push(pool);
      return pool;
    }
  };
}

const DS = { connection: { host: "127.0.0.1", port: 3306, user: "u", password: "p", database: "d" } };

test("mysql-adapter: connection configuration is a strict whitelist", () => {
  const options = { allowedHosts: ["127.0.0.1", "db.example"] };
  const clean = normalizeMysqlConnection({ host: "127.0.0.1", port: 3306, database: "d", user: "u", password: "p" }, options);
  assert.deepEqual(clean, { host: "127.0.0.1", port: 3306, database: "d", user: "u", password: "p" });

  assert.throws(() => normalizeMysqlConnection({ host: "127.0.0.1", options: { x: 1 } }, options), (err) =>
    codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  assert.throws(() => normalizeMysqlConnection({ host: "127.0.0.1", multipleStatements: true }, options), (err) =>
    codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  assert.throws(
    () => normalizeMysqlConnection({ host: "db.example", ssl: { rejectUnauthorized: false } }, options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED && !err.message.includes("false")
  );
  assert.throws(
    () => normalizeMysqlConnection({ host: "db.example", ssl: { unknownOption: 1 } }, options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  // TLS on a literal IP cannot be identity-verified before authentication.
  assert.throws(
    () => normalizeMysqlConnection({ host: "127.0.0.1", ssl: true }, options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED && /verifiable host name/.test(err.message)
  );
  assert.throws(
    () => normalizeMysqlConnection({ host: "127.0.0.1", port: "3306" }, options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  assert.throws(
    () => normalizeMysqlConnection("postgresql://u:p@127.0.0.1/d", options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  assert.throws(
    () => normalizeMysqlConnection("mysql://u:p@127.0.0.1/d?ssl=require&localInfile=1", options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  const fromUrl = normalizeMysqlConnection("mysql://u:p@db.example:3307/d?ssl=require", options);
  assert.equal(fromUrl.port, 3307);
  assert.deepEqual(fromUrl.ssl, { verifyIdentity: true, rejectUnauthorized: true });
  assert.deepEqual(
    normalizeMysqlConnection({ host: "db.example", ssl: true }, options).ssl,
    { verifyIdentity: true, rejectUnauthorized: true }
  );

  // Production without an allowlist is refused.
  assert.throws(
    () => normalizeMysqlConnection({ host: "10.0.0.9", database: "d" }, {}),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
});

test("mysql-adapter: adapter options are validated and the caller object is not mutated", () => {
  const options = { allowedHosts: ["127.0.0.1"], connectionLimit: 2 };
  const snapshot = JSON.stringify(options);
  const adapter = createMysqlAdapter({ ...options, mysql: { createPool: () => makePool() } });
  assert.equal(adapter.dialect, "mysql");
  assert.equal(typeof adapter.executeQuery, "function");
  assert.equal(typeof adapter.testConnection, "function");
  assert.equal(typeof adapter.close, "function");
  assert.equal(JSON.stringify(options), snapshot);

  assert.throws(
    () => createMysqlAdapter({ ...options, unknownOption: true, mysql: { createPool: () => makePool() } }),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  assert.throws(
    () => createMysqlAdapter({ ...options, connectionLimit: 0, mysql: { createPool: () => makePool() } }),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
});

test("mysql-adapter: rejected SQL never opens a pool and the read-only flow is ordered", async () => {
  let poolCreated = 0;
  const pool = makePool();
  const adapter = createMysqlAdapter({
    allowedHosts: ["127.0.0.1"],
    mysql: {
      createPool: () => {
        poolCreated += 1;
        return pool;
      }
    }
  });

  await assert.rejects(
    () => adapter.executeQuery(DS, { sql: "INSERT INTO t VALUES (1)", params: {}, timeoutMs: 1000, maxRows: 10 }),
    (err) => codeOf(err) === CODES.SQLAPI_SQL_REJECTED
  );
  assert.equal(poolCreated, 0);

  const result = await adapter.executeQuery(DS, {
    sql: "SELECT id FROM t WHERE id = :id ORDER BY id LIMIT 5",
    params: { id: 1 },
    timeoutMs: 1000,
    maxRows: 2
  });
  assert.equal(poolCreated, 1);
  const conn = pool.state.connections[0];
  assert.equal(conn.queries[0].sql, "SET SESSION max_execution_time = 1000");
  assert.equal(conn.queries[1].sql, "START TRANSACTION READ ONLY");
  assert.match(conn.queries[2].sql, /AS dataapi_bounded LIMIT \?$/);
  assert.match(conn.queries[2].sql, /ORDER BY id LIMIT 5/);
  assert.deepEqual(conn.queries[2].values, [1, 3]);
  assert.equal(conn.queries[3].sql, "COMMIT");
  assert.equal(conn.released, true);
  assert.equal(result.truncated, false);
  assert.equal(result.boundedLimit, 3);
});

test("mysql-adapter: more than maxRows rows are truncated", async () => {
  const pool = makePool({
    query: (sql) => (/LIMIT \?$/.test(sql) ? [[{ id: 1 }, { id: 2 }, { id: 3 }], []] : [{}, []])
  });
  const adapter = adapterWith(pool);
  const result = await adapter.executeQuery(DS, { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 2 });
  assert.equal(result.rows.length, 2);
  assert.equal(result.truncated, true);
});

test("mysql-adapter: checkout and query deadlines destroy the connection", async () => {
  const neverPool = makePool({ getConnection: () => new Promise(() => {}) });
  const checkoutAdapter = adapterWith(neverPool);
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      checkoutAdapter.executeQuery(DS, {
        sql: "SELECT id FROM t",
        params: {},
        timeoutMs: 60,
        maxRows: 10
      }),
    (err) => codeOf(err) === CODES.SQLAPI_TIMEOUT
  );
  assert.ok(Date.now() - startedAt < 1000, "checkout timeout must be enforced");

  const busyPool = makePool({
    query: (sql) => (/LIMIT \?$/.test(sql) ? new Promise(() => {}) : Promise.resolve([{}, []]))
  });
  const busyAdapter = adapterWith(busyPool);
  await assert.rejects(
    () => busyAdapter.executeQuery(DS, { sql: "SELECT SLEEP(30)", params: {}, timeoutMs: 60, maxRows: 10 }),
    (err) => codeOf(err) === CODES.SQLAPI_TIMEOUT
  );
  assert.equal(busyPool.state.connections[0].destroyed, true);
  assert.ok(!busyPool.state.connections[0].queries.some((entry) => entry.sql === "COMMIT"));
});

test("mysql-adapter: driver failures are mapped without echoing driver text", async () => {
  const readOnlyPool = makePool({
    query: (sql) => {
      if (/LIMIT \?$/.test(sql)) {
        const err = new Error("driver text with secret-token");
        err.code = "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION";
        throw err;
      }
      if (/^ROLLBACK/.test(sql)) return [{}, []];
      return [{}, []];
    }
  });
  const adapter = adapterWith(readOnlyPool);
  await assert.rejects(
    () => adapter.executeQuery(DS, { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 }),
    (err) =>
      codeOf(err) === CODES.SQLAPI_EXECUTION_FAILED &&
      /read-only/i.test(err.message) &&
      !err.message.includes("secret-token")
  );
  const conn = readOnlyPool.state.connections[0];
  assert.ok(conn.queries.some((entry) => entry.sql === "ROLLBACK"));
  assert.equal(conn.released, true);
});

test("mysql-adapter: testConnection reports a stable category and never leaks driver text", async () => {
  const okPool = makePool();
  const okAdapter = adapterWith(okPool);
  assert.deepEqual(await okAdapter.testConnection(DS), { ok: true });

  const failingPool = makePool({
    getConnection: () => Promise.reject(new Error("access denied for user with password hunter2"))
  });
  const failingAdapter = adapterWith(failingPool);
  const result = await failingAdapter.testConnection(DS);
  assert.deepEqual(result, { ok: false, error: "unavailable" });
  assert.ok(!JSON.stringify(result).includes("hunter2"));
});

test("mysql-adapter: close is bounded, retryable, idempotent, and never ends a foreign pool", async () => {
  const pool = makePool();
  const adapter = adapterWith(pool);
  await adapter.executeQuery(DS, { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 });

  const first = adapter.close();
  const second = adapter.close();
  assert.equal(first, second);
  await first;
  assert.equal(pool.state.endCalls, 1);
  assert.equal(adapter.stats().closed, true);
  await assert.rejects(
    () => adapter.executeQuery(DS, { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 }),
    (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
  );

  let allowEnd = false;
  const stuckPool = makePool({
    end: () => (allowEnd ? Promise.resolve() : new Promise(() => {}))
  });
  const stuckAdapter = adapterWith(stuckPool, { closeTimeoutMs: 100 });
  await stuckAdapter.executeQuery(DS, { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 });
  await assert.rejects(() => stuckAdapter.close(), (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
  allowEnd = true;
  await stuckAdapter.close(); // retry succeeds

  const foreign = makePool();
  let created = 0;
  const foreignAdapter = createMysqlAdapter({
    allowedHosts: ["127.0.0.1"],
    pool: foreign,
    mysql: {
      createPool: () => {
        created += 1;
        return makePool();
      }
    }
  });
  await foreignAdapter.executeQuery(DS, { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 });
  assert.equal(created, 0);
  await foreignAdapter.close();
  assert.equal(foreign.state.endCalls, 0);
});

test("mysql-adapter: close during a pending checkout still settles", async () => {
  const pool = makePool({ getConnection: () => new Promise(() => {}) });
  const adapter = adapterWith(pool);
  const pending = adapter.executeQuery(DS, { sql: "SELECT id FROM t", params: {}, timeoutMs: 80, maxRows: 10 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(adapter.stats().pools, 1, "the pool must exist before close");
  const closed = adapter.close();
  // A request already in flight when close() runs settles with a stable
  // timeout or unavailable code; it must never hang or resolve.
  await assert.rejects(
    () => pending,
    (err) => [CODES.SQLAPI_TIMEOUT, CODES.SQLAPI_DATASOURCE_UNAVAILABLE].includes(codeOf(err))
  );
  await closed;
  assert.equal(pool.state.endCalls, 1);
});

function identityDs(password, port = 3306) {
  return { connection: { host: "127.0.0.1", port, user: "u", password, database: "d" } };
}

const QUERY = { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 };

test("review89: the total bound counts pools that are still closing or failed to close", async () => {
  const driver = makeDriver({ end: () => new Promise(() => {}) });
  const adapter = createMysqlAdapter({
    allowedHosts: ["127.0.0.1"],
    mysql: driver,
    maxPools: 2,
    closeTimeoutMs: 100
  });

  await adapter.executeQuery(identityDs("p1"), QUERY);
  await adapter.executeQuery(identityDs("p2"), QUERY);
  assert.equal(adapter.stats().pools, 2);

  // The third identity must not create a pool past the bound; retiring the
  // oldest one does not free budget until its end() actually settles.
  await assert.rejects(
    () => adapter.executeQuery(identityDs("p3"), QUERY),
    (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
  );
  assert.equal(driver.configs.length, 2, "the bound must refuse instead of creating a third pool");
  assert.equal(adapter.stats().pools, 1);
  assert.equal(adapter.stats().pendingEnds, 1, "the retired pool is still closing");

  // Once the close deadline passes, the hung end() lands in the failure bucket
  // and must keep consuming the budget.
  await new Promise((resolve) => setTimeout(resolve, 250));
  const afterFailure = adapter.stats();
  assert.equal(afterFailure.pendingEnds, 0);
  assert.equal(afterFailure.closeFailures, 1);
  await assert.rejects(
    () => adapter.executeQuery(identityDs("p4"), QUERY),
    (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
  );
  assert.equal(driver.configs.length, 2, "a pool whose close failed still consumes the budget");
});

test("review89: concurrent callers cannot cross the total pool bound", async () => {
  let live = 0;
  let maxLive = 0;
  const driver = {
    configs: [],
    createPool(config) {
      driver.configs.push(config);
      live += 1;
      maxLive = Math.max(maxLive, live);
      const pool = makePool({ end: async () => live -= 1 });
      return pool;
    }
  };
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], mysql: driver, maxPools: 2 });

  const settled = await Promise.allSettled(
    ["p1", "p2", "p3", "p4"].map((password) => adapter.executeQuery(identityDs(password), QUERY))
  );
  assert.equal(settled.filter((result) => result.status === "fulfilled").length, 2);
  assert.ok(
    settled
      .filter((result) => result.status === "rejected")
      .every((result) => codeOf(result.reason) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );
  assert.ok(maxLive <= 2, `live pools must stay within maxPools, saw ${maxLive}`);
});

test("review100: a queued creator refuses after close and every owned pool is really ended", async () => {
  let driverClosed = false;
  let queries = 0;
  let closeResult = null;
  const pools = [];
  const driver = {
    configs: [],
    createPool(config) {
      driver.configs.push(config);
      const pool = makePool({
        getConnection: async () => {
          if (driverClosed) throw Object.assign(new Error("Pool is closed."), { code: "POOL_CLOSED" });
          const state = { connections: [], destroyed: 0, released: 0 };
          const conn = makeConnection(state, {
            query: () => {
              queries += 1;
              return [[{ id: 1 }], []];
            }
          });
          return conn;
        }
      });
      pools.push(pool);
      if (pools.length === 1) {
        // The first pool is created while the second identity is already queued
        // on the pool lock: this is exactly the close/creation race.
        queueMicrotask(() => {
          driverClosed = true;
          closeResult = adapter.close();
        });
      }
      return pool;
    }
  };
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], mysql: driver });

  const settled = await Promise.allSettled([
    adapter.executeQuery(identityDs("first"), QUERY),
    adapter.executeQuery(identityDs("second"), QUERY)
  ]);
  assert.ok(
    settled.every(
      (result) =>
        result.status === "rejected" && codeOf(result.reason) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
    ),
    "the in-flight request and the queued one must both refuse"
  );
  assert.equal(driver.configs.length, 1, "the queued request must not create a pool after close began");
  assert.equal(queries, 0, "no statement may run after close began");
  await closeResult;
  assert.ok(
    pools.every((pool) => pool.state.endCalls === 1),
    "every owned pool must be ended exactly once"
  );
  assert.deepEqual(adapter.stats(), { pools: 0, pendingEnds: 0, closeFailures: 0, closed: true });
});

test("review100: a queued testConnection probe refuses after close and leaves no pool", async () => {
  let closeResult = null;
  const pools = [];
  const driver = {
    configs: [],
    createPool(config) {
      driver.configs.push(config);
      const pool = makePool();
      pools.push(pool);
      if (pools.length === 1) {
        queueMicrotask(() => {
          closeResult = adapter.close();
        });
      }
      return pool;
    }
  };
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], mysql: driver });

  const [queryResult, probeResult] = await Promise.allSettled([
    adapter.executeQuery(identityDs("first"), QUERY),
    adapter.testConnection(identityDs("second"))
  ]);
  await closeResult;
  assert.equal(probeResult.status, "fulfilled");
  assert.equal(probeResult.value.ok, false, "a queued probe must refuse after close began");
  assert.equal(driver.configs.length, 1, "the probe must not create a pool after close began");
  assert.ok(pools.every((pool) => pool.state.endCalls === 1));
  assert.deepEqual(adapter.stats(), { pools: 0, pendingEnds: 0, closeFailures: 0, closed: true });
  void queryResult;
});

test("review101: close waits for the owned probe pool even when the pool is borrowed", async () => {
  const external = makePool();
  let owned = null;
  let ownedEnded = false;
  let closeResult = null;
  let signalCloseStarted = null;
  const closeStarted = new Promise((resolve) => {
    signalCloseStarted = resolve;
  });
  const driver = {
    configs: [],
    createPool(config) {
      driver.configs.push(config);
      const record = { endCalls: 0 };
      const pool = makePool({
        end: async () => {
          record.endCalls += 1;
          // The real end takes time: close() must observe it, not just return.
          await new Promise((resolve) => setTimeout(resolve, 20));
          ownedEnded = true;
        }
      });
      owned = { pool, record };
      queueMicrotask(() => {
        closeResult = adapter.close();
        signalCloseStarted();
      });
      return pool;
    }
  };
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], pool: external, mysql: driver });

  const probe = adapter.testConnection(identityDs("probe"));
  await closeStarted;
  await closeResult;
  assert.equal(ownedEnded, true, "close must not report success before the owned probe pool ended");
  assert.equal(owned.record.endCalls, 1, "the owned probe pool is ended exactly once");
  assert.equal(external.state.endCalls, 0, "the borrowed pool is never closed by the adapter");
  assert.deepEqual(adapter.stats(), { pools: 0, pendingEnds: 0, closeFailures: 0, closed: true });
  assert.deepEqual(await probe, { ok: false, error: "unavailable" });
});

test("review101: a failing owned probe end is not reported as a successful close", async () => {
  const external = makePool();
  let attempts = 0;
  let failNext = true;
  let releaseCheckout = null;
  const checkoutGate = new Promise((resolve) => {
    releaseCheckout = resolve;
  });
  const driver = {
    configs: [],
    createPool(config) {
      driver.configs.push(config);
      return makePool({
        // The probe holds its own pool open until the test releases it, so the
        // failing end() below is the one close() performs.
        getConnection: () => checkoutGate.then(() => makeConnection({ connections: [], destroyed: 0, released: 0 })),
        end: async () => {
          attempts += 1;
          if (failNext) {
            failNext = false;
            throw new Error("probe end failed");
          }
        }
      });
    }
  };
  const adapter = createMysqlAdapter({
    allowedHosts: ["127.0.0.1"],
    pool: external,
    mysql: driver,
    closeTimeoutMs: 200
  });

  const probe = adapter.testConnection(identityDs("probe"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(adapter.stats().pendingEnds, 1, "the owned probe pool must be tracked");
  await assert.rejects(
    () => adapter.close(),
    (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
  );
  assert.equal(attempts, 1, "close must attempt the owned probe end");
  assert.equal(adapter.stats().closeFailures, 1, "a failed probe end must stay tracked as evidence");
  await adapter.close();
  assert.equal(attempts, 2, "the retry ends the same pool instead of leaving it behind");
  assert.deepEqual(adapter.stats(), { pools: 0, pendingEnds: 0, closeFailures: 0, closed: true });
  releaseCheckout();
  assert.deepEqual(await probe, { ok: false, error: "unavailable" });
  assert.equal(external.state.endCalls, 0);
});

test("review83: ssl.servername, fake verifyIdentity, and file paths are refused", () => {
  const options = { allowedHosts: ["db.example"] };
  assert.throws(
    () => normalizeMysqlConnection({ host: "db.example", ssl: { servername: "db.internal" } }, options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED && /servername/.test(err.message)
  );
  assert.throws(
    () => normalizeMysqlConnection({ host: "db.example", ssl: { verifyIdentity: false } }, options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
  assert.throws(
    () => normalizeMysqlConnection({ host: "db.example", ssl: { ca: "C:/certs/ca.pem" } }, options),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED && /PEM/.test(err.message)
  );
  assert.throws(
    () => normalizeMysqlConnection({ host: "10.0.0.9", ssl: true }, { allowedHosts: ["10.0.0.9"] }),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED && /verifiable host name/.test(err.message)
  );
  const clean = normalizeMysqlConnection(
    { host: "db.example", ssl: { ca: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----" } },
    options
  );
  assert.equal(clean.ssl.verifyIdentity, true);
  assert.equal(clean.ssl.rejectUnauthorized, true);
});

test("review83: queueLimit 0 is refused because mysql2 treats it as unlimited", () => {
  assert.throws(
    () => createMysqlAdapter({ allowedHosts: ["127.0.0.1"], queueLimit: 0, mysql: makeDriver() }),
    (err) => codeOf(err) === CODES.SQLAPI_VALIDATION_FAILED
  );
});

test("review97: ssl:true reaches the real mysql2 driver as an object profile", async () => {
  // Real driver construction, no fake: mysql2 3.24.5 throws a TypeError from
  // createPool when `ssl` is a boolean, before any socket exists. Reaching a
  // datasource error instead proves the normalized profile is a real object.
  const adapter = createMysqlAdapter({
    allowedHosts: ["db.example"],
    resolver: {
      async resolve() {
        return ["127.0.0.1"];
      }
    },
    connectTimeoutMs: 500
  });
  try {
    await assert.rejects(
      () =>
        adapter.executeQuery(
          {
            connection: {
              host: "db.example",
              port: 1,
              user: "u",
              password: "p",
              database: "d",
              ssl: true
            }
          },
          { sql: "SELECT id FROM t", params: {}, timeoutMs: 2000, maxRows: 10 }
        ),
      (err) => {
        assert.ok(!(err instanceof TypeError), "a boolean ssl profile must never reach mysql2");
        assert.equal(codeOf(err), CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
        return true;
      }
    );
  } finally {
    await adapter.close();
  }
});

test("review83: password, TLS, and original host are part of the pool identity", async () => {
  const driver = makeDriver();
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], mysql: driver });
  const base = { host: "127.0.0.1", port: 3306, user: "u", database: "d" };
  const query = { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 };

  await adapter.executeQuery({ connection: { ...base, password: "p1" } }, query);
  await adapter.executeQuery({ connection: { ...base, password: "p1" } }, query);
  assert.equal(driver.configs.length, 1, "the same identity must reuse its pool");

  await adapter.executeQuery({ connection: { ...base, password: "p2" } }, query);
  assert.equal(driver.configs.length, 2, "a password change must not reuse the old pool");
  assert.equal(driver.configs[1].password, "p2");

  const tlsAdapter = createMysqlAdapter({
    allowedHosts: ["db.example"],
    resolver: { async resolve() { return ["10.0.0.5"]; } },
    mysql: driver
  });
  await assert.rejects(
    () =>
      tlsAdapter.executeQuery(
        {
          connection: {
            host: "db.example",
            port: 3306,
            user: "u",
            password: "p2",
            database: "d",
            ssl: { ca: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----" }
          }
        },
        query
      ),
    (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
  );
  assert.equal(driver.configs.length, 3, "a TLS policy change must not reuse the old pool");
  assert.equal(driver.configs[2].host, "db.example", "the original host stays in the pool config for identity");

  assert.deepEqual(Object.keys(adapter.stats()).sort(), ["closeFailures", "closed", "pendingEnds", "pools"]);
  assert.ok(!JSON.stringify(adapter.stats()).includes("p1"));
});

test("review83: TLS identity is enforced on the driver socket when ssl is configured", async () => {
  const driver = makeDriver();
  const adapter = createMysqlAdapter({
    allowedHosts: ["db.example"],
    resolver: { async resolve() { return ["10.0.0.5"]; } },
    mysql: driver
  });
  const ds = {
    connection: {
      host: "db.example",
      port: 3306,
      user: "u",
      password: "p",
      database: "d",
      ssl: { ca: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----" }
    }
  };
  // A plaintext fake connection must never pass the TLS identity check.
  await assert.rejects(
    () => adapter.executeQuery(ds, { sql: "SELECT id FROM t", params: {}, timeoutMs: 1000, maxRows: 10 }),
    (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
  );
});

test("review83: an expired budget never starts the next statement", async () => {
  const driver = makeDriver({
    getConnection: () =>
      new Promise((resolve) => setTimeout(() => resolve(makeConnection({ connections: [], destroyed: 0, released: 0, endCalls: 0 })), 20))
  });
  let clock = 0;
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], mysql: driver, now: () => clock });
  const pending = adapter.executeQuery(
    { connection: { host: "127.0.0.1", port: 3306, user: "u", password: "p", database: "d" } },
    { sql: "SELECT id FROM t", params: {}, timeoutMs: 50, maxRows: 10 }
  );
  clock = 10000; // the wall clock jumps past the deadline
  await assert.rejects(() => pending, (err) => codeOf(err) === CODES.SQLAPI_TIMEOUT);
  const issued = driver.pools.flatMap((pool) => pool.state.connections.flatMap((conn) => conn.queries));
  assert.equal(issued.length, 0, "no statement may start after the deadline");
});

test("review83: a late testConnection checkout is destroyed", async () => {
  let late = null;
  const driver = makeDriver({
    getConnection: () =>
      new Promise((resolve) => {
        setTimeout(() => {
          late = { destroyed: false, released: false, queries: [], destroy() { late.destroyed = true; }, release() { late.released = true; }, query: async () => [{}, []] };
          resolve(late);
        }, 150);
      })
  });
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], mysql: driver, connectTimeoutMs: 100 });
  const result = await adapter.testConnection({ connection: { host: "127.0.0.1", port: 3306, user: "u", password: "p", database: "d" } });
  assert.deepEqual(result, { ok: false, error: "unavailable" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(late && late.destroyed === true, "the late checkout must be destroyed");
});

test("review83: a failed rollback inside the budget destroys the connection", async () => {
  const driver = makeDriver({
    query: (sql) => {
      if (/LIMIT \?$/.test(sql)) {
        const err = new Error("driver failure with secret");
        err.code = "ER_UNKNOWN_ERROR";
        throw err;
      }
      if (/^ROLLBACK/.test(sql)) return new Promise(() => {});
      return [{}, []];
    }
  });
  const adapter = createMysqlAdapter({ allowedHosts: ["127.0.0.1"], mysql: driver });
  await assert.rejects(
    () =>
      adapter.executeQuery(
        { connection: { host: "127.0.0.1", port: 3306, user: "u", password: "p", database: "d" } },
        { sql: "SELECT id FROM t", params: {}, timeoutMs: 120, maxRows: 10 }
      ),
    (err) => codeOf(err) === CODES.SQLAPI_EXECUTION_FAILED
  );
  const conn = driver.pools[0].state.connections[0];
  assert.equal(conn.destroyed, true, "an unconfirmed rollback must destroy the connection");
  assert.equal(conn.released, false);
});
