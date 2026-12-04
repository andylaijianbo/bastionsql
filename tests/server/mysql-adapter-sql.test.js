"use strict";

// MySQL dialect SQL validation for the read-only adapter. These tests are pure
// and run without a database.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { CODES, KernelError } = require("../../src/kernel/errors");
const {
  scanMysqlSql,
  prepareMysqlReadOnlyQuery,
  buildBoundedMysqlQuery
} = require("../../src/server/datasource/adapters/mysql-sql");

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "mysql", "adapter-cases.json"), "utf8"));

function codeOf(err) {
  return err instanceof KernelError ? err.code : null;
}

test("mysql-sql: every fixture valid statement passes and becomes a bound query", () => {
  for (const sql of CASES.valid) {
    const prepared = prepareMysqlReadOnlyQuery(sql, { id: 1, min: 1 });
    if (/:id\b/.test(sql)) assert.match(prepared.driverSql, /\?/, sql);
    assert.ok(!/:id\b/.test(prepared.driverSql), sql);
    assert.equal(typeof prepared.analysis.isReadOnly, "boolean");
  }
});

test("mysql-sql: every fixture invalid statement is rejected with a stable code", () => {
  for (const sql of CASES.invalid) {
    assert.throws(
      () => prepareMysqlReadOnlyQuery(sql, { id: 1 }),
      (err) => codeOf(err) === CODES.SQLAPI_SQL_REJECTED,
      sql
    );
  }
});

test("mysql-sql: MySQL lexical rules are honoured, not PostgreSQL ones", () => {
  assert.equal(scanMysqlSql("SELECT 1 - -2").error, null);
  assert.equal(scanMysqlSql("SELECT 1 - -2").statements, 1);
  assert.equal(scanMysqlSql("SELECT 1 # ; hidden\n").statements, 1);
  assert.equal(scanMysqlSql("SELECT ';'").statements, 1);
  assert.equal(scanMysqlSql("SELECT `a;b` FROM t").statements, 1);
  assert.equal(scanMysqlSql("SELECT 'it''s'").statements, 1);
  assert.equal(scanMysqlSql("SELECT 1 /*! 50000 */").executableComment, true);
  assert.equal(scanMysqlSql("SELECT 1 /*+ hint */").executableComment, true);
});

test("mysql-sql: a trailing semicolon is allowed but a second statement is not", () => {
  assert.equal(scanMysqlSql("SELECT 1;").statements, 1);
  assert.equal(scanMysqlSql("SELECT 1; ").statements, 1);
  assert.equal(scanMysqlSql("SELECT 1; SELECT 2").statements, 2);
  assert.throws(
    () => prepareMysqlReadOnlyQuery("SELECT 1; SELECT 2"),
    (err) => codeOf(err) === CODES.SQLAPI_SQL_REJECTED
  );
});

test("mysql-sql: missing parameter values are rejected and extras are ignored", () => {
  assert.throws(
    () => prepareMysqlReadOnlyQuery("SELECT id FROM users WHERE id = :id", {}),
    (err) => codeOf(err) === CODES.SQLAPI_PARAM_INVALID
  );
  const prepared = prepareMysqlReadOnlyQuery("SELECT id FROM users WHERE id = :id", { id: 7, unused: "x" });
  assert.deepEqual(prepared.values, [7]);
  assert.deepEqual(prepared.paramMap.map((entry) => entry.name), ["id"]);
});

test("mysql-sql: the bounded query keeps the inner statement and adds maxRows + 1", () => {
  const prepared = prepareMysqlReadOnlyQuery("SELECT id FROM users WHERE id > :min ORDER BY id LIMIT 5", { min: 1 });
  const bounded = buildBoundedMysqlQuery(prepared.driverSql, prepared.values, 3);
  assert.match(bounded.boundedSql, /^SELECT \* FROM \(\n/);
  assert.match(bounded.boundedSql, /AS dataapi_bounded LIMIT \?$/);
  assert.match(bounded.boundedSql, /ORDER BY id LIMIT 5/);
  assert.deepEqual(bounded.boundedValues, [1, 4]);
});

test("mysql-sql: file access functions are refused", () => {
  for (const sql of ["SELECT LOAD_FILE('/etc/passwd')", "LOAD DATA INFILE '/tmp/x' INTO TABLE t"]) {
    assert.throws(() => prepareMysqlReadOnlyQuery(sql), (err) => codeOf(err) === CODES.SQLAPI_SQL_REJECTED, sql);
  }
});
