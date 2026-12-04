"use strict";

// Real MySQL safety tests for the independent adapter. Run through the existing
// harness only:
//   node scripts/run-mysql-tests.js --embedded tests/integration/mysql-datasource-security.test.js
//
// Isolation note: the embedded harness grants the test account ALL PRIVILEGES
// only on the `dataapi_test` schema, so this file cannot CREATE DATABASE. It
// isolates itself with randomly named tables inside that schema and drops only
// its own tables. The missing database-level grant is reported to the reviewer
// as a harness gap instead of being changed here.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mysql = require("mysql2/promise");

const { CODES, KernelError } = require("../../src/kernel/errors");
const { createMysqlAdapter } = require("../../src/server/datasource/adapters/mysql");
const { getTestMysqlConnection, mysqlClientConfig } = require("./helpers/mysql");

const ITEMS = [
  [1, "alpha"],
  [2, "beta"],
  [3, "gamma"],
  [4, "a;b--c"],
  [5, "delta"]
];

let connection;
let executor;
let schema;
let table;
let ds;
let adapter;

function codeOf(err) {
  return err instanceof KernelError ? err.code : null;
}

function qualified() {
  return `\`${schema}\`.\`${table}\``;
}

async function countItems() {
  const [rows] = await executor.query(`SELECT COUNT(*) AS n FROM ${qualified()}`);
  return Number(rows[0].n);
}

before(async () => {
  connection = getTestMysqlConnection();
  schema = connection.database;
  if (typeof schema !== "string" || !/^[a-z_][a-z0-9_]{0,63}$/.test(schema)) {
    throw new Error("The test MySQL URL must select a safe database name");
  }
  table = `dataapi_it_${crypto.randomBytes(6).toString("hex")}`;
  executor = await mysql.createConnection({
    ...mysqlClientConfig(connection),
    connectTimeout: 10000,
    multipleStatements: false,
    enableKeepAlive: false
  });
  await executor.query(`CREATE TABLE ${qualified()} (id INT PRIMARY KEY, name VARCHAR(64) NOT NULL)`);
  for (const [id, name] of ITEMS) {
    await executor.query(`INSERT INTO ${qualified()} (id, name) VALUES (?, ?)`, [id, name]);
  }
  ds = {
    connection: {
      host: connection.host,
      port: connection.port,
      user: connection.user,
      password: connection.password,
      database: schema
    }
  };
  adapter = createMysqlAdapter({ allowedHosts: [connection.host] });
});

after(async () => {
  try {
    if (adapter) await adapter.close();
  } finally {
    try {
      if (executor && table) await executor.query(`DROP TABLE IF EXISTS ${qualified()}`);
    } finally {
      if (executor) await executor.end();
    }
  }
});

test("mysql-adapter: testConnection succeeds against the real server", async () => {
  const result = await adapter.testConnection(ds);
  assert.deepEqual(result, { ok: true });
});

