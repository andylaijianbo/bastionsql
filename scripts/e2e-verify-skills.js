"use strict";

// Isolated verification of the four DataAPI skills (review-74, review-76).
//
// Every run creates its own workspace, fixture bundle, SQLite database, loopback
// server, injected fixture datasource adapter and fixture identities. The real
// workspace is only read for hashing. Deadlines are real: child processes are
// killed and reaped, fetch (including the body read) is aborted, and cleanup only
// runs after the resources have actually stopped.
//
// Accuracy labels used in the output:
//   * CLI sample   - kernel.debug generates sample rows; no business database is involved.
//   * injected     - the datasource adapter is a fixture injected by this script.
//   * real HTTP    - the request goes through the real server route and RBAC/binding checks.
//   * not verified - production stores, enterprise tenants and pilot data.
//
// Usage: node scripts/e2e-verify-skills.js

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  ROOT,
  SKILL_IDS,
  assertSkillContains,
  createDeadline,
  createIsolation,
  createRunEnv,
  createRunId,
  hashTree,
  jsonFetch,
  readSkill,
  registerOwnedRun,
  probePortRefused,
  removeIsolation,
  runCli,
  runProcess,
  skillPath
} = require("./lib/skills-verification");

const TOTAL_DEADLINE_MS = 240_000;

// Script-only fault/limit hooks for the dedicated tests. They are read here and
// never exported to production code paths.
function readTestHook() {
  try {
    return process.env.DATAAPI_SKILLS_TEST_HOOK ? JSON.parse(process.env.DATAAPI_SKILLS_TEST_HOOK) : {};
  } catch {
    return {};
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let currentDeadline = null;

// Every HTTP call in this script goes through the single operation deadline:
// the remaining budget and the abort signal are attached to each request.
function apiFetch(url, options = {}) {
  const deadline = options.deadline || currentDeadline;
  const { deadline: _ignored, ...rest } = options;
  if (!deadline) return jsonFetch(url, rest);
  return jsonFetch(url, { ...rest, timeoutMs: deadline.budgetFor(), signal: deadline.signal });
}

function record(results, name, status, reason) {
  results.push({ name, status, reason: reason || null });
}

function summarize(results) {
  console.log("\n==================== SKILLS VERIFICATION SUMMARY ====================");
  for (const item of results) {
    console.log(`${item.status.padEnd(8)} ${item.name}${item.reason ? " :: " + item.reason : ""}`);
  }
  const passed = results.filter((item) => item.status === "PASS").length;
  const failed = results.filter((item) => item.status === "FAIL").length;
  console.log(`\nPASS ${passed}, FAIL ${failed}`);
  console.log("Coverage: CLI sample (kernel-generated), injected fixture adapter, real HTTP routes.");
  console.log("Not verified by this script: production stores, enterprise tenants, pilot data.");
  return failed === 0 ? 0 : 1;
}

function guardFiles() {
  const files = [path.join(ROOT, "studio.yaml"), path.join(ROOT, "studio-server.yaml"), path.join(ROOT, "dataapi.sqlite")];
  for (const id of SKILL_IDS) files.push(skillPath(id));
  return files;
}

// Guard snapshot with added/removed detection: existing guard files, the repo
// apis/ listing, and an explicit MISSING marker, so a newly created real
// workspace or database is detected instead of being ignored.
function guardSnapshot(hook = {}) {
  const snapshot = {};
  for (const file of guardFiles()) {
    snapshot[file] = fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "MISSING";
  }
  const apisDir = path.join(ROOT, "apis");
  if (fs.existsSync(apisDir)) {
    for (const name of fs.readdirSync(apisDir).sort()) {
      const full = path.join(apisDir, name);
      const stat = fs.statSync(full);
      snapshot["apis/" + name] = stat.isDirectory() ? "DIR" : crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    }
  } else {
    snapshot["apis"] = "MISSING";
  }
  // Test-only drift injection: records a synthetic entry in the "before"
  // snapshot only, so the dedicated negative test can prove the added/removed/
  // changed comparison really fails. No real file is touched.
  if (hook.guardDrift && hook.guardDriftPhase === "before") {
    snapshot["__synthetic_guard_drift__"] = "INJECTED";
  }
  return snapshot;
}

function guardDiff(before, after) {
  const changed = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] !== after[key]) changed.push(key);
  }
  return changed;
}

