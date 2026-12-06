"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createStudioServer } = require("../../src/server");
const { startDemoServer } = require("../../src/demo/demo-server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

test("POST /manage/validate, GET /manage/authoring/datasources, and GET /manage/datasources/:id/schema preserve RBAC", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  let listen;
  try {
    listen = await server.listen(0, "127.0.0.1");
    const admin = await server.identity.bootstrapAdmin({ id: "prod-admin", name: "Admin" });
    await server.identity.createAccount({
      id: "dev-author",
      name: "Dev Author",
      kind: "service",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "analytics",
      status: "active",
      actor: { id: "prod-admin" }
    });
    const devToken = await server.identity.issueAuthorToken({
      accountId: "dev-author",
      name: "Dev Token",
      actor: { id: "prod-admin" }
    });

    await server.datasources.register({
      id: "pg-sales",
      name: "Sales DB",
      dialect: "postgresql",
      environment: "prod",
      connection: { host: "127.0.0.1", database: "sales", password: "super_secret_password" },
      actor: { id: "prod-admin", roles: [ROLES.PLATFORM_ADMIN] }
    });
    // Seed information_schema.columns rows on mockPg
    mockPg.seedMockTable("pg-sales", "information_schema.columns", [
      { table_schema: "public", table_name: "orders", column_name: "order_id", data_type: "text", is_nullable: "NO", ordinal_position: 1 },
      { table_schema: "public", table_name: "orders", column_name: "amount", data_type: "numeric", is_nullable: "NO", ordinal_position: 2 }
    ]);

    // 1. developer-owner gets non-secret datasource list via /manage/authoring/datasources,
    //    while admin-only GET /manage/datasources remains 403 Forbidden.
    const adminDsRes = await fetch(`${listen.url}/manage/datasources`, {
      headers: { Authorization: `Bearer ${devToken.rawToken}` }
    });
    assert.equal(adminDsRes.status, 403);

    const authorDsRes = await fetch(`${listen.url}/manage/authoring/datasources`, {
      headers: { Authorization: `Bearer ${devToken.rawToken}` }
    });
    assert.equal(authorDsRes.status, 200);
    const authorDsList = await authorDsRes.json();
    assert.equal(authorDsList.length, 1);
    assert.equal(authorDsList[0].id, "pg-sales");
    assert.equal(JSON.stringify(authorDsList).includes("super_secret_password"), false);

    // 2. Schema introspection works for developer-owner and returns no credentials
    const schemaRes = await fetch(`${listen.url}/manage/datasources/pg-sales/schema`, {
      headers: { Authorization: `Bearer ${devToken.rawToken}` }
    });
    assert.equal(schemaRes.status, 200);
    const schemaJson = await schemaRes.json();
    assert.equal(schemaJson.dataSourceId, "pg-sales");
    assert.ok(Array.isArray(schemaJson.tables));
    assert.equal(schemaJson.tables[0].name, "orders");
    assert.deepEqual(schemaJson.tables[0].columns.map((c) => c.name), ["order_id", "amount"]);

    // 3. POST /manage/validate returns inferred placeholders and outputColumns
    const valOk = await fetch(`${listen.url}/manage/validate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${devToken.rawToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        definition: {
          api: { id: "sales-orders", name: "Sales Orders", method: "GET", operation: "SELECT", path: "/sales/orders", dataSource: "pg-sales" },
          sql: "SELECT order_id, amount FROM orders WHERE order_id = :order_id",
          params: [{ name: "order_id", type: "TEXT", source: "Query", example: "o1" }],
          fields: [
            { name: "order_id", type: "TEXT", permission: "Allowed" },
            { name: "amount", type: "NUMERIC", permission: "Allowed" }
          ]
        }
      })
    });
    assert.equal(valOk.status, 200);
    const okJson = await valOk.json();
    assert.equal(okJson.status, "Passed");
    assert.deepEqual(okJson.inferred.placeholders, ["order_id"]);
    assert.deepEqual(okJson.inferred.outputColumns, ["order_id", "amount"]);

    // 4. POST /manage/validate catches SELECT * and undeclared parameters
    const valBad = await fetch(`${listen.url}/manage/validate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.rawToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        definition: {
          api: { id: "bad-orders", name: "Bad", method: "GET", operation: "SELECT", path: "/bad", dataSource: "pg-sales" },
          sql: "SELECT * FROM orders WHERE tenant = :tenant_id",
          params: [],
          fields: []
        }
      })
    });
    assert.equal(valBad.status, 200);
    const badJson = await valBad.json();
    assert.equal(badJson.status, "Failed");
    assert.equal(badJson.inferred.hasWildcard, true);
    assert.deepEqual(badJson.inferred.placeholders, ["tenant_id"]);
    assert.ok(badJson.messages.length >= 2);
  } finally {
    await server.close();
  }
});

