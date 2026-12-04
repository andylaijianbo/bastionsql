const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { makeWorkspace } = require("../helpers/workspace");
const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const bin = path.join(__dirname, "../../src/cli/bin.js");

function runCli(workspace, args, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [bin, ...args], {
      cwd: workspace,
      env: { ...process.env, DATAAPI_ACTOR: "alice", ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
    proc.on("error", reject);
  });
}

function parseJson(result) {
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    assert.fail(
      `stdout was not JSON (status=${result.status}): ${result.stdout}\nstderr=${result.stderr}`
    );
  }
}

test("P0-7: CLI connects to real server for propose, candidate lifecycle, and rollback", async () => {
  // Explicit in-memory store: the production default is PostgreSQL, so tests
  // never rely on an implicit NODE_ENV=test fallback.
  const server = createStudioServer({ ephemeral: true });
  const { url, close } = await server.listen(0);

  // Seed data source in server store
  await server.store.datasources.create({
    id: "pg-default",
    name: "Default PG",
    dialect: "postgresql"
  });

  // Seed admin account and issue an author token for CLI user
  await server.store.accounts.create({
    id: "admin",
    name: "Administrator",
    roles: [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.REVIEWER, ROLES.PLATFORM_ADMIN]
  });

  const adminToken = await server.identity.issueAuthorToken({
    accountId: "admin",
    roles: [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.REVIEWER, ROLES.PLATFORM_ADMIN],
    name: "Admin Token"
  });
  const token = adminToken.rawToken;

  const workspace = makeWorkspace();

  try {
    // 1. Initialize an API locally in workspace
    const initRes = await runCli(workspace, ["api", "init", "--name", "用户余额", "--path", "/api/v1/balances", "--json"]);
    assert.equal(initRes.status, 0, initRes.stderr);
    const { id } = parseJson(initRes);

    // Populate required consumable fields (P1-5)
    const apiYamlPath = path.join(workspace, "apis", id, "api.yaml");
    const apiDef = yaml.parse(fs.readFileSync(apiYamlPath, "utf8"));
    apiDef.description = "查询客户余额的服务接口";
    apiDef.dataSource = "pg-default";
    apiDef.limits = { timeoutMs: 3000, maxRows: 100 };
    fs.writeFileSync(apiYamlPath, yaml.stringify(apiDef, { lineWidth: 0 }));

    // 2. Propose candidate to the server via CLI
    const proposeRes = await runCli(workspace, [
      "api",
      "propose",
      id,
      "--server",
      url,
      "--token",
      token,
      "--json"
    ]);
    assert.equal(
      proposeRes.status,
      0,
      `status=${proposeRes.status}\nSTDOUT: ${proposeRes.stdout}\nSTDERR: ${proposeRes.stderr}`
    );
    const proposeData = parseJson(proposeRes);
    assert.ok(proposeData.candidate);
    assert.equal(proposeData.candidate.apiId, id);
    const candidateId = proposeData.candidate.id;

    // 3. Candidate list via CLI
    const listRes = await runCli(workspace, ["candidate", "list", "--server", url, "--token", token, "--json"]);
    assert.equal(listRes.status, 0, listRes.stderr);
    const candidates = parseJson(listRes);
    assert.ok(Array.isArray(candidates));
    assert.ok(candidates.some((c) => c.id === candidateId));

    // 4. Candidate show via CLI
    const showRes = await runCli(workspace, ["candidate", "show", candidateId, "--server", url, "--token", token, "--json"]);
    assert.equal(showRes.status, 0, showRes.stderr);
    const showData = parseJson(showRes);
    assert.equal(showData.candidate.id, candidateId);

    // 5. Candidate activate via CLI
    const actRes = await runCli(workspace, [
      "candidate",
      "activate",
      candidateId,
      "--server",
      url,
      "--token",
      token,
      "--json"
    ]);
    assert.equal(actRes.status, 0, actRes.stderr);
    const actData = parseJson(actRes);
    assert.equal(actData.releaseNo, 1);

    // 6. Propose a second version, activate it, then rollback via server CLI
    const sqlPath = path.join(workspace, "apis", id, "query.sql");
    fs.writeFileSync(sqlPath, "SELECT id, name FROM items WHERE id = :id AND active = true\n");
    // Propose v2
    const prop2Res = await runCli(workspace, ["api", "propose", id, "--server", url, "--token", token, "--json"]);
    assert.equal(prop2Res.status, 0, prop2Res.stderr);
    const cand2Id = parseJson(prop2Res).candidate.id;
    // Activate v2
    const act2Res = await runCli(workspace, ["candidate", "activate", cand2Id, "--server", url, "--token", token, "--json"]);
    assert.equal(
      act2Res.status,
      0,
      `status=${act2Res.status}\nSTDOUT: ${act2Res.stdout}\nSTDERR: ${act2Res.stderr}`
    );
    assert.equal(parseJson(act2Res).releaseNo, 2);

    // Server rollback to release 1
    const rbRes = await runCli(workspace, [
      "api",
      "rollback",
      id,
      "--to",
      "1",
      "--server",
      url,
      "--token",
      token,
      "--json"
    ]);
    assert.equal(rbRes.status, 0, rbRes.stderr);
    const rbData = parseJson(rbRes);
    assert.equal(rbData.activeReleaseNo, 1);

    // 7. Verify local rollback with --restore-draft (P1-7)
    // Run local publish first
    const pubRes = await runCli(workspace, ["api", "publish", id, "--json"]);
    assert.equal(pubRes.status, 0, pubRes.stderr);
    // Edit draft
    fs.writeFileSync(sqlPath, "SELECT 'dirty draft' AS test\n");
    // Rollback with --restore-draft
    const rbLocal = await runCli(workspace, ["api", "rollback", id, "--to", "1", "--restore-draft", "--json"]);
    assert.equal(rbLocal.status, 0, rbLocal.stderr);
    const rbLocalData = parseJson(rbLocal);
    assert.equal(rbLocalData.version, 1);
    assert.equal(rbLocalData.restoredDraft, true);
    // Verify file was restored
    const restoredSql = fs.readFileSync(sqlPath, "utf8");
    assert.ok(!restoredSql.includes("dirty draft"));
  } finally {
    await close();
  }
});