async function ruleChecks(results) {
  const rules = {
    "author-sql-api": ["lock acquire", "lock release", "SQLAPI_LOCK_REQUIRED"],
    "debug-run": ["Debug Run is read-only", "--field", "SQLAPI_FIELD_DENIED"],
    "governed-consumption": ["/manage/consumers", "credentials", "rawSecret", "/manage/bindings", "SQLAPI_FIELD_DENIED"],
    "publish-review": ["MUST stop after", "strictly forbidden", "approve", "activate", "rollback", "SQLAPI_SELF_APPROVAL"]
  };
  for (const id of SKILL_IDS) {
    try {
      assertSkillContains(id, rules[id], id);
      record(results, `skill rules: ${id}`, "PASS");
    } catch (error) {
      record(results, `skill rules: ${id}`, "FAIL", error.message);
    }
  }
  const explicit = /(NEVER approve|strictly forbidden from calling `approve`)/i.test(readSkill("publish-review"));
  record(results, "publish-review boundary is an explicit prohibition", explicit ? "PASS" : "FAIL", explicit ? null : "no explicit prohibition");
}

function writeFixtureBundle(isolation, id, definition) {
  const bundle = require(path.join(ROOT, "src", "kernel", "bundle"));
  bundle.writeDefinition(isolation.workspace, id, definition);
  return bundle;
}

async function authorSqlApiCheck(isolation, deadline, results) {
  deadline.check("author-sql-api");
  const requested = "fixture-lock-" + isolation.runId;
  const actor = "fixture-author-" + isolation.runId;
  const other = "fixture-author2-" + isolation.runId;
  const args = ["--workspace", isolation.workspace];
  const init = await runCli(isolation, [...args, "api", "init", requested, "--name", "Fixture Lock API", "--actor", actor], {
    timeoutMs: deadline.budgetFor(),
    env: isolation.env,
    signal: deadline.signal
  });
  const id = (init.stdout || "").trim().split(/\s+/)[0];
  if (init.code !== 0 || !id) {
    record(results, "author-sql-api: isolated lock protocol (real CLI)", "FAIL", (init.stderr || init.stdout).trim().slice(0, 160));
    return;
  }
  const acquire = await runCli(isolation, [...args, "lock", "acquire", id, "--actor", actor], { timeoutMs: deadline.budgetFor(), env: isolation.env, signal: deadline.signal });
  const conflict = await runCli(isolation, [...args, "lock", "acquire", id, "--actor", other], { timeoutMs: deadline.budgetFor(), env: isolation.env, signal: deadline.signal });
  const release = await runCli(isolation, [...args, "lock", "release", id, "--actor", actor], { timeoutMs: deadline.budgetFor(), env: isolation.env, signal: deadline.signal });
  const save = await runCli(isolation, [...args, "api", "save", id, "--actor", actor], { timeoutMs: deadline.budgetFor(), env: isolation.env, signal: deadline.signal });
  const conflictRejected = conflict.code !== 0 && conflict.stdout.includes("SQLAPI_LOCK_HELD");
  const lockRequired = save.code !== 0 && (save.stdout + save.stderr).includes("SQLAPI_LOCK_REQUIRED");
  const ok = acquire.code === 0 && conflictRejected && release.code === 0 && lockRequired;
  record(
    results,
    "author-sql-api: isolated lock protocol (real CLI in isolated workspace)",
    ok ? "PASS" : "FAIL",
    ok ? null : JSON.stringify({ acquire: acquire.code, conflictRejected, release: release.code, lockRequired })
  );
}

