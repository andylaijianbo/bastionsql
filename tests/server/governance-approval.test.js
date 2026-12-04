"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const gov = require("../../src/server/governance");

const FIXTURES = path.join(__dirname, "..", "fixtures", "governance");

function activeRelease() {
  return {
    releaseNo: 3,
    definitionHash: "sha256:base",
    environment: "prod",
    definition: {
      api: {
        name: "Customer balances",
        description: "d",
        operation: "SELECT",
        method: "GET",
        path: "/customers/balances",
        dataSource: "pg-payments",
        limits: { timeoutMs: 3000, maxRows: 1000 }
      },
      sql: "SELECT account_id, balance FROM accounts",
      params: [],
      fields: [
        { name: "account_id", type: "UUID", permission: "Allowed" },
        { name: "balance", type: "NUMERIC", permission: "Allowed" }
      ]
    }
  };
}

function candidate(overrides = {}) {
  return {
    id: "cand-1",
    apiId: "customer-balances",
    ownerTeam: "payments",
    definitionHash: "sha256:cand1",
    baseReleaseNo: 3,
    proposedBy: "alice",
    environment: "prod",
    policyHash: gov.loadPolicy(null).hash,
    api: {
      name: "Customer balances",
      description: "d",
      operation: "SELECT",
      method: "POST",
      path: "/customers/balances",
      dataSource: "pg-analytics",
      limits: { timeoutMs: 3000, maxRows: 1000 }
    },
    params: [],
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed" }
    ],
    analysis: { isReadOnly: true, tables: ["accounts"] },
    ...overrides
  };
}

const BINDINGS = [{ id: "bind-1", apiId: "customer-balances", consumerId: "app-1", environment: "prod" }];

function approval(overrides = {}) {
  return {
    id: "appr-1",
    candidateId: "cand-1",
    reviewer: "bob",
    role: ROLES.API_ADMIN,
    team: "payments",
    status: "active",
    decision: "approve",
    definitionHash: "sha256:cand1",
    policyHash: gov.loadPolicy(null).hash,
    environment: "prod",
    baseReleaseNo: 3,
    satisfiedRules: [],
    ...overrides
  };
}

function actorDirectory(entries) {
  const map = new Map(entries.map((e) => [e.id, e]));
  return (id) => map.get(id) || null;
}

test("approval: two rules require their distinct role holders and become satisfied", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: candidate(),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", role: ROLES.API_ADMIN, satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, satisfiedRules: ["R4"] })
    ],
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "active" }
    ])
  });

  assert.equal(result.satisfied, true);
  assert.equal(result.policyHash, policy.hash);
  assert.deepEqual(
    result.requirements.map((r) => `${r.ruleId}:${r.requiredRole}:${r.requiredCount}`).sort(),
    [`R3:${ROLES.API_ADMIN}:1`, `R4:${ROLES.PLATFORM_ADMIN}:1`]
  );
  assert.ok(Object.isFrozen(result));
});

test("approval: one approval cannot cover a requirement that needs two distinct actors", () => {
  const policy = gov.loadPolicyFile(path.join(FIXTURES, "policy-example.yaml"));
  const result = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", role: ROLES.API_ADMIN, policyHash: policy.hash, satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, policyHash: policy.hash, satisfiedRules: ["R4"] })
    ],
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "active" }
    ])
  });

  assert.equal(result.satisfied, false);
  const r4 = result.requirements.find((r) => r.ruleId === "R4");
  assert.equal(r4.requiredCount, 2);
  assert.equal(r4.satisfiedBy.length, 1);
  assert.equal(r4.missingCount, 1);
  assert.ok(result.reasons.some((r) => r.code === CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL));
});

test("approval: the same actor approving twice only counts once for one requirement", () => {
  const policy = gov.normalizePolicy({
    version: "1",
    rules: [{ id: "R3", requiredRole: ROLES.API_ADMIN, requiredCount: 2 }]
  });
  const result = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", role: ROLES.API_ADMIN, policyHash: policy.hash, satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "charlie", role: ROLES.API_ADMIN, policyHash: policy.hash, satisfiedRules: ["R3"] })
    ],
    actorDirectory: actorDirectory([{ id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" }])
  });

  assert.equal(result.satisfied, false);
  const r3 = result.requirements.find((r) => r.ruleId === "R3");
  assert.deepEqual(r3.satisfiedBy, ["charlie"]);
});

test("approval: the proposer can never approve their own candidate", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: candidate({ proposedBy: "alice", policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [approval({ id: "a1", reviewer: "alice", role: ROLES.API_ADMIN, satisfiedRules: ["R3"] })],
    actorDirectory: actorDirectory([{ id: "alice", roles: [ROLES.API_ADMIN], team: "payments", status: "active" }])
  });

  assert.equal(result.satisfied, false);
  assert.ok(result.reasons.some((r) => r.code === CODES.SQLAPI_SELF_APPROVAL));
  assert.equal(result.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_SELF_APPROVAL);
});

