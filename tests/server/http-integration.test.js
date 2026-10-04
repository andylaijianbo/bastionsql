const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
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

test("E2E Studio Server: manage lifecycle -> HTTP consumption -> MCP consumption", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0);
  const baseUrl = running.url;

  try {
    // 0. Issue genuine Author Token for management
    await server.identity.createAccount({
      id: "admin-user",
      name: "Admin User",
      roles: [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN]
    });
    const authorTokenInfo = await server.identity.issueAuthorToken({ accountId: "admin-user" });
    const authorHeaders = { Authorization: `Bearer ${authorTokenInfo.rawToken}` };

    // Verify 401 on unauthenticated /manage access (P0-1)
    const unauthRes = await jsonFetch(`${baseUrl}/manage/candidates`);
    assert.equal(unauthRes.status, 401);

    // Verify CORS: OPTIONS on /manage does not return Access-Control-Allow-Origin (P0-4)
    const corsRes = await fetch(`${baseUrl}/manage/candidates`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" }
    });
    assert.equal(corsRes.headers.get("access-control-allow-origin"), null);

    // 1. Seed datasource
    await server.datasources.register({ id: "pg-e2e", name: "E2E DB" });
    server.datasources.seedMockTable("pg-e2e", "accounts", [
      { account_id: "acc-901", customer_id: "c-100", balance: "8888.88" }
    ]);

    // 2. Propose candidate via Management API
    const def = {
      api: {
        name: "Customer Balances",
        description: "Customer balance enquiry endpoint",
        operation: "SELECT",
        method: "GET",
        path: "/customers/balances",
        dataSource: "pg-e2e",
        freshness: "5m",
        limits: { timeoutMs: 3000, maxRows: 1000 }
      },
      sql: "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id",
      params: [{ name: "cust_id", type: "STRING", required: true, description: "Customer ID" }],
      fields: [
        { name: "account_id", type: "STRING", permission: "Allowed", description: "Account ID" },
        { name: "balance", type: "NUMERIC", permission: "Allowed", description: "Balance" }
      ]
    };

    const propRes = await jsonFetch(`${baseUrl}/manage/apis/customer-balances/candidates`, {
      method: "POST",
      headers: authorHeaders,
      body: { definition: def }
    });
    assert.equal(propRes.status, 200);
    const candidateId = propRes.body.candidate.id;
    assert.ok(candidateId);
    assert.equal(propRes.body.candidate.state, "Ready");

    // 3. Activate candidate to create Release 1
    const actRes = await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/activate`, {
      method: "POST",
      headers: authorHeaders
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.body.releaseNo, 1);

    // 4. Create Consumer and issue credential
    const consRes = await jsonFetch(`${baseUrl}/manage/consumers`, {
      method: "POST",
      headers: authorHeaders,
      body: { name: "Billing System", kind: "system", team: "billing" }
    });
    assert.equal(consRes.status, 200);
    const consumerId = consRes.body.id;

    const credRes = await jsonFetch(`${baseUrl}/manage/consumers/${consumerId}/credentials`, {
      method: "POST",
      headers: authorHeaders,
      body: { name: "Prod Key" }
    });
    assert.equal(credRes.status, 200);
    const rawSecret = credRes.body.rawSecret;
    assert.ok(rawSecret.startsWith("dapi_"));

    // 5. Create Access Binding
    const bindRes = await jsonFetch(`${baseUrl}/manage/bindings`, {
      method: "POST",
      headers: authorHeaders,
      body: {
        consumerId,
        apiId: "customer-balances",
        environment: "prod",
        allowedFields: ["account_id", "balance"]
      }
    });
    assert.equal(bindRes.status, 200);

    // 6. Discover catalog via /svc/_catalog
    const catRes = await jsonFetch(`${baseUrl}/svc/_catalog`, {
      method: "GET",
      headers: { Authorization: `Bearer ${rawSecret}` }
    });
    assert.equal(catRes.status, 200);
    assert.equal(catRes.body.catalog.length, 1);
    assert.equal(catRes.body.catalog[0].apiId, "customer-balances");

    // 7. Call HTTP consumer endpoint: /svc/customers/balances?cust_id=c-100
    const httpRes = await jsonFetch(`${baseUrl}/svc/customers/balances?cust_id=c-100`, {
      method: "GET",
      headers: { Authorization: `Bearer ${rawSecret}` }
    });
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.data.length, 1);
    assert.deepEqual(httpRes.body.data[0], { account_id: "acc-901", balance: "8888.88" });
    assert.equal(httpRes.body.meta.api, "customer-balances");
    assert.equal(httpRes.body.meta.release, 1);

    // 8. Call via MCP Streamable endpoint: /mcp
    const mcpRes = await jsonFetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rawSecret}` },
      body: {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "customer_balances",
          arguments: { cust_id: "c-100" }
        }
      }
    });
    assert.equal(mcpRes.status, 200);
    assert.equal(mcpRes.body.result.isError, false);
    assert.deepEqual(mcpRes.body.result.structuredContent.data[0], {
      account_id: "acc-901",
      balance: "8888.88"
    });

    // 9. Verify Invocation Records in management API
    const invRes = await jsonFetch(`${baseUrl}/manage/invocations?apiId=customer-balances`, {
      headers: authorHeaders
    });
    assert.equal(invRes.status, 200);
    assert.equal(invRes.body.length, 2); // 1 HTTP + 1 MCP
    assert.ok(invRes.body.some((i) => i.channel === "http"));
    assert.ok(invRes.body.some((i) => i.channel === "mcp"));
  } finally {
    await running.close();
  }
});
