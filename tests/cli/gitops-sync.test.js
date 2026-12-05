"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "gitops-sync-secret-key-strictly-32-bytes";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "gitops-sync-param-hash-key-strictly-32b";

const { createStudioServer } = require("../../src/server");
const bundle = require("../../src/kernel/bundle");

const BIN_PATH = path.resolve(__dirname, "../../src/cli/bin.js");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliAsync(workspace, args, env = {}) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env, ...env };
    for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
      delete cleanEnv[k];
    }
    cleanEnv.no_proxy = "127.0.0.1,localhost";
    cleanEnv.NO_PROXY = cleanEnv.no_proxy;

    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd: workspace,
      env: cleanEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

function parseJson(res) {
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    assert.fail(`Expected JSON output (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  }
}

test("dataapi pull, push, and sync orchestrate GitOps bundles against live Studio Server", async (t) => {
  const secretKey = "gitops-sync-secret-key-strictly-32-bytes";
  const paramHashKey = "gitops-sync-param-hash-key-strictly-32b";
  const server = createStudioServer({
    ephemeral: true,
    secretKey,
    paramHashKey,
    allowedHosts: ["127.0.0.1", "localhost"]
  });
  const running = await server.listen(0, "127.0.0.1");
  const workspace = makeTempDir("dataapi-gitops-");

  t.after(async () => {
    await server.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  const admin = await server.identity.createAccount({
    id: "gitops-dev",
    name: "GitOps Developer",
    roles: ["developer-owner", "api-admin", "platform-admin"],
    team: "alpha"
  });
  const issued = await server.identity.issueAuthorToken({
    accountId: admin.id,
    name: "cli-sync-token",
    createdBy: admin
  });
  const serverUrl = `http://127.0.0.1:${running.port}`;
  const token = issued.rawToken;

  await server.store.datasources.create({
    id: "default",
    name: "Default PG",
    dialect: "postgresql",
    environment: "prod",
    connection: { host: "127.0.0.1", port: 5432, database: "app", user: "u", password: "p" },
    status: "connected"
  });

  // Seed one active API on the server ("server-orders")
  const serverDef = {
    api: {
      name: "Server Orders",
      description: "Query order details by id",
      operation: "SELECT",
      method: "GET",
      path: "/orders/{order_id}",
      dataSource: "default",
      limits: { timeoutMs: 3000, maxRows: 100 }
    },
    sql: "SELECT id, total FROM orders WHERE id = :order_id",
    params: [{ name: "order_id", type: "TEXT", required: true, source: "path", description: "Order identifier" }],
    fields: [
      { name: "id", type: "TEXT", permission: "Allowed", description: "Order identifier" },
      { name: "total", type: "NUMERIC", permission: "Allowed", description: "Order total" }
    ]
  };
  await server.store.apis.upsert({ id: "server-orders", name: "Server Orders", ownerTeam: "alpha" });
  await server.store.releases.create({
    apiId: "server-orders",
    releaseNo: 1,
    definition: serverDef,
    definitionHash: "sha256:server-orders-1",
    environment: "prod"
  });
  await server.store.apis.upsert({
    id: "server-orders",
    name: "Server Orders",
    ownerTeam: "alpha",
    activeReleaseNo: 1,
    activeReleases: { prod: 1 }
  });

  // 1. Seed one local-only API in workspace ("local-metrics")
  bundle.writeDefinition(workspace, "local-metrics", {
    api: {
      name: "Local Metrics",
      description: "Query environment metrics",
      operation: "SELECT",
      method: "GET",
      path: "/metrics/summary",
      dataSource: "default",
      limits: { timeoutMs: 3000, maxRows: 50 }
    },
    sql: "SELECT metric_name, val FROM metrics WHERE env = :env",
    params: [{ name: "env", type: "TEXT", required: true, source: "query", description: "Target environment" }],
    fields: [
      { name: "metric_name", type: "TEXT", permission: "Allowed", description: "Metric name" },
      { name: "val", type: "INTEGER", permission: "Allowed", description: "Metric value" }
    ]
  });

  // 2. Preview sync before mutations
  const preview = parseJson(
    await runCliAsync(workspace, ["sync", "--server", serverUrl, "--token", token, "--json"])
  );
  assert.equal(preview.mode, "preview");
  assert.deepEqual(preview.serverOnly, ["server-orders"]);
  assert.deepEqual(preview.localOnly, ["local-metrics"]);
  assert.deepEqual(preview.inSync, []);
  assert.deepEqual(preview.diverged, []);
  assert.equal(bundle.exists(workspace, "server-orders"), false);

  // 3. Dry-run pull & push must not mutate workspace or server
  const pullDry = parseJson(
    await runCliAsync(workspace, ["pull", "--server", serverUrl, "--token", token, "--dry-run", "--json"])
  );
  assert.deepEqual(pullDry.pulled, ["server-orders"]);
  assert.equal(bundle.exists(workspace, "server-orders"), false);

  const pushDry = parseJson(
    await runCliAsync(workspace, ["push", "--server", serverUrl, "--token", token, "--dry-run", "--json"])
  );
  assert.equal(pushDry.pushed.length, 1);
  assert.equal(pushDry.pushed[0].id, "local-metrics");
  assert.equal(pushDry.pushed[0].dryRun, true);
  assert.equal(await server.store.apis.get("local-metrics"), null);

  // 4. Sync --apply pulls server-only & pushes local-only
  const applied = parseJson(
    await runCliAsync(workspace, ["sync", "--apply", "--server", serverUrl, "--token", token, "--json"])
  );
  assert.deepEqual(applied.errors, []);
  assert.equal(applied.mode, "apply");
  assert.deepEqual(applied.pulled, ["server-orders"]);
  assert.equal(applied.pushed.length, 1);
  assert.equal(applied.pushed[0].id, "local-metrics");
  assert.ok(applied.pushed[0].candidateId);
  assert.equal(bundle.exists(workspace, "server-orders"), true);
  assert.ok(await server.store.apis.get("local-metrics"));

  // Repeated push detects candidate and reports unchanged
  const pushIdem = parseJson(
    await runCliAsync(workspace, ["push", "--api", "local-metrics", "--server", serverUrl, "--token", token, "--json"])
  );
  assert.deepEqual(pushIdem.pushed, []);
  assert.deepEqual(pushIdem.unchanged, ["local-metrics"]);

  // 5. Modify local server-orders to create divergence -> conflict reported when no --prefer
  const edited = bundle.readDefinition(workspace, "server-orders");
  bundle.writeDefinition(workspace, "server-orders", {
    ...edited,
    sql: "SELECT id FROM orders WHERE id = :order_id"
  });

  const conflictRes = parseJson(
    await runCliAsync(
      workspace,
      ["sync", "--apply", "--api", "server-orders", "--server", serverUrl, "--token", token, "--json"]
    )
  );
  assert.deepEqual(conflictRes.diverged, ["server-orders"]);
  assert.deepEqual(conflictRes.conflicts, ["server-orders"]);
  assert.deepEqual(conflictRes.pulled, []);
  assert.deepEqual(conflictRes.pushed, []);

  // 6. Resolve conflict with --prefer local (pushes new candidate)
  const preferLocal = parseJson(
    await runCliAsync(
      workspace,
      ["sync", "--apply", "--prefer", "local", "--api", "server-orders", "--server", serverUrl, "--token", token, "--json"]
    )
  );
  assert.equal(preferLocal.pushed.length, 1);
  assert.equal(preferLocal.pushed[0].id, "server-orders");

  // 7. Resolve conflict back with --prefer server (overwrites local SQL back to active release)
  const preferServer = parseJson(
    await runCliAsync(
      workspace,
      ["sync", "--apply", "--prefer", "server", "--api", "server-orders", "--server", serverUrl, "--token", token, "--json"]
    )
  );
  assert.deepEqual(preferServer.pulled, ["server-orders"]);
  const restored = bundle.readDefinition(workspace, "server-orders");
  assert.equal(restored.sql.trim(), serverDef.sql);
});
