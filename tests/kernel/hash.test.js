const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { definitionHash, computeDefinitionHash } = require("../../src/kernel/hash");

test("hash is sha256 of api.yaml + query.sql + params.yaml + fields.yaml bytes in that order", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-hash-"));
  fs.writeFileSync(path.join(dir, "api.yaml"), "a");
  fs.writeFileSync(path.join(dir, "query.sql"), "b");
  fs.writeFileSync(path.join(dir, "params.yaml"), "c");
  fs.writeFileSync(path.join(dir, "fields.yaml"), "d");
  const crypto = require("node:crypto");
  const expected = crypto.createHash("sha256").update("a").update("b").update("c").update("d").digest("hex");
  assert.equal(definitionHash(dir), `sha256:${expected}`);
});

test("computeDefinitionHash is canonical: key-order independent and boundary-collision free", () => {
  const def1 = {
    api: { name: "Test API", path: "/test", method: "GET" },
    sql: "SELECT 1",
    params: [{ name: "id", type: "STRING" }],
    fields: [{ name: "val", type: "STRING" }]
  };
  const def2 = {
    api: { method: "GET", path: "/test", name: "Test API" },
    sql: "SELECT 1",
    fields: [{ name: "val", type: "STRING" }],
    params: [{ type: "STRING", name: "id" }]
  };
  // Key order difference must yield identical hash
  assert.equal(computeDefinitionHash(def1), computeDefinitionHash(def2));

  // Boundary collision check
  const defA = { api: { a: "bc", b: "" }, sql: "", params: [], fields: [] };
  const defB = { api: { a: "b", b: "c" }, sql: "", params: [], fields: [] };
  assert.notEqual(computeDefinitionHash(defA), computeDefinitionHash(defB));
});

