"use strict";

// Cross-instance MCP notification (review-08 §2): a binding change made on one
// instance must reach an MCP stream held by another instance, through the
// PostgreSQL LISTEN/NOTIFY change channel. Two servers share one schema.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();

test("a binding change on instance B reaches instance A's MCP stream", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    await store.ready;
    const mockPg = createMockPgAdapter();
    const serverA = createStudioServer({ store, allowedHosts: ["127.0.0.1", "localhost"], datasourceAdapters: { postgresql: mockPg } });
    const serverB = createStudioServer({ store, allowedHosts: ["127.0.0.1", "localhost"], datasourceAdapters: { postgresql: mockPg } });
    const a = await serverA.listen(0, "127.0.0.1");
    const b = await serverB.listen(0, "127.0.0.1");
    try {
      await serverA.identity.createAccount({ id: "x-admin", name: "X Admin", roles: [ROLES.PLATFORM_ADMIN] });
      const admin = await serverA.identity.issueAuthorToken({ accountId: "x-admin" });
      await serverA.datasources.register({ id: "pg-main", name: "Main" });
      mockPg.seedMockTable("pg-main", "orders", [{ id: "o-1" }]);
      const proposed = await serverA.publication.propose({
        apiId: "cross-api",
        definition: {
          api: {
            name: "Cross API",
            description: "Cross instance",
            operation: "SELECT",
            method: "GET",
            path: "/cross",
            dataSource: "pg-main",
            limits: { timeoutMs: 3000, maxRows: 100 }
          },
          sql: "SELECT id FROM orders",
          params: [],
          fields: [{ name: "id", type: "STRING", permission: "Allowed" }]
        },
        proposedBy: { id: "x-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
      });
      await serverA.publication.activate({
        candidateId: proposed.candidate.id,
        actor: { id: "x-admin", roles: [ROLES.PLATFORM_ADMIN] }
      });
      const agent = await serverA.identity.createConsumer({ id: "cross-agent", name: "Agent", kind: "agent", team: "default" });
      const cred = await serverA.identity.issueConsumerCredential(agent.id, { name: "Key" });
      const binding = await store.bindings.create({
        consumerId: agent.id,
        apiId: "cross-api",
        environment: "prod",
        allowedFields: ["id"],
        rateLimitPerMin: 100,
        approvedBy: "x-admin"
      });

      // Instance A: establish the session and open its server-to-client stream.
      const init = await fetch(`${a.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cred.rawSecret}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })
      });
      assert.equal(init.status, 200);
      const sessionId = init.headers.get("mcp-session-id");
      assert.ok(sessionId);
      const stream = await fetch(`${a.url}/mcp`, {
        headers: { Authorization: `Bearer ${cred.rawSecret}`, "Mcp-Session-Id": sessionId, Accept: "text/event-stream" }
      });
      assert.equal(stream.status, 200);
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const waitFor = async (needle) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (buffer.includes(needle)) return true;
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
        return buffer.includes(needle);
      };
      assert.equal(await waitFor(": connected"), true);

      // Instance B revokes the binding: the notification must cross instances.
      const revoke = await fetch(`${b.url}/manage/bindings/${binding.id}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${admin.rawToken}` }
      });
      assert.equal(revoke.status, 200);
      assert.equal(
        await waitFor("notifications/tools/list_changed"),
        true,
        "instance A's stream must receive the notification produced on instance B"
      );
      await reader.cancel();
    } finally {
      await serverA.close();
      await serverB.close();
      await store.close();
    }
  });
});