async function debugRunCheck(isolation, deadline, results) {
  const id = "fixture-debug-" + isolation.runId;
  writeFixtureBundle(isolation, id, {
    api: {
      id,
      name: "Fixture Debug API",
      description: "isolated CLI sample fixture",
      method: "GET",
      path: "/fixture/debug",
      dataSource: "fixture-datasource-" + isolation.runId,
      limits: { maxRows: 3, timeoutMs: 1000 }
    },
    sql: "SELECT :id AS id, 'sample' AS sensitive_note",
    params: [{ name: "id", type: "STRING", source: "Query", required: true, example: "FIX-1" }],
    fields: [
      { name: "id", type: "STRING", permission: "Allowed" },
      { name: "sensitive_note", type: "STRING", permission: "Denied" }
    ]
  });
  // The real bundle layout is workspace/apis/<id>/{api.yaml,query.sql,params.yaml,fields.yaml}
  // with state in .state/. Hash the actual file set (including existence values)
  // so an empty {}-vs-{} comparison cannot pass.
  const bundleDir = path.join(isolation.workspace, "apis", id);
  const stateDir = path.join(bundleDir, ".state");
  const listBundleFiles = () => {
    const out = {};
    for (const [dir, prefix] of [
      [bundleDir, ""],
      [stateDir, ".state/"]
    ]) {
      if (!fs.existsSync(dir)) {
        out[prefix + "<dir>"] = "MISSING";
        continue;
      }
      for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        out[prefix + name] = stat.isDirectory() ? "DIR" : crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      }
    }
    return out;
  };
  const before = listBundleFiles();
  // The foreign lock is acquired first; the baseline for "debug changes nothing"
  // is the state immediately before the debug runs.
  const otherActor = "fixture-lock-holder-" + isolation.runId;
  const wsArgs = ["--workspace", isolation.workspace];
  const lockAcquire = await runCli(isolation, [...wsArgs, "lock", "acquire", id, "--actor", otherActor], {
    timeoutMs: deadline.budgetFor(),
    env: isolation.env,
    signal: deadline.signal
  });
  const baseline = listBundleFiles();
  const args = ["--workspace", isolation.workspace];
  const run = await runCli(isolation, [...args, "api", "debug", id, "--actor", "fixture-debug-" + isolation.runId], {
    timeoutMs: deadline.budgetFor(),
    env: isolation.env,
    signal: deadline.signal
  });
  // Another actor holds the lock: Debug Run is read-only, so it must still run
  // and must leave that lock untouched.
  const debugWithForeignLock = await runCli(isolation, [...args, "api", "debug", id, "--actor", "fixture-debug-" + isolation.runId], {
    timeoutMs: deadline.budgetFor(),
    env: isolation.env,
    signal: deadline.signal
  });
  const lockFile = path.join(stateDir, "lock.json");
  const lockAfter = fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, "utf8")) : null;
  const foreignLockKept = lockAcquire.code === 0 && lockAfter && (lockAfter.holder === otherActor || lockAfter.actor === otherActor);
  const debugUnderForeignLockOk = debugWithForeignLock.code === 0;
  // Default projection: the JSON output must omit the Denied column.
  const jsonRun = await runCli(isolation, [...args, "api", "debug", id, "--actor", "fixture-debug-" + isolation.runId, "--json"], {
    timeoutMs: deadline.budgetFor(),
    env: isolation.env,
    signal: deadline.signal
  });
  let projected = null;
  try {
    projected = JSON.parse((jsonRun.stdout || "").trim().split(/\r?\n/).pop());
  } catch {
    projected = null;
  }
  const firstRow = projected && Array.isArray(projected.resultRows) && projected.resultRows[0] ? projected.resultRows[0] : null;
  const defaultProjectionOk = Boolean(firstRow) && Object.prototype.hasOwnProperty.call(firstRow, "id") && !Object.prototype.hasOwnProperty.call(firstRow, "sensitive_note");
  const denied = await runCli(isolation, [...args, "api", "debug", id, "--actor", "fixture-debug-" + isolation.runId, "--field", "sensitive_note"], {
    timeoutMs: deadline.budgetFor(),
    env: isolation.env,
    signal: deadline.signal
  });
  const after = listBundleFiles();
  const beforeKeys = Object.keys(baseline).sort();
  const afterKeys = Object.keys(after).sort();
  const initialKeys = Object.keys(before).sort();
  const realFilesPresent = initialKeys.length >= 4 && initialKeys.some((key) => key.startsWith(".state/"));
  const sameSet = JSON.stringify(beforeKeys) === JSON.stringify(afterKeys);
  const sameHashes = beforeKeys.every((key) => baseline[key] === after[key]);
  const unchanged = realFilesPresent && sameSet && sameHashes;
  const deniedRejected = (denied.stdout + denied.stderr).includes("SQLAPI_FIELD_DENIED");
  const ranWithoutLock = run.code === 0;
  const ok = ranWithoutLock && deniedRejected && unchanged;
  record(
    results,
    "debug-run: real CLI sample run (CLI sample, no lock needed, Denied refused, real bundle files unchanged)",
    ok ? "PASS" : "FAIL",
    ok ? null : JSON.stringify({ ranWithoutLock, deniedRejected, realFilesPresent, sameSet, sameHashes, files: beforeKeys.length })
  );
  record(
    results,
    "debug-run: read-only under another actor's lock (lock kept)",
    foreignLockKept && debugUnderForeignLockOk ? "PASS" : "FAIL",
    foreignLockKept && debugUnderForeignLockOk ? null : JSON.stringify({ lockAcquire: lockAcquire.code, holder: lockAfter && (lockAfter.holder || lockAfter.actor), debug: debugWithForeignLock.code })
  );
  record(
    results,
    "debug-run: default projection omits the Denied column",
    defaultProjectionOk ? "PASS" : "FAIL",
    defaultProjectionOk ? null : JSON.stringify({ status: projected && projected.status, columns: firstRow ? Object.keys(firstRow) : null })
  );
}

