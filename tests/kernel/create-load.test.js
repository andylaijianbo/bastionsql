const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { CODES } = require("../../src/kernel/errors");

const alice = { id: "alice", source: "cli" };

test("createApi writes a bundle and holds the lock", () => {
  const kernel = createKernel(makeWorkspace());
  const created = kernel.createApi({ name: "获取客户余额", path: "/v1/x" }, alice);
  assert.equal(created.id, "api-1");
  const loaded = kernel.loadApi("api-1");
  assert.equal(loaded.api.name, "获取客户余额");
  assert.equal(loaded.review.status, "Draft");
  assert.equal(loaded.review.version, 1);
  assert.equal(loaded.lock.holder, "alice");
  assert.ok(loaded.head.definitionHash.startsWith("sha256:"));
});

test("listApis filters by query and status", () => {
  const kernel = createKernel(makeWorkspace());
  kernel.createApi({ name: "订单写入", path: "/orders" }, alice);
  kernel.createApi({ name: "客户余额", path: "/bal", id: "balances" }, alice);
  assert.equal(kernel.listApis({ query: "订单" }).length, 1);
  assert.equal(kernel.listApis({ status: "Draft" }).length, 2);
});

test("loadApi missing id throws NOT_FOUND", () => {
  const kernel = createKernel(makeWorkspace());
  assert.throws(() => kernel.loadApi("nope"), (err) => err.code === CODES.SQLAPI_NOT_FOUND);
});
