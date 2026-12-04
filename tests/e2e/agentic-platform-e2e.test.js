"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

const SDK_DIR = path.join(__dirname, "..", "..", "tools", "mcp-client");
const PINNED_PROTOCOL_VERSION = "2026-07-28";

function loadSdk() {
  const manifest = path.join(SDK_DIR, "node_modules", "@modelcontextprotocol", "client", "package.json");
  if (!fs.existsSync(manifest)) {
    assert.fail(
      "the official MCP client is not installed; run: cd tools/mcp-client && npm install (pinned @modelcontextprotocol/client)"
    );
  }
  const installed = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const pinned = JSON.parse(fs.readFileSync(path.join(SDK_DIR, "package.json"), "utf8"));
  return {
    sdk: require(path.join(SDK_DIR, "node_modules", "@modelcontextprotocol", "client")),
    installedVersion: installed.version,
    pinnedVersion: pinned.dependencies["@modelcontextprotocol/client"]
  };
}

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

async function callAuthorMcp(baseUrl, token, method, params = {}, id = 1, extraHeaders = {}) {
  const res = await jsonFetch(`${baseUrl}/mcp-author`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...extraHeaders
    },
    body: {
      jsonrpc: "2.0",
      id,
      method,
      params
    }
  });
  return res;
}

function parseMcpToolPayload(res) {
  assert.equal(res.status, 200, res.text);
  assert.ok(res.body && res.body.result, res.text);
  assert.equal(res.body.result.isError, false, res.text);
  return res.body.result.structuredContent || JSON.parse(res.body.result.content[0].text);
}

function startLocalUpstreamServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

function connectSdkClient(sdk, endpointUrl, token, extraHeaders = {}) {
  const transport = new sdk.StreamableHTTPClientTransport(new URL(endpointUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
        ...extraHeaders
      }
    }
  });
  const client = new sdk.Client(
    { name: "agentic-platform-e2e", version: "1.0.0" },
    { capabilities: {}, versionNegotiation: { mode: { pin: PINNED_PROTOCOL_VERSION } } }
  );
  return { client, transport };
}

