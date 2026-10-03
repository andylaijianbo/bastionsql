const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createSqliteStore } = require("../src/server/store/sqlite");
const { createIdentityService } = require("../src/server/identity");
const { ROLES } = require("../src/kernel/roles");
const { CODES } = require("../src/kernel/errors");

const ROOT = path.resolve(__dirname, "..");
const SERVER_URL = "http://127.0.0.1:4174";
const DB_PATH = path.join(ROOT, "dataapi.sqlite");

async function jsonFetch(url, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  const res = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  let body = null;
  const text = await res.text();
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

function runCli(args, env = {}) {
  const res = spawnSync("node", ["src/cli/bin.js", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env }
  });
  return {
    code: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || ""
  };
}

async function main() {
  console.log("================================================================================");
  console.log("🚀 STARTING E2E VERIFICATION OF ALL 4 DATAAPI SKILLS");
  console.log("================================================================================\n");

  // ---------------------------------------------------------------------------
  // STEP 0: SETUP TEST SEED DATA IN RUNNING SERVER DATABASE
  // ---------------------------------------------------------------------------
  console.log("📦 [Setup] Connecting to server database and initializing accounts/datasources...");
  const store = createSqliteStore(DB_PATH);
  const identity = createIdentityService(store);

  // Accounts
  let devAccount = await store.accounts.get("dev-chen");
  if (!devAccount) {
    devAccount = await identity.createAccount({
      id: "dev-chen",
      name: "Sarah Chen",
      roles: [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
      team: "payments"
    });
  } else {
    store.db.prepare("UPDATE accounts SET roles = ? WHERE id = ?").run(
      JSON.stringify([ROLES.DEVELOPER_OWNER, ROLES.REVIEWER]),
      "dev-chen"
    );
  }
  let secAccount = await store.accounts.get("sec-marcus");
  if (!secAccount) {
    secAccount = await identity.createAccount({
      id: "sec-marcus",
      name: "Marcus Brody",
      roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN],
      team: "security"
    });
  }

  // Author Tokens
  const devToken = await identity.issueAuthorToken({ accountId: "dev-chen", name: "Dev Chen Token" });
  const secToken = await identity.issueAuthorToken({ accountId: "sec-marcus", name: "Sec Marcus Token" });
  console.log(`   ✓ Sarah Chen (Author) Token: ${devToken.rawToken.slice(0, 16)}...`);
  console.log(`   ✓ Marcus Brody (Reviewer) Token: ${secToken.rawToken.slice(0, 16)}...`);

  // Datasource (mock PG)
  const ds = await store.datasources.get("PostgreSQL Payments");
  if (!ds) {
    await store.datasources.create({
      id: "PostgreSQL Payments",
      name: "PostgreSQL Payments Replica",
      dialect: "postgresql",
      status: "connected",
      connection: {}
    });
  }
  store.close();
  console.log("   ✓ Datasource 'PostgreSQL Payments' ready in SQLite store.\n");

  // ---------------------------------------------------------------------------
  // 1. SKILL 1: author-sql-api
  // ---------------------------------------------------------------------------
  console.log("--------------------------------------------------------------------------------");
  console.log("🟢 1. VERIFYING SKILL: author-sql-api (Lock, Edit, Validate, Release)");
  console.log("--------------------------------------------------------------------------------");

  // 1.1 Acquire Lock
  console.log("   ▸ Executing: dataapi lock acquire customer-balances --actor dev-chen");
  const acqRes = runCli(["lock", "acquire", "customer-balances", "--actor", "dev-chen", "--json"]);
  assert.equal(acqRes.code, 0, `Lock acquire failed: ${acqRes.stderr}`);
  const acqJson = JSON.parse(acqRes.stdout);
  console.log(`   ✓ Lock acquired by: ${acqJson.holder} (expires: ${acqJson.expiresAt})`);

  // 1.2 Lock Conflict: another actor trying to mutate
  console.log("   ▸ Testing conflict: bob trying to mutate while dev-chen holds lock");
  const conflictRes = runCli(["api", "validate", "customer-balances", "--actor", "bob", "--json"]);
  // validate by non-holder still passes read-only but includes details.lock warning
  const valJson = JSON.parse(conflictRes.stdout);
  assert.equal(valJson.status, "Passed");
  assert.equal(valJson.details.lock.holder, "dev-chen");
  console.log("   ✓ Read-only check detects active lock held by dev-chen.");

  // 1.3 Validate API definition
  console.log("   ▸ Executing: dataapi api validate customer-balances --actor dev-chen");
  const valHolderRes = runCli(["api", "validate", "customer-balances", "--actor", "dev-chen", "--json"]);
  assert.equal(valHolderRes.code, 0);
  console.log("   ✓ Validation passed for customer-balances.");

  // 1.4 Release Lock
  console.log("   ▸ Executing: dataapi lock release customer-balances --actor dev-chen");
  const relRes = runCli(["lock", "release", "customer-balances", "--actor", "dev-chen", "--json"]);
  assert.equal(relRes.code, 0);
  console.log("   ✓ Lock released successfully.");

  // 1.5 Mutating without lock rejected
  console.log("   ▸ Verifying mutate without lock throws SQLAPI_LOCK_REQUIRED");
  const mutateRes = runCli(["api", "save", "customer-balances", "--actor", "dev-chen", "--json"]);
  assert.notEqual(mutateRes.code, 0);
  assert.ok(mutateRes.stdout.includes("SQLAPI_LOCK_REQUIRED"));
  console.log("   ✓ Mutate without lock rejected with SQLAPI_LOCK_REQUIRED.\n");

  // ---------------------------------------------------------------------------
  // 2. SKILL 2: debug-run
  // ---------------------------------------------------------------------------
  console.log("--------------------------------------------------------------------------------");
  console.log("🟢 2. VERIFYING SKILL: debug-run (Read-only Execution & Field Assertion)");
  console.log("--------------------------------------------------------------------------------");

  // 2.1 Default Debug Run (Allowed fields returned, Denied fields omitted)
  console.log("   ▸ Executing: dataapi api debug customer-balances");
  const debugRes = runCli(["api", "debug", "customer-balances", "--json"]);
  assert.equal(debugRes.code, 0, `Debug run failed: ${debugRes.stderr}`);
  const debugJson = JSON.parse(debugRes.stdout);
  const rows = debugJson.resultRows || [];
  console.log(`   ✓ Debug run succeeded with ${rows.length} rows.`);
  const row0 = rows[0];
  console.log(`     Sample row: ${JSON.stringify(row0)}`);
  assert.ok(row0.account_id !== undefined, "account_id should be present");
  assert.equal(row0.customer_count, undefined, "customer_count (Denied) must be omitted");
  console.log("   ✓ Confirmed Denied field 'customer_count' was automatically omitted.");

  // 2.2 Asserting Denied field via --field returns SQLAPI_FIELD_DENIED
  console.log("   ▸ Asserting denied field: dataapi api debug customer-balances --field customer_count");
  const deniedRes = runCli(["api", "debug", "customer-balances", "--field", "customer_count", "--json"]);
  assert.notEqual(deniedRes.code, 0);
  assert.ok(deniedRes.stdout.includes("SQLAPI_FIELD_DENIED"));
  console.log("   ✓ Explicitly requesting denied field blocked with SQLAPI_FIELD_DENIED.\n");

  // ---------------------------------------------------------------------------
  // 3. SKILL 3: publish-review
  // ---------------------------------------------------------------------------
  console.log("--------------------------------------------------------------------------------");
  console.log("🟢 3. VERIFYING SKILL: publish-review (Propose, Self-approval Block, Multi-rule Approve, Activate)");
  console.log("--------------------------------------------------------------------------------");

  // 3.1 Propose Candidate to Studio Server
  console.log("   ▸ Proposing candidate to Studio Server as dev-chen...");
  const pilotDef = {
    api: {
      id: "customer-balances",
      name: "Customer Balances Service",
      description: "Current ledger balance per customer for pre-settlement exposure check.",
      operation: "SELECT",
      method: "GET",
      path: "/customers/balances",
      owner: "payments-core",
      dataSource: "PostgreSQL Payments",
      freshness: "Replicated from ledger every 5 minutes",
      limits: { timeoutMs: 3000, maxRows: 100 }
    },
    sql: "SELECT account_id, customer_id, customer_tax_id, balance FROM accounts WHERE customer_id = :cust_id",
    params: [{ name: "cust_id", type: "STRING", required: true, description: "Customer ID" }],
    fields: [
      { name: "account_id", type: "STRING", permission: "Allowed", description: "Account ID" },
      { name: "customer_id", type: "STRING", permission: "Allowed", description: "Customer ID" },
      { name: "customer_tax_id", type: "STRING", permission: "Allowed", sensitive: true, description: "Tax identifier" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", description: "Current balance" }
    ]
  };

  const propRes = await jsonFetch(`${SERVER_URL}/manage/apis/customer-balances/candidates`, {
    method: "POST",
    headers: { Authorization: `Bearer ${devToken.rawToken}` },
    body: { definition: pilotDef }
  });
  assert.equal(propRes.status, 200, `Propose failed: ${JSON.stringify(propRes.body)}`);
  const candidate = propRes.body.candidate;
  console.log(`   ✓ Candidate proposed! ID: ${candidate.id}`);
  console.log(`     Initial state: ${candidate.state} (Requires approval due to sensitive field)`);

  // 3.2 Proposer Self-Approval Block (ADR-0019)
  console.log("   ▸ Testing ADR-0019: Proposer (dev-chen) attempting to approve their own candidate");
  const selfApproveRes = await jsonFetch(`${SERVER_URL}/manage/candidates/${candidate.id}/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${devToken.rawToken}` },
    body: { decision: "approve" }
  });
  assert.equal(selfApproveRes.status, 403);
  assert.equal(selfApproveRes.body.code, CODES.SQLAPI_SELF_APPROVAL);
  console.log("   ✓ Self-approval successfully blocked with 403 SQLAPI_SELF_APPROVAL.");

  // 3.3 Independent Reviewer Approval (Marcus Brody)
  console.log("   ▸ Independent reviewer (sec-marcus) approving candidate...");
  const validApproveRes = await jsonFetch(`${SERVER_URL}/manage/candidates/${candidate.id}/approve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secToken.rawToken}` },
    body: { decision: "approve", comment: "Verified sensitive field masking requirement" }
  });
  assert.equal(validApproveRes.status, 200);
  assert.equal(validApproveRes.body.candidateState, "Ready");
  console.log("   ✓ Approval succeeded! Candidate state is now 'Ready'.");

  // 3.4 Activate Candidate -> Active Release 1
  console.log("   ▸ Activating candidate into production release...");
  const actRes = await jsonFetch(`${SERVER_URL}/manage/candidates/${candidate.id}/activate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${devToken.rawToken}` }
  });
  assert.equal(actRes.status, 200, `Activate failed: ${JSON.stringify(actRes.body)}`);
  const release = actRes.body.release || actRes.body;
  console.log(`   ✓ Candidate activated! Release No: ${release.releaseNo} (Hash: ${release.definitionHash.slice(0, 16)}...)\n`);

  // ---------------------------------------------------------------------------
  // 4. SKILL 4: governed-consumption
  // ---------------------------------------------------------------------------
  console.log("--------------------------------------------------------------------------------");
  console.log("🟢 4. VERIFYING SKILL: governed-consumption (Consumer, Binding, HTTP & MCP)");
  console.log("--------------------------------------------------------------------------------");

  // 4.1 Register Consumer Agent
  console.log("   ▸ Registering consumer agent 'settlement-agent'...");
  const consumerRes = await jsonFetch(`${SERVER_URL}/manage/consumers`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secToken.rawToken}` },
    body: { name: "Settlement Autonomous Agent", kind: "agent", team: "settlement", responsiblePerson: "Ops Team" }
  });
  assert.equal(consumerRes.status, 200, `Consumer registration failed: ${JSON.stringify(consumerRes.body)}`);
  const consumer = consumerRes.body;
  console.log(`   ✓ Consumer registered! ID: ${consumer.id}`);

  // 4.2 Issue Consumer Credential
  console.log("   ▸ Issuing secret credential for consumer...");
  const credRes = await jsonFetch(`${SERVER_URL}/manage/consumers/${consumer.id}/credentials`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secToken.rawToken}` },
    body: { name: "Agent Production Secret" }
  });
  assert.equal(credRes.status, 200, `Issue credential failed: ${JSON.stringify(credRes.body)}`);
  const rawSecret = credRes.body.rawSecret;
  console.log(`   ✓ Credential issued: ${rawSecret.slice(0, 16)}...`);

  // 4.3 Configure Access Binding (Least Privilege: Allowed only account_id and balance, NO customer_tax_id)
  console.log("   ▸ Creating Access Binding (allowedFields: [account_id, customer_id, balance])...");
  const bindRes = await jsonFetch(`${SERVER_URL}/manage/bindings`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secToken.rawToken}` },
    body: {
      consumerId: consumer.id,
      apiId: "customer-balances",
      environment: "prod",
      releaseNo: release.releaseNo,
      allowedFields: ["account_id", "customer_id", "balance"],
      rateLimitRps: 10
    }
  });
  assert.equal(bindRes.status, 200, `Binding failed: ${JSON.stringify(bindRes.body)}`);
  console.log(`   ✓ Access binding established (ID: ${bindRes.body.id}).`);

  // 4.4 HTTP Consumption Call
  console.log("   ▸ Testing Governed HTTP Consumption: GET /svc/customers/balances?cust_id=CUST-001");
  const httpRes = await jsonFetch(`${SERVER_URL}/svc/customers/balances?cust_id=CUST-001`, {
    headers: { Authorization: `Bearer ${rawSecret}` }
  });
  assert.equal(httpRes.status, 200, `HTTP call failed: ${JSON.stringify(httpRes.body)}`);
  console.log("   ✓ HTTP consumption succeeded!");
  const omittedFields = httpRes.body.meta?.omittedFields || [];
  console.log(`     Returned columns: ${JSON.stringify(Object.keys(httpRes.body.data[0]))}`);
  console.log(`     Omitted fields: ${JSON.stringify(omittedFields)}`);
  assert.ok(omittedFields.includes("customer_tax_id"), "customer_tax_id must be in omittedFields");

  // 4.5 Attempt to request unauthorized field -> 403 SQLAPI_FIELD_DENIED
  console.log("   ▸ Testing unauthorized field request: ?fields=customer_tax_id");
  const fieldDeniedRes = await jsonFetch(`${SERVER_URL}/svc/customers/balances?cust_id=CUST-001&fields=customer_tax_id`, {
    headers: { Authorization: `Bearer ${rawSecret}` }
  });
  assert.equal(fieldDeniedRes.status, 403);
  assert.equal(fieldDeniedRes.body.code, CODES.SQLAPI_FIELD_DENIED);
  console.log("   ✓ Field-level violation blocked with 403 SQLAPI_FIELD_DENIED.");

  // 4.6 MCP Tool Discovery (tools/list)
  console.log("   ▸ Testing MCP Protocol: tools/list");
  const mcpListRes = await jsonFetch(`${SERVER_URL}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rawSecret}` },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
  });
  assert.equal(mcpListRes.status, 200);
  const tools = mcpListRes.body.result?.tools || [];
  console.log(`   ✓ MCP tools discovered: ${tools.map((t) => t.name).join(", ")}`);
  assert.ok(tools.some((t) => t.name === "customer_balances"));

  // 4.7 MCP Tool Invocation (tools/call)
  console.log("   ▸ Testing MCP Protocol: tools/call on 'customer_balances'");
  const mcpCallRes = await jsonFetch(`${SERVER_URL}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rawSecret}` },
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "customer_balances",
        arguments: { cust_id: "CUST-001" }
      }
    }
  });
  assert.equal(mcpCallRes.status, 200);
  assert.equal(mcpCallRes.body.result?.isError, false);
  const content = mcpCallRes.body.result?.structuredContent;
  console.log(`   ✓ MCP invocation completed successfully! Row count: ${content?.data?.length}`);

  // 4.8 Invocation Audit Verification
  console.log("   ▸ Inspecting invocation audit trail via /manage/invocations...");
  const invRes = await jsonFetch(`${SERVER_URL}/manage/invocations?apiId=customer-balances`, {
    headers: { Authorization: `Bearer ${secToken.rawToken}` }
  });
  assert.equal(invRes.status, 200);
  const invocations = invRes.body;
  console.log(`   ✓ Found ${invocations.length} audit records.`);
  const latest = invocations[0];
  console.log(`     Latest: channel=${latest.channel}, outcome=${latest.outcome}, traceId=${latest.traceId}`);
  assert.equal(latest.outcome, "OK");
  assert.ok(latest.paramHash, "paramHash must be present");
  assert.ok(!latest.paramHash.includes("CUST-001"), "paramHash must be HMAC masked, not plaintext");
  console.log("   ✓ Invocation audit record verified with HMAC masked paramHash.\n");

  console.log("================================================================================");
  console.log("🎉 ALL 4 SKILLS (author-sql-api, debug-run, publish-review, governed-consumption)");
  console.log("   HAVE BEEN FULLY VERIFIED END-TO-END WITH 100% SUCCESS!");
  console.log("================================================================================");
}

main().catch((err) => {
  console.error("❌ E2E Skill Verification Failed:", err);
  process.exit(1);
});
