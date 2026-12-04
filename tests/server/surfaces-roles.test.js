"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { createStudioServerApp } = require("../../src/server/http");
const { createServingMetrics } = require("../../src/server/operations");
const { authorize } = require("../../src/server/authorization");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

async function listenApp(app) {
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  const addr = app.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        app.closeMcpStreams();
        app.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

describe("surface role splitting and debug delegation", () => {
  test("invalid role is rejected at app creation", () => {
    assert.throws(
      () =>
        createStudioServerApp({
          store: {},
          identity: {},
          publication: {},
          execution: {},
          mcp: {},
          datasources: {},
          role: "invalid-role"
        }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  });

  test("role='data' serves ops, /svc, /mcp and returns 404 for /manage, /auth, static", async () => {
    const base = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const app = createStudioServerApp({
      store: base.store,
      identity: base.identity,
      publication: base.publication,
      execution: base.execution,
      mcp: base.mcp,
      datasources: base.datasources,
      auth: base.auth,
      servingMetrics: createServingMetrics(),
      config: { environment: "prod", allowedHosts: ["127.0.0.1", "localhost"] },
      role: "data"
    });
    const running = await listenApp(app);
    try {
      assert.equal((await fetch(`${running.url}/healthz`)).status, 200);
      assert.equal((await fetch(`${running.url}/readyz`)).status, 200);
      assert.equal((await fetch(`${running.url}/metrics`)).status, 401);
      assert.equal((await fetch(`${running.url}/mcp`, { method: "POST" })).status, 401);
      assert.equal((await fetch(`${running.url}/svc/_catalog`)).status, 401);

      assert.equal((await fetch(`${running.url}/manage/apis`)).status, 404);
      assert.equal((await fetch(`${running.url}/auth/providers`)).status, 404);
      assert.equal((await fetch(`${running.url}/`)).status, 404);
      assert.equal((await fetch(`${running.url}/index.html`)).status, 404);
    } finally {
      await running.close();
      await base.close();
    }
  });

  test("role='control' serves ops, /manage, /auth, static and returns 404 for /svc, /mcp", async () => {
    const base = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const app = createStudioServerApp({
      store: base.store,
      identity: base.identity,
      publication: base.publication,
      execution: base.execution,
      mcp: base.mcp,
      datasources: base.datasources,
      auth: base.auth,
      servingMetrics: createServingMetrics(),
      config: { environment: "prod", allowedHosts: ["127.0.0.1", "localhost"] },
      role: "control"
    });
    const running = await listenApp(app);
    try {
      assert.equal((await fetch(`${running.url}/healthz`)).status, 200);
      assert.equal((await fetch(`${running.url}/readyz`)).status, 200);
      assert.equal((await fetch(`${running.url}/metrics`)).status, 401);
      assert.equal((await fetch(`${running.url}/auth/providers`)).status, 200);
      assert.equal((await fetch(`${running.url}/manage/apis`)).status, 401);
      assert.equal((await fetch(`${running.url}/`)).status, 200);

      assert.equal((await fetch(`${running.url}/svc/_catalog`)).status, 404);
      assert.equal((await fetch(`${running.url}/svc/anything`)).status, 404);
      assert.equal((await fetch(`${running.url}/mcp`, { method: "POST" })).status, 404);
    } finally {
      await running.close();
      await base.close();
    }
  });

  test("POST /manage/apis/:id/debug delegates to execution.executeDebug when available", async () => {
    const base = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    await base.identity.createAccount({
      id: "dbg-owner",
      name: "Dbg Owner",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "alpha"
    });
    const tok = await base.identity.issueAuthorToken({ accountId: "dbg-owner" });
    await base.store.datasources.create({ id: "ds-1", name: "DS1", dialect: "postgresql" });
    await base.publication.propose({
      apiId: "dbg-delegated",
      definition: {
        api: {
          name: "Dbg",
          description: "d",
          path: "/dbg-del",
          method: "GET",
          dataSource: "ds-1",
          limits: { maxRows: 10, timeoutMs: 1000 }
        },
        sql: "SELECT 1 AS ok",
        params: [],
        fields: [{ name: "ok", type: "INTEGER", permission: "Allowed" }]
      },
      proposedBy: { id: "dbg-owner", roles: [ROLES.DEVELOPER_OWNER], team: "alpha" }
    });

    const calls = [];
    const customExecution = {
      ...base.execution,
      async executeDebug(payload) {
        calls.push(payload);
        return { status: "200 OK", rows: "1", resultRows: [{ ok: 1 }], omittedFields: [], durationMs: 2 };
      }
    };

    const app = createStudioServerApp({
      store: base.store,
      identity: base.identity,
      publication: base.publication,
      execution: customExecution,
      mcp: base.mcp,
      datasources: base.datasources,
      config: { environment: "prod", allowedHosts: ["127.0.0.1", "localhost"] }
    });
    const running = await listenApp(app);
    try {
      const res = await fetch(`${running.url}/manage/apis/dbg-delegated/debug`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok.rawToken}`,
          "Content-Type": "application/json",
          "x-request-id": "trace-debug-0001"
        },
        body: JSON.stringify({ params: { x: 1 }, maxRows: 5, timeoutMs: 500, fields: ["ok"] })
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, "200 OK");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].apiId, "dbg-delegated");
      assert.equal(calls[0].actor.id, "dbg-owner");
      assert.deepEqual(calls[0].params, { x: 1 });
      assert.deepEqual(calls[0].requestedFields, ["ok"]);
      assert.equal(calls[0].maxRows, 5);
      assert.equal(calls[0].timeoutMs, 500);
      assert.equal(calls[0].requestId, "trace-debug-0001");
    } finally {
      await running.close();
      await base.close();
    }
  });

  test("centralized authorization table covers management actions", () => {
    assert.equal(authorize({ id: "a", roles: [ROLES.API_ADMIN] }, "consumers.manage").allowed, true);
    assert.equal(authorize({ id: "d", roles: [ROLES.DEVELOPER_OWNER], team: "t" }, "consumers.manage").reason, "missing-role");
    assert.equal(authorize({ id: "a", roles: [ROLES.API_ADMIN] }, "datasources.manage").reason, "missing-role");
    assert.equal(authorize({ id: "p", roles: [ROLES.PLATFORM_ADMIN] }, "datasources.manage").allowed, true);
    assert.equal(authorize({ id: "d", roles: [ROLES.DEVELOPER_OWNER], team: "t" }, "api.debug", { team: "t" }).allowed, true);
    assert.equal(authorize({ id: "d", roles: [ROLES.DEVELOPER_OWNER], team: "t" }, "api.debug", { team: "other" }).reason, "cross-team");
  });
});
