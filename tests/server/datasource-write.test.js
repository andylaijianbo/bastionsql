"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  validateSingleWriteSql,
  bindWriteParams,
  extractPgExplainRows,
  extractMysqlExplainRows,
  createWriteIdempotencyCache
} = require("../../src/server/datasource/write.ts");
const { prepareMysqlWriteQuery } = require("../../src/server/datasource/adapters/mysql-sql");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createSqlWriteExecutor } = require("../../src/data-plane/executors/sql-write.ts");
const { createMemoryStore } = require("../../src/server/store");
const { CODES } = require("../../src/kernel/errors");

test("validateSingleWriteSql allows single DML and rejects DDL, SELECT, and multi-statements", () => {
  const ins = validateSingleWriteSql("INSERT INTO items (name) VALUES (:name) RETURNING id;", "postgresql");
  assert.equal(ins.statementType, "INSERT");
  assert.equal(ins.sql, "INSERT INTO items (name) VALUES (:name) RETURNING id");

  const upd = validateSingleWriteSql("UPDATE items SET status = :status WHERE id = :id", "postgresql");
  assert.equal(upd.statementType, "UPDATE");

  const del = validateSingleWriteSql("DELETE FROM items WHERE id = :id", "mysql");
  assert.equal(del.statementType, "DELETE");

  assert.throws(() => validateSingleWriteSql("", "postgresql"), (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED);
  assert.throws(
    () => validateSingleWriteSql("SELECT * FROM items", "postgresql"),
    (err) => err.code === CODES.SQLAPI_SQL_REJECTED
  );
  assert.throws(
    () => validateSingleWriteSql("DROP TABLE items", "postgresql"),
    (err) => err.code === CODES.SQLAPI_SQL_REJECTED
  );
  assert.throws(
    () => validateSingleWriteSql("INSERT INTO items (name) VALUES (:name); DELETE FROM items", "postgresql"),
    (err) => err.code === CODES.SQLAPI_SQL_REJECTED
  );
  assert.throws(
    () => validateSingleWriteSql("UPDATE items SET x = pg_sleep(5) WHERE id = :id", "postgresql"),
    (err) => err.code === CODES.SQLAPI_SQL_REJECTED
  );
});

test("bindWriteParams orders parameters and rejects undefined bindings", () => {
  const vals = bindWriteParams([{ name: "status" }, { name: "id" }], { id: 42, status: "paid" });
  assert.deepEqual(vals, ["paid", 42]);
  assert.throws(
    () => bindWriteParams([{ name: "missingParam" }], {}),
    (err) => err.code === CODES.SQLAPI_PARAM_INVALID
  );
});

test("extractPgExplainRows and extractMysqlExplainRows parse driver EXPLAIN payloads safely", () => {
  assert.equal(
    extractPgExplainRows([{ "QUERY PLAN": [{ Plan: { "Plan Rows": 42 } }] }]),
    42
  );
  assert.equal(
    extractPgExplainRows([{ "QUERY PLAN": JSON.stringify([{ Plan: { "Plan Rows": 0 } }]) }]),
    0
  );
  assert.equal(extractPgExplainRows([]), 1);

  assert.equal(
    extractMysqlExplainRows([
      {
        EXPLAIN: JSON.stringify({
          query_block: {
            table: { table_name: "items", rows_examined_per_scan: 18 }
          }
        })
      }
    ]),
    18
  );
  assert.equal(extractMysqlExplainRows([{}]), 1);
});

test("prepareMysqlWriteQuery blocks unsafe MySQL constructs and rewrites placeholders", () => {
  const ok = prepareMysqlWriteQuery("UPDATE orders SET status = :status WHERE id = :id", {
    status: "shipped",
    id: 7
  });
  assert.equal(ok.driverSql, "UPDATE orders SET status = ? WHERE id = ?");
  assert.deepEqual(ok.values, ["shipped", 7]);

  assert.throws(
    () => prepareMysqlWriteQuery("INSERT INTO t /*!50000 VALUES (:a) */", { a: 1 }),
    (err) => err.code === CODES.SQLAPI_SQL_REJECTED
  );
  assert.throws(
    () => prepareMysqlWriteQuery("UPDATE t SET v = :v; DELETE FROM t", { v: 1 }),
    (err) => err.code === CODES.SQLAPI_SQL_REJECTED
  );
});

test("createWriteIdempotencyCache replays stored outcome with metadata.replayed=true and respects TTL/capacity", () => {
  let clock = 1000;
  const cache = createWriteIdempotencyCache({ maxEntries: 2, ttlMs: 500, now: () => clock });
  cache.set("ds1", "key-1", {
    rows: [{ id: 1 }],
    rowCount: 1,
    truncated: false,
    metadata: { idempotencyKey: "key-1" }
  });
  const hit = cache.get("ds1", "key-1");
  assert.equal(hit.rowCount, 1);
  assert.equal(hit.metadata.replayed, true);

  cache.set("ds1", "key-2", { rows: [], rowCount: 0, truncated: false });
  cache.set("ds1", "key-3", { rows: [], rowCount: 0, truncated: false });
  assert.equal(cache.size(), 2);

  clock += 1000;
  assert.equal(cache.get("ds1", "key-3"), null);
});

test("DataSourceRegistry executeWrite and estimateWriteRows run real transactions via poolFactory with replay & rollback", async () => {
  const store = createMemoryStore({ secretKey: "test-secret-key-strictly-32-bytes-ok" });
  await store.datasources.create({
    id: "pg-write",
    name: "PG Write",
    dialect: "postgresql",
    environment: "prod",
    connection: { host: "127.0.0.1", port: 5432, database: "app", user: "u", password: "p" },
    status: "connected"
  });

  const executedQueries = [];
  let failOnWrite = false;

  const registry = createDataSourceRegistry(store, {
    isDevInsecure: true,
    poolFactory: () => ({
      on() {},
      async connect() {
        return {
          async query(sql, values) {
            executedQueries.push({ sql, values });
            if (sql.startsWith("EXPLAIN (FORMAT JSON)")) {
              return { rows: [{ "QUERY PLAN": [{ Plan: { "Plan Rows": 3 } }] }] };
            }
            if (failOnWrite && sql.startsWith("UPDATE")) {
              const err = new Error("constraint violation");
              err.code = "23505";
              throw err;
            }
            if (sql.startsWith("UPDATE")) {
              return { rows: [{ id: 10, status: values[0] }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {}
        };
      },
      async end() {}
    })
  });

  try {
    const exec = createSqlWriteExecutor({ datasources: registry, defaultBatchThreshold: 10 });

    const dry = await exec.execute({
      apiId: "update-item",
      kind: "sql-write",
      mode: "dry-run",
      environment: "prod",
      dataSourceId: "pg-write",
      sql: "UPDATE items SET status = :status WHERE id = :id",
      params: { status: "active", id: 10 },
      timeoutMs: 3000,
      maxRows: 50
    });
    assert.equal(dry.metadata.dryRun, true);
    assert.equal(dry.metadata.impactSummary.estimatedRows, 3);
    assert.equal(dry.metadata.impactSummary.requiresApproval, false);

    const first = await exec.execute({
      apiId: "update-item",
      kind: "sql-write",
      mode: "consume",
      environment: "prod",
      dataSourceId: "pg-write",
      sql: "UPDATE items SET status = :status WHERE id = :id RETURNING id, status",
      params: { status: "active", id: 10, idempotencyKey: "req-123" },
      timeoutMs: 3000,
      maxRows: 50
    });
    assert.equal(first.rowCount, 1);
    assert.equal(first.rows[0].status, "active");
    assert.equal(first.metadata.replayed, false);

    const writesBeforeReplay = executedQueries.filter((q) => q.sql.startsWith("UPDATE")).length;
    const replay = await exec.execute({
      apiId: "update-item",
      kind: "sql-write",
      mode: "consume",
      environment: "prod",
      dataSourceId: "pg-write",
      sql: "UPDATE items SET status = :status WHERE id = :id RETURNING id, status",
      params: { status: "active", id: 10, idempotencyKey: "req-123" },
      timeoutMs: 3000,
      maxRows: 50
    });
    assert.equal(replay.metadata.replayed, true);
    assert.equal(executedQueries.filter((q) => q.sql.startsWith("UPDATE")).length, writesBeforeReplay);

    failOnWrite = true;
    await assert.rejects(
      () =>
        exec.execute({
          apiId: "update-item",
          kind: "sql-write",
          mode: "consume",
          environment: "prod",
          dataSourceId: "pg-write",
          sql: "UPDATE items SET status = :status WHERE id = :id",
          params: { status: "broken", id: 10, idempotencyKey: "req-456" },
          timeoutMs: 3000,
          maxRows: 50
        }),
      (err) => err.code === CODES.SQLAPI_EXECUTION_FAILED
    );
    assert.ok(executedQueries.some((q) => q.sql === "ROLLBACK;"));
  } finally {
    await registry.close();
  }
});
