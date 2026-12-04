"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { compileCapabilityIR } = require("../../src/core/contract");
const { buildAgentRemediation } = require("../../src/core/errors");
const {
  discoverCapabilities,
  describeCapability,
  listCatalogResources,
  readCatalogResource
} = require("../../src/data-plane/discovery");
const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createExecutionService } = require("../../src/server/execution");
const { createMcpService, buildDiscoverResult } = require("../../src/server/mcp");
const { createStudioServer } = require("../../src/server");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

async function setupEnv() {
  const mockPg = createMockPgAdapter();
  const store = createMemoryStore();
  const identity = createIdentityService(store);
  const pub = createPublicationService(store);
  const datasources = createDataSourceRegistry(store, {
    datasourceAdapters: { postgresql: mockPg }
  });
  const execution = createExecutionService({ store, identity, datasources });
  const mcp = createMcpService({ store, identity, execution });

  await datasources.register({ id: "pg-main", name: "Main DB" });
  mockPg.seedMockTable("pg-main", "accounts", [
    {
      account_id: "acc-1",
      customer_id: "c-1",
      balance: "5000",
      internal_ssn: "999-00-1111"
    }
  ]);
  mockPg.seedMockTable("pg-main", "orders", [
    { order_id: "ord-1", customer_id: "c-1", status: "OPEN", total: "120" }
  ]);

  const adminActor = { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" };

  // API 1: finance domain
  await pub
    .propose({
      apiId: "customer-balances",
      definition: {
        api: {
          name: "Customer Balances",
          description: "Fetch customer ledger balances",
          domain: "finance",
          tags: ["ledger", "accounts"],
          operation: "SELECT",
          method: "GET",
          path: "/customers/balances",
          dataSource: "pg-main",
          freshness: "5m",
          limits: { timeoutMs: 3000, maxRows: 500 }
        },
        sql: "SELECT account_id, balance, internal_ssn FROM accounts WHERE customer_id = :cust_id",
        params: [{ name: "cust_id", type: "STRING", required: true, description: "Customer unique ID" }],
        fields: [
          { name: "account_id", type: "STRING", permission: "Allowed", description: "Account ID" },
          { name: "balance", type: "NUMERIC", permission: "Allowed", description: "Current balance" },
          { name: "internal_ssn", type: "STRING", permission: "Denied", description: "Restricted SSN column" }
        ]
      },
      proposedBy: adminActor
    })
    .then((res) => pub.activate({ candidateId: res.candidate.id, actor: adminActor }));

  // API 2: commerce domain
  await pub
    .propose({
      apiId: "order-history",
      definition: {
        api: {
          name: "Order History",
          description: "Lookup recent customer orders",
          domain: "commerce",
          tags: ["orders", "fulfillment"],
          operation: "SELECT",
          method: "GET",
          path: "/orders/history",
          dataSource: "pg-main",
          freshness: "1m",
          limits: { timeoutMs: 3000, maxRows: 200 }
        },
        sql: "SELECT order_id, status, total FROM orders WHERE customer_id = :cust_id",
        params: [{ name: "cust_id", type: "STRING", required: true, description: "Buyer identifier" }],
        fields: [
          { name: "order_id", type: "STRING", permission: "Allowed", description: "Order identifier" },
          { name: "status", type: "STRING", permission: "Allowed", description: "Fulfillment status" },
          { name: "total", type: "NUMERIC", permission: "Allowed", description: "Order total" }
        ]
      },
      proposedBy: adminActor
    })
    .then((res) => pub.activate({ candidateId: res.candidate.id, actor: adminActor }));

  // API 3: unbound API (admin/internal)
  await pub
    .propose({
      apiId: "internal-audit",
      definition: {
        api: {
          name: "Internal Audit",
          description: "Unbound internal audit table",
          domain: "security",
          tags: ["audit"],
          operation: "SELECT",
          method: "GET",
          path: "/internal/audit",
          dataSource: "pg-main",
          limits: { timeoutMs: 3000, maxRows: 100 }
        },
        sql: "SELECT account_id FROM accounts",
        params: [],
        fields: [{ name: "account_id", type: "STRING", permission: "Allowed" }]
      },
      proposedBy: adminActor
    })
    .then((res) => pub.activate({ candidateId: res.candidate.id, actor: adminActor }));

  const agent = await identity.createConsumer({ name: "Discovery Agent", kind: "agent", responsiblePerson: "alice" });
  const cred = await identity.issueConsumerCredential(agent.id, { name: "Agent Key" });

  await store.bindings.create({
    consumerId: agent.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance", "internal_ssn"]
  });
  await store.bindings.create({
    consumerId: agent.id,
    apiId: "order-history",
    environment: "prod",
    allowedFields: ["order_id", "status"]
  });

  return { store, identity, execution, mcp, agent, cred };
}

test("buildAgentRemediation covers all platform error codes with structured hints", () => {
  const expected = [
    ["SQLAPI_PARAM_INVALID", true, "fix_parameters"],
    ["SQLAPI_FIELD_DENIED", true, "omit_denied_fields"],
    ["SQLAPI_RATE_LIMITED", true, "wait_and_retry"],
    ["SQLAPI_NO_ACTIVE_RELEASE", false, "discover_active_apis"],
    ["SQLAPI_FORBIDDEN", false, "request_access_binding"],
    ["SQLAPI_TIMEOUT", true, "narrow_query_and_retry"],
    ["SQLAPI_LOOP_DETECTED", false, "stop_and_change_strategy"],
    ["SQLAPI_PAYLOAD_TOO_LARGE", true, "paginate_or_narrow_fields"],
    ["SQLAPI_APPROVAL_REQUIRED", false, "obtain_human_approval"],
    ["SQLAPI_EXECUTION_FAILED", false, "inspect_error_and_retry"]
  ];

  for (const [code, retryable, action] of expected) {
    const rem = buildAgentRemediation(code, { retryAfterSeconds: 12, fields: ["internal_ssn"] });
    assert.equal(rem.code, code);
    assert.equal(rem.retryable, retryable);
    assert.equal(rem.action, action);
    assert.ok(typeof rem.remediationHint === "string" && rem.remediationHint.length > 10);
    assert.equal(rem.details.retryAfterSeconds, 12);
  }

  const denied = buildAgentRemediation("SQLAPI_FIELD_DENIED", { fields: ["secret_col"] });
  assert.match(denied.remediationHint, /secret_col/);

  const fallback = buildAgentRemediation("SQLAPI_CUSTOM_UNKNOWN", { retry: true });
  assert.equal(fallback.code, "SQLAPI_CUSTOM_UNKNOWN");
  assert.equal(fallback.retryable, true);
  assert.equal(fallback.action, "inspect_error");
});

test("data-plane discovery searches permitted capabilities, omits denied fields, and scopes resources", async () => {
  const { store } = await setupEnv();
  const relBalances = await store.releases.getActive("customer-balances", "prod");
  const relOrders = await store.releases.getActive("order-history", "prod");

  const entries = [
    {
      apiId: "customer-balances",
      ir: compileCapabilityIR("customer-balances", relBalances),
      release: relBalances,
      allowedFields: ["account_id", "balance", "internal_ssn"],
      domain: "finance",
      tags: ["ledger", "accounts"]
    },
    {
      apiId: "order-history",
      ir: compileCapabilityIR("order-history", relOrders),
      release: relOrders,
      allowedFields: ["order_id", "status"],
      domain: "commerce",
      tags: ["orders", "fulfillment"]
    }
  ];

  // Query by domain, tag, param/field description
  const ledgerHits = discoverCapabilities(entries, { query: "ledger" });
  assert.equal(ledgerHits.length, 1);
  assert.deepEqual(ledgerHits[0], {
    apiId: "customer-balances",
    toolName: "customer_balances",
    name: "Customer Balances",
    description: "Fetch customer ledger balances",
    freshness: "5m",
    domain: "finance",
    kind: "sql-read",
    sideEffect: "read",
    maxRows: 500
  });

  // Denied field & unbound field ("total" on order-history is omitted by binding) must NOT match discovery queries
  assert.equal(discoverCapabilities(entries, { query: "internal_ssn" }).length, 0);
  assert.equal(discoverCapabilities(entries, { query: "Restricted SSN column" }).length, 0);
  assert.equal(discoverCapabilities(entries, { query: "total" }).length, 0);

  // Domain + tag + limit filtering
  assert.equal(discoverCapabilities(entries, { domain: "commerce" }).length, 1);
  assert.equal(discoverCapabilities(entries, { tag: "fulfillment" })[0].apiId, "order-history");
  assert.equal(discoverCapabilities(entries, { limit: 1 }).length, 1);

  // describeCapability returns full contract with typed outputSchema & permitted/omitted fields
  const contract = describeCapability(entries[0].ir, entries[0].allowedFields);
  assert.equal(contract.apiId, "customer-balances");
  assert.equal(contract.toolName, "customer_balances");
  assert.deepEqual(contract.permittedFields, ["account_id", "balance"]);
  assert.deepEqual(contract.omittedFields, ["internal_ssn"]);
  assert.equal(contract.outputSchema.properties.data.items.properties.balance.type[0], "number");
  assert.equal("internal_ssn" in contract.outputSchema.properties.data.items.properties, false);

  // MCP Resources strictly scoped to entries
  const resources = listCatalogResources(entries);
  assert.deepEqual(
    resources.map((r) => r.uri),
    [
      "dataapi://catalog/summary",
      "dataapi://apis/customer-balances/contract",
      "dataapi://apis/order-history/contract"
    ]
  );

  const summaryRes = readCatalogResource("dataapi://catalog/summary", entries);
  const summaryJson = JSON.parse(summaryRes.contents[0].text);
  assert.equal(summaryJson.total, 2);
  assert.equal(summaryJson.apis.length, 2);

  const contractRes = readCatalogResource("dataapi://apis/order-history/contract", entries);
  const orderContract = JSON.parse(contractRes.contents[0].text);
  assert.deepEqual(orderContract.permittedFields, ["order_id", "status"]);
  assert.deepEqual(orderContract.omittedFields, ["total"]);

  assert.throws(
    () => readCatalogResource("dataapi://apis/internal-audit/contract", entries),
    (err) => err.code === CODES.SQLAPI_NOT_FOUND
  );
});

test("MCP advertises resources capability and serves resources/list + resources/read on legacy & 2026-07-28", async () => {
  const { mcp, cred } = await setupEnv();

  const discover = buildDiscoverResult();
  assert.deepEqual(discover.capabilities.resources, { listChanged: true });
  assert.deepEqual(discover.capabilities.tools, { listChanged: true });

  const init = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }
  });
  assert.deepEqual(init.result.capabilities.resources, { listChanged: true });
  assert.deepEqual(init.result.capabilities.tools, { listChanged: true });

  // Modern 2026-07-28 resources/list & resources/read carry resultType/ttlMs/cacheScope
  const listModern = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    protocolVersion: "2026-07-28",
    message: { jsonrpc: "2.0", id: 2, method: "resources/list" }
  });
  assert.equal(listModern.result.resultType, "complete");
  assert.equal(listModern.result.ttlMs, 0);
  assert.equal(listModern.result.cacheScope, "private");
  assert.equal(listModern.result.resources.length, 3);

  const readModern = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    protocolVersion: "2026-07-28",
    message: {
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "dataapi://apis/customer-balances/contract" }
    }
  });
  assert.equal(readModern.result.resultType, "complete");
  assert.equal(readModern.result.ttlMs, 0);
  assert.equal(readModern.result.cacheScope, "private");
  const parsed = JSON.parse(readModern.result.contents[0].text);
  assert.equal(parsed.apiId, "customer-balances");
  assert.deepEqual(parsed.permittedFields, ["account_id", "balance"]);

  // Unbound API resource read is refused with -32002 + remediation
  const readUnbound = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "dataapi://apis/internal-audit/contract" }
    }
  });
  assert.equal(readUnbound.error.code, -32002);
  assert.equal(readUnbound.error.data.code, CODES.SQLAPI_NOT_FOUND);
  assert.ok(readUnbound.error.data.remediation.remediationHint);
});