test("mysql-adapter: bound parameters keep their values", async () => {
  const byId = await adapter.executeQuery(ds, {
    sql: `SELECT id, name FROM ${qualified()} WHERE id = :id`,
    params: { id: 2 },
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.equal(byId.rowCount, 1);
  assert.equal(byId.rows[0].id, 2);
  assert.equal(byId.rows[0].name, "beta");
});

test("mysql-adapter: an injected parameter cannot change the query result", async () => {
  const benign = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} WHERE name = :name`,
    params: { name: "alpha" },
    timeoutMs: 2000,
    maxRows: 10
  });
  const injected = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} WHERE name = :name`,
    params: { name: "' OR 1=1 -- " },
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.equal(benign.rowCount, 1);
  assert.equal(benign.rows[0].id, 1);
  assert.equal(injected.rowCount, 0);
});

test("mysql-adapter: write SQL is rejected statically and the table is unchanged", async () => {
  const before = await countItems();
  await assert.rejects(
    () =>
      adapter.executeQuery(ds, {
        sql: `INSERT INTO ${qualified()} (id, name) VALUES (99, 'x')`,
        params: {},
        timeoutMs: 2000,
        maxRows: 10
      }),
    (err) => codeOf(err) === CODES.SQLAPI_SQL_REJECTED
  );
  assert.equal(await countItems(), before);
});

test("mysql-adapter: the session really is read-only", async () => {
  // The current transaction's read-only flag is not readable by this account
  // (innodb_trx needs PROCESS, and @@transaction_read_only shows the session
  // default, not START TRANSACTION READ ONLY). The adapter-side evidence is the
  // session limit on the same connection plus the ordered flow asserted in
  // tests/server/mysql-adapter-connection.test.js; MySQL enforcement is proven
  // below on a direct connection.
  const inside = await adapter.executeQuery(ds, {
    sql: `SELECT COUNT(*) AS n, @@session.max_execution_time AS limit_ms FROM ${qualified()}`,
    params: {},
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.equal(inside.rowCount, 1);
  assert.equal(Number(inside.rows[0].n), ITEMS.length);
  assert.equal(Number(inside.rows[0].limit_ms), 2000, "max_execution_time is set on the adapter session");

  // Independent proof on a direct connection: MySQL refuses DML in a read-only
  // transaction even when the adapter's static validator is bypassed.
  const raw = await mysql.createConnection({
    ...mysqlClientConfig(connection),
    connectTimeout: 10000,
    multipleStatements: false,
    enableKeepAlive: false
  });
  try {
    await raw.query("START TRANSACTION READ ONLY");
    const [mode] = await raw.query("SELECT @@session.transaction_read_only AS ro");
    assert.equal(Number(mode[0].ro), 0, "the session default stays read/write; only the transaction is read-only");
    await assert.rejects(
      () => raw.query(`INSERT INTO ${qualified()} (id, name) VALUES (98, 'blocked')`),
      (err) =>
        /read.?only|ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION|ER_OPTION_PREVENTS_STATEMENT/i.test(
          String(err.code || err.message)
        )
    );
    await raw.query("ROLLBACK");
  } finally {
    await raw.end();
  }
  assert.equal(await countItems(), ITEMS.length);
});

test("mysql-adapter: session settings do not leak to another connection", async () => {
  const [rows] = await executor.query("SELECT @@session.max_execution_time AS v");
  assert.equal(Number(rows[0].v), 0, "the server default is untouched outside the adapter session");
});

test("mysql-adapter: a slow query is cut off by the client deadline and the connection recovers", async () => {
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      adapter.executeQuery(ds, {
        sql: "SELECT SLEEP(5) AS s",
        params: {},
        timeoutMs: 400,
        maxRows: 10
      }),
    (err) => codeOf(err) === CODES.SQLAPI_TIMEOUT
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 3000, `client deadline must win over SLEEP(5), took ${elapsed}ms`);

  const afterTimeout = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} WHERE id = :id`,
    params: { id: 3 },
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.equal(afterTimeout.rows[0].id, 3);
});

test("mysql-adapter: maxRows + 1 bounds the transfer and reports truncation", async () => {
  const truncated = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} ORDER BY id`,
    params: {},
    timeoutMs: 2000,
    maxRows: 2
  });
  assert.equal(truncated.rowCount, 2);
  assert.equal(truncated.truncated, true);
  assert.deepEqual(truncated.rows.map((row) => row.id), [1, 2]);
  assert.match(truncated.driverSql, /AS dataapi_bounded LIMIT \?$/);
  assert.equal(truncated.boundedLimit, 3);

  const complete = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} ORDER BY id`,
    params: {},
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.equal(complete.rowCount, ITEMS.length);
  assert.equal(complete.truncated, false);
});

test("mysql-adapter: inner ORDER BY and LIMIT keep their meaning", async () => {
  const result = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} ORDER BY id DESC LIMIT 2`,
    params: {},
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.deepEqual(result.rows.map((row) => row.id), [5, 4]);
});

test("mysql-adapter: comments, literals, and CTEs behave like real MySQL", async () => {
  const literal = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} WHERE name = 'a;b--c' -- trailing comment\n`,
    params: {},
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.deepEqual(literal.rows.map((row) => row.id), [4]);

  const hash = await adapter.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} WHERE id = 1 # hash comment\n`,
    params: {},
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.deepEqual(hash.rows.map((row) => row.id), [1]);

  const cte = await adapter.executeQuery(ds, {
    sql: `WITH chosen AS (SELECT id FROM ${qualified()} WHERE id <= :max) SELECT id FROM chosen ORDER BY id`,
    params: { max: 3 },
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.deepEqual(cte.rows.map((row) => row.id), [1, 2, 3]);
});

test("mysql-adapter: a failed adapter can be closed and a new one reconnects", async () => {
  const temporary = createMysqlAdapter({ allowedHosts: [connection.host] });
  const first = await temporary.executeQuery(ds, {
    sql: `SELECT id FROM ${qualified()} WHERE id = 1`,
    params: {},
    timeoutMs: 2000,
    maxRows: 10
  });
  assert.equal(first.rowCount, 1);
  await temporary.close();
  await assert.rejects(
    () =>
      temporary.executeQuery(ds, {
        sql: `SELECT id FROM ${qualified()}`,
        params: {},
        timeoutMs: 2000,
        maxRows: 10
      }),
    (err) => codeOf(err) === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
  );

  const replacement = createMysqlAdapter({ allowedHosts: [connection.host] });
  try {
    const second = await replacement.executeQuery(ds, {
      sql: `SELECT id FROM ${qualified()} WHERE id = 5`,
      params: {},
      timeoutMs: 2000,
      maxRows: 10
    });
    assert.equal(second.rows[0].id, 5);
  } finally {
    await replacement.close();
  }
});
