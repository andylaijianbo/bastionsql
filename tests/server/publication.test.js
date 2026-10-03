const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { CODES, KernelError } = require("../../src/kernel/errors");

function sampleDefinition(overrides = {}) {
  return {
    api: {
      name: "Customer balances",
      operation: "SELECT",
      method: "GET",
      path: "/customers/balances",
      dataSource: "pg-payments",
      owner: "payments-team",
      limits: { timeoutMs: 3000, maxRows: 1000 },
      ...overrides.api
    },
    sql: overrides.sql || "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id",
    params: overrides.params || [{ name: "cust_id", type: "UUID", required: true }],
    fields: overrides.fields || [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed" }
    ]
  };
}

test("M2 acceptance: propose candidate is idempotent for identical definition", async () => {
  const store = createMemoryStore();
  const pub = createPublicationService(store);
  const def = sampleDefinition();

  const res1 = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice" } });
  assert.equal(res1.isIdempotent, false);
  assert.equal(res1.candidate.state, "Ready");

  const res2 = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice" } });
  assert.equal(res2.isIdempotent, true);
  assert.equal(res2.candidate.id, res1.candidate.id);
});

test("M2 acceptance: proposer cannot approve their own candidate (ADR-0019)", async () => {
  const store = createMemoryStore();
  const pub = createPublicationService(store);
  const def = sampleDefinition({
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ]
  });

  const res = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice" } });
  assert.equal(res.candidate.state, "AwaitingApproval");

  await assert.rejects(
    () => pub.approve({ candidateId: res.candidate.id, reviewer: { id: "alice", roles: ["reviewer"] } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_SELF_APPROVAL
  );
});

test("M2 acceptance: approval for hash A does not activate hash B", async () => {
  const store = createMemoryStore();
  const pub = createPublicationService(store);
  const defA = sampleDefinition({
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ]
  });

  const res = await pub.propose({ apiId: "customer-balances", definition: defA, proposedBy: { id: "alice" } });
  await pub.approve({ candidateId: res.candidate.id, reviewer: { id: "bob", roles: ["reviewer"] } });

  // Tamper with candidate definition hash in store to simulate hash drift
  await store.candidates.update(res.candidate.id, { definitionHash: "sha256:tampered_hash_b" });

  await assert.rejects(
    () => pub.activate({ candidateId: res.candidate.id, actor: { id: "alice" } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_APPROVAL_STALE
  );
});

test("M2 acceptance: stale base release candidate activation is rejected", async () => {
  const store = createMemoryStore();
  const pub = createPublicationService(store);
  const def = sampleDefinition();

  // Candidate 1 (baseReleaseNo: 0)
  const cand1 = await pub.propose({ apiId: "customer-balances", definition: def, proposedBy: { id: "alice" } });
  // Candidate 2 (baseReleaseNo: 0)
  const def2 = sampleDefinition({ sql: "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id AND active = true" });
  const cand2 = await pub.propose({ apiId: "customer-balances", definition: def2, proposedBy: { id: "bob" } });

  // Activate Candidate 1 -> creates release 1
  await pub.activate({ candidateId: cand1.candidate.id, actor: { id: "alice" } });
  const active = await store.releases.getActive("customer-balances");
  assert.equal(active.releaseNo, 1);

  // Now Candidate 2's base release (0) is stale because active release is now 1!
  await assert.rejects(
    () => pub.activate({ candidateId: cand2.candidate.id, actor: { id: "bob" } }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_RELEASE_BASE_STALE
  );

  const updatedCand2 = await store.candidates.get(cand2.candidate.id);
  assert.equal(updatedCand2.state, "Stale");
});

test("M2 acceptance: rollback re-points active release and editing draft does not change release", async () => {
  const store = createMemoryStore();
  const pub = createPublicationService(store);

  // Publish Release 1
  const def1 = sampleDefinition();
  const cand1 = await pub.propose({ apiId: "customer-balances", definition: def1, proposedBy: { id: "alice" } });
  const rel1 = await pub.activate({ candidateId: cand1.candidate.id, actor: { id: "alice" } });
  assert.equal(rel1.releaseNo, 1);

  // Publish Release 2
  const def2 = sampleDefinition({ sql: "SELECT account_id, balance FROM accounts WHERE customer_id = :cust_id AND active = true" });
  const cand2 = await pub.propose({ apiId: "customer-balances", definition: def2, proposedBy: { id: "alice" } });
  const rel2 = await pub.activate({ candidateId: cand2.candidate.id, actor: { id: "alice" } });
  assert.equal(rel2.releaseNo, 2);

  // Rollback to Release 1
  const rollRes = await pub.rollback({ apiId: "customer-balances", toReleaseNo: 1, actor: { id: "alice" } });
  assert.equal(rollRes.activeReleaseNo, 1);

  const currentActive = await store.releases.getActive("customer-balances");
  assert.equal(currentActive.releaseNo, 1);
  assert.equal(currentActive.definition.sql, def1.sql);

  // Editing a new candidate or external files has zero impact on the active release
  await pub.propose({ apiId: "customer-balances", definition: sampleDefinition({ sql: "SELECT 999" }), proposedBy: { id: "alice" } });
  const stillActive = await store.releases.getActive("customer-balances");
  assert.equal(stillActive.releaseNo, 1);
  assert.equal(stillActive.definition.sql, def1.sql);
});
