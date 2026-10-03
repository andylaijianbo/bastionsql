const { test } = require("node:test");
const assert = require("node:assert/strict");
const { analyzeSql, validateConsumptionSql, rewritePlaceholders } = require("../../src/kernel/sql");

test("analyzeSql extracts statementType, tables, placeholders, and isReadOnly", () => {
  const sql = "SELECT id, name, balance FROM accounts WHERE customer_id = :cust_id AND as_of >= :as_of";
  const analysis = analyzeSql(sql, { dialect: "postgresql" });

  assert.equal(analysis.isValid, true);
  assert.equal(analysis.statementType, "SELECT");
  assert.equal(analysis.isReadOnly, true);
  assert.deepEqual(analysis.tables, ["accounts"]);
  assert.deepEqual(analysis.placeholders, ["cust_id", "as_of"]);
  assert.equal(analysis.hasWhere, true);
  assert.deepEqual(analysis.outputColumns, ["id", "name", "balance"]);
});

test("M1 acceptance: operation: SELECT with DELETE SQL fails validation", () => {
  const sql = "DELETE FROM orders WHERE id = :id";
  const res = validateConsumptionSql(sql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "id" }],
    fields: []
  });

  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("SQL 语句类型 (DELETE) 与声明的操作类型 (SELECT) 不一致")));
});

test("M1 acceptance: undeclared placeholder fails validation", () => {
  const sql = "SELECT id FROM accounts WHERE customer_id = :cust_id AND status = :status";
  const res = validateConsumptionSql(sql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "cust_id" }], // status is omitted
    fields: [{ name: "id" }]
  });

  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("未声明的参数占位符: :status")));
});

test("M1 acceptance: unused declared param fails validation", () => {
  const sql = "SELECT id FROM accounts WHERE customer_id = :cust_id";
  const res = validateConsumptionSql(sql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "cust_id" }, { name: "extra_param" }],
    fields: [{ name: "id" }]
  });

  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("参数 extra_param 未在 SQL 中使用")));
});

test("M1 acceptance: data-modifying CTE is classified as write and blocked", () => {
  const sql = "WITH deleted AS (DELETE FROM tasks WHERE id = :id RETURNING id) SELECT id FROM deleted";
  const analysis = analyzeSql(sql, { dialect: "postgresql", operation: "SELECT" });

  assert.equal(analysis.isValid, true);
  assert.equal(analysis.hasDataModifyingCte, true);
  assert.equal(analysis.isReadOnly, false);

  const res = validateConsumptionSql(sql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "id" }],
    fields: [{ name: "id" }]
  });

  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("数据修改 CTE")));
});

test("M1 acceptance: SELECT * is rejected for consumption", () => {
  const sql = "SELECT * FROM accounts WHERE id = :id";
  const res = validateConsumptionSql(sql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "id" }],
    fields: [{ name: "id" }]
  });

  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("SELECT *")));
});

test("multiple statements are rejected", () => {
  const sql = "SELECT 1; SELECT 2;";
  const res = validateConsumptionSql(sql, {
    dialect: "postgresql",
    operation: "SELECT"
  });

  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("单个 SQL 语句")));
});

test("rewritePlaceholders converts :param to driver positional placeholders", () => {
  const sql = "SELECT id FROM users WHERE id = :user_id AND org = :org_id";

  const pg = rewritePlaceholders(sql, "postgresql");
  assert.equal(pg.sql, "SELECT id FROM users WHERE id = $1 AND org = $2");
  assert.deepEqual(pg.paramMap, [
    { name: "user_id", position: 1 },
    { name: "org_id", position: 2 }
  ]);

  const mysql = rewritePlaceholders(sql, "mysql");
  assert.equal(mysql.sql, "SELECT id FROM users WHERE id = ? AND org = ?");
});
