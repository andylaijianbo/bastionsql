const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { definitionHash } = require("../../src/kernel/hash");
const { CODES, KernelError } = require("../../src/kernel/errors");

const alice = { id: "alice", source: "cli" };
const bob = { id: "bob", source: "cli" };

function sqlPath(workspace, id) {
  return path.join(workspace, "apis", id, "query.sql");
}

function createLocked() {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: () => new Date("2026-08-16T10:00:00Z") });
  const created = kernel.createApi({ name: "订单查询", path: "/orders", id: "orders" }, alice);
  return { workspace, kernel, id: created.id };
}

function assertCode(fn, code) {
  assert.throws(fn, (err) => err instanceof KernelError && err.code === code);
}

test("submitReview without lock throws SQLAPI_LOCK_REQUIRED", () => {
  const { kernel, id } = createLocked();
  kernel.releaseLock(id, alice);
  assertCode(() => kernel.submitReview(id, alice), CODES.SQLAPI_LOCK_REQUIRED);
});

test("submitReview with lock sets status Review and updates head from disk", () => {
  const { workspace, kernel, id } = createLocked();
  const before = kernel.loadApi(id);
  fs.writeFileSync(sqlPath(workspace, id), "SELECT 1");
  kernel.submitReview(id, alice);
  const after = kernel.loadApi(id);
  assert.equal(after.review.status, "Review");
  assert.equal(after.head.definitionHash, definitionHash(path.join(workspace, "apis", id)));
  assert.notEqual(after.head.definitionHash, before.head.definitionHash);
});

test("approve without lock by bob sets approved and does not change SQL", () => {
  const { workspace, kernel, id } = createLocked();
  const sqlBefore = fs.readFileSync(sqlPath(workspace, id));
  kernel.approve(id, bob);
  const after = kernel.loadApi(id);
  assert.equal(after.review.approved, true);
  assert.equal(after.review.changesRequested, false);
  assert.equal(after.review.status, "Review");
  assert.deepEqual(fs.readFileSync(sqlPath(workspace, id)), sqlBefore);
});

test("requestChanges sets changesRequested, clears approved, and returns status Draft", () => {
  const { workspace, kernel, id } = createLocked();
  kernel.approve(id, bob);
  const sqlBefore = fs.readFileSync(sqlPath(workspace, id));
  kernel.requestChanges(id, bob);
  const after = kernel.loadApi(id);
  assert.equal(after.review.changesRequested, true);
  assert.equal(after.review.approved, false);
  assert.equal(after.review.status, "Draft");
  assert.deepEqual(fs.readFileSync(sqlPath(workspace, id)), sqlBefore);
});

test("schedule with lock sets scheduled and status Review", () => {
  const { kernel, id } = createLocked();
  kernel.schedule(id, alice);
  const after = kernel.loadApi(id);
  assert.equal(after.review.scheduled, true);
  assert.equal(after.review.status, "Review");
});

test("schedule without lock throws SQLAPI_LOCK_REQUIRED", () => {
  const { kernel, id } = createLocked();
  kernel.releaseLock(id, alice);
  assertCode(() => kernel.schedule(id, alice), CODES.SQLAPI_LOCK_REQUIRED);
});
