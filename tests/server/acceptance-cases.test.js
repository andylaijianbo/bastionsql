"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { createSqliteStore } = require("../../src/server/store");
const { createMemoryStore } = require("../../src/server/store");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

function customerDef(overrides = {}) {
  return {
    api: {
      name: "Customer orders",
      description: "Customer order history lookup",
      operation: "SELECT",
      method: "GET",
      path: "/customers/{cust_id}/orders",
      dataSource: "pg-main",
      limits: { timeoutMs: 3000, maxRows: 50 },
      ...(overrides.api || {})
    },
    sql: overrides.sql || "SELECT order_id, region, email, ssn FROM customer_orders WHERE cust_id = :cust_id",
    params: overrides.params || [{ name: "cust_id", type: "TEXT", source: "path", required: true }],
    fields: overrides.fields || [
      { name: "order_id", type: "TEXT", permission: "Allowed" },
      { name: "region", type: "TEXT", permission: "Allowed" },
      { name: "email", type: "TEXT", permission: "Allowed", exposure: "mask", maskStrategy: "partial" },
      { name: "ssn", type: "TEXT", permission: "Denied" }
    ]
  };
}

test("acceptance cases: validates schema, rejects secrets, and executes real HTTP + MCP before activation", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const listen = await server.listen(0, "127.0.0.1");

  try {
    await server.datasources.register({ id: "pg-main", name: "Main" });
    mockPg.seedMockTable("pg-main", "customer_orders", [
      { cust_id: "cust-1", order_id: "ord-100", region: "apac", email: "alice@example.com", ssn: "999-00-1111" },
      { cust_id: "cust-2", order_id: "ord-200", region: "emea", email: "bob@example.com", ssn: "888-00-2222" }
    ]);

    await server.identity.createAccount({ id: "dev-1", name: "Dev", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" });
    await server.identity.createAccount({ id: "rev-1", name: "Rev", roles: [ROLES.REVIEWER], team: "team-a" });
    await server.identity.createAccount({ id: "admin-1", name: "Admin", roles: [ROLES.API_ADMIN], team: "team-a" });
    await server.identity.createAccount({ id: "foreign-dev", name: "Foreign", roles: [ROLES.DEVELOPER_OWNER], team: "team-b" });

    const devToken = (await server.identity.issueAuthorToken({ accountId: "dev-1" })).rawToken;
    const revToken = (await server.identity.issueAuthorToken({ accountId: "rev-1" })).rawToken;
    const adminToken = (await server.identity.issueAuthorToken({ accountId: "admin-1" })).rawToken;
    const foreignToken = (await server.identity.issueAuthorToken({ accountId: "foreign-dev" })).rawToken;

    const boundConsumer = await server.identity.createConsumer({ id: "app-bound", name: "Bound App", kind: "system", team: "team-a" });
    await server.store.bindings.create({
      consumerId: boundConsumer.id,
      apiId: "cust-orders",
      environment: "prod",
      allowedFields: ["order_id", "region", "email"],
      rateLimitPerMin: 100
    });
    const unboundConsumer = await server.identity.createConsumer({ id: "app-unbound", name: "Unbound App", kind: "system", team: "team-a" });

    // Propose initial candidate (NOT activated yet!)
    const prop1 = await server.publication.propose({
      apiId: "cust-orders",
      definition: customerDef(),
      proposedBy: { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" }
    });

    // Reject secrets in acceptance identity
    const badSecretRes = await fetch(`${listen.url}/manage/apis/cust-orders/acceptance-cases`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        cases: [
          {
            id: "bad-secret",
            name: "Must not accept secrets",
            identity: { kind: "consumer", token: "raw_secret_token" },
            request: { params: { cust_id: "cust-1" } },
            expect: { outcome: "allow" }
          }
        ]
      })
    });
    assert.equal(badSecretRes.status, 400);

    // Foreign team cannot save or run
    const foreignRes = await fetch(`${listen.url}/manage/apis/cust-orders/acceptance-cases`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${foreignToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ cases: [] })
    });
    assert.equal(foreignRes.status, 403);

    // Reviewer cannot overwrite acceptance cases
    const revSaveRes = await fetch(`${listen.url}/manage/apis/cust-orders/acceptance-cases`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${revToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ cases: [] })
    });
    assert.equal(revSaveRes.status, 403);

    const validCases = [
      {
        id: "allow-bound-masked",
        name: "Bound consumer sees order and masked email, never ssn",
        identity: { kind: "consumer", consumerId: boundConsumer.id },
        request: { params: { cust_id: "cust-1" }, channels: ["http", "mcp"] },
        expect: {
          outcome: "allow",
          exactRowCount: 1,
          requiredFields: ["order_id", "region", "email"],
          forbiddenFields: ["ssn"],
          maskedFields: ["email"],
          rowMatches: { order_id: "ord-100", region: "apac" }
        }
      },
      {
        id: "deny-unauth",
        name: "Unauthenticated caller rejected on both HTTP and MCP",
        identity: { kind: "unauthenticated" },
        request: { params: { cust_id: "cust-1" }, channels: ["http", "mcp"] },
        expect: { outcome: "deny", errorCode: CODES.SQLAPI_UNAUTHENTICATED }
      },
      {
        id: "deny-unbound",
        name: "Unbound consumer rejected with SQLAPI_FORBIDDEN on both channels",
        identity: { kind: "consumer", consumerId: unboundConsumer.id },
        request: { params: { cust_id: "cust-1" }, channels: ["http", "mcp"] },
        expect: { outcome: "deny", errorCode: CODES.SQLAPI_FORBIDDEN }
      },
      {
        id: "deny-ssn-field",
        name: "Explicit request for Denied ssn field rejected with SQLAPI_FIELD_DENIED",
        identity: { kind: "consumer", consumerId: boundConsumer.id },
        request: { params: { cust_id: "cust-1" }, fields: ["ssn"], channels: ["http", "mcp"] },
        expect: { outcome: "deny", errorCode: CODES.SQLAPI_FIELD_DENIED }
      }
    ];

    const saveRes = await fetch(`${listen.url}/manage/apis/cust-orders/acceptance-cases`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ cases: validCases })
    });
    assert.equal(saveRes.status, 200);

    // Attempting activation BEFORE running acceptance cases must fail with SQLAPI_ACCEPTANCE_FAILED (HTTP 409)
    const missingRunRes = await fetch(`${listen.url}/manage/candidates/${prop1.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod" })
    });
    assert.equal(missingRunRes.status, 409);
    const missingBody = await missingRunRes.json();
    assert.equal(missingBody.code, CODES.SQLAPI_ACCEPTANCE_FAILED);

    // Run HTTP + MCP acceptance cases on the candidate (reviewer can also trigger!)
    const runRes = await fetch(`${listen.url}/manage/candidates/${prop1.candidate.id}/acceptance-run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${revToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod" })
    });
    assert.equal(runRes.status, 200);
    const report = await runRes.json();
    assert.equal(report.passed, true);
    assert.equal(report.totalCases, 4);
    assert.equal(report.passedCases, 4);
    for (const r of report.results) {
      assert.equal(r.passed, true);
      assert.equal(r.channels.http.passed, true);
      assert.equal(r.channels.mcp.passed, true);
    }

    // Verify acceptance overlay did NOT pollute production invocations or prematurely activate
    assert.equal(await server.store.releases.getActive("cust-orders", "prod"), null);
    assert.equal((await server.store.invocations.list({ apiId: "cust-orders" })).length, 0);

    // Now activation succeeds
    const act1Res = await fetch(`${listen.url}/manage/candidates/${prop1.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod" })
    });
    assert.equal(act1Res.status, 200);

    // Regression scenario: SQL still works syntactically, but drops 'region' from SELECT -> acceptance catches it!
    const propBad = await server.publication.propose({
      apiId: "cust-orders",
      definition: customerDef({
        sql: "SELECT order_id, email, ssn FROM customer_orders WHERE cust_id = :cust_id",
        fields: [
          { name: "order_id", type: "TEXT", permission: "Allowed" },
          { name: "email", type: "TEXT", permission: "Allowed", exposure: "mask", maskStrategy: "partial" },
          { name: "ssn", type: "TEXT", permission: "Denied" }
        ]
      }),
      proposedBy: { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "team-a" }
    });
    await server.publication.approve({
      candidateId: propBad.candidate.id,
      reviewer: { id: "admin-1", roles: [ROLES.API_ADMIN], team: "team-a" },
      actor: { id: "admin-1", roles: [ROLES.API_ADMIN], team: "team-a" }
    });

    const badRunRes = await fetch(`${listen.url}/manage/candidates/${propBad.candidate.id}/acceptance-run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod" })
    });
    const badReport = await badRunRes.json();
    assert.equal(badReport.passed, false);
    assert.equal(badReport.failedCases, 1);

    const blockedActRes = await fetch(`${listen.url}/manage/candidates/${propBad.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        environment: "prod",
        compatibilityAck: { acknowledged: true, note: "Still blocked by failed acceptance!" }
      })
    });
    assert.equal(blockedActRes.status, 409);
    const blockedBody = await blockedActRes.json();
    assert.equal(blockedBody.code, CODES.SQLAPI_ACCEPTANCE_FAILED);

    // Emergency revocation overrides stale acceptance cases expecting removed field and logs skippedAcceptanceCheck: true
    const emergRes = await fetch(`${listen.url}/manage/candidates/${propBad.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        environment: "prod",
        emergencyRevocation: { enabled: true, reason: "Incident-99: emergency removal of region field" }
      })
    });
    assert.equal(emergRes.status, 200);
    const audits = await server.store.auditEvents.list();
    const emergEv = audits.find((e) => e.action === "candidate.emergency_revocation");
    assert.equal(emergEv.details.skippedAcceptanceCheck, true);
  } finally {
    await server.close();
  }
});

