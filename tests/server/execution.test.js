const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createExecutionService } = require("../../src/server/execution");
const { CODES, KernelError } = require("../../src/kernel/errors");

async function setupSystem() {
  const store = createMemoryStore();
  const identity = createIdentityService(store);
  const pub = createPublicationService(store);
  const datasources = createDataSourceRegistry(store);
  const execution = createExecutionService({ store, identity, datasources });

  // 1. Register data source & seed table
  await datasources.register({ id: "pg-payments", name: "Payments DB", dialect: "postgresql" });
  datasources.seedMockTable("pg-payments", "accounts", [
    { account_id: "acc-101", customer_id: "c-1", customer_tax_id: "TAX-999", balance: "1250.50" },
    { account_id: "acc-102", customer_id: "c-2", customer_tax_id: "TAX-888", balance: "3400.00" }
  ]);

  // 2. Publish SQL API: customer-balances
  const def = {
    api: {
      name: "Customer Balances",
      operation: "SELECT",
      method: "GET",
      path: "/customers/balances",
      dataSource: "pg-payments",
      freshness: "Replicated from ledger every 5 minutes",
      limits: { timeoutMs: 3000, maxRows: 1000 }
    },
    sql: "SELECT account_id, customer_tax_id, balance FROM accounts WHERE customer_id = :cust_id",
    params: [{ name: "cust_id", type: "STRING", required: true }],
    fields: [
      { name: "account_id", type: "STRING", permission: "Allowed" },
      { name: "customer_tax_id", type: "STRING", permission: "Denied" }, // denied by API author
      { name: "balance", type: "NUMERIC", permission: "Allowed" }
    ]
  };

  const cand = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice" } });
  await pub.activate({ candidateId: cand.candidate.id, actor: { id: "alice" } });

  // 3. Create consumer & issue credential
  const consumer = await identity.createConsumer({ name: "Order Service", kind: "system", team: "order-team" });
  const cred = await identity.issueConsumerCredential(consumer.id, { name: "Prod Key" });

  return { store, identity, pub, datasources, execution, consumer, cred };
}

test("M4 acceptance: unauthenticated call throws SQLAPI_UNAUTHENTICATED (401)", async () => {
  const { execution } = await setupSystem();

  await assert.rejects(
    () => execution.execute({ credentialToken: "invalid_key", apiId: "customer-balances" }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_UNAUTHENTICATED
  );
});

test("M4 acceptance: no binding throws SQLAPI_FORBIDDEN (403)", async () => {
  const { execution, cred } = await setupSystem();

  await assert.rejects(
    () => execution.execute({ credentialToken: cred.rawSecret, apiId: "customer-balances" }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN
  );
});

test("M4 acceptance: parameter validation fails on missing required param", async () => {
  const { store, execution, consumer, cred } = await setupSystem();
  await store.bindings.create({
    consumerId: consumer.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"]
  });

  await assert.rejects(
    () => execution.execute({ credentialToken: cred.rawSecret, apiId: "customer-balances", params: {} }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PARAM_INVALID
  );
});

test("M4 acceptance: field outside binding throws SQLAPI_FIELD_DENIED (403)", async () => {
  const { store, execution, consumer, cred } = await setupSystem();
  // Grant only account_id to this consumer
  await store.bindings.create({
    consumerId: consumer.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id"]
  });

  await assert.rejects(
    () =>
      execution.execute({
        credentialToken: cred.rawSecret,
        apiId: "customer-balances",
        params: { cust_id: "c-1" },
        requestedFields: ["account_id", "balance"] // balance is not in binding!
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