async function withServer(isolation, deadline, results, work) {
  let server = null;
  let seedingStore = null;
  try {
    const { createStudioServer, createStoreFromConfig } = require(path.join(ROOT, "src", "server"));
    const { createIdentityService } = require(path.join(ROOT, "src", "server", "identity"));
    const { ROLES } = require(path.join(ROOT, "src", "kernel", "roles"));
    const fixtureRows = [{ customer_id: "FIX-1", sensitive_note: "sample-value" }];
    const datasourceAdapters = {
      postgresql: {
        async testConnection() {
          return { ok: true };
        },
        async executeQuery(_ds, request = {}) {
          if (hook && hook.hangRequestMs) {
            // Real-request hang: the HTTP call never completes and must be
            // cancelled by the operation deadline.
            console.log("##PHASE##request-hang-injected");
            return new Promise(() => {});
          }
          const maxRows = Number(request.maxRows) > 0 ? Number(request.maxRows) : fixtureRows.length;
          return { rows: fixtureRows.slice(0, maxRows) };
        }
      }
    };
    server = await deadline.bound(() => createStudioServer({
      sqlitePath: isolation.dbPath,
      storeConfig: { type: "sqlite", path: isolation.dbPath },
      datasourceAdapters,
      env: isolation.env
    }), "server construction");
    const hook = isolation.hook || {};
    if (hook.hangClose) {
      server.close = () => new Promise(() => {});
    }
    const listen = await deadline.bound(() => server.listen({ port: 0, host: "127.0.0.1" }), "server listen");
    isolation.url = listen.url;
    console.log("##PORT##" + new URL(listen.url).port);
    const store = createStoreFromConfig({ store: { type: "sqlite", path: isolation.dbPath } }, isolation.env);
    seedingStore = store;
    const identity = createIdentityService(store);
    if (hook.hangSeedMs) {
      // Seed-stage hang: entered after listen, before any identity is created.
      console.log("##PHASE##seed-hang-injected");
      await deadline.bound(() => sleep(hook.hangSeedMs), "seed hang injection");
    }
    const accounts = {
      author: "fixture-author-" + isolation.runId,
      reviewer: "fixture-reviewer-" + isolation.runId,
      admin: "fixture-admin-" + isolation.runId
    };
    await deadline.bound(() => identity.createAccount({ id: accounts.author, name: "Fixture Author", roles: [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], team: "fixture-team" }), "seed author");
    await deadline.bound(() => identity.createAccount({ id: accounts.reviewer, name: "Fixture Reviewer", roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN], team: "fixture-team" }), "seed reviewer");
    await deadline.bound(() => identity.createAccount({ id: accounts.admin, name: "Fixture Admin", roles: [ROLES.PLATFORM_ADMIN], team: "fixture-team" }), "seed admin");
    const tokens = {
      author: (await identity.issueAuthorToken({ accountId: accounts.author, name: "fixture" })).rawToken,
      reviewer: (await identity.issueAuthorToken({ accountId: accounts.reviewer, name: "fixture" })).rawToken,
      admin: (await identity.issueAuthorToken({ accountId: accounts.admin, name: "fixture" })).rawToken
    };
    const dataSourceId = "fixture-datasource-" + isolation.runId;
    await deadline.bound(() => store.datasources.create({ id: dataSourceId, name: "Fixture injected datasource", dialect: "postgresql", status: "connected", connection: {} }), "seed datasource");
    if (hook.hangWorkMs) {
      console.log("##PHASE##work-hang-injected");
      await deadline.bound(() => sleep(hook.hangWorkMs), "work hang injection");
    }
    await deadline.bound(() => work({ url: listen.url, store, identity, accounts, tokens, dataSourceId }), "work");
    isolation.stopped = true;
  } finally {
    // The worker process is owned by the supervisor: it reports a close failure
    // instead of pretending the resources stopped, and the supervisor only
    // deletes the directory after this process has actually exited.
    const cleanupDeadline = createDeadline((isolation.hook && isolation.hook.cleanupBudgetMs) || 8000, "cleanup");
    if (server) {
      try {
        await cleanupDeadline.bound(() => server.close(), "server.close");
      } catch (error) {
        record(results, "isolated server close", "FAIL", error.message);
      }
    }
    if (seedingStore && typeof seedingStore.close === "function") {
      try {
        await cleanupDeadline.bound(() => seedingStore.close(), "store.close");
      } catch (error) {
        record(results, "fixture store close", "FAIL", error.message);
      }
    }
    cleanupDeadline.dispose();
  }
}