test("acceptance cases & reports persist cleanly in SQLite store and snapshot export/import", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-acc-sqlite-"));
  const dbPath = path.join(tmpDir, "studio.sqlite");
  const secret = "test_secret_key_strictly_32_bytes_value";
  const mockPg = createMockPgAdapter();

  let store1 = createSqliteStore(dbPath, { secretKey: secret });
  let srv1 = createStudioServer({
    store: store1,
    allowedHosts: ["127.0.0.1"],
    datasourceAdapters: { postgresql: mockPg }
  });
  await srv1.ready;
  await srv1.datasources.register({ id: "pg-main", name: "Main" });
  mockPg.seedMockTable("pg-main", "customer_orders", [
    { cust_id: "c1", order_id: "o1", region: "us", email: "u@example.com", ssn: "000" }
  ]);
  const owner = { id: "dev-sql", roles: [ROLES.DEVELOPER_OWNER], team: "t1" };
  const admin = { id: "adm-sql", roles: [ROLES.PLATFORM_ADMIN], team: "t1" };

  const prop = await srv1.publication.propose({ apiId: "sqlite-acc-api", definition: customerDef(), proposedBy: owner });
  await srv1.acceptance.saveCases({
    apiId: "sqlite-acc-api",
    actor: owner,
    cases: [
      {
        id: "smoke-1",
        name: "Smoke test",
        identity: { kind: "consumer" },
        request: { params: { cust_id: "c1" } },
        expect: { outcome: "allow", exactRowCount: 1, requiredFields: ["order_id"], forbiddenFields: ["ssn"] }
      }
    ]
  });
  const report = await srv1.acceptance.runCases({ apiId: "sqlite-acc-api", candidateId: prop.candidate.id, actor: owner });
  assert.equal(report.passed, true);

  // Snapshot export/import into memory store preserves both acceptanceCases and acceptanceReport
  const exported = await store1.exportSnapshot();
  const memStore = createMemoryStore({ secretKey: secret });
  await memStore.importSnapshot(exported);
  const importedApi = await memStore.apis.get("sqlite-acc-api");
  const importedCand = await memStore.candidates.get(prop.candidate.id);
  assert.equal(importedApi.acceptanceCases.length, 1);
  assert.equal(importedCand.acceptanceReport.passed, true);

  await srv1.close();
  await store1.close();

  // Reopen SQLite store from disk -> cases and report survive restart and allow activation
  const store2 = createSqliteStore(dbPath, { secretKey: secret });
  const srv2 = createStudioServer({
    store: store2,
    allowedHosts: ["127.0.0.1"],
    datasourceAdapters: { postgresql: mockPg }
  });
  await srv2.ready;
  try {
    const cases2 = await srv2.acceptance.listCases({ apiId: "sqlite-acc-api", actor: admin });
    assert.equal(cases2.length, 1);
    const rel = await srv2.publication.activate({ candidateId: prop.candidate.id, actor: admin });
    assert.equal(rel.acceptanceVerified, true);
  } finally {
    await srv2.close();
    await store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
