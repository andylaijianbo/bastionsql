const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createAuthFailureLimiter } = require("../../src/server/auth-failure-limiter");
const { CODES, KernelError } = require("../../src/kernel/errors");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "test_param_hash_key_strictly_32_bytes";

describe("Phase 0 completion evidence", () => {
  test("failure limiter recovers after the window with a controlled clock", () => {
    let nowMs = 1000000;
    const limiter = createAuthFailureLimiter({ limitPerMin: 1, maxBuckets: 2, now: () => nowMs });
    assert.equal(limiter.check("ip-1").allowed, true);
    const denied = limiter.check("ip-1");
    assert.equal(denied.allowed, false);
    assert.ok(denied.retryAfterSeconds >= 1);
    nowMs += 60000;
    assert.equal(limiter.check("ip-1").allowed, true, "the window must recover");
    limiter.check("ip-2");
    limiter.check("ip-3");
    assert.ok(limiter.bucketCount() <= 2, "total capacity must not exceed maxBuckets");
  });

  test("audit failure during a rejected login is reported, not silently accepted", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const { url } = await srv.listen(0, "127.0.0.1");
    let auditAttempts = 0;
    let securityWarnings = 0;
    const originalError = console.error;
    console.error = (...args) => {
      if (args.join(" ").includes("[Security]")) securityWarnings += 1;
    };
    const originalCreate = srv.store.auditEvents.create.bind(srv.store.auditEvents);
    srv.store.auditEvents.create = async () => {
      auditAttempts += 1;
      throw new Error("audit sink down");
    };
    try {
      const res = await fetch(url + "/manage/apis", { headers: { Authorization: "Bearer nope" } });
      assert.equal(res.status, 401);
      const text = await res.text();
      assert.equal(text.includes("nope"), false, "no raw token in the response");
    } finally {
      srv.store.auditEvents.create = originalCreate;
      console.error = originalError;
      await srv.close();
    }
    assert.ok(auditAttempts > 0, "the audit write must have been attempted");
    assert.ok(securityWarnings > 0, "an unavailable audit sink must emit a security warning");
  });

  test("an unregistered datasource is refused even when the adapter has a mock table", async () => {
    const adapter = {
      mockDatabases: new Map([["ghost", new Map()]]),
      testConnection: async () => ({ ok: true }),
      executeQuery: async () => ({ rows: [{ x: 1 }], rowCount: 1, truncated: false }),
      seedMockTable() {},
      getMockTable() {
        return null;
      }
    };
    const registry = createDataSourceRegistry(createMemoryStore(), {
      allowedHosts: ["127.0.0.1"],
      datasourceAdapters: { postgresql: adapter }
    });
    try {
      await assert.rejects(
        () => registry.executeQuery("ghost", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
      );
    } finally {
      await registry.close();
    }
  });

  test("settings reports secret presence from startup resolution only", async () => {
    const env = { NODE_ENV: "test", CUSTOM_SK: "custom-secret-value", CUSTOM_PK: "custom-param-value" };
    const srv = createStudioServer({
      env,
      config: {
        store: { type: "memory" },
        secrets: { secretKeyEnv: "CUSTOM_SK", paramHashKeyEnv: "CUSTOM_PK" },
        allowedHosts: ["127.0.0.1", "localhost"]
      }
    });
    const { url } = await srv.listen(0, "127.0.0.1");
    try {
      const boot = await srv.identity.bootstrapAdmin({ id: "settings-admin" });
      delete env.CUSTOM_SK;
      const res = await fetch(url + "/manage/settings", { headers: { Authorization: "Bearer " + boot.rawToken } });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.secrets.secretKeyConfigured, true);
      assert.equal(body.secrets.paramHashKeyConfigured, true);
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes("custom-secret-value"), false, "secret values must never be returned");
      assert.equal(serialized.includes("custom-param-value"), false);
      assert.deepEqual(Object.keys(body.secrets).sort(), [
        "paramHashKeyConfigured",
        "paramHashKeyEnv",
        "secretKeyConfigured",
        "secretKeyEnv"
      ]);
    } finally {
      await srv.close();
    }
  });


  test("server.close propagates an owned resource close failure and can be retried", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const originalClose = srv.datasources.close.bind(srv.datasources);
    let attempts = 0;
    srv.datasources.close = async () => {
      attempts += 1;
      if (attempts === 1) throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "pools stuck", { retry: true });
    };
    await assert.rejects(() => srv.close(), (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
    srv.datasources.close = originalClose;
    await srv.close();
    assert.equal(attempts, 1, "the first close failed once and the retry used the real close");
  });
  test("settings reports false when the configured env name is absent", async () => {
    const srv = createStudioServer({
      env: { NODE_ENV: "test" },
      config: {
        store: { type: "memory" },
        secrets: { secretKeyEnv: "MISSING_SK", paramHashKeyEnv: "MISSING_PK" },
        allowedHosts: ["127.0.0.1", "localhost"]
      }
    });
    const { url } = await srv.listen(0, "127.0.0.1");
    try {
      const boot = await srv.identity.bootstrapAdmin({ id: "settings-admin-2" });
      const res = await fetch(url + "/manage/settings", { headers: { Authorization: "Bearer " + boot.rawToken } });
      const body = await res.json();
      assert.equal(body.secrets.secretKeyConfigured, false);
      assert.equal(body.secrets.paramHashKeyConfigured, false);
    } finally {
      await srv.close();
    }
  });
});
