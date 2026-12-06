"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

test("GET /manage/events rejects unauthenticated callers and streams ready + domain events with clean shutdown", async () => {
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1"],
    datasourceAdapters: { postgresql: createMockPgAdapter() }
  });
  const listen = await server.listen(0, "127.0.0.1");

  const abortCtrl = new AbortController();
  let reader = null;
  try {
    // 1. Unauthenticated caller rejected with 401
    const unauth = await fetch(`${listen.url}/manage/events`);
    assert.equal(unauth.status, 401);

    await server.datasources.register({
      id: "pg-main",
      name: "PG Main",
      dialect: "postgresql",
      connection: { host: "127.0.0.1", port: 5432, database: "app", user: "app" }
    });
    const admin = await server.identity.bootstrapAdmin({ id: "sse-admin", name: "SSE Admin" });

    // 2. Connect authenticated SSE client
    const sseRes = await fetch(`${listen.url}/manage/events`, {
      headers: { Authorization: `Bearer ${admin.rawToken}` },
      signal: abortCtrl.signal
    });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get("content-type") || "").includes("text/event-stream"));

    reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const frames = [];

    const collectUntil = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(frames)) return;
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (chunk.trim() && !chunk.startsWith(":")) {
            frames.push(chunk);
          }
        }
      }
      assert.ok(predicate(frames), `Timed out waiting for expected SSE frame. Received: ${JSON.stringify(frames)}`);
    };

    // Expect initial ready frame
    await collectUntil((arr) => arr.some((f) => f.includes("event: ready")));

    // Trigger candidate propose -> approve -> activate over HTTP manage API
    const propRes = await fetch(`${listen.url}/manage/apis/sse-demo/candidates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        api: {
          name: "SSE Demo",
          description: "Test live SSE events",
          operation: "SELECT",
          method: "GET",
          path: "/sse-demo",
          dataSource: "pg-main",
          limits: { timeoutMs: 2000, maxRows: 10 }
        },
        sql: "SELECT 1 AS ok",
        params: [],
        fields: [{ name: "ok", type: "INTEGER", permission: "Allowed" }]
      })
    });
    assert.equal(propRes.status, 200);
    const propBody = await propRes.json();

    await collectUntil((arr) => arr.some((f) => f.includes('"type":"candidate.updated"') && f.includes('"action":"propose"')));

    const actRes = await fetch(`${listen.url}/manage/candidates/${propBody.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${admin.rawToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(actRes.status, 200);

    await collectUntil((arr) => arr.some((f) => f.includes('"type":"release.activated"') && f.includes('"apiId":"sse-demo"')));

    // Verify no secret/token fields leaked into any SSE frame
    for (const f of frames) {
      assert.ok(!f.includes(admin.rawToken));
    }

    // 3. Test write-ticket event emission
    await server.identity.createAccount({ id: "sse-rev", name: "SSE Rev", roles: [ROLES.REVIEWER], team: "platform" });
    const revSess = await server.auth.sessionManager.issue({ accountId: "sse-rev" });
    const ticketRes = await fetch(`${listen.url}/manage/apis/sse-demo/write-tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${revSess.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ maxEstimatedRows: 20, reason: "SSE notification verification" })
    });
    assert.equal(ticketRes.status, 200);
    await collectUntil((arr) => arr.some((f) => f.includes('"type":"write.ticket.updated"') && f.includes('"action":"issued"')));
  } finally {
    abortCtrl.abort();
    if (reader) {
      await reader.cancel().catch(() => {});
    }
    await server.close();
  }
});
