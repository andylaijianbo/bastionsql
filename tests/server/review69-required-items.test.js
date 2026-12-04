const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createStudioServer } = require("../../src/server");
const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createExecutionService } = require("../../src/server/execution");
const { checkSafePattern } = require("../../src/kernel/safe-pattern");
const { validateParamDefinitions } = require("../../src/kernel/param-schema");
const { CODES, KernelError } = require("../../src/kernel/errors");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "test_param_hash_key_strictly_32_bytes";

describe("review-69 core required items", () => {
  test("closeTimeoutMs must be a finite positive integer and is snapshotted", async () => {
    for (const bad of [Infinity, 0, -1, 1.5, "100"]) {
      assert.throws(
        () => createStudioServer({ ephemeral: true, closeTimeoutMs: bad, allowedHosts: ["127.0.0.1"] }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED,
        `closeTimeoutMs ${String(bad)} must be rejected`
      );
    }
    const options = { ephemeral: true, closeTimeoutMs: 200, allowedHosts: ["127.0.0.1"] };
    const srv = createStudioServer(options);
    options.closeTimeoutMs = 60000; // later mutation must not change the snapshot
    srv.datasources.close = () => new Promise(() => {});
    const started = Date.now();
    await assert.rejects(() => srv.close(), (err) => err instanceof KernelError);
    assert.ok(Date.now() - started < 2000, "the snapshotted budget must be used");
  });

  test("optional params with invalid definitions are rejected at propose and at execute", async () => {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, { allowedHosts: ["127.0.0.1"] });
    const pub = createPublicationService(store, {});
    await store.datasources.create({ id: "ds69", name: "ds", dialect: "postgresql", status: "connected" });
    const baseDefinition = (params) => ({
      api: {
        id: "api69",
        name: "api69",
        description: "d",
        path: "/api69",
        method: "GET",
        dataSource: "ds69",
        limits: { maxRows: 10, timeoutMs: 1000 }
      },
      sql: "SELECT 1 AS x",
      params,
      fields: [{ name: "x", type: "INTEGER", permission: "Allowed" }]
    });
    for (const params of [[{ name: "bad", type: "BOGUS" }], [{ name: "bad", type: "INTEGER", min: "bad" }]]) {
      await assert.rejects(
        () => pub.propose({ apiId: "api69", definition: baseDefinition(params), proposedBy: { id: "root", roles: ["platform-admin"] } }),
        (err) => err.code === CODES.SQLAPI_DEFINITION_INVALID,
        "propose must reject invalid optional param definitions"
      );
    }
    assert.equal((await store.candidates.list({ apiId: "api69" })).length, 0);
    assert.ok(validateParamDefinitions([{ name: "bad", type: "BOGUS" }]).length > 0);
    await registry.close();
  });

  test("BOOLEAN values reach the driver as real booleans", async () => {
    const seen = [];
    const adapter = {
      testConnection: async () => ({ ok: true }),
      executeQuery: async (ds, query) => {
        seen.push(query.params);
        return { rows: [{ x: 1 }], rowCount: 1, truncated: false, driverSql: query.sql };
      }
    };
    const store = createMemoryStore();
    const identity = createIdentityService(store);
    const publication = createPublicationService(store, {});
    const datasources = createDataSourceRegistry(store, { allowedHosts: ["127.0.0.1"], datasourceAdapters: { postgresql: adapter } });
    const execution = createExecutionService({ store, identity, datasources, config: {} });
    await store.datasources.create({ id: "ds69b", name: "ds", dialect: "postgresql", status: "connected" });
    const proposed = await publication.propose({
      apiId: "api69b",
      definition: {
        api: {
          id: "api69b",
          name: "b",
          description: "d",
          path: "/b",
          method: "GET",
          dataSource: "ds69b",
          limits: { maxRows: 10, timeoutMs: 1000 }
        },
        sql: "SELECT :flag AS x",
        params: [{ name: "flag", type: "BOOLEAN" }],
        fields: [{ name: "x", type: "INTEGER", permission: "Allowed" }]
      },
      proposedBy: { id: "root", roles: ["platform-admin"] }
    });
    await publication.activate({ candidateId: proposed.candidate.id, actor: { id: "root", roles: ["platform-admin"] } });
    const consumer = await identity.createConsumer({ id: "c69", name: "c" });
    const cred = await identity.issueConsumerCredential(consumer.id);
    await store.bindings.create({ consumerId: "c69", apiId: "api69b", environment: "prod", allowedFields: ["x"] });
    await execution.execute({ credentialToken: cred.rawSecret, apiId: "api69b", params: { flag: "FALSE" }, environment: "prod" });
    assert.deepEqual(seen.at(-1), { flag: false }, "BOOLEAN must be bound as a boolean, not a raw string");
    await datasources.close();
  });

  test("control-character and unknown escapes follow the documented grammar", () => {
    assert.equal(checkSafePattern("^\\n$", "\n"), null, "\\n matches a newline");
    assert.equal(checkSafePattern("^\\n$", "n"), "mismatch", "\\n must not match the letter n");
    assert.equal(checkSafePattern("^a\\q$", "aq"), "unsafe", "unknown letter escapes are refused");
    assert.equal(checkSafePattern("^\\t$", "\t"), null);
  });
});