test("startDemoServer boots zero-setup node:sqlite demo with keyset pagination, OBO row scope, MCP, and schema", async () => {
  const demo = await startDemoServer({ port: 0, quiet: true });
  try {
    // 1. Keyset-paginated orders API hides internal_margin and paginates page 1 -> nextCursor -> page 2
    const page1Res = await fetch(`${demo.url}/svc/v1/orders?status=paid`, {
      headers: { Authorization: `Bearer ${demo.consumerSecret}` }
    });
    assert.equal(page1Res.status, 200);
    const page1 = await page1Res.json();
    assert.equal(page1.data.length, 3);
    assert.equal(page1.meta.paginationMode, "keyset");
    assert.equal(page1.meta.hasMore, true);
    assert.ok(page1.meta.nextCursor);
    assert.equal("internal_margin" in page1.data[0], false);

    const page2Res = await fetch(
      `${demo.url}/svc/v1/orders?status=paid&cursor=${encodeURIComponent(page1.meta.nextCursor)}`,
      { headers: { Authorization: `Bearer ${demo.consumerSecret}` } }
    );
    assert.equal(page2Res.status, 200);
    const page2 = await page2Res.json();
    assert.ok(page2.data.length >= 1);
    assert.notEqual(page2.data[0].order_id, page1.data[0].order_id);

    // 2. OBO row-level isolation: Alice sees only sales + cn-east, Bob sees only finance + us-west
    const aliceRes = await fetch(`${demo.url}/svc/v1/regional-orders`, {
      headers: {
        Authorization: `Bearer ${demo.consumerSecret}`,
        "X-Delegated-User-Token": demo.aliceToken
      }
    });
    assert.equal(aliceRes.status, 200);
    const aliceJson = await aliceRes.json();
    assert.ok(aliceJson.data.length >= 1);
    for (const r of aliceJson.data) {
      assert.equal(r.department, "sales");
      assert.equal(r.region, "cn-east");
    }

    const bobRes = await fetch(`${demo.url}/svc/v1/regional-orders`, {
      headers: {
        Authorization: `Bearer ${demo.consumerSecret}`,
        "X-Delegated-User-Token": demo.bobToken
      }
    });
    assert.equal(bobRes.status, 200);
    const bobJson = await bobRes.json();
    assert.ok(bobJson.data.length >= 1);
    for (const r of bobJson.data) {
      assert.equal(r.department, "finance");
      assert.equal(r.region, "us-west");
    }

    // 3. Consumer MCP tools/list exposes bound tools (stateless 2026-07-28)
    const mcpRes = await fetch(`${demo.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${demo.consumerSecret}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { protocolVersion: "2026-07-28" } }
      })
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = await mcpRes.json();
    const toolNames = (mcpJson.result?.tools || []).map((t) => t.name);
    assert.ok(toolNames.length >= 4);

    // 4. Schema introspection returns seeded SQLite tables & columns
    const schemaRes = await fetch(`${demo.url}/manage/datasources/demo-commerce/schema`, {
      headers: { Authorization: `Bearer ${demo.adminToken}` }
    });
    assert.equal(schemaRes.status, 200);
    const schema = await schemaRes.json();
    assert.deepEqual(
      schema.tables.map((t) => t.name),
      ["customers", "inventory", "orders"]
    );

    // 5. GET /manage/apis returns real status, version, route, kind, and risk metadata
    const apisRes = await fetch(`${demo.url}/manage/apis`, {
      headers: { Authorization: `Bearer ${demo.adminToken}` }
    });
    assert.equal(apisRes.status, 200);
    const apisList = await apisRes.json();
    assert.equal(apisList.length, 4);
    const ordersSummary = apisList.find((a) => a.id === "commerce-orders");
    assert.equal(ordersSummary.status, "Published");
    assert.equal(ordersSummary.hasActiveRelease, true);
    assert.equal(ordersSummary.version, 1);
    assert.equal(ordersSummary.method, "GET");
    assert.equal(ordersSummary.path, "/v1/orders");
    assert.equal(ordersSummary.kind, "sql-read");
    assert.equal(ordersSummary.risk, "Medium");

    const customerSummary = apisList.find((a) => a.id === "customer-profiles");
    assert.equal(customerSummary.status, "Review");
    assert.equal(customerSummary.hasActiveRelease, true);
    assert.equal(customerSummary.openCandidateState, "AwaitingApproval");

    const restockSummary = apisList.find((a) => a.id === "inventory-restock");
    assert.equal(restockSummary.status, "Published");
    assert.equal(restockSummary.kind, "sql-write");
    assert.equal(restockSummary.risk, "High");
  } finally {
    await demo.close();
  }
});