test("MCP progressive discovery mode, threshold auto-switch, toolset filter, meta-tools, and direct calls", async () => {
  const { mcp, cred } = await setupEnv();

  // Direct mode by default (2 APIs <= 25)
  const directList = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: { jsonrpc: "2.0", id: 1, method: "tools/list" }
  });
  assert.deepEqual(
    directList.result.tools.map((t) => t.name).sort(),
    ["customer_balances", "order_history"]
  );

  // Toolset domain filter narrows tools/list and resources/list
  const financeTools = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    toolset: "finance",
    message: { jsonrpc: "2.0", id: 2, method: "tools/list" }
  });
  assert.deepEqual(
    financeTools.result.tools.map((t) => t.name),
    ["customer_balances"]
  );
  const financeResources = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    toolset: "finance",
    message: { jsonrpc: "2.0", id: 3, method: "resources/list" }
  });
  assert.deepEqual(
    financeResources.result.resources.map((r) => r.uri),
    ["dataapi://catalog/summary", "dataapi://apis/customer-balances/contract"]
  );

  // Explicit progressive mode OR exceeding progressiveThreshold exposes 3 meta-tools
  const progressiveList = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    discoveryMode: "progressive",
    message: { jsonrpc: "2.0", id: 4, method: "tools/list" }
  });
  assert.deepEqual(
    progressiveList.result.tools.map((t) => t.name),
    ["dataapi_discover_apis", "dataapi_describe_api", "dataapi_invoke_api"]
  );

  const thresholdList = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    progressiveThreshold: 1,
    message: { jsonrpc: "2.0", id: 5, method: "tools/list" }
  });
  assert.deepEqual(
    thresholdList.result.tools.map((t) => t.name),
    ["dataapi_discover_apis", "dataapi_describe_api", "dataapi_invoke_api"]
  );

  // Meta-tools work via tools/call regardless of discoveryMode: discover -> describe -> invoke
  const discovered = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "dataapi_discover_apis", arguments: { query: "balance" } }
    }
  });
  assert.equal(discovered.result.isError, false);
  assert.equal(discovered.result.structuredContent.total, 1);
  assert.equal(discovered.result.structuredContent.apis[0].apiId, "customer-balances");

  const described = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "dataapi_describe_api", arguments: { apiId: "customer-balances" } }
    }
  });
  assert.equal(described.result.isError, false);
  assert.deepEqual(described.result.structuredContent.permittedFields, ["account_id", "balance"]);
  assert.deepEqual(described.result.structuredContent.omittedFields, ["internal_ssn"]);

  const invoked = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    discoveryMode: "progressive",
    message: {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "dataapi_invoke_api",
        arguments: { apiId: "customer-balances", params: { cust_id: "c-1" }, fields: ["balance"] }
      }
    }
  });
  assert.equal(invoked.result.isError, false);
  assert.deepEqual(invoked.result.structuredContent.data, [{ balance: "5000" }]);

  // Direct bound tool name ALSO works while discoveryMode === "progressive"
  const directWhileProgressive = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    discoveryMode: "progressive",
    message: {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "customer_balances", arguments: { cust_id: "c-1" } }
    }
  });
  assert.equal(directWhileProgressive.result.isError, false);
  assert.deepEqual(directWhileProgressive.result.structuredContent.data, [{ account_id: "acc-1", balance: "5000" }]);
});

