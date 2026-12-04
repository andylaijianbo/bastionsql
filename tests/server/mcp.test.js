const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { ROLES } = require("../../src/kernel/roles");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createExecutionService } = require("../../src/server/execution");
const { createMcpService } = require("../../src/server/mcp");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

async function setupMcp() {
  const mockPg = createMockPgAdapter();
  const store = createMemoryStore();
  const identity = createIdentityService(store);
  const pub = createPublicationService(store);
  const datasources = createDataSourceRegistry(store, {
    datasourceAdapters: { postgresql: mockPg }
  });
  const execution = createExecutionService({ store, identity, datasources });
  const mcp = createMcpService({ store, identity, execution });

  // Seed DB
  await datasources.register({ id: "pg-main", name: "Main DB" });
  mockPg.seedMockTable("pg-main", "accounts", [
    { account_id: "acc-1", customer_id: "c-1", balance: "5000" }
  ]);

  // Publish API 1: customer-balances
  await pub.propose({
    apiId: "customer-balances",
    definition: {
      api: {
        name: "Customer Balances",
        description: "Fetch customer account ledger balances",
        operation: "SELECT",
        method: "GET",
        path: "/customers/balances",
        dataSource: "pg-main",
        freshness: "5m",
        limits: { timeoutMs: 3000, maxRows: 1000 }
      },
      sql: "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id",
      params: [{ name: "cust_id", type: "STRING", required: true, description: "Customer unique ID" }],
      fields: [
        { name: "account_id", type: "STRING", permission: "Allowed" },
        { name: "balance", type: "NUMERIC", permission: "Allowed" }
      ]
    },
    proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
  }).then((res) => pub.activate({ candidateId: res.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } }));

  // Publish API 2: stock-adjustment (unbound)
  await pub.propose({
    apiId: "stock-adjustment",
    definition: {
      api: {
        name: "Stock Adjustment",
        description: "Stock adjustment lookup",
        method: "GET",
        operation: "SELECT",
        path: "/stock",
        dataSource: "pg-main",
        limits: { timeoutMs: 3000, maxRows: 1000 }
      },
      sql: "SELECT id FROM accounts",
      params: [],
      fields: [{ name: "id", type: "STRING", permission: "Allowed", description: "ID" }]
    },
    proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
  }).then((res) => pub.activate({ candidateId: res.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } }));

  // Consumer Agent
  const agent = await identity.createConsumer({ name: "Support Agent", kind: "agent", responsiblePerson: "alice" });
  const cred = await identity.issueConsumerCredential(agent.id, { name: "Agent Key" });

  return { store, mcp, agent, cred };
}

test("M5 acceptance: tools/list shows only APIs with active Access Bindings", async () => {
  const { store, mcp, agent, cred } = await setupMcp();

  // Initially: no bindings -> tools list is empty
  const initRes = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: { jsonrpc: "2.0", id: 1, method: "tools/list" }
  });
  assert.equal(initRes.result.tools.length, 0);

  // Bind to customer-balances only
  const binding = await store.bindings.create({
    consumerId: agent.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"]
  });

  const listRes = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: { jsonrpc: "2.0", id: 2, method: "tools/list" }
  });

  assert.equal(listRes.result.tools.length, 1);
  const tool = listRes.result.tools[0];
  assert.equal(tool.name, "customer_balances");
  assert.ok(tool.description.includes("Fetch customer account ledger balances"));
  assert.deepEqual(tool.inputSchema.required, ["cust_id"]);
  assert.equal(tool.inputSchema.properties.cust_id.type, "string");
  assert.deepEqual(tool.inputSchema.properties.fields.items.enum, ["account_id", "balance"]);
});

test("M5 acceptance: tools/call executes successfully and returns structuredContent", async () => {
  const { store, mcp, agent, cred } = await setupMcp();
  await store.bindings.create({
    consumerId: agent.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"]
  });

  const callRes = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "customer_balances",
        arguments: { cust_id: "c-1" }
      }
    }
  });

  assert.equal(callRes.result.isError, false);
  assert.ok(callRes.result.structuredContent);
  assert.equal(callRes.result.structuredContent.data.length, 1);
  assert.deepEqual(callRes.result.structuredContent.data[0], { account_id: "acc-1", balance: "5000" });
});

test("M5 acceptance: tool error carries code and traceId", async () => {
  const { store, mcp, agent, cred } = await setupMcp();
  await store.bindings.create({
    consumerId: agent.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id"]
  });

  // Call missing required param 'cust_id'
  const errRes = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "customer_balances",
        arguments: {}
      }
    }
  });

  assert.equal(errRes.result.isError, true);
  assert.equal(errRes.result.error.code, "SQLAPI_PARAM_INVALID");
  assert.ok(errRes.result.error.traceId);
});

test("M5 acceptance: revoking access binding removes tool from tools/list", async () => {
  const { store, mcp, agent, cred } = await setupMcp();
  const binding = await store.bindings.create({
    consumerId: agent.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"]
  });

  // Before revoke: 1 tool
  const list1 = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: { jsonrpc: "2.0", id: 5, method: "tools/list" }
  });
  assert.equal(list1.result.tools.length, 1);

  // Revoke binding
  await store.bindings.update(binding.id, { revokedAt: new Date().toISOString() });

  // After revoke: 0 tools
  const list2 = await mcp.handleMessage({
    credentialToken: cred.rawSecret,
    message: { jsonrpc: "2.0", id: 6, method: "tools/list" }
  });
  assert.equal(list2.result.tools.length, 0);
});
