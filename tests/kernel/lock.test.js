const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { CODES, KernelError } = require("../../src/kernel/errors");

const alice = { id: "alice", source: "cli" };
const bob = { id: "bob", source: "cli" };

function createLocked() {
  const clock = { t: Date.parse("2026-08-16T10:00:00Z") };
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: () => new Date(clock.t) });
  const created = kernel.createApi({ name: "订单查询", path: "/orders", id: "orders" }, alice);
  return { workspace, kernel, id: created.id, clock };
}

function assertLockHeld(fn, holder) {
  assert.throws(fn, (err) =>
    err instanceof KernelError &&
    err.code === CODES.SQLAPI_LOCK_HELD &&
    err.details.holder === holder &&
    Boolean(err.details.expiresAt) &&
    err.details.retry === true
  );
}

test("bob acquire while alice holds throws SQLAPI_LOCK_HELD", () => {
  const { kernel, id } = createLocked();
  const before = kernel.loadApi(id).lock;
  assert.throws(
    () => kernel.acquireLock(id, bob),
    (err) =>
      err instanceof KernelError &&
      err.code === CODES.SQLAPI_LOCK_HELD &&
      err.details.holder === "alice" &&
      err.details.expiresAt === before.expiresAt &&
      err.details.retry === true
  );
  assert.equal(kernel.loadApi(id).lock.holder, "alice");
});

test("alice acquire again renews TTL", () => {
  const { kernel, id, clock } = createLocked();
  clock.t += 5 * 60 * 1000;
  kernel.acquireLock(id, alice);
  const lock = kernel.loadApi(id).lock;
  assert.equal(lock.holder, "alice");
  assert.equal(lock.expiresAt, "2026-08-16T10:35:00.000Z");
});

test("bob release while alice holds throws SQLAPI_LOCK_HELD", () => {
  const { kernel, id } = createLocked();
  assertLockHeld(() => kernel.releaseLock(id, bob), "alice");
  assert.equal(kernel.loadApi(id).lock.holder, "alice");
});

test("alice release leaves lock absent and bob can acquire", () => {
  const { kernel, id } = createLocked();
  kernel.releaseLock(id, alice);
  assert.equal(kernel.loadApi(id).lock, null);
  kernel.acquireLock(id, bob);
  const lock = kernel.loadApi(id).lock;
  assert.equal(lock.holder, "bob");
  assert.equal(lock.expiresAt, "2026-08-16T10:30:00.000Z");
});

test("expired lock can be acquired by bob", () => {
  const { kernel, id, clock } = createLocked();
  clock.t += 31 * 60 * 1000;
  kernel.acquireLock(id, bob);
  const lock = kernel.loadApi(id).lock;
  assert.equal(lock.holder, "bob");
  assert.equal(lock.expiresAt, "2026-08-16T11:01:00.000Z");
});

test("breakLock by bob removes lock and writes BREAK audit", () => {
  const { workspace, kernel, id } = createLocked();
  kernel.breakLock(id, bob);
  assert.equal(kernel.loadApi(id).lock, null);
  const lines = fs.readFileSync(path.join(workspace, "apis", id, ".state", "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(lines.some((row) => row.action === "BREAK" && row.actor === "bob"));
});

test("renewLock by holder extends TTL and non-holder is rejected", () => {
  const { kernel, id, clock } = createLocked();
  const before = kernel.loadApi(id);
  clock.t += 5 * 60 * 1000;
  kernel.renewLock(id, alice);
  const after = kernel.loadApi(id);
  assert.equal(after.lock.holder, "alice");
  assert.equal(after.lock.expiresAt, "2026-08-16T10:35:00.000Z");
  assert.equal(after.head.definitionHash, before.head.definitionHash);
  assertLockHeld(() => kernel.renewLock(id, bob), "alice");
});
