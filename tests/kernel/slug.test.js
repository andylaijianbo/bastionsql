const { test } = require("node:test");
const assert = require("node:assert/strict");
const { allocateId, slugify } = require("../../src/kernel/slug");

test("slugify strips non-ASCII and trims dashes", () => {
  assert.equal(slugify("新建 SQL API 4"), "sql-api-4");
  assert.equal(slugify("获取客户余额"), "");
});

test("allocateId uses explicit id, then slug, then api-n", () => {
  assert.equal(allocateId({ id: "customer-balances", name: "X", used: [] }), "customer-balances");
  assert.equal(allocateId({ name: "新建 SQL API 4", used: [] }), "sql-api-4");
  assert.equal(allocateId({ name: "获取客户余额", used: [] }), "api-1");
  assert.equal(allocateId({ name: "获取客户余额", used: ["api-1"] }), "api-2");
  assert.equal(allocateId({ name: "新建 SQL API 4", used: ["sql-api-4"] }), "api-1");
});
