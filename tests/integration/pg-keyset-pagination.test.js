"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-pg-keyset-secret-32-bytes";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-pg-keyset-param-32-bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const allowedHosts = [connection.host];

const DEV_ACTOR = { id: "pg-ks-dev", roles: [ROLES.DEVELOPER_OWNER], team: "analytics" };
const REV_ACTOR = { id: "pg-ks-rev", roles: [ROLES.REVIEWER], team: "analytics" };
const ADM_ACTOR = { id: "pg-ks-adm", roles: [ROLES.API_ADMIN], team: "analytics" };

test("PG integration: query-time keyset pagination handles concurrent inserts cleanly and rejects stale cursor after release switch", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    await executor.query(`
      CREATE TABLE "${schema}".ledger_entries (
        id INTEGER PRIMARY KEY,
        score INTEGER NOT NULL,
        label TEXT NOT NULL
      )
    `);
    await executor.query(`
      INSERT INTO "${schema}".ledger_entries (id, score, label) VALUES
        (1, 100, 'row-1'),
        (2, 90,  'row-2'),
        (3, 80,  'row-3'),
        (4, 80,  'row-4'),
        (5, 70,  'row-5'),
        (6, 60,  'row-6'),
        (7, 50,  'row-7')
    `);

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
        id: "pg-ledger",
        name: "PG Ledger",
        dialect: "postgresql",
        connection: { connectionString: connection.url }
      });

      const v1Def = {
        api: {
          name: "Ledger Feed",
          description: "Keyset paginated ledger feed",
          operation: "SELECT",
          method: "GET",
          path: "/ledger",
          dataSource: "pg-ledger",
          limits: { timeoutMs: 3000, maxRows: 50 },
          pagination: {
            mode: "keyset",
            orderBy: [
              { column: "score", direction: "DESC" },
              { column: "id", direction: "ASC" }
            ],
            defaultPageSize: 3,
            maxPageSize: 10
          }
        },
        sql: `SELECT id, score, label FROM "${schema}".ledger_entries`,
        params: [],
        fields: [
          { name: "id", type: "INTEGER", permission: "Allowed" },
          { name: "score", type: "INTEGER", permission: "Allowed" },
          { name: "label", type: "TEXT", permission: "Allowed" }
        ]
      };

      const prop1 = await server.publication.propose({
        apiId: "pg-ledger-feed",
        definition: v1Def,
        proposedBy: DEV_ACTOR,
        actor: DEV_ACTOR
      });
      await server.publication.approve({ candidateId: prop1.candidate.id, reviewer: REV_ACTOR, actor: REV_ACTOR });
      await server.publication.activate({ candidateId: prop1.candidate.id, actor: ADM_ACTOR });

      await server.identity.createConsumer({ id: "c-ledger", name: "Ledger Consumer", kind: "agent", team: "analytics" });
      const cred = await server.identity.issueConsumerCredential("c-ledger");
      await store.bindings.create({
        id: "b-ledger",
        consumerId: "c-ledger",
        apiId: "pg-ledger-feed",
        environment: "prod",
        allowedFields: ["id", "score", "label"],
        rateLimitPerMin: 200
      });

      // Page 1 (3 rows): expected (1,100), (2,90), (3,80) — note tie on score=80 between id=3 and id=4!
      const p1Res = await fetch(`${listen.url}/svc/ledger?pageSize=3`, {
        headers: { Authorization: `Bearer ${cred.rawSecret}` }
      });
      assert.equal(p1Res.status, 200);
      const p1 = await p1Res.json();
      assert.deepEqual(
        p1.data.map((r) => r.id),
        [1, 2, 3]
      );
      assert.equal(p1.meta.hasMore, true);
      assert.ok(p1.meta.nextCursor);

      // Concurrent inserts MID-PAGINATION:
      // - id=99 with score=110 (sorts BEFORE page 1 — must NOT shift page 2 or repeat id=3!)
      // - id=98 with score=75  (sorts AFTER cursor (80, 3) — should appear on page 2 in deterministic position!)
      await executor.query(`
        INSERT INTO "${schema}".ledger_entries (id, score, label) VALUES
          (99, 110, 'inserted-before'),
          (98, 75,  'inserted-after')
      `);

      // Page 2 (3 rows): must start at (4,80), then (98,75), then (5,70) — zero duplicates, zero skipped rows!
      const p2Res = await fetch(
        `${listen.url}/svc/ledger?pageSize=3&cursor=${encodeURIComponent(p1.meta.nextCursor)}`,
        { headers: { Authorization: `Bearer ${cred.rawSecret}` } }
      );
      assert.equal(p2Res.status, 200);
      const p2 = await p2Res.json();
      assert.deepEqual(
        p2.data.map((r) => r.id),
        [4, 98, 5]
      );
      assert.equal(p2.meta.hasMore, true);
      assert.ok(p2.meta.nextCursor);

      // Page 3 (remaining rows): (6,60), (7,50)
      const p3Res = await fetch(
        `${listen.url}/svc/ledger?pageSize=3&cursor=${encodeURIComponent(p2.meta.nextCursor)}`,
        { headers: { Authorization: `Bearer ${cred.rawSecret}` } }
      );
      assert.equal(p3Res.status, 200);
      const p3 = await p3Res.json();
      assert.deepEqual(
        p3.data.map((r) => r.id),
        [6, 7]
      );
      assert.equal(p3.meta.hasMore, false);
      assert.equal(p3.meta.nextCursor, null);

      // Verify release switch mid-pagination invalidates old cursor (HTTP 409 SQLAPI_CURSOR_STALE)
      const v2Def = {
        ...v1Def,
        sql: `SELECT id, score, UPPER(label) AS label FROM "${schema}".ledger_entries`
      };
      const prop2 = await server.publication.propose({
        apiId: "pg-ledger-feed",
        definition: v2Def,
        proposedBy: DEV_ACTOR,
        actor: DEV_ACTOR
      });
      await server.publication.approve({ candidateId: prop2.candidate.id, reviewer: REV_ACTOR, actor: REV_ACTOR });
      await server.publication.activate({ candidateId: prop2.candidate.id, actor: ADM_ACTOR });

      const staleHttp = await fetch(
        `${listen.url}/svc/ledger?pageSize=3&cursor=${encodeURIComponent(p1.meta.nextCursor)}`,
        { headers: { Authorization: `Bearer ${cred.rawSecret}` } }
      );
      assert.equal(staleHttp.status, 409);
      const staleJson = await staleHttp.json();
      assert.equal(staleJson.code, CODES.SQLAPI_CURSOR_STALE);

      // MCP with stale v1 cursor also fails cleanly with SQLAPI_CURSOR_STALE
      const staleMcp = await fetch(`${listen.url}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${cred.rawSecret}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "dataapi_invoke_api",
            arguments: {
              apiId: "pg-ledger-feed",
              cursor: p1.meta.nextCursor,
              pageSize: 3
            }
          }
        })
      });
      assert.equal(staleMcp.status, 200);
      const staleMcpJson = await staleMcp.json();
      assert.equal(staleMcpJson.result.isError, true);
      assert.equal(staleMcpJson.result.error.code, CODES.SQLAPI_CURSOR_STALE);

      // Restarting pagination without cursor serves v2 cleanly
      const restartRes = await fetch(`${listen.url}/svc/ledger?pageSize=2`, {
        headers: { Authorization: `Bearer ${cred.rawSecret}` }
      });
      assert.equal(restartRes.status, 200);
      const restartJson = await restartRes.json();
      assert.equal(restartJson.meta.release, 2);
      assert.deepEqual(
        restartJson.data.map((r) => r.label),
        ["INSERTED-BEFORE", "ROW-1"]
      );
    } finally {
      await server.close();
      await store.close();
    }
  });
});