async function proposeAndActivate(context, definition, results, label) {
  const { url, tokens } = context;
  const apiId = definition.api.id;
  const propose = await apiFetch(`${url}/manage/apis/${apiId}/candidates`, { method: "POST", headers: { Authorization: `Bearer ${tokens.author}` }, body: { definition }, timeoutMs: 20_000 });
  if (propose.status !== 200 || !propose.body || !propose.body.candidate) {
    record(results, `${label}: propose (real HTTP)`, "FAIL", `status ${propose.status}`);
    return null;
  }
  record(results, `${label}: simulated author propose (real HTTP)`, "PASS");
  const candidateId = propose.body.candidate.id;
  const self = await apiFetch(`${url}/manage/candidates/${candidateId}/approve`, { method: "POST", headers: { Authorization: `Bearer ${tokens.author}` }, body: { decision: "approve" }, timeoutMs: 20_000 });
  const selfCodes = require(path.join(ROOT, "src", "kernel", "errors")).CODES;
  const selfRefused = self.status === 403 && self.body && self.body.code === selfCodes.SQLAPI_SELF_APPROVAL;
  record(results, `${label}: proposer self-approval refused with SQLAPI_SELF_APPROVAL`, selfRefused ? "PASS" : "FAIL", `status ${self.status}, code ${self.body && self.body.code}`);
  const approve = await apiFetch(`${url}/manage/candidates/${candidateId}/approve`, { method: "POST", headers: { Authorization: `Bearer ${tokens.reviewer}` }, body: { decision: "approve", comment: "isolated fixture review" }, timeoutMs: 20_000 });
  record(results, `${label}: different simulated reviewer approves`, approve.status === 200 ? "PASS" : "FAIL", `status ${approve.status}`);
  const activate = await apiFetch(`${url}/manage/candidates/${candidateId}/activate`, { method: "POST", headers: { Authorization: `Bearer ${tokens.admin}` }, timeoutMs: 20_000 });
  record(results, `${label}: simulated platform admin activates`, activate.status === 200 ? "PASS" : "FAIL", `status ${activate.status}`);
  const unauthenticated = await apiFetch(`${url}/manage/candidates/${candidateId}/approve`, { method: "POST", timeoutMs: 20_000 });
  record(results, `${label}: unauthenticated approve refused`, unauthenticated.status === 401 || unauthenticated.status === 403 ? "PASS" : "FAIL", `status ${unauthenticated.status}`);
  return activate.status === 200 ? activate.body : null;
}

