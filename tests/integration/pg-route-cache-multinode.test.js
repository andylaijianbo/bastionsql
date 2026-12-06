"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-pg-routecache-secret-32b";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-pg-routecache-param-32b";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const allowedHosts = [connection.host, "127.0.0.1"];

const DEV_ACTOR = { id: "pg-rc-dev", roles: [ROLES.DEVELOPER_OWNER], team: "platform" };
const REV_ACTOR = { id: "pg-rc-rev", roles: [ROLES.REVIEWER], team: "platform" };
const ADM_ACTOR = { id: "pg-rc-adm", roles: [ROLES.API_ADMIN], team: "platform" };

test("PG multi-node: control activation invalidates data node O(1) route cache over PG LISTEN/NOTIFY without N+1 queries", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    let controlStore = null;
    let dataStore = null;
    let controlServer = null;
    let dataServer = null;

    try {
      controlStore = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
      dataStore = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 3 });
      await controlStore.ready;
      await dataStore.ready;

      // Spy on dataStore.releases.listActive to verify O(1) caching across repeated /svc hits
      let listActiveCount = 0;
      const origListActive = dataStore.releases.listActive.bind(dataStore.releases);
      dataStore.releases.listActive = async (env) => {
        listActiveCount += 1;
        return origListActive(env);
      };

      controlServer = createStudioServer({
        store: controlStore,
        role: "control",
        allowedHosts,
        config: {
          role: "control",
          store: { type: "postgres", schema },
          cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 }
        }
      });
      dataServer = createStudioServer({
        store: dataStore,
        role: "data",
        allowedHosts,
        config: {
          role: "data",
          store: { type: "postgres", schema },
          cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 }
        }
      });

      const controlListen = await controlServer.listen(0, "127.0.0.1");
      const dataListen = await dataServer.listen(0, "127.0.0.1");

      const admin = await controlServer.identity.bootstrapAdmin({ id: "rc-root", name: "RC Root" });
      await controlServer.datasources.register({
        id: "pg-rc",
        name: "PG Route Cache DB",
        dialect: "postgresql",
        connection: { connectionString: connection.url }
      });

      const v1Def = {
        api: {
          name: "Items V1",
          description: "Route cache v1",
          operation: "SELECT",
          method: "GET",
          path: "/items-v1",
          dataSource: "pg-rc",
          limits: { timeoutMs: 2000, maxRows: 10 }
        },
        sql: "SELECT 1 AS ver",
        params: [],
        fields: [{ name: "ver", type: "INTEGER", permission: "Allowed" }]
      };
      const prop1 = await controlServer.publication.propose({ apiId: "rc-items", definition: v1Def, proposedBy: DEV_ACTOR, actor: DEV_ACTOR });
      await controlServer.publication.approve({ candidateId: prop1.candidate.id, reviewer: REV_ACTOR, actor: REV_ACTOR });
      await controlServer.publication.activate({ candidateId: prop1.candidate.id, actor: ADM_ACTOR });

      const consumer = await controlServer.identity.createConsumer({ id: "c-rc", name: "RC Consumer", kind: "agent", team: "platform" });
      const cred = await controlServer.identity.issueConsumerCredential(consumer.id);
      await controlStore.bindings.create({
        id: "b-rc",
        consumerId: consumer.id,
        apiId: "rc-items",
        environment: "prod",
        allowedFields: ["ver"],
        rateLimitPerMin: 500
      });

      // Give PG LISTEN/NOTIFY a brief moment to settle initial setup, then reset spy counter
      await new Promise((r) => setTimeout(r, 80));
      listActiveCount = 0;

      // Hit data node 5 times at /svc/items-v1 -> should build route table once and reuse cache 4 times
      for (let i = 0; i < 5; i += 1) {
        const res = await fetch(`${dataListen.url}/svc/items-v1`, {
          headers: { Authorization: `Bearer ${cred.rawSecret}` }
        });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).data[0].ver, 1);
      }
      assert.equal(listActiveCount, 1, "Data node must cache route table in memory instead of calling listActive per request");

      // Propose and activate a new API (/items-v2) via HTTP manage API on Control node
      const items2Def = {
        ...v1Def,
        api: { ...v1Def.api, name: "Items V2", path: "/items-v2" },
        sql: "SELECT 2 AS ver"
      };
      const prop2 = await controlServer.publication.propose({ apiId: "rc-items-v2", definition: items2Def, proposedBy: DEV_ACTOR, actor: DEV_ACTOR });
      const actRes = await fetch(`${controlListen.url}/manage/candidates/${prop2.candidate.id}/activate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      assert.equal(actRes.status, 200);

      await controlStore.bindings.create({
        id: "b-rc-v2",
        consumerId: consumer.id,
        apiId: "rc-items-v2",
        environment: "prod",
        allowedFields: ["ver"],
        rateLimitPerMin: 500
      });

      // Wait briefly for PG LISTEN/NOTIFY cross-instance invalidation to arrive on dataServer
      await new Promise((r) => setTimeout(r, 150));

      const v2Hit = await fetch(`${dataListen.url}/svc/items-v2`, {
        headers: { Authorization: `Bearer ${cred.rawSecret}` }
      });
      assert.equal(v2Hit.status, 200);
      assert.equal((await v2Hit.json()).data[0].ver, 2);

      // Existing v1 still serves 200 without interruption
      const v1Still = await fetch(`${dataListen.url}/svc/items-v1`, {
        headers: { Authorization: `Bearer ${cred.rawSecret}` }
      });
      assert.equal(v1Still.status, 200);
      assert.equal((await v1Still.json()).data[0].ver, 1);
    } finally {
      if (dataServer) await dataServer.close();
      if (controlServer) await controlServer.close();
      if (dataStore) await dataStore.close();
      if (controlStore) await controlStore.close();
    }
  });
});
