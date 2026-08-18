const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeWorkspace } = require("../helpers/workspace");
const { createKernel } = require("../../src/kernel");
const { CODES } = require("../../src/kernel/errors");

test("listPackages is read-only Nexus-locked catalog", () => {
  const kernel = createKernel(makeWorkspace());
  const packages = kernel.listPackages();
  assert.ok(packages.some((row) => row.name === "pandas" && row.registry === "Nexus Repository" && row.lock === "locked"));
  packages[0].name = "mutated";
  assert.equal(kernel.listPackages()[0].name, "pandas");
});

test("listPolicies covers SELECT INSERT UPDATE DELETE", () => {
  const kernel = createKernel(makeWorkspace());
  const ops = kernel.listPolicies().map((row) => row.operation);
  assert.deepEqual(ops, ["SELECT", "INSERT", "UPDATE", "DELETE"]);
  const update = kernel.listPolicies().find((row) => row.operation === "UPDATE");
  assert.equal(update.approval, "超过 1,000 行必须审批");
});

test("listErrorCodes includes every kernel code", () => {
  const kernel = createKernel(makeWorkspace());
  const codes = kernel.listErrorCodes().map((row) => row.code);
  for (const code of Object.values(CODES)) {
    assert.ok(codes.includes(code), code);
  }
});
