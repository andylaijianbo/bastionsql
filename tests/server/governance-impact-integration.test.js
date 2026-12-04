"use strict";

// Change impact analysis exposed through the running service (review-06 §3):
// the approval page reads a real service result, and the result is scoped to
// the owning team (a foreign team cannot read another API's impact).

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createPublicationService } = require("../../src/server/publication");
const { createMemoryStore } = require("../../src/server/store");
const { ROLES } = require("../../src/kernel/roles");

function definition(fields) {
  return {
    api: {
      name: "Orders",
      description: "Orders lookup",
      operation: "SELECT",
      method: "GET",
      path: "/orders",
      dataSource: "pg-main",
      limits: { timeoutMs: 3000, maxRows: 100 }
    },
    sql: "SELECT order_id, amount FROM orders",
    params: [],
    fields
  };
}

const OWNER = { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" };
const ADMIN = { id: "admin-1", roles: [ROLES.PLATFORM_ADMIN], team: "platform" };

async function setup() {
  const store = createMemoryStore();
  await store.datasources.create({ id: "pg-main", name: "Main", dialect: "postgresql" });
  const pub = createPublicationService(store);
  const base = await pub.propose({
    apiId: "orders-api",
    definition: definition([
      { name: "order_id", type: "UUID", permission: "Allowed", description: "id" },
      { name: "amount", type: "NUMERIC", permission: "Allowed", description: "amount" }
    ]),
    proposedBy: OWNER
  });
  await pub.activate({ candidateId: base.candidate.id, actor: ADMIN });
  return { store, pub };
}

test("impact: reports the real field diff against the active release", async () => {
  const { pub } = await setup();
  const change = await pub.propose({
    apiId: "orders-api",
    definition: definition([
      { name: "order_id", type: "UUID", permission: "Allowed", description: "id" },
      { name: "email", type: "STRING", permission: "Allowed", description: "email" }
    ]),
    proposedBy: OWNER
  });

  const impact = await pub.impact({ candidateId: change.candidate.id, actor: OWNER });
  assert.equal(impact.api.id, "orders-api");
  assert.equal(impact.environment, "prod");
  assert.equal(impact.base.releaseNo, 1);
  assert.ok(impact.fields.added.includes("email"), "the new field is reported as added");
  assert.ok(impact.fields.removed.includes("amount"), "the removed field is reported as removed");
  // No bindings exist for this API yet: a truthful zero, not an error.
  assert.equal(impact.bindings.total, 0);
});

test("impact: is scoped to the owning team (a foreign team is refused)", async () => {
  const { pub } = await setup();
  const change = await pub.propose({
    apiId: "orders-api",
    definition: definition([{ name: "order_id", type: "UUID", permission: "Allowed", description: "id" }]),
    proposedBy: OWNER
  });

  await assert.rejects(
    () => pub.impact({ candidateId: change.candidate.id, actor: { id: "rev-x", roles: [ROLES.REVIEWER], team: "team-b" } }),
    /not authorized|FORBIDDEN/i
  );
  // A platform admin may read it.
  const impact = await pub.impact({ candidateId: change.candidate.id, actor: ADMIN });
  assert.equal(impact.api.id, "orders-api");
});
