const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

async function jsonFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && typeof body === "object" && !(body instanceof Buffer)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...options, headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body: json, text };
}

test("M7 Pilot Completion Acceptance: end-to-end governed consumption pilot", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    limits: { maxTimeoutMs: 15000 },
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0);
  const baseUrl = running.url;

  try {
    // -------------------------------------------------------------------------
    // 1. Named internal owner and real authorized data source with seeded data
    // -------------------------------------------------------------------------
    const datasourceId = "pg-billing-production";
    await server.datasources.register({
      id: datasourceId,
      name: "Core Billing Production DB (PostgreSQL read-only replica)",
      dialect: "postgresql"
    });

    mockPg.seedMockTable(datasourceId, "accounts", [
      {
        account_id: "ACC-CH-801",
        customer_id: "CUST-001",
        customer_tax_id: "TAX-US-991823",
        balance: "15420.75",
        status: "ACTIVE"
      },
      {
        account_id: "ACC-CH-802",
        customer_id: "CUST-002",
        customer_tax_id: "TAX-US-882711",
        balance: "450.00",
        status: "ACTIVE"
      }
    ]);

    // Service definition owned by Payment Operations & Settlement (Sarah Chen)
    const pilotDefV1 = {
      api: {
        id: "customer-balances",
        name: "Customer Balances & Exposure",
        description: "Current ledger balance and account status per customer. Used for pre-settlement exposure checks.",
        operation: "SELECT",
        method: "GET",
        path: "/customers/balances",
        owner: "payments-core (Lead: Sarah Chen)",
        dataSource: datasourceId,
        freshness: "Replicated from ledger every 5 minutes",
        limits: { timeoutMs: 3000, maxRows: 100 }
      },
      sql: "SELECT account_id, customer_tax_id, balance FROM accounts WHERE customer_id = :cust_id",
      params: [{ name: "cust_id", type: "STRING", required: true, description: "Unique customer identifier" }],
      fields: [
        { name: "account_id", type: "STRING", permission: "Allowed", description: "Ledger account number" },
        { name: "customer_tax_id", type: "STRING", permission: "Denied", description: "Customer Tax ID (Masked / Denied)" },
        { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true, description: "Current settled ledger balance" }
      ]
    };

    // -------------------------------------------------------------------------
    // 2. Candidate Proposal & Governance Approval (Non-self-approval)
    // -------------------------------------------------------------------------
    const { ROLES } = require("../../src/kernel/roles");
    await server.identity.createAccount({ id: "dev-chen", name: "Sarah Chen", roles: [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER] });
    await server.identity.createAccount({ id: "sec-marcus", name: "Marcus Brody", roles: [ROLES.REVIEWER, ROLES.PLATFORM_ADMIN] });

    const authorToken = await server.identity.issueAuthorToken({ accountId: "dev-chen" });
    const reviewerToken = await server.identity.issueAuthorToken({ accountId: "sec-marcus" });
    const authorHeaders = { Authorization: `Bearer ${authorToken.rawToken}` };
    const reviewerHeaders = { Authorization: `Bearer ${reviewerToken.rawToken}` };

    const propRes = await jsonFetch(`${baseUrl}/manage/apis/customer-balances/candidates`, {
      method: "POST",
      headers: authorHeaders,
      body: { definition: pilotDefV1 }
    });
    assert.equal(propRes.status, 200);
    const candV1 = propRes.body.candidate;
    assert.equal(candV1.state, "AwaitingApproval"); // Due to R2 sensitive field definition

    // Proposer self-approval must be blocked by the platform (ADR-0019)
    // Even if body tries to spoof reviewer identity as Marcus Brody (P0-2)
    const selfApproveRes = await jsonFetch(`${baseUrl}/manage/candidates/${candV1.id}/approve`, {
      method: "POST",
      headers: authorHeaders,
      body: { reviewer: { id: "sec-marcus", roles: ["reviewer", "platform-admin"] }, decision: "approve" }
    });
    assert.equal(selfApproveRes.status, 403);
    assert.equal(selfApproveRes.body.code, CODES.SQLAPI_SELF_APPROVAL);

    // Authorized independent reviewer approves
    const validApproveRes = await jsonFetch(`${baseUrl}/manage/candidates/${candV1.id}/approve`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { decision: "approve" }
    });
    assert.equal(validApproveRes.status, 200);
    assert.equal(validApproveRes.body.candidateState, "Ready");

    // Activate candidate -> Active Release 1
    const actRes = await jsonFetch(`${baseUrl}/manage/candidates/${candV1.id}/activate`, {
      method: "POST",
      headers: authorHeaders
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.body.releaseNo, 1);

    // -------------------------------------------------------------------------
    // 3. Dual Consumers: Business System (HTTP) + Consumer Agent (MCP)
    // -------------------------------------------------------------------------
    // Consumer A: Billing Settlement Service (business system)
    const sysConsumerRes = await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { name: "Billing Settlement Service", kind: "system", team: "settlement-core" }
    });
    assert.equal(sysConsumerRes.status, 200);
    const sysConsumerId = sysConsumerRes.body.id;

    const sysCredRes = await jsonFetch(`${baseUrl}/manage/consumers/${sysConsumerId}/credentials`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { name: "Settlement Prod API Key" }
    });
    const sysSecret = sysCredRes.body.rawSecret;
    assert.ok(sysSecret.startsWith("dapi_"));

    // Consumer B: Customer Support Agent (AI Agent)
    const agentConsumerRes = await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { name: "Tier-1 Customer Support Agent", kind: "agent", team: "support-ai" }
    });
    assert.equal(agentConsumerRes.status, 200);
    const agentConsumerId = agentConsumerRes.body.id;

    const agentCredRes = await jsonFetch(`${baseUrl}/manage/consumers/${agentConsumerId}/credentials`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { name: "Support Agent Token" }
    });
    const agentSecret = agentCredRes.body.rawSecret;
    assert.ok(agentSecret.startsWith("dapi_"));

    // Enforce individual Access Bindings: only ["account_id", "balance"] allowed; customer_tax_id is omitted/denied
    await jsonFetch(`${baseUrl}/manage/bindings`, {
      method: "POST",
      headers: reviewerHeaders,
      body: {
        consumerId: sysConsumerId,
        apiId: "customer-balances",
        environment: "prod",
        allowedFields: ["account_id", "balance"]
      }
    });

    await jsonFetch(`${baseUrl}/manage/bindings`, {
      method: "POST",
      headers: reviewerHeaders,
      body: {
        consumerId: agentConsumerId,
        apiId: "customer-balances",
        environment: "prod",
        allowedFields: ["account_id", "balance"]
      }
    });

    // -------------------------------------------------------------------------
    // 4. Unauthorized Access Checks (Platform Enforced, Agent-proof)
    // -------------------------------------------------------------------------
    // Unauthenticated caller
    const unauthRes = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=CUST-001`);
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.body.code, CODES.SQLAPI_UNAUTHENTICATED);

    // Unauthorized consumer (no binding)
    const rogueConsumerRes = await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { name: "Rogue Internal Script", kind: "system", team: "unknown" }
    });
    const rogueCredRes = await jsonFetch(`${baseUrl}/manage/consumers/${rogueConsumerRes.body.id}/credentials`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { name: "Rogue Token" }
    });
    const rogueRes = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=CUST-001`, {
      headers: { Authorization: `Bearer ${rogueCredRes.body.rawSecret}` }
    });
    assert.equal(rogueRes.status, 403);
    assert.equal(rogueRes.body.code, CODES.SQLAPI_FORBIDDEN);

    // Unauthorized field access attempt (requesting denied customer_tax_id)
    const deniedFieldRes = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=CUST-001&fields=customer_tax_id`, {
      headers: { Authorization: `Bearer ${sysSecret}` }
    });
    assert.equal(deniedFieldRes.status, 403);
    assert.equal(deniedFieldRes.body.code, CODES.SQLAPI_FIELD_DENIED);

    // -------------------------------------------------------------------------
    // 5. Expected Business Results & Error Handling
    // -------------------------------------------------------------------------
    // Workflow A (HTTP business system call)
    const httpCallRes = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=CUST-001`, {
      headers: { Authorization: `Bearer ${sysSecret}` }
    });
    assert.equal(httpCallRes.status, 200);
    assert.equal(httpCallRes.body.data.length, 1);
    assert.deepEqual(httpCallRes.body.data[0], {
      account_id: "ACC-CH-801",
      balance: "15420.75"
    });
    assert.ok(httpCallRes.body.meta.omittedFields.includes("customer_tax_id"));
    assert.equal(httpCallRes.body.meta.release, 1);

    // Workflow B (MCP Consumer Agent call)
    // 1) List tools: agent sees customer_balances tool
    const mcpListRes = await jsonFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${agentSecret}` },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
    });
    assert.equal(mcpListRes.status, 200);
    const tools = mcpListRes.body.result.tools;
    assert.ok(tools.some((t) => t.name === "customer_balances"));

    // 2) Tool call: agent executes tool with parameter
    const mcpCallRes = await jsonFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${agentSecret}` },
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "customer_balances",
          arguments: { cust_id: "CUST-002" }
        }
      }
    });
    assert.equal(mcpCallRes.status, 200);
    assert.equal(mcpCallRes.body.result.isError, false);
    assert.deepEqual(mcpCallRes.body.result.structuredContent.data[0], {
      account_id: "ACC-CH-802",
      balance: "450.00"
    });

    // 3) Param validation failure: missing required parameter
    const missingParamRes = await jsonFetch(`${baseUrl}/svc/customers/balances`, {
      headers: { Authorization: `Bearer ${sysSecret}` }
    });
    assert.equal(missingParamRes.status, 400);
    assert.equal(missingParamRes.body.code, CODES.SQLAPI_PARAM_INVALID);

    // 4) Parameterized input injection safety
    const injectionParamRes = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=${encodeURIComponent("CUST-001' OR '1'='1")}`, {
      headers: { Authorization: `Bearer ${sysSecret}` }
    });
    assert.equal(injectionParamRes.status, 200);
    assert.equal(injectionParamRes.body.data.length, 0); // No matching account for literal injected string!

    // -------------------------------------------------------------------------
    // 6. Draft Immutability & Stale Approval Invalidation
    // -------------------------------------------------------------------------
    // Propose candidate with modified content
    const pilotDefV2 = JSON.parse(JSON.stringify(pilotDefV1));
    pilotDefV2.api.freshness = "Replicated from ledger real-time (< 10 seconds)";
    pilotDefV2.api.limits.timeoutMs = 12000; // Triggers R5 (elevated limits > 10000ms), requiring platform-admin approval

    const candV2Res = await jsonFetch(`${baseUrl}/manage/apis/customer-balances/candidates`, {
      method: "POST",
      headers: authorHeaders,
      body: { definition: pilotDefV2 }
    });
    const candV2 = candV2Res.body.candidate;
    assert.equal(candV2.state, "AwaitingApproval");

    // Approve candV2 cleanly first
    const appV2Res = await jsonFetch(`${baseUrl}/manage/candidates/${candV2.id}/approve`, {
      method: "POST",
      headers: reviewerHeaders,
      body: { decision: "approve" }
    });
    assert.equal(appV2Res.status, 200);
    assert.equal(appV2Res.body.candidateState, "Ready");

    // Simulate tampering: definition changed after approval (hash drift)
    const genuineHash = candV2.definitionHash;
    await server.store.candidates.update(candV2.id, {
      definitionHash: "sha256:tampered_after_approval_hash"
    });

    const staleActRes = await jsonFetch(`${baseUrl}/manage/candidates/${candV2.id}/activate`, {
      method: "POST",
      headers: authorHeaders
    });
    assert.equal(staleActRes.status, 409);
    assert.equal(staleActRes.body.code, CODES.SQLAPI_APPROVAL_STALE);

    // -------------------------------------------------------------------------
    // 7. Release Rollback & Demonstration of Definition-only Limits
    // -------------------------------------------------------------------------
    // Restore genuine hash and activate Release 2
    await server.store.candidates.update(candV2.id, { definitionHash: genuineHash });
    const actV2Res = await jsonFetch(`${baseUrl}/manage/candidates/${candV2.id}/activate`, {
      method: "POST",
      headers: authorHeaders
    });
    assert.equal(actV2Res.status, 200, `activate failed: ${JSON.stringify(actV2Res.body)}`);
    assert.equal(actV2Res.body.releaseNo, 2);

    // Call service to confirm Release 2 is now active
    const checkV2Res = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=CUST-001`, {
      headers: { Authorization: `Bearer ${sysSecret}` }
    });
    assert.equal(checkV2Res.body.meta.release, 2);

    // Perform Rollback to Release 1
    const rollbackRes = await jsonFetch(`${baseUrl}/manage/apis/customer-balances/rollback`, {
      method: "POST",
      headers: authorHeaders,
      body: { targetReleaseNo: 1 }
    });
    assert.equal(rollbackRes.status, 200);
    assert.equal(rollbackRes.body.activeReleaseNo, 1);

    // Verify Active Release is back to 1
    const checkRollbackRes = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=CUST-001`, {
      headers: { Authorization: `Bearer ${sysSecret}` }
    });
    assert.equal(checkRollbackRes.body.meta.release, 1);

    // Verify Rollback Limits: underlying database row data remains completely intact
    const rawData = mockPg.getMockTable(datasourceId, "accounts");
    assert.equal(rawData.length, 2);
    assert.equal(rawData[0].balance, "15420.75");
    assert.equal(rawData[1].balance, "450.00");

    // -------------------------------------------------------------------------
    // 8. Invocation Record Audit Verification
    // -------------------------------------------------------------------------
    const invocations = await server.store.invocations.list({ apiId: "customer-balances" });
    assert.ok(invocations.length >= 4);

    for (const inv of invocations) {
      assert.ok(inv.traceId);
      assert.ok(inv.consumerId);
      assert.equal(inv.apiId, "customer-balances");
      assert.ok(inv.channel === "http" || inv.channel === "mcp");
      assert.ok(inv.durationMs >= 0);
      assert.ok(inv.paramHash === "none" || inv.paramHash.startsWith("hmac-sha256:"));

      // Crucial: No plaintext PII or balance values leak into audit log
      const logDump = JSON.stringify(inv);
      assert.equal(logDump.includes("TAX-US"), false);
      assert.equal(logDump.includes("15420.75"), false);
      assert.equal(logDump.includes("dapi_"), false);
    }
  } finally {
    await running.close();
  }
});
