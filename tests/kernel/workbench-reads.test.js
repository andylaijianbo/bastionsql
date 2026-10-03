const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");

const alice = { id: "alice", source: "web" };
const bob = { id: "bob", source: "web" };

function clock(start) {
  let t = Date.parse(start);
  return () => {
    t += 60 * 1000;
    return new Date(t);
  };
}

function lockPath(workspace, id) {
  return path.join(workspace, "apis", id, ".state", "lock.json");
}

test("listApis summaries include lock, risk, and review flags without acquiring a lock", () => {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: clock("2026-10-03T08:00:00Z") });
  kernel.createApi({ id: "orders", name: "订单查询", path: "/orders" }, alice);
  kernel.createApi({ id: "stock", name: "库存调整", path: "/stock", operation: "UPDATE", method: "PATCH" }, alice);
  kernel.releaseLock("stock", alice);

  const summaries = kernel.listApis();
  const orders = summaries.find((row) => row.id === "orders");
  const stock = summaries.find((row) => row.id === "stock");
  assert.equal(orders.lock.holder, "alice");
  assert.equal(orders.risk, "Low");
  assert.equal(orders.approved, false);
  assert.equal(stock.lock, null);
  assert.equal(stock.risk, "High");
  assert.equal(fs.existsSync(lockPath(workspace, "stock")), false);
});

test("loadApi returns parsed audit lines and new audit writes carry at", () => {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: clock("2026-10-03T08:00:00Z") });
  kernel.createApi({ id: "orders", name: "订单查询", path: "/orders" }, alice);
  kernel.publish("orders", alice);
  const loaded = kernel.loadApi("orders");
  assert.equal(loaded.audit.length, 1);
  assert.equal(loaded.audit[0].action, "PUBLISH");
  assert.ok(!Number.isNaN(Date.parse(loaded.audit[0].at)));
});

test("listRecentAudit merges bundles newest first, keeps lines without at, and honours limit", () => {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: clock("2026-10-03T08:00:00Z") });
  kernel.createApi({ id: "orders", name: "订单查询", path: "/orders" }, alice);
  kernel.createApi({ id: "revenue", name: "月度收入", path: "/revenue" }, alice);
  fs.appendFileSync(
    path.join(workspace, "apis", "orders", ".state", "audit.jsonl"),
    `${JSON.stringify({ action: "PUBLISH", actor: "legacy", version: 1 })}\nnot-json\n`
  );
  kernel.publish("orders", alice);
  kernel.publish("revenue", alice);
  kernel.breakLock("orders", bob);

  const rows = kernel.listRecentAudit({ limit: 20 });
  assert.deepEqual(rows.map((row) => `${row.apiId}:${row.action}`), [
    "orders:BREAK",
    "revenue:PUBLISH",
    "orders:PUBLISH",
    "orders:PUBLISH"
  ]);
  assert.equal(rows[0].name, "订单查询");
  assert.equal(rows.at(-1).actor, "legacy");
  assert.equal(rows.at(-1).at, undefined);
  assert.equal(kernel.listRecentAudit({ limit: 2 }).length, 2);
});
