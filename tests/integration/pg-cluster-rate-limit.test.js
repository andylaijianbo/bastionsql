"use strict";

/**
 * Real PostgreSQL verification for the G2 shared rate limiter.
 *
 * Every assertion here runs against a real PostgreSQL 16 server provided by
 * `npm run test:postgres` (embedded, loopback only) or by the CI service
 * container. Isolation: each case uses a random schema inside the shared test
 * database, so data source pools and the coordinator share one real database
 * while no other schema is touched.
 *
 * The window arithmetic, the row lock and the per-row expiry are exercised with
 * real parallel load, a real contended row lock and the real server clock.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { Pool } = require("pg");
const { CODES, KernelError } = require("../../src/kernel/errors");
const {
  CLUSTER_MIGRATIONS,
  applyClusterMigrations,
  createPgRateLimiter,
  rateLimitKey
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
const RATE_LIMIT_TABLE = "cluster_rate_limit_windows";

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

function isFailClosed(error) {
  return error instanceof KernelError && error.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE;
}

async function tableExists(executor, schema, table) {
  const result = await executor.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
    [schema, table]
  );
  return result.rowCount > 0;
}

async function readWindow(executor, schema, key) {
  const result = await executor.query(
    `SELECT events, expires_at, jsonb_array_length(events) AS used
       FROM "${schema}"."${RATE_LIMIT_TABLE}" WHERE key = $1`,
    [key]
  );
  return result.rowCount === 0 ? null : result.rows[0];
}

async function databaseNowMs(executor) {
  const result = await executor.query("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms");
  return Number(result.rows[0].now_ms);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Counts every statement the limiter issues through this pool. */
function createInstrumentedPool(pool) {
  const statements = [];
  return {
    statements,
    async connect() {
      const client = await pool.connect();
      return {
        async query(text, params) {
          statements.push(text);
          return client.query(text, params);
        },
        release(arg) {
          return client.release(arg);
        }
      };
    },
    async query(text, params) {
      statements.push(text);
      return pool.query(text, params);
    }
  };
}

/**
 * Wraps a pool so the database clock answer is shifted. Used to prove that the
 * window arithmetic is driven by the timestamp the server returns, not by the
 * Node.js process clock.
 */
function createShiftedClockPool(pool, offsetMs) {
  const shift = (text, result) => {
    if (!/clock_timestamp/i.test(text) || !result || !Array.isArray(result.rows)) return result;
    for (const row of result.rows) {
      if (row.now_ms !== undefined) row.now_ms = String(Number(row.now_ms) + offsetMs);
    }
    return result;
  };
  return {
    async connect() {
      const client = await pool.connect();
      return {
        async query(text, params) {
          return shift(text, await client.query(text, params));
        },
        release(arg) {
          return client.release(arg);
        }
      };
    },
    async query(text, params) {
      return shift(text, await pool.query(text, params));
    }
  };
}

