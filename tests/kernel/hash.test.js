const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { definitionHash } = require("../../src/kernel/hash");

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
