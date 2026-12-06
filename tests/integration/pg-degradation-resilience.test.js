"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-pg-resilience-secret-32b";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-pg-resilience-param-32b";

const net = require("node:net");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();

function createFaultyTcpProxy(targetHost, targetPort) {
  let outage = false;
  const activeSockets = new Set();

  const server = net.createServer((clientSocket) => {
    if (outage) {
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(targetPort, targetHost);
    activeSockets.add(clientSocket);
    activeSockets.add(upstream);

    const cleanup = () => {
      activeSockets.delete(clientSocket);
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    clientSocket.on("error", cleanup);
    upstream.on("error", cleanup);
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);

    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });

  return {
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const addr = server.address();
      return { host: "127.0.0.1", port: addr.port };
    },
    setOutage(enabled) {
      outage = Boolean(enabled);
      if (outage) {
        for (const sock of [...activeSockets]) {
          sock.destroy();
        }
      }
    },
    async close() {
      this.setOutage(true);
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

const ADMIN_ACTOR = {
  id: "resilience-admin",
  roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
  team: "platform"
};

test("PG integration: shared PG degradation fails closed on queries/audit, recovers pool, and propagates revocations immediately across control/data split", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const proxy = createFaultyTcpProxy(connection.host, connection.port);
    const proxyEndpoint = await proxy.listen();

    let controlStore = null;
    let dataStore = null;
    let controlServer = null;
    let dataServer = null;
    try {
      controlStore = createPostgresStore({
        schema,
        pool: pgClientConfig(connection),
        max: 3,
        connectTimeoutMs: 2000,
        statementTimeoutMs: 5000
      });
      await controlStore.ready;

      // Data plane shares the same PostgreSQL schema through the fault-injectable TCP proxy.
      dataStore = createPostgresStore({
        schema,
        pool: {
          ...pgClientConfig(connection),
          host: proxyEndpoint.host,
          port: proxyEndpoint.port
        },
        max: 2,
        connectTimeoutMs: 400,
        statementTimeoutMs: 1000
      });
      await dataStore.ready;

      controlServer = createStudioServer({
        store: controlStore,
        role: "control",
        allowedHosts: [connection.host, "127.0.0.1"],
        config: {
          role: "control",
          store: { type: "postgres", schema },
          cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 }
        }
      });
      dataServer = createStudioServer({
        store: dataStore,
        role: "data",
        allowedHosts: [connection.host, "127.0.0.1"],
        config: {
          role: "data",
          store: { type: "postgres", schema },
          cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 }
        }
      });

      const controlListen = await controlServer.listen(0, "127.0.0.1");
      const dataListen = await dataServer.listen(0, "127.0.0.1");
      // Role isolation sanity check: control serves /manage, not /svc; data serves /svc, not /manage
      const manageOnData = await fetch(`${dataListen.url}/manage/apis`);
      assert.equal(manageOnData.status, 404);
      const svcOnControl = await fetch(`${controlListen.url}/svc/fast`);
      assert.equal(svcOnControl.status, 404);

      const admin = await controlServer.identity.bootstrapAdmin({ id: "ops-root", name: "Ops Root" });
      await controlServer.datasources.register({
        id: "pg-target",
        name: "PG Target",
        dialect: "postgresql",
        connection: { connectionString: connection.url }
      });

      await executor.query(`CREATE TABLE "${schema}".heavy_rows (id INTEGER NOT NULL)`);
      await executor.query(`INSERT INTO "${schema}".heavy_rows (id) SELECT g FROM generate_series(1, 1000) AS g`);

      // Publish fast read API and intentionally slow pure-SQL read API (timeoutMs = 50ms vs 1B-row cross join)
      const fastProp = await controlServer.publication.propose({
        apiId: "res-fast",
        definition: {
          api: {
            name: "Fast Query",
            description: "Fast health read",
            operation: "SELECT",
            method: "GET",
            path: "/fast",
            dataSource: "pg-target",
            limits: { timeoutMs: 2000, maxRows: 10 }
          },
          sql: "SELECT 1 AS ok",
          params: [],
          fields: [{ name: "ok", type: "INTEGER", permission: "Allowed" }]
        },
        proposedBy: ADMIN_ACTOR
      });
      await controlServer.publication.activate({ candidateId: fastProp.candidate.id, actor: ADMIN_ACTOR });

      const slowProp = await controlServer.publication.propose({
        apiId: "res-slow",
        definition: {
          api: {
            name: "Slow Query",
            description: "Full cross join exceeding statement timeout",
            operation: "SELECT",
            method: "GET",
            path: "/slow",
            dataSource: "pg-target",
            limits: { timeoutMs: 50, maxRows: 10 }
          },
          sql: `SELECT COUNT(*)::text AS waited FROM "${schema}".heavy_rows a, "${schema}".heavy_rows b, "${schema}".heavy_rows c`,
          params: [],
          fields: [{ name: "waited", type: "TEXT", permission: "Allowed" }]
        },
        proposedBy: ADMIN_ACTOR
      });
      await controlServer.publication.activate({ candidateId: slowProp.candidate.id, actor: ADMIN_ACTOR });

      const consumer = await controlServer.identity.createConsumer({
        id: "c-res",
        name: "Resilience Consumer",
        kind: "agent",
        team: "platform"
      });
      const cred1 = await controlServer.identity.issueConsumerCredential(consumer.id);
      const binding1 = await controlStore.bindings.create({
        id: "b-res-fast",
        consumerId: consumer.id,
        apiId: "res-fast",
        environment: "prod",
        allowedFields: ["ok"],
        rateLimitPerMin: 500
      });
      await controlStore.bindings.create({
        id: "b-res-slow",
        consumerId: consumer.id,
        apiId: "res-slow",
        environment: "prod",
        allowedFields: ["waited"],
        rateLimitPerMin: 500
      });

      // 1. Slow query times out cleanly (504 SQLAPI_TIMEOUT) and does NOT exhaust the data pool
      const slowRes = await fetch(`${dataListen.url}/svc/slow`, {
        headers: { Authorization: `Bearer ${cred1.rawSecret}` }
      });
      assert.equal(slowRes.status, 504);
      assert.equal((await slowRes.json()).code, CODES.SQLAPI_TIMEOUT);

      const burstResults = await Promise.all(
        Array.from({ length: 4 }, () =>
          fetch(`${dataListen.url}/svc/fast`, {
            headers: { Authorization: `Bearer ${cred1.rawSecret}` }
          })
        )
      );
      for (const res of burstResults) {
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.data[0].ok, 1);
      }

      // 2. Transient PG outage: data plane fails closed cleanly, then recovers automatically when PG returns
      proxy.setOutage(true);
      const outageRes = await fetch(`${dataListen.url}/svc/fast`, {
        headers: { Authorization: `Bearer ${cred1.rawSecret}` }
      });
      assert.ok(!outageRes.ok, `Expected non-2xx during PG outage, got ${outageRes.status}`);

      proxy.setOutage(false);
      const recoveredRes = await fetch(`${dataListen.url}/svc/fast`, {
        headers: { Authorization: `Bearer ${cred1.rawSecret}` }
      });
      assert.equal(recoveredRes.status, 200);
      assert.equal((await recoveredRes.json()).data[0].ok, 1);

      // 3. Immediate cross-instance revocation visibility (zero stale-cache window)
      const revokeBindRes = await fetch(`${controlListen.url}/manage/bindings/${binding1.id}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "resilience revocation drill" })
      });
      assert.equal(revokeBindRes.status, 200);

      const postBindRevokeRes = await fetch(`${dataListen.url}/svc/fast`, {
        headers: { Authorization: `Bearer ${cred1.rawSecret}` }
      });
      assert.equal(postBindRevokeRes.status, 403);
      assert.equal((await postBindRevokeRes.json()).code, CODES.SQLAPI_FORBIDDEN);

      // Re-bind and test credential revocation
      await controlStore.bindings.create({
        id: "b-res-fast-2",
        consumerId: consumer.id,
        apiId: "res-fast",
        environment: "prod",
        allowedFields: ["ok"],
        rateLimitPerMin: 500
      });
      const beforeCredRevoke = await fetch(`${dataListen.url}/svc/fast`, {
        headers: { Authorization: `Bearer ${cred1.rawSecret}` }
      });
      assert.equal(beforeCredRevoke.status, 200);

      const credId = cred1.credentialId;
      assert.ok(credId);
      const revokeCredRes = await fetch(
        `${controlListen.url}/manage/credentials/${credId}/revoke`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({})
        }
      );
      assert.equal(revokeCredRes.status, 200);

      const afterCredRevoke = await fetch(`${dataListen.url}/svc/fast`, {
        headers: { Authorization: `Bearer ${cred1.rawSecret}` }
      });
      assert.equal(afterCredRevoke.status, 401);
      assert.equal((await afterCredRevoke.json()).code, CODES.SQLAPI_UNAUTHENTICATED);

      // 4. Transactional audit integrity: if audit insert fails in PG, control mutation rolls back cleanly
      await executor.query(`
        CREATE OR REPLACE FUNCTION "${schema}".fail_audit_insert() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'simulated_audit_failure' USING ERRCODE = '57P01';
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_audit BEFORE INSERT ON "${schema}".audit_events
        FOR EACH ROW EXECUTE FUNCTION "${schema}".fail_audit_insert();
      `);

      const failedConsumerRes = await fetch(`${controlListen.url}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id: "c-should-rollback", name: "Rolled Back", kind: "agent", team: "platform" })
      });
      assert.ok(!failedConsumerRes.ok, `Expected failure when audit fails, got ${failedConsumerRes.status}`);
      const ghostConsumer = await controlStore.consumers.get("c-should-rollback");
      assert.equal(ghostConsumer, null, "Consumer insert must roll back when audit_events write fails");

      await executor.query(`DROP TRIGGER trg_fail_audit ON "${schema}".audit_events`);
      const validConsumerRes = await fetch(`${controlListen.url}/manage/consumers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id: "c-audit-recovered", name: "Recovered", kind: "agent", team: "platform" })
      });
      assert.ok(validConsumerRes.ok, `Expected 2xx after dropping failing trigger, got ${validConsumerRes.status}`);
      const auditVerifyRes = await fetch(`${controlListen.url}/manage/audit/verify`, {
        headers: { Authorization: `Bearer ${admin.rawToken}` }
      });
      assert.equal(auditVerifyRes.status, 200);
      const auditVerify = await auditVerifyRes.json();
      assert.equal(auditVerify.valid, true, "Audit hash chain must remain unbroken after failure & rollback");
      assert.equal(auditVerify.complete, true);
    } finally {
      if (dataServer) await dataServer.close();
      if (controlServer) await controlServer.close();
      if (dataStore) await dataStore.close();
      if (controlStore) await controlStore.close();
      await proxy.close();
    }
  });
});
