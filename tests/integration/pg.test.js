const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { CODES, KernelError } = require("../../src/kernel/errors");

const PG_URL = process.env.DATAAPI_TEST_PG_URL;
if (!PG_URL && (process.env.FAIL_IF_SKIPPED === "1" || process.env.CI === "true")) {
  throw new Error("DATAAPI_TEST_PG_URL must be configured when FAIL_IF_SKIPPED=1 or CI=true");
}

test("P0-5 Real PostgreSQL integration tests", { skip: !PG_URL ? "DATAAPI_TEST_PG_URL not configured (skipping real PG integration tests)" : false }, async () => {
  const store = createMemoryStore();
  const datasources = createDataSourceRegistry(store);

  await datasources.register({
    id: "pg-live",
    name: "Live PostgreSQL DB",
    dialect: "postgresql",
    connection: { connectionString: PG_URL }
  });

  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: PG_URL });
  const client = await pool.connect();

  try {
    // Setup test table
    await client.query(`
      CREATE TEMPORARY TABLE test_accounts (
        id SERIAL PRIMARY KEY,
        customer_id VARCHAR(50),
        balance NUMERIC
      );
      INSERT INTO test_accounts (customer_id, balance) VALUES ('c-1', 1000.00), ('c-2', 2000.00);
    `);

    // (a) Parameterized input injection safety
    const injectionRes = await datasources.executeQuery("pg-live", {
      sql: "SELECT * FROM test_accounts WHERE customer_id = :cust_id",
      params: { cust_id: "c-1' OR '1'='1" }
    });
    assert.equal(injectionRes.rows.length, 0);

    // (b) pg_sleep timeout returns SQLAPI_TIMEOUT
    await assert.rejects(
      () =>
        datasources.executeQuery("pg-live", {
          sql: "SELECT pg_sleep(2)",
          params: {},
          timeoutMs: 50 // 50ms timeout
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT
    );

    // (c) Write statement fails in read-only transaction even if bypass attempted
    await assert.rejects(
      () =>
        datasources.executeQuery("pg-live", {
          sql: "WITH ins AS (INSERT INTO test_accounts (customer_id, balance) VALUES ('c-bad', 0) RETURNING id) SELECT * FROM ins",
          params: {}
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_EXECUTION_FAILED
    );

    // (d) maxRows truncation
    const truncRes = await datasources.executeQuery("pg-live", {
      sql: "SELECT * FROM test_accounts ORDER BY id",
      params: {},
      maxRows: 1
    });
    assert.equal(truncRes.rows.length, 1);
    assert.equal(truncRes.truncated, true);
  } finally {
    client.release();
    await pool.end();
    await datasources.close();
  }
});
