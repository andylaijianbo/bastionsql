const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { makeWorkspace } = require("../helpers/workspace");

const bin = path.join(__dirname, "../../src/cli/bin.js");

function run(workspace, args, env = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd: workspace,
    env: { ...process.env, DATAAPI_ACTOR: "alice", ...env },
    encoding: "utf8"
  });
}

function parseJson(result) {
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    assert.fail(
      `stdout was not JSON (status=${result.status}): ${result.stdout}\nstderr=${result.stderr}\nerror=${result.error}`
    );
  }
}

test("api init --json prints an allocated id", () => {
  const workspace = makeWorkspace();
  const result = run(workspace, ["api", "init", "--name", "客户余额", "--path", "/bal", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const body = parseJson(result);
  assert.equal(body.id, "api-1");
});

test("api validate missing --json exits non-zero with SQLAPI_NOT_FOUND", () => {
  const workspace = makeWorkspace();
  const result = run(workspace, ["api", "validate", "missing", "--json"]);
  assert.notEqual(result.status, 0);
  assert.equal(parseJson(result).code, "SQLAPI_NOT_FOUND");
});

test("second actor publish after init is SQLAPI_LOCK_HELD", () => {
  const workspace = makeWorkspace();
  const created = run(workspace, ["api", "init", "--name", "客户余额", "--path", "/bal", "--json"]);
  assert.equal(created.status, 0, created.stderr);
  const { id } = parseJson(created);
  const published = run(workspace, ["api", "publish", id, "--json"], { DATAAPI_ACTOR: "bob" });
  assert.notEqual(published.status, 0);
  assert.equal(parseJson(published).code, "SQLAPI_LOCK_HELD");
});

test("debug --field Denied name is SQLAPI_FIELD_DENIED", () => {
  const workspace = makeWorkspace();
  const created = run(workspace, ["api", "init", "--name", "客户余额", "--path", "/bal", "--json"]);
  assert.equal(created.status, 0, created.stderr);
  const { id } = parseJson(created);
  const fieldsPath = path.join(workspace, "apis", id, "fields.yaml");
  const fields = yaml.parse(fs.readFileSync(fieldsPath, "utf8")) || [];
  fields.push({ name: "customer_count", type: "INTEGER", permission: "Denied" });
  fs.writeFileSync(fieldsPath, yaml.stringify(fields, { lineWidth: 0 }));
  const result = run(workspace, ["api", "debug", id, "--field", "customer_count", "--json"]);
  assert.notEqual(result.status, 0);
  assert.equal(parseJson(result).code, "SQLAPI_FIELD_DENIED");
});

test("lock acquire, status, and release work for alice", () => {
  const workspace = makeWorkspace();
  const created = run(workspace, ["api", "init", "--name", "客户余额", "--path", "/bal", "--json"]);
  assert.equal(created.status, 0, created.stderr);
  const { id } = parseJson(created);

  const acquired = run(workspace, ["lock", "acquire", id, "--json"]);
  assert.equal(acquired.status, 0, acquired.stderr);
  assert.equal(parseJson(acquired).holder, "alice");

  const status = run(workspace, ["lock", "status", id, "--json"]);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(parseJson(status).holder, "alice");

  const released = run(workspace, ["lock", "release", id, "--json"]);
  assert.equal(released.status, 0, released.stderr);
});

test("api propose creates a candidate and outputs candidate info", () => {
  const workspace = makeWorkspace();
  const created = run(workspace, ["api", "init", "--name", "客户余额", "--path", "/bal", "--json"]);
  assert.equal(created.status, 0, created.stderr);
  const { id } = parseJson(created);

  const proposed = run(workspace, ["api", "propose", id, "--json"]);
  assert.equal(proposed.status, 0, proposed.stderr);
  const res = parseJson(proposed);
  assert.ok(res.candidate);
  assert.equal(res.candidate.apiId, id);
  assert.ok(res.candidate.definitionHash.startsWith("sha256:"));
});

