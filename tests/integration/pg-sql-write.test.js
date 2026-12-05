"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");

const { getTestPostgresConnection, pgClientConfig } = require("./helpers/postgres");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createSqlWriteExecutor } = require("../../src/data-plane/executors/sql-write.ts");
const { CODES } = require("../../src/kernel/errors");

let connection;
let adminPool;
let tableName;
let store;
let registry;
let executor;

before(async () => {
  connection = getTestPostgresConnection();
  tableName = `dataapi_write_it_${crypto.randomBytes(6).toString("hex")}`;
  adminPool = new Pool({ ...pgClientConfig(connection), max: 2 });
  await adminPool.query(`
    CREATE TABLE ${tableName} (
      id SERIAL PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      qty INTEGER NOT NULL
    )
  `);
  await adminPool.query(`INSERT INTO ${tableName} (sku, qty) VALUES ('seed-1', 5), ('seed-2', 8)`);

  store = createMemoryStore({ secretKey: "test-secret-key-strictly-32-bytes-ok" });
  await store.datasources.create({
    id: "pg-write-it",
    name: "PG Write Integration",
    dialect: "postgresql",
    environment: "prod",
    connection: {
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      ...(connection.ssl ? { ssl: { rejectUnauthorized: false } } : {})
    },
    status: "connected"
  });

  registry = createDataSourceRegistry(store, { isDevInsecure: true });
  executor = createSqlWriteExecutor({ datasources: registry, defaultBatchThreshold: 1 });
});

after(async () => {
  if (registry) await registry.close();
  if (adminPool) {
    await adminPool.query(`DROP TABLE IF EXISTS ${tableName}`);
    await adminPool.end();
  }
});

test("real PG sql-write supports estimateWriteRows, dry-run without mutating, and rejects writes in executeQuery", async () => {
  const est = await registry.estimateWriteRows("pg-write-it", {
    sql: `UPDATE ${tableName} SET qty = qty + 1 WHERE sku = :sku`,
    params: { sku: "seed-1" }
  });
  assert.equal(typeof est, "number");
  assert.ok(est >= 0);

  const dry = await executor.execute({
    apiId: "adjust-stock",
    kind: "sql-write",
    mode: "dry-run",
    environment: "prod",
    dataSourceId: "pg-write-it",
    sql: `UPDATE ${tableName} SET qty = qty + 1 WHERE sku = :sku`,
    params: { sku: "seed-1" },
    timeoutMs: 3000,
    maxRows: 50
  });
  assert.equal(dry.metadata.dryRun, true);
  assert.deepEqual(dry.rows, []);

  const check = await adminPool.query(`SELECT qty FROM ${tableName} WHERE sku = 'seed-1'`);
  assert.equal(check.rows[0].qty, 5);

  // executeQuery must remain strictly read-only
  await assert.rejects(
    () =>
      registry.executeQuery("pg-write-it", {
        sql: `DELETE FROM ${tableName} WHERE sku = :sku`,
        params: { sku: "seed-1" }
      }),
    (err) => err.code === CODES.SQLAPI_EXECUTION_FAILED
  );
});

test("real PG sql-write executes INSERT/UPDATE/DELETE, replays idempotencyKey, enforces batch threshold, and rolls back errors", async () => {
  // Batch threshold = 1; inserting with explicit estimatedRows = 3 without approvalTicketId fails closed
  await assert.rejects(
    () =>
      executor.execute({
        apiId: "bulk-insert",
        kind: "sql-write",
        mode: "consume",
        environment: "prod",
        dataSourceId: "pg-write-it",
        sql: `UPDATE ${tableName} SET qty = 10`,
        params: { idempotencyKey: "k-need-approval" },
        metadata: { estimatedRows: 3 },
        timeoutMs: 3000,
        maxRows: 50
      }),
    (err) => err.code === CODES.SQLAPI_APPROVAL_REQUIRED
  );

  // Real INSERT with idempotencyKey + RETURNING
  const inserted = await executor.execute({
    apiId: "create-sku",
    kind: "sql-write",
    mode: "consume",
    environment: "prod",
    dataSourceId: "pg-write-it",
    sql: `INSERT INTO ${tableName} (sku, qty) VALUES (:sku, :qty) RETURNING id, sku, qty`,
    params: { sku: "new-item", qty: 12, idempotencyKey: "idem-insert-1" },
    metadata: { estimatedRows: 1 },
    timeoutMs: 3000,
    maxRows: 50
  });
  assert.equal(inserted.rowCount, 1);
  assert.equal(inserted.rows[0].sku, "new-item");
  assert.equal(inserted.rows[0].qty, 12);
  assert.equal(inserted.metadata.replayed, false);

  // Duplicate retry with same idempotencyKey does NOT fail on UNIQUE constraint and sets replayed=true
  const replayed = await executor.execute({
    apiId: "create-sku",
    kind: "sql-write",
    mode: "consume",
    environment: "prod",
    dataSourceId: "pg-write-it",
    sql: `INSERT INTO ${tableName} (sku, qty) VALUES (:sku, :qty) RETURNING id, sku, qty`,
    params: { sku: "new-item", qty: 12, idempotencyKey: "idem-insert-1" },
    metadata: { estimatedRows: 1 },
    timeoutMs: 3000,
    maxRows: 50
  });
  assert.equal(replayed.metadata.replayed, true);
  assert.equal(replayed.rows[0].sku, "new-item");

  // Duplicate insert with DIFFERENT idempotencyKey triggers UNIQUE violation -> rolled back and mapped to SQLAPI_EXECUTION_FAILED
  await assert.rejects(
    () =>
      executor.execute({
        apiId: "create-sku",
        kind: "sql-write",
        mode: "consume",
        environment: "prod",
        dataSourceId: "pg-write-it",
        sql: `INSERT INTO ${tableName} (sku, qty) VALUES (:sku, :qty)`,
        params: { sku: "new-item", qty: 99, idempotencyKey: "idem-insert-2" },
        metadata: { estimatedRows: 1 },
        timeoutMs: 3000,
        maxRows: 50
      }),
    (err) => err.code === CODES.SQLAPI_EXECUTION_FAILED
  );

  // Real UPDATE & DELETE
  const updated = await executor.execute({
    apiId: "update-sku",
    kind: "sql-write",
    mode: "consume",
    environment: "prod",
    dataSourceId: "pg-write-it",
    sql: `UPDATE ${tableName} SET qty = :qty WHERE sku = :sku RETURNING sku, qty`,
    params: { sku: "new-item", qty: 20, idempotencyKey: "idem-upd-1" },
    metadata: { estimatedRows: 1 },
    timeoutMs: 3000,
    maxRows: 50
  });
  assert.equal(updated.rowCount, 1);
  assert.equal(updated.rows[0].qty, 20);

  const deleted = await executor.execute({
    apiId: "delete-sku",
    kind: "sql-write",
    mode: "consume",
    environment: "prod",
    dataSourceId: "pg-write-it",
    sql: `DELETE FROM ${tableName} WHERE sku = :sku`,
    params: { sku: "new-item", idempotencyKey: "idem-del-1" },
    metadata: { estimatedRows: 1 },
    timeoutMs: 3000,
    maxRows: 50
  });
  assert.equal(deleted.rowCount, 1);

  const remaining = await adminPool.query(`SELECT COUNT(*)::int AS cnt FROM ${tableName}`);
  assert.equal(remaining.rows[0].cnt, 2);
});
