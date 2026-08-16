const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { CODES, KernelError } = require("../../src/kernel/errors");

const alice = { id: "alice", source: "cli" };
const bob = { id: "bob", source: "cli" };

function defFile(workspace, id, name) {
  return path.join(workspace, "apis", id, name);
}

function patchYaml(filePath, patchFn) {
  const value = yaml.parse(fs.readFileSync(filePath, "utf8"));
  fs.writeFileSync(filePath, yaml.stringify(patchFn(value), { lineWidth: 0 }));
}

function createSample(options = {}) {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace, { now: options.now || (() => new Date()) });
  const created = kernel.createApi({
    name: "订单查询",
    path: "/orders",
    id: "orders",
    ...options.api
  }, alice);
  return { workspace, kernel, id: created.id };
}

function seedDeniedCustomerCount(workspace, kernel, id) {
  patchYaml(defFile(workspace, id, "fields.yaml"), (fields) => [
    ...fields,
    { name: "customer_count", type: "INTEGER", permission: "Denied" }
  ]);
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Passed");
}

test("empty SQL returns Blocked SQLAPI_VALIDATION_FAILED and does not throw", () => {
  const { workspace, kernel, id } = createSample();
  const before = kernel.loadApi(id).head.definitionHash;
  fs.writeFileSync(defFile(workspace, id, "query.sql"), "   ");
  const result = kernel.debug(id, alice);
  assert.equal(result.status, "Blocked");
  assert.equal(result.code, CODES.SQLAPI_VALIDATION_FAILED);
  assert.deepEqual(result.resultRows, []);
  assert.equal(kernel.loadApi(id).head.definitionHash, before);
});

test("UPDATE without WHERE returns Blocked and leaves holder head.json unchanged", () => {
  const { workspace, kernel, id } = createSample();
  const before = kernel.loadApi(id).head.definitionHash;
  patchYaml(defFile(workspace, id, "api.yaml"), (api) => ({ ...api, operation: "UPDATE" }));
  fs.writeFileSync(defFile(workspace, id, "query.sql"), "UPDATE example_table SET name = :name");
  const result = kernel.debug(id, alice);
  assert.equal(result.status, "Blocked");
  assert.equal(result.code, CODES.SQLAPI_VALIDATION_FAILED);
  assert.deepEqual(result.resultRows, []);
  assert.equal(kernel.loadApi(id).head.definitionHash, before);
});

test("valid debug without fields returns 200 OK, 3 rows, and omits Denied names", () => {
  const { workspace, kernel, id } = createSample();
  seedDeniedCustomerCount(workspace, kernel, id);
  const result = kernel.debug(id, alice);
  assert.equal(result.status, "200 OK");
  assert.equal(result.time, "74 ms");
  assert.equal(result.rows, "3");
  assert.equal(result.cache, "绕过");
  assert.equal(result.resultRows.length, 3);
  for (const row of result.resultRows) {
    assert.ok(!Object.hasOwn(row, "customer_count"));
  }
  assert.equal(result.resultRows[0].id, "a8f3c2b0...");
  assert.equal(result.resultRows[0].name, "CHECKING");
  assert.equal(result.resultRows[1].id, "b7e1d2c1...");
  assert.equal(result.resultRows[1].name, "SAVINGS");
  assert.equal(result.resultRows[2].id, "c1d2e3f2...");
  assert.equal(result.resultRows[2].name, "CREDIT_CARD");
});

test("debug with Denied field name throws SQLAPI_FIELD_DENIED with traceId", () => {
  const { workspace, kernel, id } = createSample();
  seedDeniedCustomerCount(workspace, kernel, id);
  assert.throws(
    () => kernel.debug(id, alice, { fields: ["customer_count"] }),
    (err) =>
      err instanceof KernelError &&
      err.code === CODES.SQLAPI_FIELD_DENIED &&
      typeof err.traceId === "string" &&
      err.traceId.length > 0
  );
});

test("debug with only Allowed field names includes those columns", () => {
  const { workspace, kernel, id } = createSample();
  seedDeniedCustomerCount(workspace, kernel, id);
  const result = kernel.debug(id, alice, { fields: ["name"] });
  assert.equal(result.status, "200 OK");
  assert.equal(result.resultRows.length, 3);
  for (const row of result.resultRows) {
    assert.ok(Object.hasOwn(row, "name"));
    assert.ok(!Object.hasOwn(row, "customer_count"));
  }
  assert.equal(result.resultRows[0].name, "CHECKING");
});

test("successful holder debug renews TTL but does not write head.json", () => {
  let current = new Date("2026-08-16T10:00:00.000Z");
  const { workspace, kernel, id } = createSample({ now: () => current });
  const before = kernel.loadApi(id);
  fs.writeFileSync(defFile(workspace, id, "query.sql"), "SELECT 1 AS id WHERE 1 = 1");
  current = new Date("2026-08-16T10:05:00.000Z");
  const result = kernel.debug(id, alice);
  assert.equal(result.status, "200 OK");
  const after = kernel.loadApi(id);
  assert.equal(after.head.definitionHash, before.head.definitionHash);
  assert.equal(after.lock.expiresAt, "2026-08-16T10:35:00.000Z");
});

test("cache is 命中 when api.cache is not No cache", () => {
  const { kernel, id } = createSample({ api: { cache: "60 sec" } });
  const result = kernel.debug(id, alice);
  assert.equal(result.status, "200 OK");
  assert.equal(result.cache, "命中");
});

test("non-holder debug still returns results and does not renew lock", () => {
  let current = new Date("2026-08-16T10:00:00.000Z");
  const { kernel, id } = createSample({ now: () => current });
  const before = kernel.loadApi(id);
  current = new Date("2026-08-16T10:05:00.000Z");
  const result = kernel.debug(id, bob);
  assert.equal(result.status, "200 OK");
  assert.equal(result.resultRows.length, 3);
  const after = kernel.loadApi(id);
  assert.equal(after.lock.expiresAt, before.lock.expiresAt);
  assert.equal(after.head.definitionHash, before.head.definitionHash);
});

test("non-holder blocked debug includes details.lock and leaves head.json unchanged", () => {
  const { workspace, kernel, id } = createSample();
  const before = kernel.loadApi(id);
  fs.writeFileSync(defFile(workspace, id, "query.sql"), "   ");
  const result = kernel.debug(id, bob);
  assert.equal(result.status, "Blocked");
  assert.equal(result.code, CODES.SQLAPI_VALIDATION_FAILED);
  assert.deepEqual(result.resultRows, []);
  assert.equal(result.details.lock.holder, "alice");
  assert.equal(result.details.lock.expiresAt, before.lock.expiresAt);
  assert.equal(kernel.loadApi(id).head.definitionHash, before.head.definitionHash);
});
