const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createMemoryStore } = require("../../src/server/store");
const { createPublicationService } = require("../../src/server/publication");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

function sampleDefinition(overrides = {}) {
  return {
    api: {
      name: "Customer balances",
      description: "Customer balance lookup endpoint",
      operation: "SELECT",
      method: "GET",
      path: "/customers/balances",
      dataSource: "pg-payments",
      owner: "payments-team",
      limits: { timeoutMs: 3000, maxRows: 1000 },
      ...overrides.api
    },
    sql: overrides.sql || "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id",
    params: overrides.params || [{ name: "cust_id", type: "UUID", required: true, description: "Customer ID" }],
    fields: overrides.fields || [
      { name: "account_id", type: "UUID", permission: "Allowed", description: "Account identifier" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", description: "Current balance" }
    ]
  };
}

async function setupTest() {
  const store = createMemoryStore();
  await store.datasources.create({
    id: "pg-payments",
    name: "Payments DB",
    dialect: "postgresql"
  });
  await store.datasources.create({
    id: "pg-analytics",
    name: "Analytics DB",
    dialect: "postgresql"
  });
  const pub = createPublicationService(store);
  return { store, pub };
}

test("M2 acceptance: propose candidate is idempotent for identical definition", async () => {
  const { store, pub } = await setupTest();
  const def = sampleDefinition();

  const res1 = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  assert.equal(res1.isIdempotent, false);
  assert.equal(res1.candidate.state, "Ready");

  const res2 = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  assert.equal(res2.isIdempotent, true);
  assert.equal(res2.candidate.id, res1.candidate.id);
});

test("M2 acceptance: proposer cannot approve their own candidate (ADR-0019)", async () => {
  const { store, pub } = await setupTest();
  const def = sampleDefinition({
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ]
  });

  const res = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  assert.equal(res.candidate.state, "AwaitingApproval");

  await assert.rejects(
    () => pub.approve({ candidateId: res.candidate.id, reviewer: { id: "alice", roles: ["reviewer"], team: "default" } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_SELF_APPROVAL
  );
});

test("M2 acceptance: approval for hash A does not activate hash B", async () => {
  const { store, pub } = await setupTest();
  const defA = sampleDefinition({
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ]
  });

  const res = await pub.propose({ apiId: "customer-balances", definition: defA, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  await pub.approve({ candidateId: res.candidate.id, reviewer: { id: "bob", roles: ["reviewer"], team: "default" } });

  // Tamper with candidate definition hash in store to simulate hash drift
  await store.candidates.update(res.candidate.id, { definitionHash: "sha256:tampered_hash_b" });

  await assert.rejects(
    () => pub.activate({ candidateId: res.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_APPROVAL_STALE
  );
});

test("activation re-checks the approver's current team, not only the decision snapshot", async () => {
  const { store, pub } = await setupTest();
  const def = sampleDefinition({
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ]
  });

  await store.accounts.create({ id: "bob", name: "Bob", team: "default", roles: [ROLES.REVIEWER], status: "active" });
  const res = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  await pub.approve({ candidateId: res.candidate.id, reviewer: { id: "bob", roles: ["reviewer"], team: "default" } });

  // The reviewer moves to another team after approving. The approval was
  // granted inside the owning team, so it no longer counts.
  await store.accounts.update("bob", { team: "another-team" });
  await assert.rejects(
    () => pub.activate({ candidateId: res.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL
  );

  // Returning to the owning team restores eligibility: the check is on the
  // current record, not a permanent disqualification.
  await store.accounts.update("bob", { team: "default" });
  const release = await pub.activate({ candidateId: res.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });
  assert.equal(release.releaseNo, 1);
});

test("M2 acceptance: stale base release candidate activation is rejected", async () => {
  const { store, pub } = await setupTest();
  const def = sampleDefinition();

  // Candidate 1 (baseReleaseNo: 0)
  const cand1 = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  // Candidate 2 (baseReleaseNo: 0)
  const def2 = sampleDefinition({ sql: "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id AND active = true" });
  const cand2 = await pub.propose({ apiId: "customer-balances", definition: def2, proposedBy: { id: "bob", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });

  // Activate Candidate 1 -> creates release 1
  await pub.activate({ candidateId: cand1.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });
  const active = await store.releases.getActive("customer-balances");
  assert.equal(active.releaseNo, 1);

  // Now Candidate 2's base release (0) is stale because active release is now 1!
  await assert.rejects(
    () => pub.activate({ candidateId: cand2.candidate.id, actor: { id: "bob", roles: [ROLES.PLATFORM_ADMIN] } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_RELEASE_BASE_STALE
  );

  const updatedCand2 = await store.candidates.get(cand2.candidate.id);
  assert.equal(updatedCand2.state, "Stale");
});

test("M2 acceptance: rollback re-points active release and editing draft does not change release", async () => {
  const { store, pub } = await setupTest();

  // Publish Release 1
  const def1 = sampleDefinition();
  const cand1 = await pub.propose({ apiId: "customer-balances", definition: def1, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  const rel1 = await pub.activate({ candidateId: cand1.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });
  assert.equal(rel1.releaseNo, 1);

  // Publish Release 2
  const def2 = sampleDefinition({ sql: "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id AND active = true" });
  const cand2 = await pub.propose({ apiId: "customer-balances", definition: def2, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  const rel2 = await pub.activate({ candidateId: cand2.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });
  assert.equal(rel2.releaseNo, 2);

  // Rollback to Release 1
  const rollRes = await pub.rollback({ apiId: "customer-balances", toReleaseNo: 1, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });
  assert.equal(rollRes.activeReleaseNo, 1);

  const currentActive = await store.releases.getActive("customer-balances");
  assert.equal(currentActive.releaseNo, 1);
  assert.equal(currentActive.definition.sql, def1.sql);

  // Editing a new candidate or external files has zero impact on the active release
  await pub.propose({ apiId: "customer-balances", definition: sampleDefinition({ sql: "SELECT 999" }), proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  const stillActive = await store.releases.getActive("customer-balances");
  assert.equal(stillActive.releaseNo, 1);
  assert.equal(stillActive.definition.sql, def1.sql);
});

test("P1-1: Multi-rule approval requires distinct roles before Ready", async () => {
  const { store, pub } = await setupTest();

  // Set up active release with active binding
  const baseDef = sampleDefinition();
  const baseCand = await pub.propose({ apiId: "multi-rule-api", definition: baseDef, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  await pub.activate({ candidateId: baseCand.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });
  await store.bindings.create({ id: "bind-1", apiId: "multi-rule-api", consumerId: "app-1", environment: "prod" });

  // New definition triggers R3 (method change with bindings, requires api-admin) + R4 (dataSource change, requires platform-admin)
  const newDef = sampleDefinition({
    api: { method: "POST", dataSource: "pg-analytics" }
  });

  const candRes = await pub.propose({ apiId: "multi-rule-api", definition: newDef, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  assert.equal(candRes.candidate.state, "AwaitingApproval");

  // Reviewer with only "reviewer" role has no matching rule
  await assert.rejects(
    () => pub.approve({ candidateId: candRes.candidate.id, reviewer: { id: "bob", roles: ["reviewer"], team: "default" } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN
  );

  // Reviewer with "api-admin" approves R3
  const appr1 = await pub.approve({ candidateId: candRes.candidate.id, reviewer: { id: "charlie", roles: ["api-admin"], team: "default" } });
  assert.equal(appr1.candidateState, "AwaitingApproval"); // Not Ready yet, still needs platform-admin for R4!

  // Reviewer with "platform-admin" approves R4
  const appr2 = await pub.approve({ candidateId: candRes.candidate.id, reviewer: { id: "dave", roles: ["platform-admin"], team: "default" } });
  assert.equal(appr2.candidateState, "Ready"); // All required rules satisfied!
});

test("P1-3: Rollback to release with newly exposed sensitive fields throws SQLAPI_PUBLISH_NEEDS_APPROVAL", async () => {
  const { store, pub } = await setupTest();

  // Release 1: has sensitive balance exposed
  const def1 = sampleDefinition({
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ]
  });
  const cand1 = await pub.propose({ apiId: "rb-risk-api", definition: def1, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  await pub.approve({ candidateId: cand1.candidate.id, reviewer: { id: "bob", roles: ["reviewer"], team: "default" } });
  await pub.activate({ candidateId: cand1.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });

  // Release 2: removes sensitive balance (only account_id exposed)
  const def2 = sampleDefinition({
    sql: "SELECT account_id FROM accounts WHERE customer_id = :cust_id",
    fields: [{ name: "account_id", type: "UUID", permission: "Allowed" }]
  });
  const cand2 = await pub.propose({ apiId: "rb-risk-api", definition: def2, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  await pub.activate({ candidateId: cand2.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });

  // Attempt rollback to Release 1: introduces sensitive balance field not in Release 2!
  await assert.rejects(
    () => pub.rollback({ apiId: "rb-risk-api", toReleaseNo: 1, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL
  );

  // Attempt rollback to currently active release (Release 2) throws validation error
  await assert.rejects(
    () => pub.rollback({ apiId: "rb-risk-api", toReleaseNo: 2, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
  );
});

test("P1-5: Propose missing api.description throws SQLAPI_DEFINITION_INVALID", async () => {
  const { store, pub } = await setupTest();
  const def = sampleDefinition();
  delete def.api.description;

  await assert.rejects(
    () => pub.propose({ apiId: "missing-desc", definition: def, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DEFINITION_INVALID && err.message.includes("api.description")
  );
});

test("P1-6: Activate throws SQLAPI_ROUTE_CONFLICT when route is already active", async () => {
  const { store, pub } = await setupTest();

  // API 1 with GET /customers/balances
  const def1 = sampleDefinition();
  const cand1 = await pub.propose({ apiId: "api-one", definition: def1, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });
  await pub.activate({ candidateId: cand1.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });

  // API 2 with identical GET /customers/balances route
  const def2 = sampleDefinition({
    api: { name: "API Two", path: "/customers/balances" }
  });
  const cand2 = await pub.propose({ apiId: "api-two", definition: def2, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });

  await assert.rejects(
    () => pub.activate({ candidateId: cand2.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_ROUTE_CONFLICT
  );
});

test("P1-6: Activating a candidate marks other open candidates as Stale", async () => {
  const { store, pub } = await setupTest();

  const def1 = sampleDefinition();
  const cand1 = await pub.propose({ apiId: "stale-check-api", definition: def1, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });

  const def2 = sampleDefinition({ sql: "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id AND active = false" });
  const cand2 = await pub.propose({ apiId: "stale-check-api", definition: def2, proposedBy: { id: "alice", roles: [ROLES.PLATFORM_ADMIN], team: "default" } });

  assert.equal(cand1.candidate.state, "Ready");
  assert.equal(cand2.candidate.state, "Ready");

  await pub.activate({ candidateId: cand1.candidate.id, actor: { id: "alice", roles: [ROLES.PLATFORM_ADMIN] } });

  const updatedCand2 = await store.candidates.get(cand2.candidate.id);
  assert.equal(updatedCand2.state, "Stale");
});
