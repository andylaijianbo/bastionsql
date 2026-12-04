"use strict";

/**
 * Real PostgreSQL integration tests (R06).
 *
 * These tests run against a real server and never substitute an in-memory
 * database. `npm run test:postgres` starts an embedded real PostgreSQL cluster
 * (loopback only, temporary data directory) and exports DATAAPI_TEST_PG_URL;
 * CI provides a PostgreSQL service container; `npm run test:integration`
 * requires DATAAPI_TEST_PG_URL and fails fast when it is missing.
 *
 * Isolation: every run creates a random schema and drops only that schema.
 * Cross-connection visibility is guaranteed because the schema lives in the
 * shared test database (no session-local TEMP tables are used).
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { CODES, KernelError } = require("../../src/kernel/errors");
const {
  createSchema,
  dropSchema,
  getTestPostgresConnection,
  pgClientConfig,
  randomSchemaName,
  schemaExists
} = require("./helpers/postgres");

// The memory store encrypts datasource connection details; a test-only key keeps
// the run deterministic without touching production secrets.
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

// Fails the whole file before any test runs when the environment is missing.
const connection = getTestPostgresConnection();
const allowedHosts = [connection.host];

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

test("real PostgreSQL execution boundary", async (t) => {
  const { Pool } = require("pg");
  const adminPool = new Pool(pgClientConfig(connection, { max: 4 }));
  const schema = randomSchemaName("dataapi_it");
  const store = createMemoryStore();
  const registry = createDataSourceRegistry(store, { allowedHosts });

  try {
    await createSchema(adminPool, schema);
    await adminPool.query(
      `CREATE TABLE "${schema}".accounts (
         id serial PRIMARY KEY,
         customer_id text NOT NULL,
         balance numeric NOT NULL
       )`
    );
    await adminPool.query(
      `INSERT INTO "${schema}".accounts (customer_id, balance)
       VALUES ('c-1', 1000.00), ('c-2', 2000.00)`
    );

    await registry.register({
      id: "pg-live",
      name: "Live PostgreSQL DB",
      dialect: "postgresql",
      connection: { connectionString: connection.url }
    });

    const registered = await store.datasources.get("pg-live");
    assert.equal(registered.status, "connected");
    assert.equal(registered.connection.host, connection.host);

    const selectSql = `SELECT customer_id, balance FROM "${schema}".accounts WHERE customer_id = :cust_id ORDER BY id`;
    const countRows = async () => {
      const result = await adminPool.query(`SELECT count(*)::int AS total FROM "${schema}".accounts`);
      return result.rows[0].total;
    };

    await t.test("runs against a real PostgreSQL 16+ server", async () => {
      const { rows } = await adminPool.query("SELECT current_setting('server_version') AS v, version() AS full");
      const major = Number.parseInt(rows[0].v, 10);
      console.log(`[pg-test] connected server_version=${rows[0].v}`);
      assert.ok(major >= 16, `expected PostgreSQL 16+, got ${rows[0].v}`);
      assert.match(rows[0].full, /PostgreSQL/);
    });

    await t.test("binds parameters instead of interpolating literals", async () => {
      const legit = await registry.executeQuery("pg-live", { sql: selectSql, params: { cust_id: "c-1" } });
      assert.equal(legit.rows.length, 1);
      assert.equal(legit.rows[0].customer_id, "c-1");
      assert.match(legit.driverSql, /\$1/);
      assert.ok(!legit.driverSql.includes("c-1"), "parameter value must not be inlined into SQL");

      for (const attack of ["c-1' OR '1'='1", "c-1' --"]) {
        const injected = await registry.executeQuery("pg-live", { sql: selectSql, params: { cust_id: attack } });
        assert.equal(injected.rows.length, 0, `injection payload must not match: ${attack}`);
      }
      assert.equal(await countRows(), 2);
    });

    await t.test("statement timeout cancels a long query", async () => {
      const startedAt = Date.now();
      await assert.rejects(
        () => registry.executeQuery("pg-live", { sql: "SELECT pg_sleep(2)", params: {}, timeoutMs: 100 }),
        isKernelError(CODES.SQLAPI_TIMEOUT)
      );
      assert.ok(Date.now() - startedAt < 1900, "timeout must cancel before pg_sleep(2) finishes");

      // The failed transaction was rolled back and the pooled connection is reusable.
      const after = await registry.executeQuery("pg-live", { sql: selectSql, params: { cust_id: "c-2" } });
      assert.equal(after.rows.length, 1);
    });

    await t.test("rejects writes through the read-only session", async () => {
      await assert.rejects(
        () =>
          registry.executeQuery("pg-live", {
            sql: `INSERT INTO "${schema}".accounts (customer_id, balance) VALUES ('c-bad', 0)`,
            params: {}
          }),
        isKernelError(CODES.SQLAPI_EXECUTION_FAILED)
      );
      await assert.rejects(
        () =>
          registry.executeQuery("pg-live", {
            sql: `UPDATE "${schema}".accounts SET balance = 0 WHERE customer_id = 'c-1'`,
            params: {}
          }),
        isKernelError(CODES.SQLAPI_EXECUTION_FAILED)
      );
      // A data-modifying CTE passes the statement-prefix check and must be
      // rejected by the real read-only transaction inside PostgreSQL.
      await assert.rejects(
        () =>
          registry.executeQuery("pg-live", {
            sql: `WITH ins AS (INSERT INTO "${schema}".accounts (customer_id, balance) VALUES ('c-cte', 0) RETURNING id) SELECT id FROM ins`,
            params: {}
          }),
        isKernelError(CODES.SQLAPI_EXECUTION_FAILED)
      );
      assert.equal(await countRows(), 2);
    });

    await t.test("truncates at maxRows and reports it", async () => {
      const truncated = await registry.executeQuery("pg-live", {
        sql: `SELECT id, customer_id FROM "${schema}".accounts ORDER BY id`,
        params: {},
        maxRows: 1
      });
      assert.equal(truncated.rows.length, 1);
      assert.equal(truncated.rowCount, 1);
      assert.equal(truncated.truncated, true);

      const complete = await registry.executeQuery("pg-live", {
        sql: `SELECT id, customer_id FROM "${schema}".accounts ORDER BY id`,
        params: {},
        maxRows: 2
      });
      assert.equal(complete.rows.length, 2);
      assert.equal(complete.truncated, false);
    });

    await t.test("rejects connection option injection and off-allowlist hosts", async () => {
      const base = {
        host: connection.host,
        port: connection.port,
        database: connection.database,
        user: connection.user,
        password: connection.password
      };

      const rejected = [
        { connectionString: `${connection.url}?options=-c%20statement_timeout%3D0` },
        { connectionString: `${connection.url}?application_name=injected` },
        { ...base, options: "-c statement_timeout=0" },
        { ...base, statement_timeout: 60000 },
        { ...base, host: "127.0.0.2" }
      ];

      for (const [index, badConnection] of rejected.entries()) {
        await assert.rejects(
          () => registry.register({ id: `pg-bad-${index}`, dialect: "postgresql", connection: badConnection }),
          (error) => error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED,
          `connection variant ${index} must be rejected`
        );
      }

      // Rejections must not leave a datasource behind.
      const staged = await Promise.all(rejected.map((_, index) => store.datasources.get(`pg-bad-${index}`)));
      assert.deepEqual(staged, [null, null, null, null, null]);
    });
  } finally {
    await registry.close().catch(() => {});
    await dropSchema(adminPool, schema).catch(() => {});
    assert.equal(await schemaExists(adminPool, schema).catch(() => false), false, "random schema must be removed");
    await adminPool.end().catch(() => {});
  }
});
