"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-pg-obo-secret-key-32-bytes";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-pg-obo-param-key-32-bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const allowedHosts = [connection.host];

const ADMIN_ACTOR = {
  id: "pg-obo-admin",
  roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
  team: "platform"
};

test("PG integration: verified delegated user enforces rowScope department & region filtering on real PostgreSQL over HTTP and MCP", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await executor.query(`
      CREATE TABLE "${schema}".regional_sales (
        sale_id TEXT PRIMARY KEY,
        department TEXT NOT NULL,
        region TEXT NOT NULL,
        revenue INTEGER NOT NULL
      )
    `);
    await executor.query(
      `INSERT INTO "${schema}".regional_sales (sale_id, department, region, revenue) VALUES
       ('s1', 'sales-north', 'us-east', 100),
       ('s2', 'sales-south', 'eu-west', 200),
       ('s3', 'sales-north', 'eu-west', 300)`
    );

    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
    await store.ready;
    const server = createStudioServer({
      store,
      allowedHosts,
      config: {
        store: { type: "postgres", schema },
        cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 },
        session: {
          secure: false,
          allowInsecureLoopback: true,
          devLoopbackHosts: ["127.0.0.1", "localhost"]
        }
      }
    });
    const listen = await server.listen(0, "127.0.0.1");

    try {
      await server.datasources.register({
        id: "pg-sales-db",
        name: "PG Sales DB",
        dialect: "postgresql",
        connection: { connectionString: connection.url }
      });

      await server.identity.createAccount({
        id: "rep-north",
        name: "North Rep",
        roles: [ROLES.DEVELOPER_OWNER],
        team: "sales-north",
        department: "sales-north",
        region: "us-east"
      });
      await server.identity.createAccount({
        id: "rep-south",
        name: "South Rep",
        roles: [ROLES.DEVELOPER_OWNER],
        team: "sales-south",
        department: "sales-south",
        region: "eu-west"
      });

      const northSess = await server.auth.sessionManager.issue({ accountId: "rep-north" });
      const southSess = await server.auth.sessionManager.issue({ accountId: "rep-south" });

      const prop = await server.publication.propose({
        apiId: "pg-scoped-sales",
        definition: {
          api: {
            name: "PG Scoped Sales",
            description: "PostgreSQL OBO rowScope sales query",
            operation: "SELECT",
            method: "GET",
            path: "/pg/sales",
            dataSource: "pg-sales-db",
            agentic: {
              oboEnabled: true,
              rowScope: { departmentColumn: "department", regionColumn: "region" }
            },
            limits: { timeoutMs: 3000, maxRows: 50 }
          },
          sql: `SELECT sale_id, department, region, revenue FROM "${schema}".regional_sales ORDER BY sale_id ASC`,
          params: [],
          fields: [
            { name: "sale_id", type: "TEXT", permission: "Allowed" },
            { name: "department", type: "TEXT", permission: "Allowed" },
            { name: "region", type: "TEXT", permission: "Allowed" },
            { name: "revenue", type: "INTEGER", permission: "Allowed" }
          ]
        },
        proposedBy: ADMIN_ACTOR
      });
      await server.publication.activate({ candidateId: prop.candidate.id, actor: ADMIN_ACTOR });

      const ai = await server.identity.createConsumer({ id: "pg-ai", name: "PG AI", kind: "agent", team: "platform" });
      const aiCred = await server.identity.issueConsumerCredential(ai.id);
      await server.store.bindings.create({
        consumerId: ai.id,
        apiId: "pg-scoped-sales",
        environment: "prod",
        allowedFields: ["sale_id", "department", "region", "revenue"],
        rateLimitPerMin: 100
      });

      // Missing delegated user token fails closed
      const missingRes = await fetch(`${listen.url}/svc/pg/sales`, {
        headers: { Authorization: `Bearer ${aiCred.rawSecret}` }
      });
      assert.equal(missingRes.status, 401);
      assert.equal((await missingRes.json()).code, CODES.SQLAPI_UNAUTHENTICATED);

      // North rep sees ONLY s1 via HTTP
      const northHttp = await fetch(`${listen.url}/svc/pg/sales`, {
        headers: { Authorization: `Bearer ${aiCred.rawSecret}`, "X-Delegated-User-Token": northSess.token }
      });
      assert.equal(northHttp.status, 200);
      assert.deepEqual((await northHttp.json()).data.map((r) => r.sale_id), ["s1"]);

      // South rep sees ONLY s2 via MCP
      const southMcp = await fetch(`${listen.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aiCred.rawSecret}`,
          "X-Delegated-User-Token": southSess.token,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "pg_scoped_sales", arguments: {} }
        })
      });
      assert.equal(southMcp.status, 200);
      const southBody = await southMcp.json();
      assert.equal(southBody.result.isError, false);
      assert.deepEqual(southBody.result.structuredContent.data.map((r) => r.sale_id), ["s2"]);
    } finally {
      await server.close();
      await store.close();
    }
  });
});
