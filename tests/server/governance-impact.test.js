"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { computeDefinitionHash } = require("../../src/kernel/hash");
const gov = require("../../src/server/governance");

function activeDefinition() {
  return {
    api: {
      name: "Customer balances",
      description: "d",
      operation: "SELECT",
      method: "GET",
      path: "/customers/balances",
      dataSource: "pg-payments",
      ownerTeam: "payments",
      limits: { timeoutMs: 3000, maxRows: 1000 }
    },
    sql: "SELECT account_id, balance, ssn FROM accounts",
    params: [{ name: "cust_id", type: "UUID", required: true }],
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "NUMERIC", permission: "Allowed" },
      { name: "ssn", type: "TEXT", permission: "Denied" }
    ]
  };
}

function candidateDefinition() {
  return {
    api: {
      name: "Customer balances",
      description: "d",
      operation: "SELECT",
      method: "POST",
      path: "/customers/balances",
      dataSource: "pg-analytics",
      ownerTeam: "payments",
      limits: { timeoutMs: 5000, maxRows: 1000 }
    },
    sql: "SELECT account_id, balance, ssn, email FROM accounts",
    params: [
      { name: "cust_id", type: "UUID", required: false },
      { name: "region", type: "TEXT", required: true }
    ],
    fields: [
      { name: "account_id", type: "UUID", permission: "Allowed" },
      { name: "balance", type: "TEXT", permission: "Allowed" },
      { name: "ssn", type: "TEXT", permission: "Allowed" },
      { name: "email", type: "TEXT", permission: "Allowed", sensitive: true }
    ]
  };
}

function bindings() {
  return [
    {
      id: "b1",
      consumerId: "app-1",
      apiId: "customer-balances",
      environment: "prod",
      allowedFields: ["account_id", "balance"],
      rateLimitPerMin: 100,
      expiresAt: "2027-01-01T00:00:00.000Z",
      revokedAt: null,
      tokenHash: "deadbeef00000000",
      connection: "postgres://user:pw@host/db",
      password: "s3cr3t"
    },
    {
      id: "b2",
      consumerId: "app-2",
      apiId: "customer-balances",
      environment: "dev",
      allowedFields: ["account_id", "ssn"],
      revokedAt: "2026-01-01T00:00:00.000Z"
    },
    { id: "b3", consumerId: "app-3", apiId: "customer-balances", environment: "prod" }
  ];
}

function consumers() {
  return [
    { id: "app-1", name: "App One", kind: "system", team: "payments", tokenHash: "aaaabbbb" },
    { id: "app-2", name: "App Two", kind: "system", team: "risk" }
  ];
}

function analyze(overrides = {}) {
  const active = {
    releaseNo: 3,
    definitionHash: computeDefinitionHash(activeDefinition()),
    environment: "prod",
    definition: activeDefinition()
  };
  const cand = {
    apiId: "customer-balances",
    ownerTeam: "payments",
    environment: "prod",
    api: candidateDefinition().api,
    fields: candidateDefinition().fields,
    params: candidateDefinition().params,
    analysis: { isReadOnly: true, tables: ["accounts"] }
  };
  return gov.analyzeImpact({
    candidate: { ...cand, ...(overrides.candidate || {}) },
    activeRelease: overrides.activeRelease === undefined ? active : overrides.activeRelease,
    bindings: overrides.bindings || bindings(),
    consumers: overrides.consumers || consumers(),
    environment: overrides.environment || "prod"
  });
}

test("impact: field, param, route, datasource, and limit changes are reported from the real definition", () => {
  const result = analyze();

  assert.equal(result.environment, "prod");
  assert.equal(result.base.releaseNo, 3);
  assert.equal(result.base.definitionHash, computeDefinitionHash(activeDefinition()));

  assert.deepEqual(result.fields.added, ["email"]);
  assert.deepEqual(result.fields.removed, []);
  assert.deepEqual(result.fields.typeChanged, [{ name: "balance", from: "NUMERIC", to: "TEXT" }]);
  assert.deepEqual(result.fields.permissionChanged, [{ name: "ssn", from: "Denied", to: "Allowed" }]);
  assert.deepEqual(result.fields.newlyExposed, ["ssn"]);
  assert.deepEqual(result.fields.newSensitive, ["email"]);

  assert.deepEqual(result.params.added, ["region"]);
  assert.deepEqual(result.params.removed, []);
  assert.deepEqual(result.params.requiredChanged, [{ name: "cust_id", from: true, to: false }]);

  assert.equal(result.route.methodChanged, true);
  assert.equal(result.route.pathChanged, false);
  assert.deepEqual(result.route.method, { from: "GET", to: "POST" });

  assert.equal(result.datasource.changed, true);
  assert.deepEqual(result.datasource, { changed: true, from: "pg-payments", to: "pg-analytics" });

  assert.equal(result.limits.changed, true);
  assert.deepEqual(result.limits.from, { timeoutMs: 3000, maxRows: 1000 });
  assert.deepEqual(result.limits.to, { timeoutMs: 5000, maxRows: 1000 });
});