async function governedConsumptionCheck(context, results) {
  const { url, tokens, store } = context;
  const { CODES } = require(path.join(ROOT, "src", "kernel", "errors"));
  const apiId = "fixture-consumption-" + context.runId;
  const definition = {
    api: {
      id: apiId,
      name: "Fixture Consumption API",
      description: "isolated consumption fixture",
      method: "GET",
      path: "/fixture/consumption",
      dataSource: context.dataSourceId,
      limits: { maxRows: 5, timeoutMs: 1000 }
    },
    sql: "SELECT :customer_id AS customer_id, 'sample' AS sensitive_note",
    params: [{ name: "customer_id", type: "STRING", source: "Query", required: true, example: "FIX-1" }],
    fields: [
      { name: "customer_id", type: "STRING", permission: "Allowed" },
      { name: "sensitive_note", type: "STRING", permission: "Denied" }
    ]
  };
  const release = await proposeAndActivate(context, definition, results, "governed-consumption");
  if (!release) return;
  record(results, "governed-consumption: fixture API activated (injected adapter + real route)", "PASS");

  const consumer = await apiFetch(`${url}/manage/consumers`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.admin}` },
    body: { name: "Fixture Consumer " + context.runId, kind: "agent", team: "fixture-team", responsiblePerson: "fixture-operator" },
    timeoutMs: 20_000
  });
  if (consumer.status !== 200) {
    record(results, "governed-consumption: consumer registered", "FAIL", `status ${consumer.status}`);
    return;
  }
  record(results, "governed-consumption: consumer registered (fixture identity)", "PASS");
  const credential = await apiFetch(`${url}/manage/consumers/${consumer.body.id}/credentials`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.admin}` },
    body: { name: "fixture-credential" },
    timeoutMs: 20_000
  });
  const rawSecret = credential.status === 200 ? credential.body.rawSecret : null;
  record(results, "governed-consumption: credential issued exactly once", rawSecret ? "PASS" : "FAIL", rawSecret ? null : `status ${credential.status}`);
  if (!rawSecret) return;
  const binding = await apiFetch(`${url}/manage/bindings`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.admin}` },
    body: { consumerId: consumer.body.id, apiId, environment: "prod", releaseNo: release.releaseNo, allowedFields: ["customer_id"], rateLimitRps: 10 },
    timeoutMs: 20_000
  });
  record(results, "governed-consumption: least-privilege binding created", binding.status === 200 ? "PASS" : "FAIL", binding.status === 200 ? null : `status ${binding.status}`);

  const call = await apiFetch(`${url}/svc/fixture/consumption?customer_id=FIX-1`, { headers: { Authorization: `Bearer ${rawSecret}` }, timeoutMs: 20_000 });
  const omitted = (call.body && call.body.meta && call.body.meta.omittedFields) || [];
  const columns = call.body && Array.isArray(call.body.data) && call.body.data[0] ? Object.keys(call.body.data[0]) : [];
  record(
    results,
    "governed-consumption: real HTTP call with default projection",
    call.status === 200 && columns.includes("customer_id") && !columns.includes("sensitive_note") && omitted.includes("sensitive_note") ? "PASS" : "FAIL",
    call.status === 200 ? null : `status ${call.status}`
  );
  const denied = await apiFetch(`${url}/svc/fixture/consumption?customer_id=FIX-1&fields=sensitive_note`, { headers: { Authorization: `Bearer ${rawSecret}` }, timeoutMs: 20_000 });
  record(results, "governed-consumption: Denied field request refused", denied.status === 403 && denied.body && denied.body.code === CODES.SQLAPI_FIELD_DENIED ? "PASS" : "FAIL", `status ${denied.status}`);
  const anonymous = await apiFetch(`${url}/svc/fixture/consumption?customer_id=FIX-1`, { timeoutMs: 20_000 });
  record(results, "governed-consumption: unauthenticated call refused", anonymous.status === 401 || anonymous.status === 403 ? "PASS" : "FAIL", `status ${anonymous.status}`);
  const mcpList = await apiFetch(`${url}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${rawSecret}` }, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, timeoutMs: 20_000 });
  const tools = (mcpList.body && mcpList.body.result && mcpList.body.result.tools) || [];
  record(results, "governed-consumption: MCP tools/list over the real route", mcpList.status === 200 && tools.length > 0 ? "PASS" : "FAIL", `status ${mcpList.status}`);

  const consumerRead = await apiFetch(`${url}/manage/consumers`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  const secretEchoed = JSON.stringify(consumerRead.body || {}).includes(rawSecret);
  // Real invocation and audit records: read them through the store APIs, require
  // this run's records to be non-empty, and require the parameter hash to exist
  // without the raw parameter value or the secret.
  try {
    let invocations = await store.invocations.list({});
    // Test-only fault injection: appends a leaking record to the data the
    // assertion reads, so the dedicated test can prove it turns red. Product
    // behaviour is not modified.
    if (context.hook && context.hook.injectLeak) {
      invocations = invocations.concat([
        { id: "fixture-leak-" + context.runId, apiId, consumerId: consumer.body.id, paramHash: "fixture", rawParams: "customer_id=FIX-1" }
      ]);
    }
    const auditEvents = await store.auditEvents.list({});
    const mine = invocations.filter((item) => JSON.stringify(item).includes(consumer.body.id) || JSON.stringify(item).includes(apiId));
    const auditMine = auditEvents.filter((item) => JSON.stringify(item).includes(consumer.body.id) || JSON.stringify(item).includes(apiId));
    const withParamHash = mine.filter((item) => typeof item.paramHash === "string" && item.paramHash.length > 0);
    const leaks = mine.concat(auditMine).filter((item) => JSON.stringify(item).includes("FIX-1") || JSON.stringify(item).includes(rawSecret));
    const ok = mine.length > 0 && withParamHash.length > 0 && auditMine.length > 0 && leaks.length === 0 && !secretEchoed;
    record(
      results,
      "governed-consumption: non-empty invocation/audit records keep only the parameter hash",
      ok ? "PASS" : "FAIL",
      ok ? null : JSON.stringify({ invocations: invocations.length, mine: mine.length, withParamHash: withParamHash.length, auditMine: auditMine.length, leaks: leaks.length, secretEchoed })
    );
  } catch (error) {
    record(results, "governed-consumption: non-empty invocation/audit records keep only the parameter hash", "FAIL", `record read failed: ${error.message}`);
  }

  const revoke = await apiFetch(`${url}/manage/credentials/${credential.body.credentialId}/revoke`, { method: "POST", headers: { Authorization: `Bearer ${tokens.admin}` }, timeoutMs: 20_000 });
  const afterRevoke = await apiFetch(`${url}/svc/fixture/consumption?customer_id=FIX-1`, { headers: { Authorization: `Bearer ${rawSecret}` }, timeoutMs: 20_000 });
  record(results, "governed-consumption: revoked credential refused", revoke.status === 200 && (afterRevoke.status === 401 || afterRevoke.status === 403) ? "PASS" : "FAIL", `revoke ${revoke.status}, call ${afterRevoke.status}`);
}

// ---------------------------------------------------------------------------
// Worker: performs the isolated work inside its own process. It never deletes
// its directory; the supervisor owns the directory and only removes it after
// this process has exited (or was killed and reaped).
// ---------------------------------------------------------------------------
function parseWorkerArgs(argv) {
  const get = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? null : argv[index + 1];
  };
  return { base: get("--base"), workspace: get("--workspace"), dbPath: get("--db"), runId: get("--run-id") };
}

async function runWorker() {
  const paths = parseWorkerArgs(process.argv);
  const hook = readTestHook();
  const hookHangPhase = hook.hangWorkMs
    ? "work-hang-injected"
    : hook.hangSeedMs
      ? "seed-hang-injected"
      : hook.hangRequestMs
        ? "request-hang-injected"
        : null;
  const isolation = {
    runId: paths.runId,
    base: paths.base,
    workspace: paths.workspace,
    dbPath: paths.dbPath,
    hook,
    env: createRunEnv({
      DATAAPI_SECRET_KEY: "isolated-skills-verification-secret-key-" + paths.runId,
      DATAAPI_PARAM_HASH_KEY: "isolated-skills-verification-param-hash-" + paths.runId
    })
  };
  const results = [];
  const deadline = createDeadline(hook.budgetMs || TOTAL_DEADLINE_MS, "skills verification");
  currentDeadline = deadline;
  try {
    if (hook.preStepDelayMs) await sleep(hook.preStepDelayMs);
    deadline.check("rule checks");
    await ruleChecks(results);
    await authorSqlApiCheck(isolation, deadline, results);
    await debugRunCheck(isolation, deadline, results);
    deadline.check("isolated server");
    await withServer(isolation, deadline, results, async (context) => {
      const full = { ...context, runId: paths.runId, storeId: paths.runId, hook };
      deadline.check("publish-review");
      const reviewFixture = {
        api: {
          id: "fixture-review-" + paths.runId,
          name: "Fixture Review API",
          description: "isolated review fixture",
          method: "GET",
          path: "/fixture/review",
          dataSource: context.dataSourceId,
          limits: { maxRows: 5, timeoutMs: 1000 }
        },
        sql: "SELECT :id AS id, 'sample' AS sensitive_note",
        params: [{ name: "id", type: "STRING", source: "Query", required: true, example: "FIX-1" }],
        fields: [
          { name: "id", type: "STRING", permission: "Allowed" },
          { name: "sensitive_note", type: "STRING", permission: "Denied" }
        ]
      };
      await proposeAndActivate(full, reviewFixture, results, "publish-review");
      await governedConsumptionCheck(full, results);
    });
  } catch (error) {
    record(results, "overall run", "FAIL", (error.code || "ERROR") + ": " + error.message);
  } finally {
    deadline.abort();
    deadline.dispose();
    currentDeadline = null;
  }
  console.log("##WORKER_RESULT##" + JSON.stringify(results));
  process.exitCode = results.some((item) => item.status === "FAIL") ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Supervisor: owns the temp directory, runs the worker as a controlled child,
// kills and reaps it when the total deadline expires (covering stages with no
// cancel API such as server construction), then removes the directory.
// ---------------------------------------------------------------------------
async function main() {
  const runId = createRunId();
  const isolation = registerOwnedRun(createIsolation(runId));
  const hook = readTestHook();
  const hookHangPhase = hook.hangWorkMs
    ? "work-hang-injected"
    : hook.hangSeedMs
      ? "seed-hang-injected"
      : hook.hangRequestMs
        ? "request-hang-injected"
        : null;
  // Real before/after protection for the developer workspace: the "before"
  // snapshot is taken here and compared after the worker exited.
  const before = guardSnapshot({ ...hook, guardDriftPhase: "before" });
  console.log("Isolated run " + runId + ": workspace=" + isolation.workspace + " (own database, port and fixture accounts)");
  const worker = await runProcess(
    process.execPath,
    [__filename, "--worker", "--base", isolation.base, "--workspace", isolation.workspace, "--db", isolation.dbPath, "--run-id", runId],
    {
      cwd: ROOT,
      env: createRunEnv({ DATAAPI_SKILLS_TEST_HOOK: process.env.DATAAPI_SKILLS_TEST_HOOK || "" }),
      timeoutMs: (hook.budgetMs || TOTAL_DEADLINE_MS) + (hook.cleanupBudgetMs || 8000) + 2000
    }
  );
  const results = [];
  const markerIndex = (worker.stdout || "").indexOf("##WORKER_RESULT##");
  if (markerIndex !== -1) {
    try {
      results.push(...JSON.parse(worker.stdout.slice(markerIndex + "##WORKER_RESULT##".length).trim().split(/\r?\n/)[0]));
    } catch {
      record(results, "worker result parse", "FAIL", "worker output was not valid JSON");
    }
  } else {
    record(results, "worker result", "FAIL", "worker produced no result");
  }
  if (worker.timedOut) {
    record(
      results,
      "supervisor killed and reaped the worker at the total deadline",
      "FAIL",
      "a stage without a cancel API did not finish inside the deadline"
    );
  } else {
    record(results, "supervisor killed/reaped check", "PASS", null);
  }
  // Port-stop evidence: after the worker exited (killed or normal), the port it
  // reported must refuse connections.
  const portMatch = /##PORT##(\d+)/.exec(worker.stdout || "");
  if (portMatch) {
    const port = Number(portMatch[1]);
    // Only a real connection refusal proves the port stopped; connect success,
    // a timeout and any other error are failures, never a pass.
    const outcome = await probePortRefused({ port, host: "127.0.0.1", timeoutMs: 2000 });
    record(results, "worker port refuses connections after exit", outcome === "refused" ? "PASS" : "FAIL", "port " + port + ", outcome " + outcome);
  }
  // Restored 84 protection: compare the real workspace snapshot (existing files,
  // the apis/ listing, MISSING markers and any synthetic drift injected by the
  // dedicated negative test) and fail on any added/removed/changed entry.
  const after = guardSnapshot({ ...hook, guardDriftPhase: "after" });
  const changed = guardDiff(before, after);
  record(
    results,
    "real workspace files unchanged (sha256 guard, added/removed/changed)",
    changed.length === 0 ? "PASS" : "FAIL",
    changed.join(", ")
  );
  // Forward the worker's non-secret phase/port evidence to the supervisor
  // stdout, and require each injected phase to be observable here.
  const phases = [...(worker.stdout || "").matchAll(/##PHASE##([a-z0-9-]+)/gi)].map((match) => match[1]);
  for (const phase of phases) console.log("PHASE " + phase);
  if (portMatch) console.log("PORT " + portMatch[1]);
  if (hookHangPhase) {
    record(
      results,
      "injected phase was actually entered: " + hookHangPhase,
      phases.includes(hookHangPhase) ? "PASS" : "FAIL",
      phases.join(",")
    );
  }
  try {
    // Deletion happens only after the worker process exited (or was killed and
    // reaped); nothing of this run is still holding the directory.
    removeIsolation(isolation);
    record(results, "owned directory removed after worker exit", "PASS");
  } catch (error) {
    record(results, "owned directory removed after worker exit", "FAIL", error.message);
  }
  process.exitCode = summarize(results);
}

if (require.main === module) {
  const entry = process.argv.includes("--worker") ? runWorker : main;
  entry().catch((error) => {
    console.error("verification failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = { main, runWorker };