test("real PostgreSQL shared rate limiter", async (t) => {
  const admin = new Pool(pgClientConfig(connection, { max: 4, connectionTimeoutMillis: 8000 }));
  const pool = new Pool(pgClientConfig(connection, { max: 8, connectionTimeoutMillis: 8000 }));
  pool.on("error", () => {});
  const schemas = [];

  const withSchema = async (name, run) => {
    const schema = randomSchemaName(name);
    await createSchema(admin, schema);
    schemas.push(schema);
    try {
      return await run(schema);
    } finally {
      await dropSchema(admin, schema).catch(() => {});
    }
  };

  const migrate = (schema) => applyClusterMigrations({ pool, schema });
  // Generous deadlines for the functional cases: the module's own deadline
  // behaviour is exercised explicitly, and a busy shared test server must not
  // turn a functional assertion into a flaky fail-closed result.
  const limiterFor = (schema, overrides = {}) =>
    createPgRateLimiter({
      pool,
      schema,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      connectTimeoutMs: 15_000,
      ...overrides
    });

  try {
    await t.test("applies the exported cluster migrations idempotently and never at request time", async () => {
      await withSchema("dataapi_it_cluster", async (schema) => {
        const expected = CLUSTER_MIGRATIONS.map((migration) => migration.version);
        const first = await migrate(schema);
        assert.deepEqual(first.applied, expected);
        const second = await migrate(schema);
        assert.deepEqual(second.applied, []);
        assert.ok(await tableExists(admin, schema, RATE_LIMIT_TABLE));
        assert.ok(await tableExists(admin, schema, "cluster_jobs"));
        assert.ok(await tableExists(admin, schema, "cluster_job_runs"));

        const columns = await admin.query(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = $2 ORDER BY column_name`,
          [schema, RATE_LIMIT_TABLE]
        );
        assert.deepEqual(columns.rows.map((row) => row.column_name), ["events", "expires_at", "key", "updated_at"]);

        const recorded = await admin.query(`SELECT version FROM "${schema}".schema_migrations ORDER BY version`, []);
        assert.deepEqual(recorded.rows.map((row) => Number(row.version)), expected);
      });

      await withSchema("dataapi_it_cluster_unmigrated", async (schema) => {
        const limiter = limiterFor(schema);
        await assert.rejects(
          () => limiter.consume({ key: "k", limit: 1, windowMs: 1000 }),
          isFailClosed,
          "a missing coordination table must refuse the request"
        );
        assert.equal(
          await tableExists(admin, schema, RATE_LIMIT_TABLE),
          false,
          "the limiter must never create tables while serving a request"
        );
      });
    });

    await t.test("shares exactly one sliding window between two instances under parallel load", async () => {
      await withSchema("dataapi_it_cluster_shared", async (schema) => {
        await migrate(schema);
        const instanceA = limiterFor(schema);
        const instanceB = limiterFor(schema);
        const key = rateLimitKey({ bindingId: "binding-1", environment: "prod" });

        const results = await Promise.all(
          Array.from({ length: 24 }, (_, index) =>
            (index % 2 === 0 ? instanceA : instanceB).consume({ key, limit: 5, windowMs: 5000 })
          )
        );

        const allowed = results.filter((result) => result.allowed);
        assert.equal(allowed.length, 5, `parallel load must not exceed the shared limit: ${allowed.length} allowed`);
        assert.deepEqual(
          allowed.map((result) => result.remaining).sort((a, b) => a - b),
          [0, 1, 2, 3, 4],
          "remaining budget must decrease by exactly one per admitted call"
        );
        for (const denied of results.filter((result) => !result.allowed)) {
          assert.equal(denied.remaining, 0);
          assert.ok(denied.retryAfterMs > 0 && denied.retryAfterMs <= 5000);
        }

        const stored = await readWindow(admin, schema, key);
        assert.equal(stored.used, 5, "refused calls must not be recorded as used slots");
      });
    });

    await t.test("takes the clock from the database, not from the process", async () => {
      await withSchema("dataapi_it_cluster_clock", async (schema) => {
        await migrate(schema);
        const instrumented = createInstrumentedPool(pool);
        const limiter = limiterFor(schema, { pool: instrumented });
        const key = "binding:clock|env:prod";

        const first = await limiter.consume({ key, limit: 1, windowMs: 1000 });
        assert.equal(first.allowed, true);
        const lockIndex = instrumented.statements.findIndex((text) => /FOR UPDATE/i.test(text));
        const clockIndex = instrumented.statements.findIndex((text) => /AS now_ms/i.test(text));
        assert.ok(lockIndex >= 0, "the window row must be locked");
        assert.ok(!/clock_timestamp/i.test(instrumented.statements[lockIndex]), "the lock must not read the clock first");
        assert.ok(clockIndex > lockIndex, "the database clock must be read after the row lock");

        const fullWindow = await limiter.consume({ key, limit: 1, windowMs: 1000 });
        assert.equal(fullWindow.allowed, false);
        assert.ok(fullWindow.retryAfterMs > 0 && fullWindow.retryAfterMs <= 1000);

        // Same recorded event, but the server-reported clock jumps forward by an
        // hour. Only an implementation that trusts the database answer can
        // consider the previous event expired.
        const shifted = limiterFor(schema, { pool: createShiftedClockPool(pool, 3_600_000) });
        const afterShift = await shifted.consume({ key, limit: 1, windowMs: 1000 });
        assert.equal(afterShift.allowed, true, "window arithmetic must follow the database clock");
        assert.equal((await readWindow(admin, schema, key)).used, 1, "the admitted call replaces the expired entry");
      });
    });

    await t.test("reads the database clock only after a contended row lock is acquired", async () => {
      await withSchema("dataapi_it_cluster_contended", async (schema) => {
        await migrate(schema);
        const limiter = limiterFor(schema, { lockTimeoutMs: 5000 });
        const key = "binding:contended|env:prod";
        const blocker = await pool.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query(
            `INSERT INTO "${schema}"."${RATE_LIMIT_TABLE}" (key, events, expires_at, updated_at)
             VALUES ($1, '[]'::jsonb, clock_timestamp(), clock_timestamp())
             ON CONFLICT (key) DO NOTHING`,
            [key]
          );
          await blocker.query(
            `SELECT events FROM "${schema}"."${RATE_LIMIT_TABLE}" WHERE key = $1 FOR UPDATE`,
            [key]
          );
          const beforeMs = await databaseNowMs(admin);

          const pending = limiter.consume({ key, limit: 1, windowMs: 200 });
          await sleep(400);
          await blocker.query("COMMIT");

          const admitted = await pending;
          assert.equal(admitted.allowed, true);
          const afterMs = await databaseNowMs(admin);
          const stored = await readWindow(admin, schema, key);
          assert.equal(stored.used, 1);
          assert.ok(
            stored.events[0] >= beforeMs + 250,
            "the recorded event must come from the clock read after the lock wait, not from before it"
          );
          assert.ok(stored.events[0] <= afterMs + 50);

          // Decisive behaviour: with a pre-wait timestamp the event would look
          // expired and wrongly admit a second call.
          const followUp = await limiter.consume({ key, limit: 1, windowMs: 200 });
          assert.equal(followUp.allowed, false, "a just-admitted call must still hold the window");
        } finally {
          blocker.release();
        }
      });
    });

    await t.test("fails closed instead of waiting forever for a contended row", async () => {
      await withSchema("dataapi_it_cluster_locktimeout", async (schema) => {
        await migrate(schema);
        const limiter = limiterFor(schema, { lockTimeoutMs: 150 });
        const key = "binding:locked|env:prod";
        const blocker = await pool.connect();
        try {
          await blocker.query("BEGIN");
          await blocker.query(
            `INSERT INTO "${schema}"."${RATE_LIMIT_TABLE}" (key, events, expires_at, updated_at)
             VALUES ($1, '[]'::jsonb, clock_timestamp(), clock_timestamp())`,
            [key]
          );
          await blocker.query(
            `SELECT events FROM "${schema}"."${RATE_LIMIT_TABLE}" WHERE key = $1 FOR UPDATE`,
            [key]
          );

          const started = process.hrtime.bigint();
          await assert.rejects(
            () => limiter.consume({ key, limit: 1, windowMs: 1000 }),
            (error) => {
              assert.ok(isFailClosed(error), "a bounded wait that expires must refuse the request");
              assert.deepEqual(Object.keys(error.details).sort(), ["category", "failClosed", "phase"]);
              return true;
            }
          );
          const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
          assert.ok(elapsedMs < 3000, `the call must give up quickly, took ${Math.round(elapsedMs)} ms`);
        } finally {
          await blocker.query("ROLLBACK").catch(() => {});
          blocker.release();
        }
      });
    });

    await t.test("expires a window using real database time", async () => {
      await withSchema("dataapi_it_cluster_expiry", async (schema) => {
        await migrate(schema);
        const limiter = limiterFor(schema);
        const key = "binding:expiry|env:prod";

        assert.equal((await limiter.consume({ key, limit: 1, windowMs: 400 })).allowed, true);
        assert.equal((await limiter.consume({ key, limit: 1, windowMs: 400 })).allowed, false);
        await sleep(450);
        const afterWindow = await limiter.consume({ key, limit: 1, windowMs: 400 });
        assert.equal(afterWindow.allowed, true, "the entry must expire after the documented window");
        assert.equal((await readWindow(admin, schema, key)).used, 1);
      });
    });

    await t.test("keeps independent budgets per key", async () => {
      await withSchema("dataapi_it_cluster_keys", async (schema) => {
        await migrate(schema);
        const limiter = limiterFor(schema);
        const keyOne = rateLimitKey({ bindingId: "binding-1", environment: "prod" });
        const keyTwo = rateLimitKey({ bindingId: "binding-1", environment: "staging" });

        const results = await Promise.all([
          limiter.consume({ key: keyOne, limit: 2, windowMs: 5000 }),
          limiter.consume({ key: keyTwo, limit: 2, windowMs: 5000 }),
          limiter.consume({ key: keyOne, limit: 2, windowMs: 5000 }),
          limiter.consume({ key: keyTwo, limit: 2, windowMs: 5000 }),
          limiter.consume({ key: keyOne, limit: 2, windowMs: 5000 }),
          limiter.consume({ key: keyTwo, limit: 2, windowMs: 5000 })
        ]);

        assert.equal(results.filter((result) => result.allowed).length, 4);
        assert.equal((await readWindow(admin, schema, keyOne)).used, 2);
        assert.equal((await readWindow(admin, schema, keyTwo)).used, 2);
      });
    });

    await t.test("fails closed when the coordination database is unreachable", async () => {
      await withSchema("dataapi_it_cluster_unreachable", async (schema) => {
        const port = await freePort();
        const deadPool = new Pool({
          host: "127.0.0.1",
          port,
          database: "dataapi_test",
          user: "postgres",
          password: "not-a-real-password",
          max: 2,
          connectionTimeoutMillis: 500
        });
        deadPool.on("error", () => {});
        const limiter = createPgRateLimiter({ pool: deadPool, schema, connectTimeoutMs: 1000 });
        try {
          await assert.rejects(
            () => limiter.consume({ key: "k", limit: 5, windowMs: 1000 }),
            isFailClosed,
            "an unreachable coordination database must refuse the request"
          );
          const denied = await limiter.consume({ key: "k", limit: 5, windowMs: 1000 }, { onUnavailable: "deny" });
          assert.equal(denied.allowed, false);
          assert.equal(denied.unavailable, true);
        } finally {
          await deadPool.end().catch(() => {});
        }
      });
    });

    await t.test("prunes only windows that expired for their own window length", async () => {
      await withSchema("dataapi_it_cluster_prune", async (schema) => {
        await migrate(schema);
        const limiter = limiterFor(schema);
        const shortKey = "binding:short|env:prod";
        const longKey = "binding:long|env:prod";

        assert.equal((await limiter.consume({ key: shortKey, limit: 3, windowMs: 150 })).allowed, true);
        assert.equal((await limiter.consume({ key: longKey, limit: 3, windowMs: 60_000 })).allowed, true);
        await sleep(250);

        const pruned = await limiter.pruneIdle();
        assert.equal(pruned.deleted, 1, "only the expired short window may be pruned");
        assert.equal(await readWindow(admin, schema, shortKey), null);
        assert.ok(
          await readWindow(admin, schema, longKey),
          "a still-valid long window must survive a short window's expiry"
        );
        const survivor = await limiter.consume({ key: longKey, limit: 3, windowMs: 60_000 });
        assert.equal(survivor.remaining, 1, "the surviving window must still count its used slot");
      });
    });

    await t.test("returns every pooled connection after a burst", async () => {
      await withSchema("dataapi_it_cluster_pool", async (schema) => {
        await migrate(schema);
        const limiter = limiterFor(schema);
        const key = "binding:pool|env:prod";

        for (let index = 0; index < 20; index += 1) {
          await limiter.consume({ key, limit: 3, windowMs: 5000 });
        }

        assert.equal(pool.waitingCount, 0);
        assert.ok(pool.totalCount <= pool.options.max, `pool grew past its limit: ${pool.totalCount}`);
        assert.ok(pool.idleCount >= 1, "connections must return to the pool");
      });
    });

    await t.test("abandons a black-holed statement on a real connection and destroys it", async () => {
      await withSchema("dataapi_it_cluster_blackhole", async (schema) => {
        await migrate(schema);
        const dedicated = new Pool(pgClientConfig(connection, { max: 1, connectionTimeoutMillis: 5000 }));
        dedicated.on("error", () => {});
        // The question never comes back from the network while the statement
        // really runs on the server: only a client-side deadline can end it.
        const blackHole = {
          async connect() {
            const client = await dedicated.connect();
            return {
              async query(text, params) {
                if (/AS now_ms/i.test(text)) {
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
        const limiter = createPgRateLimiter({
          pool: blackHole,
          schema,
          statementTimeoutMs: 200,
          lockTimeoutMs: 200,
          connectTimeoutMs: 1000
        });

        const started = process.hrtime.bigint();
        await assert.rejects(
          () => limiter.consume({ key: "binding:blackhole|env:prod", limit: 1, windowMs: 1000 }),
          isFailClosed,
          "a statement whose answer never arrives must fail closed"
        );
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
        assert.ok(elapsedMs < 5000, `the client deadline must end the call, took ${Math.round(elapsedMs)} ms`);

        await waitFor(
          () => dedicated.totalCount === 0 && dedicated.idleCount === 0,
          "the connection carrying the unfinished statement to be destroyed"
        );

        // Closing must stay retryable: the next call gets a fresh connection.
        const fresh = createPgRateLimiter({ pool: dedicated, schema });
        const retried = await fresh.consume({ key: "binding:blackhole|env:prod", limit: 1, windowMs: 1000 });
        assert.equal(retried.allowed, true);
        // Bounded shutdown so a stuck test pool can never hang the suite.
        await Promise.race([dedicated.end().catch(() => {}), sleep(3000)]);
      });
    });
  } finally {
    for (const schema of schemas) {
      await dropSchema(admin, schema).catch(() => {});
      assert.equal(
        await schemaExists(admin, schema).catch(() => false),
        false,
        `random schema ${schema} must be removed`
      );
    }
    await pool.end().catch(() => {});
    await admin.end().catch(() => {});
  }
});
