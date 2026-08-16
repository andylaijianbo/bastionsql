const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { definitionHash } = require("../../src/kernel/hash");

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
  const created = kernel.createApi({ name: "订单查询", path: "/orders", id: "orders" }, alice);
  return { workspace, kernel, id: created.id };
}

test("empty name returns Failed with 名称必填。", () => {
  const { workspace, kernel, id } = createSample();
  const before = kernel.loadApi(id).head.definitionHash;
  patchYaml(defFile(workspace, id, "api.yaml"), (api) => ({ ...api, name: "" }));
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Failed");
  assert.ok(result.messages.includes("名称必填。"));
  assert.equal(kernel.loadApi(id).head.definitionHash, before);
});

test("path without / returns Failed with 路由必须以 / 开头。", () => {
  const { workspace, kernel, id } = createSample();
  patchYaml(defFile(workspace, id, "api.yaml"), (api) => ({ ...api, path: "orders" }));
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Failed");
  assert.ok(result.messages.includes("路由必须以 / 开头。"));
});

test("empty SQL returns Failed with SQL 必填。", () => {
  const { workspace, kernel, id } = createSample();
  fs.writeFileSync(defFile(workspace, id, "query.sql"), "   ");
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Failed");
  assert.ok(result.messages.includes("SQL 必填。"));
});

for (const operation of ["UPDATE", "DELETE"]) {
  test(`${operation} without WHERE returns Failed`, () => {
    const { workspace, kernel, id } = createSample();
    patchYaml(defFile(workspace, id, "api.yaml"), (api) => ({ ...api, operation }));
    fs.writeFileSync(defFile(workspace, id, "query.sql"), `${operation} example_table SET name = :name`);
    const result = kernel.validate(id, alice);
    assert.equal(result.status, "Failed");
    assert.ok(result.messages.includes(`${operation} 必须带 WHERE 条件。`));
  });
}

test("blank param name returns Failed", () => {
  const { workspace, kernel, id } = createSample();
  patchYaml(defFile(workspace, id, "params.yaml"), (params) =>
    params.map((param, index) => (index === 0 ? { ...param, name: "  " } : param))
  );
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Failed");
  assert.ok(result.messages.includes("所有参数都需要名称。"));
});

test("blank field name returns Failed", () => {
  const { workspace, kernel, id } = createSample();
  patchYaml(defFile(workspace, id, "fields.yaml"), (fields) =>
    fields.map((field, index) => (index === 0 ? { ...field, name: "  " } : field))
  );
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Failed");
  assert.ok(result.messages.includes("所有回传字段都需要名称。"));
});

test("valid API returns Passed with empty messages", () => {
  const { kernel, id } = createSample();
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Passed");
  assert.deepEqual(result.messages, []);
});

test("holder Passed validate updates head.json hash after on-disk SQL edit", () => {
  let current = new Date("2026-08-16T10:00:00.000Z");
  const { workspace, kernel, id } = createSample({ now: () => current });
  const before = kernel.loadApi(id);
  fs.writeFileSync(defFile(workspace, id, "query.sql"), "SELECT 1 AS id WHERE 1 = 1");
  current = new Date("2026-08-16T10:05:00.000Z");
  const result = kernel.validate(id, alice);
  assert.equal(result.status, "Passed");
  assert.deepEqual(result.messages, []);
  const after = kernel.loadApi(id);
  assert.equal(after.head.definitionHash, definitionHash(path.join(workspace, "apis", id)));
  assert.notEqual(after.head.definitionHash, before.head.definitionHash);
  assert.equal(after.lock.expiresAt, "2026-08-16T10:35:00.000Z");
});

test("non-holder Passed validate leaves head.json unchanged and includes details.lock", () => {
  let current = new Date("2026-08-16T10:00:00.000Z");
  const { workspace, kernel, id } = createSample({ now: () => current });
  const before = kernel.loadApi(id);
  fs.writeFileSync(defFile(workspace, id, "query.sql"), "SELECT 1 AS id WHERE 1 = 1");
  current = new Date("2026-08-16T10:05:00.000Z");
  const result = kernel.validate(id, bob);
  assert.equal(result.status, "Passed");
  assert.deepEqual(result.messages, []);
  assert.equal(result.details.lock.holder, "alice");
  assert.equal(result.details.lock.expiresAt, before.lock.expiresAt);
  const after = kernel.loadApi(id);
  assert.equal(after.head.definitionHash, before.head.definitionHash);
  assert.equal(after.lock.expiresAt, before.lock.expiresAt);
});

test("loadApi risk is Low by default, High for UPDATE/DELETE, Medium for Denied fields", () => {
  const workspace = makeWorkspace();
  const kernel = createKernel(workspace);
  kernel.createApi({ name: "低风险", path: "/low", id: "low" }, alice);
  assert.equal(kernel.loadApi("low").risk, "Low");

  kernel.createApi({ name: "更新", path: "/upd", id: "upd", operation: "UPDATE" }, alice);
  assert.equal(kernel.loadApi("upd").risk, "High");

  kernel.createApi({ name: "删除", path: "/del", id: "del", operation: "DELETE" }, alice);
  assert.equal(kernel.loadApi("del").risk, "High");

  const { workspace: deniedWs, kernel: deniedKernel, id } = createSample();
  assert.equal(deniedKernel.loadApi(id).risk, "Low");
  patchYaml(defFile(deniedWs, id, "fields.yaml"), (fields) =>
    fields.map((field, index) => (index === 0 ? { ...field, permission: "Denied" } : field))
  );
  assert.equal(deniedKernel.loadApi(id).risk, "Medium");
});