describe("Agentic Data Platform End-to-End Verification", () => {
  test("Scenarios 1-4: Authoring MCP -> Governance -> Consumer SDK/HTTP Guardrails -> http-upstream over real SQLite & TCP", async () => {
    const { sdk, installedVersion, pinnedVersion } = loadSdk();
    assert.equal(installedVersion, pinnedVersion, "Official MCP SDK version must match pinned version");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-e2e-main-"));
    const sqlitePath = path.join(tmpDir, "studio.sqlite");
    const mockPg = createMockPgAdapter();

    // Real local upstream JSON microservice for Scenario 4
    const upstreamRequests = [];
    const upstreamSrv = await startLocalUpstreamServer((req, res) => {
      const reqUrl = new URL(req.url, "http://127.0.0.1");
      upstreamRequests.push({
        method: req.method,
        pathname: reqUrl.pathname,
        search: reqUrl.search
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              ticket_id: "tkt-101",
              account_id: "acc-1",
              contact_email: "alice@example.com",
              internal_notes: "sensitive-crm-note"
            },
            {
              ticket_id: "tkt-102",
              account_id: "acc-2",
              contact_email: "bob@example.com",
              internal_notes: "vip-escalation"
            }
          ]
        })
      );
    });

    const server = createStudioServer({
      sqlitePath,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: mockPg }
    });
    const running = await server.listen(0, "127.0.0.1");
    const baseUrl = running.url;

    let sdkClient = null;
    let progClient = null;
    let subscription = null;

    try {
      // Seed accounts: developer-owner (proposer), separate reviewer, platform admin
      await server.identity.createAccount({
        id: "dev-alice",
        name: "Developer Alice",
        roles: [ROLES.DEVELOPER_OWNER],
        team: "commerce"
      });
      await server.identity.createAccount({
        id: "rev-bob",
        name: "Reviewer Bob",
        roles: [ROLES.REVIEWER],
        team: "commerce"
      });
      await server.identity.createAccount({
        id: "admin-root",
        name: "Platform Admin",
        roles: [ROLES.PLATFORM_ADMIN],
        team: "platform"
      });

      const devToken = (await server.identity.issueAuthorToken({ accountId: "dev-alice" })).rawToken;
      const reviewerToken = (await server.identity.issueAuthorToken({ accountId: "rev-bob" })).rawToken;
      const adminToken = (await server.identity.issueAuthorToken({ accountId: "admin-root" })).rawToken;

      // Register datasource & seed mock PostgreSQL schema + order rows
      await server.datasources.register({
        id: "pg-main",
        name: "Commerce Postgres",
        dialect: "postgresql",
        environment: "prod",
        connection: { host: "127.0.0.1", port: 5432, database: "commerce", user: "svc", password: "db-secret-value" }
      });

      mockPg.seedMockTable("pg-main", "information_schema.columns", [
        {
          table_schema: "public",
          table_name: "orders",
          column_name: "order_id",
          data_type: "character varying",
          is_nullable: "NO",
          column_default: null,
          ordinal_position: 1
        },
        {
          table_schema: "public",
          table_name: "orders",
          column_name: "customer_id",
          data_type: "character varying",
          is_nullable: "NO",
          column_default: null,
          ordinal_position: 2
        },
        {
          table_schema: "public",
          table_name: "orders",
          column_name: "email",
          data_type: "character varying",
          is_nullable: "YES",
          column_default: null,
          ordinal_position: 3
        },
        {
          table_schema: "public",
          table_name: "orders",
          column_name: "secret_ssn",
          data_type: "character varying",
          is_nullable: "YES",
          column_default: null,
          ordinal_position: 4
        },
        {
          table_schema: "public",
          table_name: "orders",
          column_name: "amount",
          data_type: "numeric",
          is_nullable: "NO",
          column_default: "0",
          ordinal_position: 5
        }
      ]);

      mockPg.seedMockTable("pg-main", "orders", [
        { order_id: "ord-01", customer_id: "c-100", email: "alice@example.com", secret_ssn: "111-11-1111", amount: "120.50" },
        { order_id: "ord-02", customer_id: "c-100", email: "alice@example.com", secret_ssn: "111-11-1111", amount: "240.00" },
        { order_id: "ord-03", customer_id: "c-100", email: "alice@example.com", secret_ssn: "111-11-1111", amount: "315.75" },
        { order_id: "ord-04", customer_id: "c-100", email: "alice@example.com", secret_ssn: "111-11-1111", amount: "410.00" },
        { order_id: "ord-05", customer_id: "c-100", email: "alice@example.com", secret_ssn: "111-11-1111", amount: "525.25" }
      ]);

      // Pre-create consumer + dapi_ token so we can verify /mcp-author rejects consumer tokens
      const consumerRes = await jsonFetch(`${baseUrl}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { name: "Analytics Agent", kind: "agent", team: "commerce" }
      });
      assert.equal(consumerRes.status, 200, consumerRes.text);
      const consumerId = consumerRes.body.id;

      const credRes = await jsonFetch(`${baseUrl}/manage/consumers/${consumerId}/credentials`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { name: "Agent Runtime Key" }
      });
      assert.equal(credRes.status, 200, credRes.text);
      const consumerToken = credRes.body.rawSecret;
      assert.ok(consumerToken.startsWith("dapi_"));

      // =====================================================================
      // Scenario 1: Authoring MCP E2E on /mcp-author
      // =====================================================================
      // Unauthenticated and consumer dapi_ credentials are rejected on /mcp-author
      const unauthAuthor = await jsonFetch(`${baseUrl}/mcp-author`, {
        method: "POST",
        body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
      });
      assert.equal(unauthAuthor.status, 401);

      const dapiRejected = await callAuthorMcp(baseUrl, consumerToken, "tools/list", {}, 2);
      assert.ok([401, 403].includes(dapiRejected.status), `Expected 401/403 for dapi_ on /mcp-author, got ${dapiRejected.status}`);

      // Disallowed browser Origin is rejected with 403
      const badOrigin = await callAuthorMcp(baseUrl, devToken, "tools/list", {}, 3, {
        Origin: "https://evil.example.com"
      });
      assert.equal(badOrigin.status, 403);

      // List tools: governance lifecycle tools (approve/activate) must NEVER be exposed
      const authorToolsRes = await callAuthorMcp(baseUrl, devToken, "tools/list", {}, 4);
      assert.equal(authorToolsRes.status, 200, authorToolsRes.text);
      const authorToolNames = authorToolsRes.body.result.tools.map((t) => t.name);
      assert.deepEqual(authorToolNames.sort(), [
        "author_debug_api",
        "author_get_candidate_impact",
        "author_inspect_schema",
        "author_list_datasources",
        "author_propose_candidate",
        "author_validate_definition"
      ]);
      assert.equal(authorToolNames.some((n) => /approve|activate|rollback/i.test(n)), false);

      // Explicitly calling forbidden lifecycle tool fails cleanly inside MCP tool result
      const forbiddenCall = await callAuthorMcp(baseUrl, devToken, "tools/call", {
        name: "author_approve",
        arguments: { candidateId: "cand_fake" }
      }, 5);
      assert.equal(forbiddenCall.status, 200);
      assert.equal(forbiddenCall.body.result.isError, true);
      assert.equal(forbiddenCall.body.result.error.code, CODES.SQLAPI_FORBIDDEN);

      // 1a. author_list_datasources (zero secret leakage)
      const listDsRes = parseMcpToolPayload(
        await callAuthorMcp(baseUrl, devToken, "tools/call", {
          name: "author_list_datasources",
          arguments: { environment: "prod" }
        }, 6)
      );
      assert.equal(listDsRes.datasources.length, 1);
      assert.equal(listDsRes.datasources[0].id, "pg-main");
      assert.equal(JSON.stringify(listDsRes).includes("db-secret-value"), false);

      // 1b. author_inspect_schema
      const schemaRes = parseMcpToolPayload(
        await callAuthorMcp(baseUrl, devToken, "tools/call", {
          name: "author_inspect_schema",
          arguments: { dataSourceId: "pg-main", table: "orders" }
        }, 7)
      );
      assert.equal(schemaRes.tables.length, 1);
      assert.equal(schemaRes.tables[0].name, "orders");
      assert.ok(schemaRes.tables[0].columns.some((c) => c.name === "order_id"));

      const orderApiDefinition = {
        api: {
          name: "Customer Orders",
          description: "Query customer orders by customer_id",
          domain: "commerce",
          tags: ["orders", "pii-masked"],
          operation: "SELECT",
          method: "GET",
          path: "/commerce/orders",
          dataSource: "pg-main",
          environment: "prod",
          freshness: "1m",
          limits: { timeoutMs: 3000, maxRows: 100 }
        },
        sql: "SELECT order_id, customer_id, email, secret_ssn, amount FROM orders WHERE customer_id = :customer_id",
        params: [
          { name: "customer_id", type: "STRING", required: true, description: "Customer identifier" }
        ],
        fields: [
          { name: "order_id", type: "STRING", permission: "Allowed", exposure: "allow", description: "Order ID" },
          { name: "customer_id", type: "STRING", permission: "Allowed", exposure: "allow", description: "Customer ID" },
          {
            name: "email",
            type: "STRING",
            permission: "Allowed",
            exposure: "mask",
            maskStrategy: "partial",
            sensitive: true,
            description: "Masked customer email"
          },
          {
            name: "secret_ssn",
            type: "STRING",
            permission: "Denied",
            exposure: "deny",
            sensitive: true,
            description: "Restricted SSN"
          },
          { name: "amount", type: "NUMERIC", permission: "Allowed", exposure: "allow", description: "Order amount" }
        ]
      };

      // 1c. author_validate_definition
      const validateRes = parseMcpToolPayload(
        await callAuthorMcp(baseUrl, devToken, "tools/call", {
          name: "author_validate_definition",
          arguments: { apiId: "customer-orders", definition: orderApiDefinition }
        }, 8)
      );
      assert.equal(validateRes.valid, true, JSON.stringify(validateRes));
      assert.equal(validateRes.risk.outcome, "Approval");
      assert.ok(validateRes.risk.approverRoles.includes(ROLES.REVIEWER));

      // 1d. author_propose_candidate -> AwaitingApproval (due to R2 sensitive exposure on email)
      const proposeRes = parseMcpToolPayload(
        await callAuthorMcp(baseUrl, devToken, "tools/call", {
          name: "author_propose_candidate",
          arguments: { apiId: "customer-orders", definition: orderApiDefinition }
        }, 9)
      );
      const candidateId = proposeRes.candidate.id;
      assert.ok(candidateId);
      assert.equal(proposeRes.candidate.state, "AwaitingApproval");

      // 1e. author_debug_api (runs governed read-only debug against open candidate, omits Denied secret_ssn)
      const debugRes = parseMcpToolPayload(
        await callAuthorMcp(baseUrl, devToken, "tools/call", {
          name: "author_debug_api",
          arguments: {
            apiId: "customer-orders",
            params: { customer_id: "c-100" },
            maxRows: 3
          }
        }, 10)
      );
      assert.equal(debugRes.status, "200 OK");
      assert.equal(debugRes.resultRows.length, 3);
      assert.ok(debugRes.omittedFields.includes("secret_ssn"));
      assert.equal("secret_ssn" in debugRes.resultRows[0], false);

      // 1f. author_get_candidate_impact
      const impactRes = parseMcpToolPayload(
        await callAuthorMcp(baseUrl, devToken, "tools/call", {
          name: "author_get_candidate_impact",
          arguments: { candidateId }
        }, 11)
      );
      assert.equal(impactRes.api.id, "customer-orders");
      assert.ok(impactRes.fields.newSensitive.includes("email"));

      // =====================================================================
      // Scenario 2: Governance & Activation E2E on /manage
      // =====================================================================
      // Self-approval by proposer must be rejected
      const selfApproveRes = await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${devToken}` },
        body: { comment: "self approval attempt" }
      });
      assert.equal(selfApproveRes.status, 403);

      // Non-proposer reviewer approves candidate
      const approveRes = await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reviewerToken}` },
        body: { comment: "LGTM: email is partial-masked and secret_ssn is denied" }
      });
      assert.equal(approveRes.status, 200, approveRes.text);
      assert.equal(approveRes.body.candidateState, "Ready");

      // Developer-owner activates release
      const activateRes = await jsonFetch(`${baseUrl}/manage/candidates/${candidateId}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${devToken}` },
        body: { environment: "prod" }
      });
      assert.equal(activateRes.status, 200, activateRes.text);
      assert.equal(activateRes.body.releaseNo, 1);

      // Verify release is immutable in SQLite store (both store guard and SQLite trigger)
      const storedRelease = await server.store.releases.get("customer-orders", 1);
      assert.ok(storedRelease);
      assert.equal(storedRelease.releaseNo, 1);
      await assert.rejects(
        () =>
          server.store.releases.create({
            apiId: "customer-orders",
            releaseNo: 1,
            definition: orderApiDefinition
          }),
        /already exists|append-only/i
      );

      // Bind consumer with allowed fields (excluding secret_ssn)
      const bindRes = await jsonFetch(`${baseUrl}/manage/bindings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {
          consumerId,
          apiId: "customer-orders",
          environment: "prod",
          allowedFields: ["order_id", "customer_id", "email", "amount"],
          rateLimitPerMin: 100
        }
      });
      assert.equal(bindRes.status, 200, bindRes.text);
      const bindingId = bindRes.body.id;

      // =====================================================================
      // Scenario 3: Consumer Agent E2E via official @modelcontextprotocol/client SDK + HTTP /svc
      // =====================================================================
      // 3a. Direct mode SDK connection: typed outputSchema, MCP Resources, masked tool call
      const directConn = connectSdkClient(sdk, `${baseUrl}/mcp`, consumerToken);
      sdkClient = directConn.client;
      await sdkClient.connect(directConn.transport);

      const toolsList = await sdkClient.listTools();
      assert.equal(toolsList.tools.length, 1);
      const orderTool = toolsList.tools[0];
      assert.equal(orderTool.name, "customer_orders");
      assert.ok(orderTool.outputSchema, "Tool must expose typed outputSchema");
      const outputDataProps = orderTool.outputSchema.properties.data.items.properties;
      assert.ok(outputDataProps.order_id);
      assert.ok(outputDataProps.email);
      assert.equal(outputDataProps.secret_ssn, undefined, "Denied field must not appear in outputSchema");

      // List and read MCP Resources
      const resourcesList = await sdkClient.listResources();
      const resourceUris = resourcesList.resources.map((r) => r.uri);
      assert.ok(resourceUris.includes("dataapi://catalog/summary"));
      assert.ok(resourceUris.includes("dataapi://apis/customer-orders/contract"));

      const summaryResource = await sdkClient.readResource({ uri: "dataapi://catalog/summary" });
      const summaryJson = JSON.parse(summaryResource.contents[0].text);
      assert.equal(summaryJson.total, 1);
      assert.equal(summaryJson.apis[0].apiId, "customer-orders");

      const contractResource = await sdkClient.readResource({ uri: "dataapi://apis/customer-orders/contract" });
      const contractJson = JSON.parse(contractResource.contents[0].text);
      assert.deepEqual(contractJson.permittedFields, ["order_id", "customer_id", "email", "amount"]);
      assert.ok(contractJson.omittedFields.includes("secret_ssn"));

      // Call tool via official SDK -> verify real rows + partial masking + omittedFields
      const sdkCallRes = await sdkClient.callTool({
        name: "customer_orders",
        arguments: { customer_id: "c-100" }
      });
      assert.equal(sdkCallRes.isError, false, JSON.stringify(sdkCallRes));
      assert.equal(sdkCallRes.structuredContent.data.length, 5);
      assert.equal(sdkCallRes.structuredContent.data[0].email, "al***om");
      assert.equal("secret_ssn" in sdkCallRes.structuredContent.data[0], false);
      assert.ok(sdkCallRes.structuredContent.meta.omittedFields.includes("secret_ssn"));

      // 3b. Progressive discovery (?mode=progressive -> 3 meta-tools)
      const progConn = connectSdkClient(sdk, `${baseUrl}/mcp?mode=progressive`, consumerToken);
      progClient = progConn.client;
      await progClient.connect(progConn.transport);

      const metaToolsList = await progClient.listTools();
      assert.deepEqual(
        metaToolsList.tools.map((t) => t.name).sort(),
        ["dataapi_describe_api", "dataapi_discover_apis", "dataapi_invoke_api"]
      );

      const discoverCall = await progClient.callTool({
        name: "dataapi_discover_apis",
        arguments: { query: "orders", domain: "commerce" }
      });
      assert.equal(discoverCall.isError, false);
      assert.equal(discoverCall.structuredContent.apis[0].apiId, "customer-orders");

      const describeCall = await progClient.callTool({
        name: "dataapi_describe_api",
        arguments: { apiId: "customer-orders" }
      });
      assert.equal(describeCall.isError, false);
      assert.equal(describeCall.structuredContent.apiId, "customer-orders");
      assert.ok(describeCall.structuredContent.omittedFields.includes("secret_ssn"));

      const invokeMetaCall = await progClient.callTool({
        name: "dataapi_invoke_api",
        arguments: {
          apiId: "customer-orders",
          params: { customer_id: "c-100" },
          fields: ["order_id", "email"]
        }
      });
      assert.equal(invokeMetaCall.isError, false);
      assert.equal(invokeMetaCall.structuredContent.data.length, 5);
      assert.deepEqual(Object.keys(invokeMetaCall.structuredContent.data[0]).sort(), ["email", "order_id"]);
      assert.equal(invokeMetaCall.structuredContent.data[0].email, "al***om");

      await progClient.close();
      progClient = null;

      // 3b-bis. Verify /mcp ?toolset=, X-Max-Response-Bytes, and X-Agent-Session-Id forwarding
      const matchedToolsetRes = await jsonFetch(`${baseUrl}/mcp?toolset=commerce`, {
        method: "POST",
        headers: { Authorization: `Bearer ${consumerToken}` },
        body: { jsonrpc: "2.0", id: 21, method: "tools/list", params: {} }
      });
      assert.equal(matchedToolsetRes.status, 200);
      assert.equal(matchedToolsetRes.body.result.tools.length, 1);

      const emptyToolsetRes = await jsonFetch(`${baseUrl}/mcp?toolset=hr`, {
        method: "POST",
        headers: { Authorization: `Bearer ${consumerToken}` },
        body: { jsonrpc: "2.0", id: 22, method: "tools/list", params: {} }
      });
      assert.equal(emptyToolsetRes.status, 200);
      assert.equal(emptyToolsetRes.body.result.tools.length, 0);

      const mcpBudgetRes = await jsonFetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${consumerToken}`,
          "X-Max-Response-Bytes": "10",
          "X-Agent-Session-Id": "mcp-budget-sess"
        },
        body: {
          jsonrpc: "2.0",
          id: 23,
          method: "tools/call",
          params: { name: "customer_orders", arguments: { customer_id: "c-100" } }
        }
      });
      assert.equal(mcpBudgetRes.status, 200);
      assert.equal(mcpBudgetRes.body.result.isError, true);
      assert.equal(mcpBudgetRes.body.result.error.code, CODES.SQLAPI_PAYLOAD_TOO_LARGE);

      // 3c. Payload byte budget + cursor pagination across multiple pages over /svc
      const sampleTwoRows = [
        { order_id: "ord-01", customer_id: "c-100", email: "al***om", amount: "120.50" },
        { order_id: "ord-02", customer_id: "c-100", email: "al***om", amount: "240.00" }
      ];
      const twoRowBudget = Buffer.byteLength(JSON.stringify(sampleTwoRows), "utf8");

      const page1 = await jsonFetch(`${baseUrl}/svc/commerce/orders?customer_id=c-100`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${consumerToken}`,
          "X-Max-Response-Bytes": String(twoRowBudget)
        }
      });
      assert.equal(page1.status, 200, page1.text);
      assert.equal(page1.body.data.length, 2);
      assert.equal(page1.body.meta.truncated, true);
      assert.ok(page1.body.meta.nextCursor);
      assert.ok(page1.body.meta.byteLength <= twoRowBudget);

      const page2 = await jsonFetch(
        `${baseUrl}/svc/commerce/orders?customer_id=c-100&cursor=${encodeURIComponent(page1.body.meta.nextCursor)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${consumerToken}`,
            "X-Max-Response-Bytes": String(twoRowBudget)
          }
        }
      );
      assert.equal(page2.status, 200, page2.text);
      assert.equal(page2.body.data.length, 2);
      assert.equal(page2.body.meta.truncated, true);
      assert.ok(page2.body.meta.nextCursor);

      const page3 = await jsonFetch(
        `${baseUrl}/svc/commerce/orders?customer_id=c-100&cursor=${encodeURIComponent(page2.body.meta.nextCursor)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${consumerToken}`,
            "X-Max-Response-Bytes": String(twoRowBudget)
          }
        }
      );
      assert.equal(page3.status, 200, page3.text);
      assert.equal(page3.body.data.length, 1);
      assert.equal(page3.body.meta.truncated, false);
      assert.equal(page3.body.meta.nextCursor, null);

      const allPagedOrderIds = [...page1.body.data, ...page2.body.data, ...page3.body.data].map((r) => r.order_id);
      assert.deepEqual(allPagedOrderIds, ["ord-01", "ord-02", "ord-03", "ord-04", "ord-05"]);

      // Budget too small for single row -> HTTP 413 SQLAPI_PAYLOAD_TOO_LARGE
      const tooLargeRes = await jsonFetch(`${baseUrl}/svc/commerce/orders?customer_id=c-100`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${consumerToken}`,
          "X-Max-Response-Bytes": "10"
        }
      });
      assert.equal(tooLargeRes.status, 413, tooLargeRes.text);
      assert.equal(tooLargeRes.body.code, CODES.SQLAPI_PAYLOAD_TOO_LARGE);

      // Loop breaker via X-Agent-Session-Id: 8 identical calls succeed, 9th returns 429 SQLAPI_LOOP_DETECTED
      for (let i = 0; i < 8; i += 1) {
        const loopOk = await jsonFetch(`${baseUrl}/svc/commerce/orders?customer_id=c-100`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${consumerToken}`,
            "X-Agent-Session-Id": "e2e-loop-session-1"
          }
        });
        assert.equal(loopOk.status, 200, `Iteration ${i + 1} failed: ${loopOk.text}`);
      }
      const loopTripped = await jsonFetch(`${baseUrl}/svc/commerce/orders?customer_id=c-100`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${consumerToken}`,
          "X-Agent-Session-Id": "e2e-loop-session-1"
        }
      });
      assert.equal(loopTripped.status, 429, loopTripped.text);
      assert.equal(loopTripped.body.code, CODES.SQLAPI_LOOP_DETECTED);
      assert.equal(loopTripped.body.details.retry, false);

      // Verify InvocationRecords were recorded for SDK MCP & HTTP calls
      const invRes = await jsonFetch(`${baseUrl}/manage/invocations?apiId=customer-orders`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(invRes.status, 200, invRes.text);
      assert.ok(invRes.body.some((inv) => inv.channel === "mcp" && inv.outcome === "OK"));
      assert.ok(invRes.body.some((inv) => inv.channel === "http" && inv.outcome === "OK"));
      assert.ok(invRes.body.some((inv) => inv.outcome === CODES.SQLAPI_LOOP_DETECTED));

      // 3d. Live notifications/tools/list_changed push when binding is revoked
      const listChangedEvents = [];
      sdkClient.setNotificationHandler("notifications/tools/list_changed", () => {
        listChangedEvents.push(Date.now());
      });
      subscription = await sdkClient.listen({ toolsListChanged: true });
      assert.equal(subscription.honoredFilter.toolsListChanged, true);

      const revokeBindRes = await jsonFetch(`${baseUrl}/manage/bindings/${bindingId}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(revokeBindRes.status, 200, revokeBindRes.text);

      const waitDeadline = Date.now() + 5000;
      while (listChangedEvents.length === 0 && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(listChangedEvents.length > 0, "Expected live notifications/tools/list_changed push on binding revoke");

      await subscription.close();
      subscription = null;
      await sdkClient.close();
      sdkClient = null;

      // =====================================================================
      // Scenario 4: Unified Enterprise API (http-upstream) E2E
      // =====================================================================
      const crmDef = {
        api: {
          name: "CRM Support Tickets",
          description: "Fetch support tickets from enterprise CRM HTTP microservice",
          kind: "http-upstream",
          method: "GET",
          path: "/crm/tickets",
          environment: "prod",
          freshness: "realtime",
          limits: { timeoutMs: 3000, maxRows: 50 },
          backend: {
            baseUrl: upstreamSrv.baseUrl,
            pathTemplate: "/api/accounts/{account_id}/tickets",
            method: "GET"
          }
        },
        params: [
          { name: "account_id", type: "STRING", required: true },
          { name: "status", type: "STRING", required: false }
        ],
        fields: [
          { name: "ticket_id", type: "STRING", permission: "Allowed", exposure: "allow" },
          { name: "account_id", type: "STRING", permission: "Allowed", exposure: "allow" },
          { name: "contact_email", type: "STRING", permission: "Allowed", exposure: "mask", maskStrategy: "partial" },
          { name: "internal_notes", type: "STRING", permission: "Denied", exposure: "deny" }
        ]
      };

      await server.store.releases.create({
        apiId: "crm-tickets",
        releaseNo: 1,
        environment: "prod",
        definition: crmDef
      });
      await server.store.apis.upsert({
        id: "crm-tickets",
        name: "CRM Support Tickets",
        ownerTeam: "commerce",
        activeReleaseNo: 1,
        activeReleases: { prod: 1 }
      });

      const crmBindRes = await jsonFetch(`${baseUrl}/manage/bindings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {
          consumerId,
          apiId: "crm-tickets",
          environment: "prod",
          allowedFields: ["ticket_id", "account_id", "contact_email"]
        }
      });
      assert.equal(crmBindRes.status, 200, crmBindRes.text);

      // Invoke over /svc with field projection
      const crmHttpRes = await jsonFetch(
        `${baseUrl}/svc/crm/tickets?account_id=acc-1&status=open&fields=ticket_id,contact_email`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${consumerToken}` }
        }
      );
      assert.equal(crmHttpRes.status, 200, crmHttpRes.text);
      assert.equal(upstreamRequests.length, 1);
      assert.equal(upstreamRequests[0].pathname, "/api/accounts/acc-1/tickets");
      assert.equal(upstreamRequests[0].search, "?status=open");
      assert.equal(crmHttpRes.body.data.length, 2);
      assert.deepEqual(crmHttpRes.body.data[0], {
        ticket_id: "tkt-101",
        contact_email: "al***om"
      });
      assert.ok(crmHttpRes.body.meta.omittedFields.includes("internal_notes"));

      const crmInvRes = await jsonFetch(`${baseUrl}/manage/invocations?apiId=crm-tickets`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(crmInvRes.status, 200, crmInvRes.text);
      assert.equal(crmInvRes.body.length, 1);
      assert.equal(crmInvRes.body[0].channel, "http");
      assert.equal(crmInvRes.body[0].outcome, "OK");
    } finally {
      if (subscription) await subscription.close().catch(() => {});
      if (progClient) await progClient.close().catch(() => {});
      if (sdkClient) await sdkClient.close().catch(() => {});
      await server.close();
      await upstreamSrv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Scenario 5: Control / Data Plane Split E2E sharing one SQLite file store", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-e2e-split-"));
    const splitDbPath = path.join(tmpDir, "shared-split.sqlite");
    const mockPg = createMockPgAdapter();

    const controlServer = createStudioServer({
      role: "control",
      sqlitePath: splitDbPath,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: mockPg }
    });
    const controlRunning = await controlServer.listen(0, "127.0.0.1");

    const dataServer = createStudioServer({
      role: "data",
      sqlitePath: splitDbPath,
      allowedHosts: ["127.0.0.1", "localhost"],
      datasourceAdapters: { postgresql: mockPg }
    });
    const dataRunning = await dataServer.listen(0, "127.0.0.1");

    const controlUrl = controlRunning.url;
    const dataUrl = dataRunning.url;

    try {
      // Data plane refuses control endpoints with 404
      assert.equal((await fetch(`${dataUrl}/manage/apis`)).status, 404);
      assert.equal((await fetch(`${dataUrl}/mcp-author`, { method: "POST" })).status, 404);

      // Control plane refuses data endpoints with 404
      assert.equal((await fetch(`${controlUrl}/svc/_catalog`)).status, 404);
      assert.equal((await fetch(`${controlUrl}/svc/split/items`)).status, 404);
      assert.equal((await fetch(`${controlUrl}/mcp`, { method: "POST" })).status, 404);

      // Seed accounts, datasource, and mock table rows
      await controlServer.identity.createAccount({
        id: "split-dev",
        name: "Split Dev",
        roles: [ROLES.DEVELOPER_OWNER],
        team: "core"
      });
      await controlServer.identity.createAccount({
        id: "split-rev",
        name: "Split Reviewer",
        roles: [ROLES.REVIEWER],
        team: "core"
      });
      await controlServer.identity.createAccount({
        id: "split-admin",
        name: "Split Admin",
        roles: [ROLES.PLATFORM_ADMIN],
        team: "platform"
      });

      const devToken = (await controlServer.identity.issueAuthorToken({ accountId: "split-dev" })).rawToken;
      const revToken = (await controlServer.identity.issueAuthorToken({ accountId: "split-rev" })).rawToken;
      const adminToken = (await controlServer.identity.issueAuthorToken({ accountId: "split-admin" })).rawToken;

      await controlServer.datasources.register({
        id: "pg-split",
        name: "Shared Split DB",
        dialect: "postgresql",
        environment: "prod",
        connection: { host: "127.0.0.1", port: 5432, database: "split", user: "svc", password: "secret" }
      });
      mockPg.seedMockTable("pg-split", "inventory", [
        { sku: "sku-1", warehouse: "us-east", qty: 42, supplier_cost: "19.99" },
        { sku: "sku-2", warehouse: "us-east", qty: 17, supplier_cost: "29.99" }
      ]);

      // Propose on Control plane (/mcp-author) -> Approve & Activate on Control plane (/manage)
      const splitDef = {
        api: {
          name: "Split Inventory",
          description: "Read inventory quantities",
          operation: "SELECT",
          method: "GET",
          path: "/split/inventory",
          dataSource: "pg-split",
          environment: "prod",
          limits: { timeoutMs: 3000, maxRows: 50 }
        },
        sql: "SELECT sku, warehouse, qty, supplier_cost FROM inventory WHERE warehouse = :warehouse",
        params: [{ name: "warehouse", type: "STRING", required: true }],
        fields: [
          { name: "sku", type: "STRING", permission: "Allowed", exposure: "allow" },
          { name: "warehouse", type: "STRING", permission: "Allowed", exposure: "allow" },
          { name: "qty", type: "INTEGER", permission: "Allowed", exposure: "allow", sensitive: true },
          { name: "supplier_cost", type: "NUMERIC", permission: "Denied", exposure: "deny", sensitive: true }
        ]
      };

      const propRes = parseMcpToolPayload(
        await callAuthorMcp(controlUrl, devToken, "tools/call", {
          name: "author_propose_candidate",
          arguments: { apiId: "split-inventory", definition: splitDef }
        }, 1)
      );
      const candId = propRes.candidate.id;
      assert.equal(propRes.candidate.state, "AwaitingApproval");

      const appRes = await jsonFetch(`${controlUrl}/manage/candidates/${candId}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${revToken}` },
        body: { comment: "Approved for data plane execution" }
      });
      assert.equal(appRes.status, 200, appRes.text);

      const actRes = await jsonFetch(`${controlUrl}/manage/candidates/${candId}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${devToken}` },
        body: { environment: "prod" }
      });
      assert.equal(actRes.status, 200, actRes.text);

      // Provision consumer & binding on Control plane
      const consRes = await jsonFetch(`${controlUrl}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { name: "Data Plane Agent", kind: "agent", team: "core" }
      });
      assert.equal(consRes.status, 200, consRes.text);
      const consumerId = consRes.body.id;

      const credRes = await jsonFetch(`${controlUrl}/manage/consumers/${consumerId}/credentials`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { name: "Split Key" }
      });
      assert.equal(credRes.status, 200, credRes.text);
      const consumerSecret = credRes.body.rawSecret;

      const bindRes = await jsonFetch(`${controlUrl}/manage/bindings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {
          consumerId,
          apiId: "split-inventory",
          environment: "prod",
          allowedFields: ["sku", "warehouse", "qty"]
        }
      });
      assert.equal(bindRes.status, 200, bindRes.text);

      // Immediately execute on Data plane (/svc and /mcp)
      const dataSvcRes = await jsonFetch(`${dataUrl}/svc/split/inventory?warehouse=us-east`, {
        method: "GET",
        headers: { Authorization: `Bearer ${consumerSecret}` }
      });
      assert.equal(dataSvcRes.status, 200, dataSvcRes.text);
      assert.equal(dataSvcRes.body.data.length, 2);
      assert.deepEqual(dataSvcRes.body.data[0], { sku: "sku-1", warehouse: "us-east", qty: 42 });

      const dataMcpRes = await jsonFetch(`${dataUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${consumerSecret}` },
        body: {
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "split_inventory",
            arguments: { warehouse: "us-east" }
          }
        }
      });
      assert.equal(dataMcpRes.status, 200, dataMcpRes.text);
      assert.equal(dataMcpRes.body.result.isError, false);
      assert.equal(dataMcpRes.body.result.structuredContent.data.length, 2);

      // InvocationRecords written by Data plane are immediately visible on Control plane
      const controlInvs = await jsonFetch(`${controlUrl}/manage/invocations?apiId=split-inventory`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(controlInvs.status, 200, controlInvs.text);
      assert.equal(controlInvs.body.length, 2);
      assert.ok(controlInvs.body.some((i) => i.channel === "http"));
      assert.ok(controlInvs.body.some((i) => i.channel === "mcp"));
    } finally {
      await dataServer.close();
      await controlServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
