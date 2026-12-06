"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { createMemoryStore } = require("../../src/server/store");
const { createPublicationService } = require("../../src/server/publication");
const gov = require("../../src/server/governance");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { computeDefinitionHash } = require("../../src/kernel/hash");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

function baseDef(overrides = {}) {
  return {
    api: {
      name: "Orders lookup",
      description: "Orders lookup endpoint",
      operation: "SELECT",
      method: "GET",
      path: "/orders",
      dataSource: "pg-main",
      limits: { timeoutMs: 3000, maxRows: 100 },
      ...(overrides.api || {})
    },
    sql: overrides.sql || "SELECT order_id, status, amount, secret_note FROM orders WHERE status = :status",
    params: overrides.params || [{ name: "status", type: "TEXT", required: false }],
    fields: overrides.fields || [
      { name: "order_id", type: "UUID", permission: "Allowed" },
      { name: "status", type: "TEXT", permission: "Allowed" },
      { name: "amount", type: "NUMERIC", permission: "Allowed" },
      { name: "secret_note", type: "TEXT", permission: "Denied" }
    ]
  };
}

function makeRelease(def, releaseNo = 1) {
  return {
    releaseNo,
    environment: "prod",
    definitionHash: computeDefinitionHash(def),
    definition: def,
    analysis: { isReadOnly: true, tables: ["orders"] }
  };
}

test("compatibility: classifies non-breaking and zero-binding changes as compatible", () => {
  const active = makeRelease(baseDef());
  const nonBreakingCand = {
    apiId: "orders-api",
    api: baseDef().api,
    params: [{ name: "status", type: "TEXT", required: false }, { name: "region", type: "TEXT", required: false }],
    fields: [...baseDef().fields, { name: "currency", type: "TEXT", permission: "Allowed" }],
    analysis: { isReadOnly: true, tables: ["orders"] }
  };
  const compat = gov.analyzeImpact({
    candidate: nonBreakingCand,
    activeRelease: active,
    bindings: [{ id: "b1", consumerId: "c1", apiId: "orders-api", environment: "prod", allowedFields: ["order_id", "amount"] }],
    consumers: [{ id: "c1", name: "Consumer 1" }],
    environment: "prod"
  });
  assert.equal(compat.compatibility.verdict, "compatible");
  assert.equal(compat.compatibility.breaking, false);
  assert.equal(compat.compatibility.reasons.length, 0);

  // Removing an active field with ZERO bindings stays compatible at deploy time, while still recording structuralChanges
  const removedWithZeroBindings = gov.analyzeImpact({
    candidate: {
      apiId: "orders-api",
      api: baseDef().api,
      params: baseDef().params,
      fields: baseDef().fields.filter((f) => f.name !== "amount"),
      analysis: { isReadOnly: true, tables: ["orders"] }
    },
    activeRelease: active,
    bindings: [],
    consumers: [],
    environment: "prod"
  });
  assert.equal(removedWithZeroBindings.compatibility.verdict, "compatible");
  assert.equal(removedWithZeroBindings.compatibility.structuralChanges.some((c) => c.code === "FIELD_REMOVED"), true);
});