test("approval: approvals recorded under a different policy hash are stale", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", policyHash: "sha256:old-policy", satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, satisfiedRules: ["R4"] })
    ],
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "active" }
    ])
  });

  assert.equal(result.satisfied, false);
  assert.equal(result.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_APPROVAL_STALE);
});

test("approval: approvals for another definition hash are stale", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", definitionHash: "sha256:other", satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, satisfiedRules: ["R4"] })
    ],
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "active" }
    ])
  });

  assert.equal(result.satisfied, false);
  assert.equal(result.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_APPROVAL_STALE);
});

test("approval: a stale base release invalidates all approvals", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: candidate({ baseReleaseNo: 2, policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, satisfiedRules: ["R4"] })
    ],
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "active" }
    ])
  });

  assert.equal(result.satisfied, false);
  assert.ok(result.reasons.some((r) => r.code === CODES.SQLAPI_RELEASE_BASE_STALE));
});

test("approval: an invalid environment is rejected", () => {
  const policy = gov.loadPolicy(null);
  assert.throws(
    () =>
      gov.verifyApprovals({
        candidate: candidate(),
        activeRelease: activeRelease(),
        bindings: BINDINGS,
        policy,
        environment: "staging",
        approvals: [],
        actorDirectory: () => null
      }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
  );
});

test("approval: reviewers with removed roles or deactivated accounts do not count", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, satisfiedRules: ["R4"] })
    ],
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.REVIEWER], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "disabled" }
    ])
  });

  assert.equal(result.satisfied, false);
  assert.equal(result.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);
  assert.equal(result.rejectedApprovals.find((a) => a.id === "a2").reason, CODES.SQLAPI_FORBIDDEN);
});

test("approval: a reviewer outside the owning team cannot approve unless they hold an admin role", () => {
  const policy = gov.loadPolicy(null);
  const candidateWithSensitiveField = candidate({
    policyHash: policy.hash,
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ]
  });
  const result = gov.verifyApprovals({
    candidate: candidateWithSensitiveField,
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [approval({ id: "a1", reviewer: "charlie", role: ROLES.REVIEWER, satisfiedRules: ["R2"] })],
    actorDirectory: actorDirectory([{ id: "charlie", roles: [ROLES.REVIEWER], team: "other-team", status: "active" }])
  });

  assert.equal(result.satisfied, false);
  assert.equal(result.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);
});

test("approval: verifyApprovals does not mutate the approvals input and freezes output", () => {
  const policy = gov.loadPolicy(null);
  const approvals = [
    approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] }),
    approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, satisfiedRules: ["R4"] })
  ];
  const snapshot = JSON.stringify(approvals);
  const result = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals,
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "active" }
    ])
  });
  assert.equal(JSON.stringify(approvals), snapshot);
  assert.ok(Object.isFrozen(result.requirements[0]));
});

test("approval: environment-scoped extra rules apply only in their environment", () => {
  const policy = gov.loadPolicyFile(path.join(FIXTURES, "policy-example.yaml"));
  const prod = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [],
    actorDirectory: () => null
  });
  const dev = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash, environment: "dev" }),
    activeRelease: { ...activeRelease(), environment: "dev" },
    bindings: BINDINGS,
    policy,
    environment: "dev",
    approvals: [],
    actorDirectory: () => null
  });
  const prodRules = prod.requirements.map((r) => r.ruleId);
  const devRules = dev.requirements.map((r) => r.ruleId);
  assert.ok(prodRules.includes("ENT-PROD-DATASOURCE-REVIEW"));
  assert.ok(!devRules.includes("ENT-PROD-DATASOURCE-REVIEW"));
});

test("approval: a write candidate stays blocked and can never be approved away", () => {
  const policy = gov.loadPolicy(null);
  const writeCandidate = candidate({
    policyHash: policy.hash,
    analysis: { isReadOnly: false, tables: ["accounts"] }
  });
  const evaluation = gov.evaluatePolicy({
    candidate: writeCandidate,
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod"
  });
  assert.equal(evaluation.blocking, true);
  assert.ok(evaluation.matchedRules.some((r) => r.id === "R1" && r.outcome === "Block"));

  const result = gov.verifyApprovals({
    candidate: writeCandidate,
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] }),
      approval({ id: "a2", reviewer: "dave", role: ROLES.PLATFORM_ADMIN, satisfiedRules: ["R4"] })
    ],
    actorDirectory: actorDirectory([
      { id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" },
      { id: "dave", roles: [ROLES.PLATFORM_ADMIN], team: "platform", status: "active" }
    ])
  });
  assert.equal(result.satisfied, false);
  assert.equal(result.blocking, true);
  assert.ok(result.reasons.some((r) => r.code === CODES.SQLAPI_SQL_REJECTED));
});

test("policy: evaluatePolicy output is frozen and the candidate is not mutated", () => {
  const policy = gov.loadPolicy(null);
  const cand = candidate({ policyHash: policy.hash });
  const snapshot = JSON.stringify(cand);
  const evaluation = gov.evaluatePolicy({
    candidate: cand,
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod"
  });
  assert.equal(JSON.stringify(cand), snapshot);
  assert.ok(Object.isFrozen(evaluation));
  assert.ok(Object.isFrozen(evaluation.matchedRules));
  assert.equal(evaluation.policyVersion, policy.version);
  assert.equal(evaluation.policyHash, policy.hash);
});

