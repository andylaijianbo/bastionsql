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

function paths(workspace, id) {
  const dir = path.join(workspace, "apis", id);
  return {
    sql: path.join(dir, "query.sql"),
    head: path.join(dir, ".state", "head.json")
  };
}

function createLocked() {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: () => new Date("2026-08-16T10:00:00Z") });
  const created = kernel.createApi({ name: "订单查询", path: "/orders", id: "orders" }, alice);
  return { workspace, kernel, id: created.id };
}

function snapshot(workspace, id) {
  const file = paths(workspace, id);
  return {
    sql: fs.readFileSync(file.sql),
    head: fs.existsSync(file.head) ? fs.readFileSync(file.head) : null
  };
}

function assertUnchanged(workspace, id, before) {
  const after = snapshot(workspace, id);
  assert.deepEqual(after.sql, before.sql);
  assert.deepEqual(after.head, before.head);
}

function assertCode(fn, code) {
  assert.throws(fn, (err) => err instanceof KernelError && err.code === code);
}

test("unknown id throws SQLAPI_NOT_FOUND", () => {
  const { kernel } = createLocked();
  assertCode(() => kernel.saveDefinition("nope", bob, { sql: "SELECT 9" }), CODES.SQLAPI_NOT_FOUND);
});

test("delete head.json throws SQLAPI_STATE_CORRUPT and leaves files unchanged", () => {
  const { workspace, kernel, id } = createLocked();
  const file = paths(workspace, id);
  const before = snapshot(workspace, id);
  fs.unlinkSync(file.head);
  assertCode(() => kernel.saveDefinition(id, alice, { sql: "SELECT 9" }), CODES.SQLAPI_STATE_CORRUPT);
  assert.deepEqual(fs.readFileSync(file.sql), before.sql);
  assert.equal(fs.existsSync(file.head), false);
});

test("bob saveDefinition while alice holds throws SQLAPI_LOCK_HELD and leaves original SQL", () => {
  const { workspace, kernel, id } = createLocked();
  const before = snapshot(workspace, id);
  assert.throws(
    () => kernel.saveDefinition(id, bob, { sql: "SELECT 9" }),
    (err) =>
      err instanceof KernelError &&
      err.code === CODES.SQLAPI_LOCK_HELD &&
      err.details.holder === "alice"
  );
  assertUnchanged(workspace, id, before);
});

test("unlocked matching disk hash throws SQLAPI_LOCK_REQUIRED and leaves files unchanged", () => {
  const { workspace, kernel, id } = createLocked();
  kernel.releaseLock(id, alice);
  const before = snapshot(workspace, id);
  assertCode(() => kernel.saveDefinition(id, bob, { sql: "SELECT 9" }), CODES.SQLAPI_LOCK_REQUIRED);
  assertUnchanged(workspace, id, before);
});

test("unlocked drifted query.sql throws SQLAPI_LOCK_STALE and does not write bob patch", () => {
  const { workspace, kernel, id } = createLocked();
  kernel.releaseLock(id, alice);
  const file = paths(workspace, id);
  fs.writeFileSync(file.sql, "SELECT leaked");
  const before = snapshot(workspace, id);
  assertCode(() => kernel.saveDefinition(id, bob, { sql: "SELECT 9" }), CODES.SQLAPI_LOCK_STALE);
  assertUnchanged(workspace, id, before);
  assert.equal(fs.readFileSync(file.sql, "utf8"), "SELECT leaked");
});

test("holder saveDefinition writes SQL, updates head, and sets status Draft", () => {
  const { workspace, kernel, id } = createLocked();
  const before = kernel.loadApi(id);
  kernel.saveDefinition(id, alice, { sql: "SELECT 1" });
  const after = kernel.loadApi(id);
  assert.equal(fs.readFileSync(paths(workspace, id).sql, "utf8"), "SELECT 1");
  assert.equal(after.head.definitionHash, definitionHash(path.join(workspace, "apis", id)));
  assert.notEqual(after.head.definitionHash, before.head.definitionHash);
  assert.equal(after.review.status, "Draft");
});