test("MCP tools/call attaches remediation on errors and forwards agentSessionId, maxResponseBytes, and cursor", async () => {
  const { mcp, cred, store, identity } = await setupEnv();

  // Real execution error: denied field -> carries remediation
  const fieldErr = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "dataapi_invoke_api",
        arguments: {
          apiId: "customer-balances",
          params: { cust_id: "c-1" },
          fields: ["internal_ssn"]
        }
      }
    }
  });
  assert.equal(fieldErr.result.isError, true);
  assert.match(fieldErr.result.content[0].text, /^SQLAPI_FIELD_DENIED: .+ \(Trace: [0-9a-f]+\)$/);
  assert.equal(fieldErr.result.error.code, "SQLAPI_FIELD_DENIED");
  assert.equal(fieldErr.result.error.retry, false);
  assert.equal(fieldErr.result.error.remediation.action, "omit_denied_fields");
  assert.equal(fieldErr.result.error.remediation.retryable, true);
  assert.match(fieldErr.result.error.remediation.remediationHint, /internal_ssn/);

  // Describe unbound API -> SQLAPI_FORBIDDEN with remediation
  const describeUnbound = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "dataapi_describe_api", arguments: { apiId: "internal-audit" } }
    }
  });
  assert.equal(describeUnbound.result.isError, true);
  assert.equal(describeUnbound.result.error.code, "SQLAPI_FORBIDDEN");
  assert.equal(describeUnbound.result.error.remediation.action, "request_access_binding");

  // Verify forwarding of agentSessionId, maxResponseBytes, and cursor via spy execution
  const capturedCalls = [];
  const spyMcp = createMcpService({
    store,
    identity,
    execution: {
      async execute(input) {
        capturedCalls.push(input);
        if (input.params && input.params.triggerLoop) {
          throw new KernelError("SQLAPI_LOOP_DETECTED", "Loop detected", { retry: false, windowMs: 10000 });
        }
        return { data: [], meta: { api: input.apiId, traceId: "tr-1" } };
      }
    }
  });

  await spyMcp.handleMessage({
    credentialToken: cred.rawSecret,
    agentSessionId: "sess-xyz",
    maxResponseBytes: 4096,
    message: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "customer_balances",
        arguments: { cust_id: "c-1", cursor: "b2Zmc2V0LTE=", fields: ["balance"] }
      }
    }
  });

  await spyMcp.handleMessage({
    credentialToken: cred.rawSecret,
    agentSessionId: "sess-xyz",
    maxResponseBytes: 4096,
    message: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "dataapi_invoke_api",
        arguments: {
          apiId: "order-history",
          params: { cust_id: "c-1" },
          fields: ["order_id"],
          cursor: "b2Zmc2V0LTI=",
          maxResponseBytes: 1024
        }
      }
    }
  });

  assert.equal(capturedCalls.length, 2);
  assert.equal(capturedCalls[0].apiId, "customer-balances");
  assert.equal(capturedCalls[0].agentSessionId, "sess-xyz");
  assert.equal(capturedCalls[0].maxResponseBytes, 4096);
  assert.equal(capturedCalls[0].cursor, "b2Zmc2V0LTE=");
  assert.deepEqual(capturedCalls[0].params, { cust_id: "c-1" });

  assert.equal(capturedCalls[1].apiId, "order-history");
  assert.equal(capturedCalls[1].agentSessionId, "sess-xyz");
  assert.equal(capturedCalls[1].maxResponseBytes, 1024);
  assert.equal(capturedCalls[1].cursor, "b2Zmc2V0LTI=");

  // Loop error gets remediation
  const loopErr = await spyMcp.handleMessage({
    credentialToken: cred.rawSecret,
    agentSessionId: "sess-xyz",
    message: {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "customer_balances", arguments: { triggerLoop: true } }
    }
  });
  assert.equal(loopErr.result.isError, true);
  assert.equal(loopErr.result.error.code, "SQLAPI_LOOP_DETECTED");
  assert.equal(loopErr.result.error.remediation.action, "stop_and_change_strategy");
  assert.equal(loopErr.result.error.remediation.retryable, false);
});