test("approval: without a current actor snapshot every approval is rejected", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] })]
  });
  assert.equal(result.satisfied, false);
  assert.equal(result.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);
});

test("approval: an asynchronous actor resolver is rejected", () => {
  const policy = gov.loadPolicy(null);
  assert.throws(
    () =>
      gov.verifyApprovals({
        candidate: candidate({ policyHash: policy.hash }),
        activeRelease: activeRelease(),
        bindings: BINDINGS,
        policy,
        environment: "prod",
        approvals: [approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] })],
        actorDirectory: async () => ({ id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" })
      }),
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
  );
});

test("approval: a deleted account, unknown status, or missing team is rejected", () => {
  const policy = gov.loadPolicy(null);
  const baseArgs = {
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] })]
  };

  const deleted = gov.verifyApprovals({ ...baseArgs, actorDirectory: actorDirectory([]) });
  assert.equal(deleted.satisfied, false);
  assert.equal(deleted.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);

  const noStatus = gov.verifyApprovals({
    ...baseArgs,
    actorDirectory: () => ({ id: "charlie", roles: [ROLES.API_ADMIN], team: "payments" })
  });
  assert.equal(noStatus.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);

  const noTeam = gov.verifyApprovals({
    ...baseArgs,
    actorDirectory: () => ({ id: "charlie", roles: [ROLES.API_ADMIN], status: "active" })
  });
  assert.equal(noTeam.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);
});

test("approval: api-admin cannot cross teams but platform-admin is global", () => {
  const policy = gov.loadPolicy(null);
  const args = {
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] })]
  };

  const crossTeamAdmin = gov.verifyApprovals({
    ...args,
    actorDirectory: () => ({ id: "charlie", roles: [ROLES.API_ADMIN], team: "other-team", status: "active" })
  });
  assert.equal(crossTeamAdmin.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);

  const globalAdmin = gov.verifyApprovals({
    ...args,
    actorDirectory: () => ({ id: "charlie", roles: [ROLES.PLATFORM_ADMIN], team: "other-team", status: "active" })
  });
  assert.ok(!globalAdmin.rejectedApprovals.some((a) => a.id === "a1"));
});

test("approval: approvals bound to another candidate, environment, or a missing decision are rejected", () => {
  const policy = gov.loadPolicy(null);
  const baseArgs = {
    candidate: candidate({ policyHash: policy.hash }),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    actorDirectory: actorDirectory([{ id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" }])
  };

  const otherCandidate = gov.verifyApprovals({
    ...baseArgs,
    approvals: [approval({ id: "a1", reviewer: "charlie", candidateId: "cand-other", satisfiedRules: ["R3"] })]
  });
  assert.equal(otherCandidate.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_APPROVAL_STALE);

  const otherEnv = gov.verifyApprovals({
    ...baseArgs,
    approvals: [approval({ id: "a1", reviewer: "charlie", environment: "dev", satisfiedRules: ["R3"] })]
  });
  assert.equal(otherEnv.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_VALIDATION_FAILED);

  const noEnv = gov.verifyApprovals({
    ...baseArgs,
    approvals: [approval({ id: "a1", reviewer: "charlie", environment: undefined, satisfiedRules: ["R3"] })]
  });
  assert.equal(noEnv.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_VALIDATION_FAILED);

  const noDecision = gov.verifyApprovals({
    ...baseArgs,
    approvals: [approval({ id: "a1", reviewer: "charlie", decision: undefined, satisfiedRules: ["R3"] })]
  });
  assert.equal(noDecision.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL);

  const noReviewer = gov.verifyApprovals({
    ...baseArgs,
    approvals: [approval({ id: "a1", reviewer: "", satisfiedRules: ["R3"] })]
  });
  assert.equal(noReviewer.rejectedApprovals.find((a) => a.id === "a1").reason, CODES.SQLAPI_FORBIDDEN);
});

test("approval: a missing proposer or candidate policy hash cannot be skipped", () => {
  const policy = gov.loadPolicy(null);
  const args = {
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [approval({ id: "a1", reviewer: "charlie", satisfiedRules: ["R3"] })],
    actorDirectory: actorDirectory([{ id: "charlie", roles: [ROLES.API_ADMIN], team: "payments", status: "active" }])
  };

  const noProposer = gov.verifyApprovals({
    ...args,
    candidate: candidate({ policyHash: policy.hash, proposedBy: undefined })
  });
  assert.equal(noProposer.satisfied, false);
  assert.ok(noProposer.reasons.some((r) => r.code === CODES.SQLAPI_FORBIDDEN));

  const noPolicyHash = gov.verifyApprovals({
    ...args,
    candidate: candidate({ policyHash: undefined })
  });
  assert.equal(noPolicyHash.satisfied, false);
  assert.ok(noPolicyHash.reasons.some((r) => r.code === CODES.SQLAPI_APPROVAL_STALE));
});
