const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createExecutionService, validateParamValue } = require("../../src/server/execution");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

async function setupSystem() {
  const mockPg = createMockPgAdapter();
  const store = createMemoryStore();
  const identity = createIdentityService(store);
  const pub = createPublicationService(store);
  const datasources = createDataSourceRegistry(store, {
    datasourceAdapters: { postgresql: mockPg }
  });
  const execution = createExecutionService({ store, identity, datasources });

  // 1. Register data source & seed table
  await datasources.register({ id: "pg-payments", name: "Payments DB", dialect: "postgresql" });
  mockPg.seedMockTable("pg-payments", "accounts", [
    { account_id: "acc-101", customer_id: "c-1", customer_tax_id: "TAX-999", balance: "1250.50" },
    { account_id: "acc-102", customer_id: "c-2", customer_tax_id: "TAX-888", balance: "3400.00" }
  ]);

  // 2. Publish SQL API: customer-balances
  const def = {
    api: {
      name: "Customer Balances",
      description: "Customer balance lookup endpoint",
      operation: "SELECT",
      method: "GET",
      path: "/customers/balances",
      dataSource: "pg-payments",
      freshness: "Replicated from ledger every 5 minutes",
      limits: { timeoutMs: 3000, maxRows: 1000 }
    },
    sql: "SELECT account_id, customer_tax_id, balance FROM accounts WHERE customer_id = :cust_id",
    params: [{ name: "cust_id", type: "STRING", required: true, description: "Customer ID" }],
    fields: [
      { name: "account_id", type: "STRING", permission: "Allowed", description: "Account ID" },
      { name: "customer_tax_id", type: "STRING", permission: "Denied", description: "Tax ID" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", description: "Current balance" }
    ]
  };

  const cand = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  await pub.activate({ candidateId: cand.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });

  // 3. Create consumer & issue credential
  const consumer = await identity.createConsumer({ name: "Order Service", kind: "system", team: "order-team" });
  const cred = await identity.issueConsumerCredential(consumer.id, { name: "Prod Key" });

  return { store, identity, pub, datasources, execution, consumer, cred, mockPg };
}

test("M4 acceptance: unauthenticated call throws SQLAPI_UNAUTHENTICATED (401)", async () => {
  const { execution } = await setupSystem();
  await assert.rejects(
    () => execution.execute({ credentialToken: "invalid_secret_key", apiId: "customer-balances" }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_UNAUTHENTICATED
  );
});

test("M4 acceptance: no binding throws SQLAPI_FORBIDDEN (403)", async () => {
  const { execution, cred, store, consumer } = await setupSystem();
  await assert.rejects(
    () => execution.execute({ credentialToken: cred.rawSecret, apiId: "customer-balances" }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN
  );

  // E2: Invocation record must be written for authenticated consumer without binding
  const invs = await store.invocations.list({ consumerId: consumer.id });
  assert.equal(invs.length, 1);
  assert.equal(invs[0].outcome, CODES.SQLAPI_FORBIDDEN);
});

test("M4 acceptance: parameter validation fails on missing required param", async () => {
  const { store, execution, consumer, cred } = await setupSystem();
  await store.bindings.create({
    consumerId: consumer.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id"]
  });

  await assert.rejects(
    () => execution.execute({ credentialToken: cred.rawSecret, apiId: "customer-balances", params: {} }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
  );
});

test("M4 acceptance: field outside binding throws SQLAPI_FIELD_DENIED (403)", async () => {
  const { store, execution, consumer, cred } = await setupSystem();
  // Grant only account_id
  await store.bindings.create({
    consumerId: consumer.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id"]
  });

  // Consumer explicitly asks for customer_tax_id (which is Denied) or balance (which is outside this binding)
  await assert.rejects(
    () =>
      execution.execute({
        credentialToken: cred.rawSecret,
        apiId: "customer-balances",
        requestedFields: ["account_id", "balance"],
        params: { cust_id: "c-1" }
      }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FIELD_DENIED
  );
});

test("M4 acceptance: successful execution projects fields, lists omittedFields, and writes one Invocation Record without values", async () => {
  const { store, execution, consumer, cred } = await setupSystem();
  // Grant account_id and balance
  await store.bindings.create({
    consumerId: consumer.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"]
  });

  const res = await execution.execute({
    credentialToken: cred.rawSecret,
    apiId: "customer-balances",
    params: { cust_id: "c-1" }
  });

  // Verify response
  assert.equal(res.data.length, 1);
  assert.deepEqual(res.data[0], { account_id: "acc-101", balance: "1250.50" });
  assert.equal(res.meta.api, "customer-balances");
  assert.equal(res.meta.release, 1);
  assert.ok(res.meta.omittedFields.includes("customer_tax_id"));
  assert.ok(res.meta.traceId);

  // Verify Invocation Record in store
  const invocations = await store.invocations.list({ apiId: "customer-balances" });
  assert.equal(invocations.length, 1);
  const inv = invocations[0];
  assert.equal(inv.outcome, "OK");
  assert.equal(inv.consumerId, consumer.id);
  assert.equal(inv.rowCount, 1);
  assert.deepEqual(inv.fieldsReturned, ["account_id", "balance"]);
  assert.ok(inv.paramHash.startsWith("hmac-sha256:"));
  // Crucial security requirement: values like "c-1" or account balances MUST NOT appear in the invocation record!
  const recordString = JSON.stringify(inv);
  assert.equal(recordString.includes("1250.50"), false);
  assert.equal(recordString.includes("TAX-999"), false);
});

test("E1: Missing returned column throws SQLAPI_CONTRACT_MISMATCH (500)", async () => {
  const { store, execution, datasources, consumer, cred, mockPg } = await setupSystem();
  await store.bindings.create({
    consumerId: consumer.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"]
  });

  // Re-seed table without the expected "balance" column
  mockPg.seedMockTable("pg-payments", "accounts", [
    { account_id: "acc-101", customer_id: "c-1" } // balance missing!
  ]);

  await assert.rejects(
    () => execution.execute({ credentialToken: cred.rawSecret, apiId: "customer-balances", params: { cust_id: "c-1" } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_CONTRACT_MISMATCH
  );
});

test("E3: Expired binding throws SQLAPI_FORBIDDEN (403)", async () => {
  const { store, execution, consumer, cred } = await setupSystem();
  await store.bindings.create({
    consumerId: consumer.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"],
    expiresAt: new Date(Date.now() - 10000).toISOString() // expired!
  });

  await assert.rejects(
    () => execution.execute({ credentialToken: cred.rawSecret, apiId: "customer-balances", params: { cust_id: "c-1" } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN && err.message.includes("expired")
  );
});

test("E5: Strict UUID validation and typed Enum validation", () => {
  // UUID tests
  const uuidDef = { name: "id", type: "UUID", required: true };
  assert.notEqual(validateParamValue(uuidDef, "not-a-uuid"), null);
  assert.notEqual(validateParamValue(uuidDef, "12345"), null);
  assert.equal(validateParamValue(uuidDef, "550e8400-e29b-41d4-a716-446655440000"), null);

  // Enum tests with numeric types
  const enumDef = { name: "status", type: "INTEGER", enum: [1, 2, 3] };
  assert.equal(validateParamValue(enumDef, "1"), null);
  assert.equal(validateParamValue(enumDef, 2), null);
  assert.notEqual(validateParamValue(enumDef, "9"), null);
});