test("official 2026-07-28 MCP SDK client can list and read catalog resources over HTTP", async () => {
  const sdkPath = path.join(__dirname, "..", "..", "tools", "mcp-client", "node_modules", "@modelcontextprotocol", "client");
  const sdk = require(sdkPath);

  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0, "127.0.0.1");
  let client = null;
  try {
    await server.identity.createAccount({ id: "res-admin", name: "Res Admin", roles: [ROLES.PLATFORM_ADMIN] });
    await server.datasources.register({ id: "pg-main", name: "Main" });
    mockPg.seedMockTable("pg-main", "accounts", [{ account_id: "acc-1", balance: "5000" }]);
    const proposed = await server.publication.propose({
      apiId: "sdk-balances",
      definition: {
        api: {
          name: "SDK Balances",
          description: "Balances for the SDK client",
          operation: "SELECT",
          method: "GET",
          path: "/sdk/balances",
          dataSource: "pg-main",
          limits: { timeoutMs: 3000, maxRows: 100 }
        },
        sql: "SELECT account_id, balance FROM accounts",
        params: [],
        fields: [
          { name: "account_id", type: "STRING", permission: "Allowed" },
          { name: "balance", type: "NUMERIC", permission: "Allowed" }
        ]
      },
      proposedBy: { id: "res-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
    });
    await server.publication.activate({
      candidateId: proposed.candidate.id,
      actor: { id: "res-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
    });
    const consumer = await server.identity.createConsumer({ id: "res-agent", name: "Res Agent", kind: "agent", team: "default" });
    const cred = await server.identity.issueConsumerCredential(consumer.id, { name: "Res Key" });
    await server.store.bindings.create({
      consumerId: consumer.id,
      apiId: "sdk-balances",
      environment: "prod",
      allowedFields: ["account_id", "balance"],
      rateLimitPerMin: 100,
      approvedBy: "res-admin"
    });

    const transport = new sdk.StreamableHTTPClientTransport(new URL(`${running.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${cred.rawSecret}` } }
    });
    client = new sdk.Client(
      { name: "dataapi-resource-sdk-test", version: "1.0.0" },
      { capabilities: {}, versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(transport);
    assert.deepEqual(client.getServerCapabilities().resources, { listChanged: true });

    const listed = await client.listResources();
    assert.deepEqual(
      listed.resources.map((r) => r.uri),
      ["dataapi://catalog/summary", "dataapi://apis/sdk-balances/contract"]
    );

    const readSummary = await client.readResource({ uri: "dataapi://catalog/summary" });
    const summaryPayload = JSON.parse(readSummary.contents[0].text);
    assert.equal(summaryPayload.total, 1);
    assert.equal(summaryPayload.apis[0].apiId, "sdk-balances");

    const readContract = await client.readResource({ uri: "dataapi://apis/sdk-balances/contract" });
    const contractPayload = JSON.parse(readContract.contents[0].text);
    assert.deepEqual(contractPayload.permittedFields, ["account_id", "balance"]);
  } finally {
    if (client) await client.close().catch(() => {});
    await server.close();
  }
});