test("compatibility: field removal, denied tightening, required params, and type changes produce exact verdicts", () => {
  const active = makeRelease(baseDef());
  const oneBinding = [{ id: "b1", consumerId: "c1", apiId: "orders-api", environment: "prod", allowedFields: ["order_id", "amount"] }];
  const twoBindings = [
    ...oneBinding,
    { id: "b2", consumerId: "c2", apiId: "orders-api", environment: "prod", allowedFields: ["order_id", "amount"] }
  ];
  const consumers = [{ id: "c1", name: "C1" }, { id: "c2", name: "C2" }];

  // 1 consumer + removed field => migration_required & canEmergencyOverride: true
  const singleRemoved = gov.analyzeImpact({
    candidate: {
      apiId: "orders-api",
      api: baseDef().api,
      params: baseDef().params,
      fields: baseDef().fields.filter((f) => f.name !== "amount"),
      analysis: { isReadOnly: true, tables: ["orders"] }
    },
    activeRelease: active,
    bindings: oneBinding,
    consumers,
    environment: "prod"
  });
  assert.equal(singleRemoved.compatibility.verdict, "migration_required");
  assert.equal(singleRemoved.compatibility.canEmergencyOverride, true);
  assert.equal(singleRemoved.compatibility.reasons[0].code, "FIELD_REMOVED");

  // 2 consumers + removed field => parallel_version_required & canEmergencyOverride: true
  const multiRemoved = gov.analyzeImpact({
    candidate: {
      apiId: "orders-api",
      api: baseDef().api,
      params: baseDef().params,
      fields: baseDef().fields.filter((f) => f.name !== "amount"),
      analysis: { isReadOnly: true, tables: ["orders"] }
    },
    activeRelease: active,
    bindings: twoBindings,
    consumers,
    environment: "prod"
  });
  assert.equal(multiRemoved.compatibility.verdict, "parallel_version_required");
  assert.equal(multiRemoved.compatibility.canEmergencyOverride, true);

  // Tightening Allowed -> Denied => canEmergencyOverride: true
  const deniedField = gov.analyzeImpact({
    candidate: {
      apiId: "orders-api",
      api: baseDef().api,
      params: baseDef().params,
      fields: baseDef().fields.map((f) => (f.name === "amount" ? { ...f, permission: "Denied" } : f)),
      analysis: { isReadOnly: true, tables: ["orders"] }
    },
    activeRelease: active,
    bindings: oneBinding,
    consumers,
    environment: "prod"
  });
  assert.equal(deniedField.compatibility.verdict, "migration_required");
  assert.equal(deniedField.compatibility.canEmergencyOverride, true);
  assert.equal(deniedField.compatibility.reasons[0].code, "FIELD_DENIED");

  // New required parameter (1 consumer) => migration_required & canEmergencyOverride: false
  const newReqParam = gov.analyzeImpact({
    candidate: {
      apiId: "orders-api",
      api: baseDef().api,
      params: [...baseDef().params, { name: "tenant_id", type: "UUID", required: true }],
      fields: baseDef().fields,
      analysis: { isReadOnly: true, tables: ["orders"] }
    },
    activeRelease: active,
    bindings: oneBinding,
    consumers,
    environment: "prod"
  });
  assert.equal(newReqParam.compatibility.verdict, "migration_required");
  assert.equal(newReqParam.compatibility.canEmergencyOverride, false);
  assert.equal(newReqParam.compatibility.reasons.some((r) => r.code === "REQUIRED_PARAM_ADDED"), true);

  // Optional parameter changed to required => migration_required
  const madeRequired = gov.analyzeImpact({
    candidate: {
      apiId: "orders-api",
      api: baseDef().api,
      params: [{ name: "status", type: "TEXT", required: true }],
      fields: baseDef().fields,
      analysis: { isReadOnly: true, tables: ["orders"] }
    },
    activeRelease: active,
    bindings: oneBinding,
    consumers,
    environment: "prod"
  });
  assert.equal(madeRequired.compatibility.verdict, "migration_required");
  assert.equal(madeRequired.compatibility.reasons[0].code, "PARAM_MADE_REQUIRED");

  // Field type change (even 1 consumer) => parallel_version_required & canEmergencyOverride: false
  const fieldTypeChange = gov.analyzeImpact({
    candidate: {
      apiId: "orders-api",
      api: baseDef().api,
      params: baseDef().params,
      fields: baseDef().fields.map((f) => (f.name === "amount" ? { ...f, type: "TEXT" } : f)),
      analysis: { isReadOnly: true, tables: ["orders"] }
    },
    activeRelease: active,
    bindings: oneBinding,
    consumers,
    environment: "prod"
  });
  assert.equal(fieldTypeChange.compatibility.verdict, "parallel_version_required");
  assert.equal(fieldTypeChange.compatibility.canEmergencyOverride, false);
  assert.equal(fieldTypeChange.compatibility.reasons[0].code, "FIELD_TYPE_CHANGED");
});

