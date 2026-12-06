"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-pg-compat-secret-key-32-bytes";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-pg-compat-param-key-32-bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const allowedHosts = [connection.host];

const ACTOR = {
  id: "pg-compat-admin",
  roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
  team: "platform"
};

function def(schema, overrides = {}) {
  return {
    api: {
      name: "PG Ledger",
      description: "PG ledger lookup",
      operation: "SELECT",
      method: "GET",
      path: "/pg/ledger",
      dataSource: "pg-ledger-db",
      limits: { timeoutMs: 3000, maxRows: 50 },
      ...(overrides.api || {})
    },
    sql: overrides.sql || `SELECT entry_id, tenant_id, amount, internal_pin FROM "${schema}".ledger WHERE tenant_id = :tenant_id`,
    params: overrides.params || [{ name: "tenant_id", type: "TEXT", required: true }],
    fields: overrides.fields || [
      { name: "entry_id", type: "TEXT", permission: "Allowed" },
      { name: "tenant_id", type: "TEXT", permission: "Allowed" },
      { name: "amount", type: "INTEGER", permission: "Allowed" },
      { name: "internal_pin", type: "TEXT", permission: "Denied" }
    ]
  };
}

test("PG integration: compatibility gate and HTTP+MCP acceptance cases enforce end-to-end against real PostgreSQL", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await executor.query(`
      CREATE TABLE "${schema}".ledger (
        entry_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        internal_pin TEXT NOT NULL
      )
    `);
    await executor.query(
      `INSERT INTO "${schema}".ledger (entry_id, tenant_id, amount, internal_pin) VALUES ($1, $2, $3, $4)`,
      ["e-1", "t-alpha", 420, "9981"]
    );

    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    await store.ready;
    const server = createStudioServer({
      store,
      allowedHosts,
      config: {
        store: { type: "postgres", schema },
        cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 }
      }
    });
    const listen = await server.listen(0, "127.0.0.1");

    try {
      await server.datasources.register({
        id: "pg-ledger-db",
        name: "Ledger DB",
        dialect: "postgresql",
        connection: { connectionString: connection.url }
      });

      const p1 = await server.publication.propose({ apiId: "pg-ledger", definition: def(schema), proposedBy: ACTOR });

      const consumer = await server.identity.createConsumer({ id: "pg-app", name: "PG App", kind: "system", team: "platform" });
      await server.store.bindings.create({
        consumerId: consumer.id,
        apiId: "pg-ledger",
        environment: "prod",
        allowedFields: ["entry_id", "tenant_id", "amount"],
        rateLimitPerMin: 100
      });

      await server.acceptance.saveCases({
        apiId: "pg-ledger",
        actor: ACTOR,
        cases: [
          {
            id: "ledger-alpha",
            name: "Real PG HTTP+MCP query returns ledger row and blocks Denied internal_pin",
            identity: { kind: "consumer", consumerId: consumer.id },
            request: { params: { tenant_id: "t-alpha" }, channels: ["http", "mcp"] },
            expect: {
              outcome: "allow",
              exactRowCount: 1,
              requiredFields: ["entry_id", "amount"],
              forbiddenFields: ["internal_pin"],
              rowMatches: { entry_id: "e-1", amount: 420 }
            }
          },
          {
            id: "ledger-unauth",
            name: "Unauthenticated caller rejected",
            identity: { kind: "unauthenticated" },
            request: { params: { tenant_id: "t-alpha" }, channels: ["http", "mcp"] },
            expect: { outcome: "deny", errorCode: CODES.SQLAPI_UNAUTHENTICATED }
          }
        ]
      });

      // Blocked before acceptance run
      await assert.rejects(
        () => server.publication.activate({ candidateId: p1.candidate.id, actor: ACTOR }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_ACCEPTANCE_FAILED
      );

      // Run against real PostgreSQL via HTTP and MCP
      const report = await server.acceptance.runCases({ apiId: "pg-ledger", candidateId: p1.candidate.id, actor: ACTOR });
      assert.equal(report.passed, true);
      assert.equal(report.passedCases, 2);

      const rel1 = await server.publication.activate({ candidateId: p1.candidate.id, actor: ACTOR });
      assert.equal(rel1.releaseNo, 1);
      assert.equal(rel1.acceptanceVerified, true);

      // v2 changes type of 'amount' -> approved for R3, then blocked by parallel version gate
      const p2 = await server.publication.propose({
        apiId: "pg-ledger",
        definition: def(schema, {
          fields: def(schema).fields.map((f) => (f.name === "amount" ? { ...f, type: "TEXT" } : f))
        }),
        proposedBy: ACTOR
      });
      await server.publication.approve({
        candidateId: p2.candidate.id,
        reviewer: { id: "pg-rev", roles: [ROLES.API_ADMIN], team: "platform" },
        actor: { id: "pg-rev", roles: [ROLES.API_ADMIN], team: "platform" }
      });
      const devToken = (await server.identity.issueAuthorToken({
        accountId: (await server.identity.createAccount({ id: "pg-admin-acc", name: "Admin", roles: [ROLES.PLATFORM_ADMIN], team: "platform" })).id
      })).rawToken;

      const blockedRes = await fetch(`${listen.url}/manage/candidates/${p2.candidate.id}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${devToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ environment: "prod", compatibilityAck: true })
      });
      assert.equal(blockedRes.status, 409);
      const blockedBody = await blockedRes.json();
      assert.equal(blockedBody.code, CODES.SQLAPI_COMPATIBILITY_PARALLEL_VERSION_REQUIRED);
    } finally {
      await server.close();
      await store.close();
    }
  });
});
