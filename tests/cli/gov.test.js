const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { makeWorkspace } = require("../helpers/workspace");

const bin = path.join(__dirname, "../../src/cli/bin.js");

function run(args, cwd) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, DATAAPI_ACTOR: "alice" }
  });
}

test("gov packages --json lists Nexus-locked pandas", () => {
  const cwd = makeWorkspace();
  const result = run(["gov", "packages", "--json"], cwd);
  assert.equal(result.status, 0);
  const rows = JSON.parse(result.stdout);
  assert.ok(rows.some((row) => row.name === "pandas" && row.registry === "Nexus Repository"));
});

test("gov policies --json includes UPDATE approval threshold", () => {
  const cwd = makeWorkspace();
  const result = run(["gov", "policies", "--json"], cwd);
  assert.equal(result.status, 0);
  const update = JSON.parse(result.stdout).find((row) => row.operation === "UPDATE");
  assert.equal(update.approval, "超过 1,000 行必须审批");
});

test("gov errors --json includes SQLAPI_FIELD_DENIED", () => {
  const cwd = makeWorkspace();
  const result = run(["gov", "errors", "--json"], cwd);
  assert.equal(result.status, 0);
  const codes = JSON.parse(result.stdout).map((row) => row.code);
  assert.ok(codes.includes("SQLAPI_FIELD_DENIED"));
});