test("publication + HTTP gate: enforces migrationAck, parallel version block, and authorized emergency revocation", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const listen = await server.listen(0, "127.0.0.1");

  try {
    await server.datasources.register({ id: "pg-main", name: "Main DB" });
    mockPg.seedMockTable("pg-main", "orders", [{ order_id: "o1", status: "paid", amount: 50, secret_note: "top" }]);

    await server.identity.createAccount({ id: "dev-1", name: "Dev", roles: [ROLES.DEVELOPER_OWNER], team: "t" });
    await server.identity.createAccount({ id: "rev-1", name: "Rev", roles: [ROLES.REVIEWER], team: "t" });
    await server.identity.createAccount({ id: "api-admin-1", name: "ApiAdmin", roles: [ROLES.API_ADMIN], team: "t" });
    const devToken = (await server.identity.issueAuthorToken({ accountId: "dev-1" })).rawToken;
    const apiAdminToken = (await server.identity.issueAuthorToken({ accountId: "api-admin-1" })).rawToken;

    const devActor = { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "t" };
    const adminActor = { id: "api-admin-1", roles: [ROLES.API_ADMIN], team: "t" };

    // Release v1 + 1 active consumer binding
    const p1 = await server.publication.propose({ apiId: "orders-compat", definition: baseDef(), proposedBy: devActor });
    await server.publication.activate({ candidateId: p1.candidate.id, actor: adminActor });

    const c1 = await server.identity.createConsumer({ id: "c1", name: "Consumer One", kind: "system", team: "t" });
    await server.store.bindings.create({
      consumerId: c1.id,
      apiId: "orders-compat",
      environment: "prod",
      allowedFields: ["order_id", "status", "amount"],
      rateLimitPerMin: 100
    });

    // 1) Breaking new required parameter for 1 consumer -> SQLAPI_COMPATIBILITY_MIGRATION_REQUIRED (HTTP 409)
    const pReq = await server.publication.propose({
      apiId: "orders-compat",
      definition: baseDef({
        sql: "SELECT order_id, status, amount, secret_note FROM orders WHERE status = :status AND tenant_id = :tenant_id",
        params: [...baseDef().params, { name: "tenant_id", type: "UUID", required: true }]
      }),
      proposedBy: devActor
    });
    await server.publication.approve({ candidateId: pReq.candidate.id, reviewer: adminActor, actor: adminActor });

    // Emergency revocation must be rejected for required param additions
    await assert.rejects(
      () =>
        server.publication.activate({
          candidateId: pReq.candidate.id,
          actor: adminActor,
          emergencyRevocation: { enabled: true, reason: "Emergency security fix for tenant" }
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
    );

    const noAckRes = await fetch(`${listen.url}/manage/candidates/${pReq.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod" })
    });
    assert.equal(noAckRes.status, 409);
    const noAckBody = await noAckRes.json();
    assert.equal(noAckBody.code, CODES.SQLAPI_COMPATIBILITY_MIGRATION_REQUIRED);

    // Succeeds once caller migration is acknowledged
    const ackRes = await fetch(`${listen.url}/manage/candidates/${pReq.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod", compatibilityAck: { acknowledged: true, note: "Consumer updated" } })
    });
    assert.equal(ackRes.status, 200);
    const rel2 = await ackRes.json();
    assert.equal(rel2.compatibilityVerdict, "migration_required");
    assert.equal(rel2.compatibilityOverride.kind, "migration_acknowledged");

    // 2) Field type change -> SQLAPI_COMPATIBILITY_PARALLEL_VERSION_REQUIRED even with compatibilityAck
    const pType = await server.publication.propose({
      apiId: "orders-compat",
      definition: baseDef({
        sql: "SELECT order_id, status, amount, secret_note FROM orders WHERE status = :status AND tenant_id = :tenant_id",
        params: [...baseDef().params, { name: "tenant_id", type: "UUID", required: true }],
        fields: baseDef().fields.map((f) => (f.name === "amount" ? { ...f, type: "TEXT" } : f))
      }),
      proposedBy: devActor
    });
    await server.publication.approve({ candidateId: pType.candidate.id, reviewer: adminActor, actor: adminActor });

    const typeRes = await fetch(`${listen.url}/manage/candidates/${pType.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod", compatibilityAck: true })
    });
    assert.equal(typeRes.status, 409);
    const typeBody = await typeRes.json();
    assert.equal(typeBody.code, CODES.SQLAPI_COMPATIBILITY_PARALLEL_VERSION_REQUIRED);

    // 3) Add second consumer -> emergency revocation on field removal/denial requires admin + justification
    const c2 = await server.identity.createConsumer({ id: "c2", name: "Consumer Two", kind: "system", team: "t" });
    await server.store.bindings.create({
      consumerId: c2.id,
      apiId: "orders-compat",
      environment: "prod",
      allowedFields: ["order_id", "amount"],
      rateLimitPerMin: 100
    });

    const pTighten = await server.publication.propose({
      apiId: "orders-compat",
      definition: baseDef({
        sql: "SELECT order_id, status, amount, secret_note FROM orders WHERE status = :status AND tenant_id = :tenant_id",
        params: [...baseDef().params, { name: "tenant_id", type: "UUID", required: true }],
        fields: baseDef().fields.map((f) => (f.name === "amount" ? { ...f, permission: "Denied" } : f))
      }),
      proposedBy: devActor
    });
    await server.publication.approve({ candidateId: pTighten.candidate.id, reviewer: adminActor, actor: adminActor });

    // developer-owner cannot invoke emergency revocation
    const devEmergRes = await fetch(`${listen.url}/manage/candidates/${pTighten.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        environment: "prod",
        emergencyRevocation: { enabled: true, reason: "Urgent PII revocation request" }
      })
    });
    assert.equal(devEmergRes.status, 403);

    // Short reason is rejected
    const shortRes = await fetch(`${listen.url}/manage/candidates/${pTighten.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        environment: "prod",
        emergencyRevocation: { enabled: true, reason: "short" }
      })
    });
    assert.equal(shortRes.status, 400);

    // Admin emergency revocation succeeds and writes candidate.emergency_revocation audit event
    const okEmergRes = await fetch(`${listen.url}/manage/candidates/${pTighten.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        environment: "prod",
        emergencyRevocation: { enabled: true, reason: "Incident-42: revoke exposed financial amount immediately" }
      })
    });
    assert.equal(okEmergRes.status, 200);
    const okEmergBody = await okEmergRes.json();
    assert.equal(okEmergBody.compatibilityOverride.kind, "emergency_revocation");

    const audits = await server.store.auditEvents.list();
    const emergAudit = audits.find((ev) => ev.action === "candidate.emergency_revocation");
    assert.ok(emergAudit, "candidate.emergency_revocation audit event must be recorded");
    assert.match(emergAudit.summary, /Incident-42/);
    assert.equal(emergAudit.details.reason, "Incident-42: revoke exposed financial amount immediately");
  } finally {
    await server.close();
  }
});
