const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { CODES, KernelError } = require("../../src/kernel/errors");

const alice = { id: "alice", source: "cli" };

function versionsDir(workspace, id) {
  return path.join(workspace, "apis", id, ".state", "versions");
}

function versionFiles(workspace, id, n) {
  const dir = versionsDir(workspace, id);
  return {
    yaml: path.join(dir, `v${n}.yaml`),
    sql: path.join(dir, `v${n}.sql`)
  };
}

function sqlPath(workspace, id) {
  return path.join(workspace, "apis", id, "query.sql");
}

function auditRows(workspace, id) {
  const file = path.join(workspace, "apis", id, ".state", "audit.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function createLocked(input = {}) {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: () => new Date("2026-08-16T10:00:00Z") });
  const created = kernel.createApi({
    name: "订单查询",
    path: "/orders",
    id: "orders",
    ...input
  }, alice);
  return { workspace, kernel, id: created.id };
}

function assertCode(fn, code) {
  assert.throws(fn, (err) => err instanceof KernelError && err.code === code);
}

test("UPDATE API publish without approve throws SQLAPI_PUBLISH_NEEDS_APPROVAL and writes nothing", () => {
  const { workspace, kernel, id } = createLocked({
    operation: "UPDATE",
    method: "POST"
  });
  const before = kernel.loadApi(id);
  const sqlBefore = fs.readFileSync(sqlPath(workspace, id));
  assertCode(() => kernel.publish(id, alice), CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL);
  assert.equal(fs.existsSync(versionsDir(workspace, id)), false);
  assert.equal(auditRows(workspace, id).length, 0);
  const after = kernel.loadApi(id);
  assert.equal(after.review.status, before.review.status);
  assert.equal(after.review.version, before.review.version);
  assert.equal(after.review.approved, false);
  assert.deepEqual(fs.readFileSync(sqlPath(workspace, id)), sqlBefore);
});

test("SELECT API publish writes v1 snapshot, sets Published, and audits PUBLISH", () => {
  const { workspace, kernel, id } = createLocked();
  const sql = fs.readFileSync(sqlPath(workspace, id), "utf8");
  kernel.publish(id, alice);
  const files = versionFiles(workspace, id, 1);
  assert.equal(fs.existsSync(files.yaml), true);
  assert.equal(fs.existsSync(files.sql), true);
  const snapshot = yaml.parse(fs.readFileSync(files.yaml, "utf8"));
  assert.equal(snapshot.api.id, id);
  assert.ok(Array.isArray(snapshot.params));
  assert.ok(Array.isArray(snapshot.fields));
  assert.equal(fs.readFileSync(files.sql, "utf8"), sql);
  const after = kernel.loadApi(id);
  assert.equal(after.review.version, 1);
  assert.equal(after.review.status, "Published");
  assert.ok(auditRows(workspace, id).some((row) => row.action === "PUBLISH" && row.actor === "alice"));
});

test("second publish writes v2 and sets version 2", () => {
  const { workspace, kernel, id } = createLocked();
  kernel.publish(id, alice);
  kernel.saveDefinition(id, alice, { sql: "SELECT 2" });
  kernel.publish(id, alice);
  const files = versionFiles(workspace, id, 2);
  assert.equal(fs.existsSync(files.yaml), true);
  assert.equal(fs.readFileSync(files.sql, "utf8"), "SELECT 2");
  assert.equal(kernel.loadApi(id).review.version, 2);
  assert.equal(kernel.loadApi(id).review.status, "Published");
});

test("diff after saveDefinition has previous v2 SQL and current new SQL", () => {
  const { kernel, id } = createLocked();
  kernel.publish(id, alice);
  kernel.saveDefinition(id, alice, { sql: "SELECT 2" });
  kernel.publish(id, alice);
  kernel.saveDefinition(id, alice, { sql: "SELECT changed" });
  const result = kernel.diff(id);
  assert.equal(result.previous.sql, "SELECT 2");
  assert.equal(result.current.sql, "SELECT changed");
});

test("never-published diff has empty previous side and does not throw", () => {
  const { kernel, id } = createLocked();
  const result = kernel.diff(id);
  assert.equal(result.previous.sql, "");
  assert.ok(result.current.sql.length > 0);
});

test("rollback restores v1, keeps v2 files, and next publish writes v3", () => {
  const { workspace, kernel, id } = createLocked();
  kernel.publish(id, alice);
  kernel.saveDefinition(id, alice, { sql: "SELECT 2" });
  kernel.publish(id, alice);
  kernel.rollback(id, alice);
  // ADR-0020 / M0: rollback leaves Definition Files in workspace untouched
  assert.equal(fs.readFileSync(sqlPath(workspace, id), "utf8"), "SELECT 2");
  assert.equal(kernel.loadApi(id).review.version, 1);
  assert.equal(kernel.loadApi(id).review.status, "Published");
  const v2 = versionFiles(workspace, id, 2);
  assert.equal(fs.existsSync(v2.yaml), true);
  assert.equal(fs.existsSync(v2.sql), true);
  assert.ok(auditRows(workspace, id).some((row) => row.action === "ROLLBACK" && row.actor === "alice"));
  kernel.publish(id, alice);
  const v3 = versionFiles(workspace, id, 3);
  assert.equal(fs.existsSync(v3.yaml), true);
  assert.equal(fs.existsSync(v3.sql), true);
  assert.equal(fs.readFileSync(v3.sql, "utf8"), "SELECT 2");
  assert.equal(kernel.loadApi(id).review.version, 3);
});

test("rollback leaves Definition Files untouched", () => {
  const { workspace, kernel, id } = createLocked();
  kernel.publish(id, alice);
  kernel.saveDefinition(id, alice, { sql: "SELECT 2" });
  kernel.publish(id, alice);
  kernel.saveDefinition(id, alice, { sql: "SELECT modified_draft" });
  kernel.rollback(id, alice);
  assert.equal(fs.readFileSync(sqlPath(workspace, id), "utf8"), "SELECT modified_draft");
  assert.equal(kernel.loadApi(id).review.version, 1);
  assert.equal(kernel.loadApi(id).review.status, "Published");
});

test("approve then edit SQL via saveDefinition causes high-risk publish to fail with SQLAPI_APPROVAL_STALE", () => {
  const { workspace, kernel, id } = createLocked({
    operation: "UPDATE",
    method: "POST"
  });
  kernel.approve(id, alice);
  kernel.saveDefinition(id, alice, { sql: "UPDATE orders SET status = 'shipped' WHERE id = 1" });
  assertCode(() => kernel.publish(id, alice), CODES.SQLAPI_APPROVAL_STALE);
});

test("approve then direct disk edit causes high-risk publish to fail with SQLAPI_APPROVAL_STALE", () => {
  const { workspace, kernel, id } = createLocked({
    operation: "UPDATE",
    method: "POST"
  });
  kernel.approve(id, alice);
  fs.writeFileSync(sqlPath(workspace, id), "UPDATE orders SET status = 'cancelled' WHERE id = 2");
  assertCode(() => kernel.publish(id, alice), CODES.SQLAPI_APPROVAL_STALE);
});

test("never-published rollback throws SQLAPI_NO_SNAPSHOT", () => {
  const { kernel, id } = createLocked();
  assertCode(() => kernel.rollback(id, alice), CODES.SQLAPI_NO_SNAPSHOT);
});

test("rollback({ toVersion: 99 }) throws SQLAPI_NO_SNAPSHOT", () => {
  const { kernel, id } = createLocked();
  kernel.publish(id, alice);
  assertCode(() => kernel.rollback(id, alice, { toVersion: 99 }), CODES.SQLAPI_NO_SNAPSHOT);
});
