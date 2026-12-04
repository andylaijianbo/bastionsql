"use strict";

// Regression tests for review 40: current-actor binding, object binding, and
// the impact allow-lists. Kept in its own file so the independent module can
// point at the exact review it answers.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const gov = require("../../src/server/governance");

function activeRelease() {
  return {
    releaseNo: 3,
    definitionHash: "sha256:base",
    environment: "prod",
    definition: {
      api: {
        name: "Balances",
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

const BINDINGS = [{ id: "bind-1", apiId: "customer-balances", consumerId: "app-1", environment: "prod" }];

function sensitiveCandidate(overrides = {}) {
  return {
    id: "c1",
    apiId: "customer-balances",
    ownerTeam: "t1",
    definitionHash: "sha256:cand1",
    baseReleaseNo: 3,
    proposedBy: "alice",
    environment: "prod",
    policyHash: gov.loadPolicy(null).hash,
    api: {
      name: "Balances",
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
      { name: "balance", type: "NUMERIC", permission: "Allowed", sensitive: true }
    ],
    analysis: { isReadOnly: true, tables: ["accounts"] },
    ...overrides
  };
}

test("review40: a historical approval with another candidate id, no environment, and no snapshot cannot satisfy R2", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: sensitiveCandidate(),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      {
        id: "h1",
        candidateId: "other",
        reviewer: "bob",
        role: ROLES.REVIEWER,
        team: "t1",
        status: "active",
        decision: "approve",
        definitionHash: "sha256:cand1",
        policyHash: policy.hash,
        baseReleaseNo: 3
      }
    ]
  });
  assert.equal(result.satisfied, false);
  assert.equal(result.rejectedApprovals.length, 1);
  assert.ok(result.requirements.some((requirement) => requirement.ruleId === "R2"));
  assert.ok(result.requirements.every((requirement) => requirement.satisfied === false));
});

test("review40: a current reviewer with no team cannot satisfy a team-scoped approval", () => {
  const policy = gov.loadPolicy(null);
  const result = gov.verifyApprovals({
    candidate: sensitiveCandidate(),
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    policy,
    environment: "prod",
    approvals: [
      {
        id: "h1",
        candidateId: "c1",
        reviewer: "bob",
        role: ROLES.REVIEWER,
        decision: "approve",
        definitionHash: "sha256:cand1",
        policyHash: policy.hash,
        environment: "prod",
        baseReleaseNo: 3,
        satisfiedRules: ["R2"]
      }
    ],
    actorDirectory: () => ({ id: "bob", roles: [ROLES.REVIEWER], status: "active" })
  });
  assert.equal(result.satisfied, false);
  assert.equal(result.rejectedApprovals.find((approval) => approval.id === "h1").reason, CODES.SQLAPI_FORBIDDEN);
});

test("review40: impact limits are rebuilt so freezing the result cannot freeze or leak the caller's object", () => {
  const callerLimits = { timeoutMs: 5000, maxRows: 1000, password: "leak-me" };
  const candidate = sensitiveCandidate({ api: { ...sensitiveCandidate().api, limits: callerLimits } });
  const result = gov.analyzeImpact({
    candidate,
    activeRelease: activeRelease(),
    bindings: BINDINGS,
    consumers: [],
    environment: "prod"
  });
  assert.equal(Object.isFrozen(callerLimits), false);
  assert.deepEqual(result.limits.to, { timeoutMs: 5000, maxRows: 1000 });
  assert.equal(JSON.stringify(result).includes("leak-me"), false);
  assert.equal(result.limits.to.password, undefined);
});