test("impact: real bindings and consumers are summarized with environment and revocation state", () => {
  const result = analyze();

  assert.equal(result.bindings.total, 3);
  assert.equal(result.bindings.revoked, 1);
  assert.deepEqual(result.bindings.byEnvironment, { dev: 1, test: 0, prod: 2 });

  const impactedIds = result.bindings.impacted.map((b) => b.id).sort();
  assert.deepEqual(impactedIds, ["b1", "b3"]);

  const impactedConsumers = result.consumers.impacted.map((c) => c.id).sort();
  assert.deepEqual(impactedConsumers, ["app-1", "app-3"]);
  const app1 = result.consumers.impacted.find((c) => c.id === "app-1");
  assert.equal(app1.name, "App One");
  assert.equal(app1.team, "payments");
});

test("impact: secrets never appear in the output", () => {
  const result = analyze();
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("deadbeef"));
  assert.ok(!serialized.includes("s3cr3t"));
  assert.ok(!serialized.includes("postgres://"));
  assert.ok(!serialized.includes("aaaabbbb"));
  assert.ok(!serialized.includes("tokenHash"));
  assert.ok(!serialized.includes("password"));
});

test("impact: a removed field only impacts bindings that expose it", () => {
  const cand = candidateDefinition();
  const result = analyze({
    candidate: {
      api: cand.api,
      fields: cand.fields.filter((f) => f.name !== "balance"),
      params: activeDefinition().params,
      analysis: { isReadOnly: true, tables: ["accounts"] }
    },
    bindings: [
      { id: "keep", consumerId: "app-1", apiId: "customer-balances", environment: "prod", allowedFields: ["account_id"] },
      { id: "hit", consumerId: "app-2", apiId: "customer-balances", environment: "prod", allowedFields: ["balance"] },
      { id: "open", consumerId: "app-3", apiId: "customer-balances", environment: "prod" }
    ],
    consumers: consumers(),
    activeRelease: {
      releaseNo: 3,
      definitionHash: computeDefinitionHash(activeDefinition()),
      environment: "prod",
      definition: {
        ...activeDefinition(),
        api: { ...activeDefinition().api, method: "POST", dataSource: "pg-analytics", limits: { timeoutMs: 5000, maxRows: 1000 } }
      }
    }
  });

  assert.deepEqual(result.fields.removed, ["balance"]);
  const impacted = result.bindings.impacted.map((b) => b.id).sort();
  assert.deepEqual(impacted, ["hit", "open"]);
});

test("impact: output and inputs are immutable", () => {
  const cand = candidateDefinition();
  const limitsInput = { timeoutMs: 5000, maxRows: 1000, password: "limit-secret" };
  const candidateApi = { ...cand.api, limits: limitsInput };
  const bindingInput = bindings();
  const consumerInput = consumers();
  const activeInput = activeDefinition();
  const bindingsSnapshot = JSON.stringify(bindingInput);
  const consumersSnapshot = JSON.stringify(consumerInput);
  const activeSnapshot = JSON.stringify(activeInput);

  const result = gov.analyzeImpact({
    candidate: { apiId: "customer-balances", ownerTeam: "payments", environment: "prod", api: candidateApi, fields: cand.fields, params: cand.params, analysis: { isReadOnly: true, tables: ["accounts"] } },
    activeRelease: { releaseNo: 3, definitionHash: computeDefinitionHash(activeInput), environment: "prod", definition: activeInput },
    bindings: bindingInput,
    consumers: consumerInput,
    environment: "prod"
  });

  assert.equal(JSON.stringify(bindingInput), bindingsSnapshot);
  assert.equal(JSON.stringify(consumerInput), consumersSnapshot);
  assert.equal(JSON.stringify(activeInput), activeSnapshot);
  assert.equal(Object.isFrozen(limitsInput), false);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.fields));
  assert.ok(Object.isFrozen(result.bindings.impacted));
  assert.equal(JSON.stringify(result).includes("limit-secret"), false);
  assert.equal(result.limits.to.password, undefined);
  assert.deepEqual(result.limits.to, { timeoutMs: 5000, maxRows: 1000 });
});

test("impact: a binding without an environment is not treated as matching every environment", () => {
  const cand = candidateDefinition();
  const result = gov.analyzeImpact({
    candidate: { apiId: "customer-balances", ownerTeam: "payments", environment: "prod", api: cand.api, fields: cand.fields, params: cand.params, analysis: { isReadOnly: true, tables: ["accounts"] } },
    activeRelease: { releaseNo: 3, definitionHash: computeDefinitionHash(activeDefinition()), environment: "prod", definition: activeDefinition() },
    bindings: [
      { id: "no-env", consumerId: "app-x", apiId: "customer-balances", allowedFields: ["account_id"] },
      { id: "prod-env", consumerId: "app-1", apiId: "customer-balances", environment: "prod", allowedFields: ["account_id"] }
    ],
    consumers: [{ id: "app-1", name: "App One" }],
    environment: "prod"
  });
  const ids = result.bindings.impacted.map((b) => b.id);
  assert.ok(ids.includes("prod-env"));
  assert.ok(!ids.includes("no-env"));
});

test("impact: an invalid environment is rejected", () => {
  assert.throws(
    () =>
      gov.analyzeImpact({
        candidate: candidateDefinition(),
        activeRelease: { releaseNo: 3, definition: activeDefinition(), environment: "prod" },
        bindings: [],
        consumers: [],
        environment: "staging"
      }),
    /environment/i
  );
});
