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

test("S1: tokenizer skips strings, comments, casts, dollar quotes and quoted identifiers", () => {
  const sql = "SELECT id, col::text FROM users WHERE a = 'x:y' AND b = :id -- :c\n AND d = \"col:z\" AND e = $$:raw$$ /* :block */";
  const { extractPlaceholders } = require("../../src/kernel/sql");
  const placeholders = extractPlaceholders(sql);
  assert.deepEqual(placeholders, ["id"]);

  const pg = rewritePlaceholders(sql, "postgresql");
  assert.equal(
    pg.sql,
    "SELECT id, col::text FROM users WHERE a = 'x:y' AND b = $1 -- :c\n AND d = \"col:z\" AND e = $$:raw$$ /* :block */"
  );
  assert.deepEqual(pg.paramMap, [{ name: "id", position: 1 }]);
});

test("S2: unsupported dialect returns invalid analysis", () => {
  const sql = "SELECT id FROM users WHERE id = :id";
  const analysis = analyzeSql(sql, { dialect: "ClickHouse" });
  assert.equal(analysis.isValid, false);
  assert.ok(analysis.error.includes("Unsupported or unregistered SQL dialect"));
});

test("S3: unresolved outputColumns sets outputColumnsResolved false without false contract error", () => {
  const sql = "SELECT count(*) FROM users WHERE id = :id";
  const analysis = analyzeSql(sql, { dialect: "postgresql" });
  assert.equal(analysis.isValid, true);
  assert.equal(analysis.outputColumnsResolved, false);

  const res = validateConsumptionSql(sql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "id" }],
    fields: [{ name: "count" }]
  });
  assert.equal(res.valid, true);
});

test("S4: blocks SELECT ... INTO, FOR UPDATE, and side-effect functions", () => {
  const intoSql = "SELECT id INTO new_users FROM users WHERE id = :id";
  const intoRes = validateConsumptionSql(intoSql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "id" }],
    fields: [{ name: "id" }]
  });
  assert.equal(intoRes.valid, false);
  assert.ok(intoRes.errors.some((e) => e.includes("INTO")));

  const lockSql = "SELECT id FROM users WHERE id = :id FOR UPDATE";
  const lockRes = validateConsumptionSql(lockSql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "id" }],
    fields: [{ name: "id" }]
  });
  assert.equal(lockRes.valid, false);
  assert.ok(lockRes.errors.some((e) => e.includes("FOR UPDATE/SHARE")));

  const sleepSql = "SELECT id, pg_sleep(1) FROM users WHERE id = :id";
  const sleepRes = validateConsumptionSql(sleepSql, {
    dialect: "postgresql",
    operation: "SELECT",
    params: [{ name: "id" }],
    fields: [{ name: "id" }]
  });
  assert.equal(sleepRes.valid, false);
  assert.ok(sleepRes.errors.some((e) => e.includes("副作用")));
});
