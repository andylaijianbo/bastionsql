const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createMemoryStore, createSqliteStore } = require("../../src/server/store");
const { createIdentityService } = require("../../src/server/identity");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { createExecutionService, hmacParamHash } = require("../../src/server/execution");
const { createExecutorRegistry, createSqlReadExecutor } = require("../../src/data-plane/executors");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

function makeDebugDefinition(overrides = {}) {
  return {
    api: {
      name: "Debug Users",
      description: "Debug user lookup",
      operation: "SELECT",
      dialect: "postgresql",
      method: "GET",
      path: "/debug/users",
      dataSource: "pg-debug",
      environment: "prod",
      ...(overrides.api || {})
    },
    sql: overrides.sql !== undefined ? overrides.sql : "SELECT id, name, ssn FROM users WHERE id = :id",
    params: overrides.params || [{ name: "id", type: "TEXT", required: true }],
    fields: overrides.fields || [
      { name: "id", type: "TEXT", permission: "Allowed" },
      { name: "name", type: "TEXT", permission: "Allowed" },
      { name: "ssn", type: "TEXT", permission: "Denied" }
    ]
  };
}

describe("Data Plane ExecutorRegistry and sql-read executor", () => {
  test("ExecutorRegistry dispatches by kind, defaults to sql-read, and rejects unregistered kind", async () => {
    const calls = [];
    const sqlRead = {
      kind: "sql-read",
      async execute(ctx) {
        calls.push({ handler: "sql-read", kind: ctx.kind, mode: ctx.mode });
        return { rows: [{ ok: true }], rowCount: 1, truncated: false };
      }
    };
    const httpUpstream = {
      kind: "http-upstream",
      async execute(ctx) {
        calls.push({ handler: "http-upstream", kind: ctx.kind, mode: ctx.mode });
        return { rows: [{ from: "http" }], rowCount: 1, truncated: false };
      }
    };

    const registry = createExecutorRegistry([sqlRead]);
    registry.register(httpUpstream);

    assert.equal(registry.has("sql-read"), true);
    assert.equal(registry.has("http-upstream"), true);
    assert.equal(registry.has("python-transform"), false);
    assert.deepEqual(registry.listKinds(), ["sql-read", "http-upstream"]);
    assert.equal(registry.get(), sqlRead);

    // Default dispatch without kind -> "sql-read"
    const resDefault = await registry.execute({
      mode: "consume",
      apiId: "api-1",
      environment: "prod",
      params: {},
      timeoutMs: 1000,
      maxRows: 10
    });
    assert.equal(resDefault.rowCount, 1);

    // Explicit kind dispatch -> "http-upstream"
    const resHttp = await registry.execute({
      kind: "http-upstream",
      mode: "debug",
      apiId: "api-2",
      environment: "dev",
      params: {},
      timeoutMs: 1000,
      maxRows: 10
    });
    assert.deepEqual(resHttp.rows, [{ from: "http" }]);
    assert.deepEqual(calls, [
      { handler: "sql-read", kind: "sql-read", mode: "consume" },
      { handler: "http-upstream", kind: "http-upstream", mode: "debug" }
    ]);

    await assert.rejects(
      () =>
        registry.execute({
          kind: "python-transform",
          mode: "consume",
          apiId: "api-3",
          environment: "prod",
          params: {},
          timeoutMs: 1000,
          maxRows: 10
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  });

  test("createSqlReadExecutor enforces datasource environment isolation and forwards bounded query", async () => {
    let executed = [];
    const mockDatasources = {
      async get(id) {
        if (id === "ds-dev") return { id, environment: "dev" };
        if (id === "ds-prod") return { id, environment: "prod" };
        return null;
      },
      async executeQuery(dsId, query) {
        executed.push({ dsId, query });
        if (dsId === "ds-raw-error") {
          throw new Error("driver socket reset");
        }
        return { rows: [{ id: 1 }], rowCount: 1, truncated: false };
      }
    };

    const executor = createSqlReadExecutor({ datasources: mockDatasources });
    assert.equal(executor.kind, "sql-read");

    // Cross-environment rejection (dev datasource cannot serve prod)
    await assert.rejects(
      () =>
        executor.execute({
          mode: "consume",
          apiId: "a1",
          environment: "prod",
          dataSourceId: "ds-dev",
          sql: "SELECT 1",
          params: { a: 1 },
          timeoutMs: 1500,
          maxRows: 25
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FORBIDDEN
    );
    assert.equal(executed.length, 0);

    // Matching environment succeeds
    const okRes = await executor.execute({
      mode: "debug",
      apiId: "a1",
      environment: "dev",
      dataSourceId: "ds-dev",
      sql: "SELECT 1",
      params: { a: 1 },
      timeoutMs: 1500,
      maxRows: 25
    });
    assert.equal(okRes.rowCount, 1);
    assert.equal(executed.length, 1);
    assert.deepEqual(executed[0], {
      dsId: "ds-dev",
      query: { sql: "SELECT 1", params: { a: 1 }, timeoutMs: 1500, maxRows: 25 }
    });

    // Non-KernelError from driver is masked as SQLAPI_EXECUTION_FAILED
    await assert.rejects(
      () =>
        executor.execute({
          mode: "consume",
          apiId: "a1",
          environment: "prod",
          dataSourceId: "ds-raw-error",
          sql: "SELECT 1",
          params: {},
          timeoutMs: 1500,
          maxRows: 25
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_EXECUTION_FAILED && !err.message.includes("socket")
    );
  });
});

describe("ExecutionService.executeDebug pipeline", () => {
  test("rejects non-read-only or invalid SQL with SQLAPI_SQL_REJECTED", async () => {
    const store = createMemoryStore();
    const identity = createIdentityService(store);
    let queryCalled = false;
    const datasources = {
      async get() {
        return { id: "pg-debug", environment: "prod" };
      },
      async executeQuery() {
        queryCalled = true;
        return { rows: [], rowCount: 0, truncated: false };
      }
    };
    const execution = createExecutionService({ store, identity, datasources });
    const actor = { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "core" };

    for (const badSql of [
      "DELETE FROM users WHERE id = :id",
      "INSERT INTO users (id) VALUES (:id)",
      "SELECT id FROM users WHERE id = :id FOR UPDATE",
      "SELECT FROM WHERE"
    ]) {
      await assert.rejects(
        () =>
          execution.executeDebug({
            actor,
            apiId: "dbg-api",
            definition: makeDebugDefinition({ sql: badSql }),
            params: { id: "u-1" }
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_SQL_REJECTED
      );
    }
    assert.equal(queryCalled, false);
  });

  test("rejects explicitly requested Denied field with SQLAPI_FIELD_DENIED and omits Denied fields from rows", async () => {
    const mockPg = createMockPgAdapter();
    const store = createMemoryStore();
    const identity = createIdentityService(store);
    const datasources = createDataSourceRegistry(store, {
      datasourceAdapters: { postgresql: mockPg }
    });
    await datasources.register({ id: "pg-debug", name: "Debug DB", dialect: "postgresql" });
    mockPg.seedMockTable("pg-debug", "users", [
      { id: "u-1", name: "Alice", ssn: "000-11-2222" }
    ]);

    const execution = createExecutionService({ store, identity, datasources });
    const actor = { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "core" };
    const definition = makeDebugDefinition();

    await assert.rejects(
      () =>
        execution.executeDebug({
          actor,
          apiId: "dbg-api",
          definition,
          params: { id: "u-1" },
          requestedFields: ["id", "ssn"]
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FIELD_DENIED
    );

    await assert.rejects(
      () =>
        execution.executeDebug({
          actor,
          apiId: "dbg-api",
          definition,
          params: { id: "u-1" },
          requestedFields: "ssn"
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_FIELD_DENIED
    );

    const ok = await execution.executeDebug({
      actor,
      apiId: "dbg-api",
      definition,
      params: { id: "u-1" },
      requestedFields: ["id", "name"]
    });
    assert.equal(ok.status, "200 OK");
    assert.equal(ok.rows, "1");
    assert.deepEqual(ok.resultRows, [{ id: "u-1", name: "Alice" }]);
    assert.deepEqual(ok.omittedFields, ["ssn"]);
    assert.equal(typeof ok.durationMs, "number");
  });

  test("clamps maxRows and timeoutMs to config.limits caps and executes via ExecutorRegistry", async () => {
    const store = createMemoryStore();
    const identity = createIdentityService(store);
    const seenContexts = [];
    const customRegistry = createExecutorRegistry([
      {
        kind: "sql-read",
        async execute(ctx) {
          seenContexts.push(ctx);
          return {
            rows: [{ id: "u-1", name: "Alice", ssn: "secret" }],
            rowCount: 1,
            truncated: true
          };
        }
      }
    ]);

    const execution = createExecutionService({
      store,
      identity,
      datasources: {
        async executeQuery() {
          throw new Error("should not bypass registry");
        }
      },
      config: {
        limits: {
          defaultMaxRows: 50,
          maxMaxRows: 25,
          defaultTimeoutMs: 2000,
          maxTimeoutMs: 1200
        }
      },
      executorRegistry: customRegistry
    });

    const actor = { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "core" };
    const definition = makeDebugDefinition();

    // Above caps -> clamped to min(default, max) = 25 rows, 1200 ms
    await execution.executeDebug({
      actor,
      apiId: "dbg-limits",
      definition,
      params: { id: "u-1" },
      maxRows: 500,
      timeoutMs: 9000,
      requestId: "req-123"
    });
    assert.equal(seenContexts.length, 1);
    assert.equal(seenContexts[0].kind, "sql-read");
    assert.equal(seenContexts[0].mode, "debug");
    assert.equal(seenContexts[0].maxRows, 25);
    assert.equal(seenContexts[0].timeoutMs, 1200);
    assert.equal(seenContexts[0].requestId, "req-123");

    // Below lower bounds -> timeoutMs clamped to >= 10, maxRows within cap
    await execution.executeDebug({
      actor,
      apiId: "dbg-limits",
      definition,
      params: { id: "u-1" },
      maxRows: 5,
      timeoutMs: 1
    });
    assert.equal(seenContexts[1].maxRows, 5);
    assert.equal(seenContexts[1].timeoutMs, 10);
  });

  test("writes debug invocation and audit atomically inside withTransaction and rolls back on audit failure", async () => {
    const store = createSqliteStore(":memory:");
    const identity = createIdentityService(store);
    const mockPg = createMockPgAdapter();
    const datasources = createDataSourceRegistry(store, {
      datasourceAdapters: { postgresql: mockPg }
    });
    await datasources.register({ id: "pg-debug", name: "Debug DB", dialect: "postgresql" });
    mockPg.seedMockTable("pg-debug", "users", [{ id: "u-1", name: "Alice", ssn: "000-11-2222" }]);

    let txCount = 0;
    const origTx = store.transaction.bind(store);
    store.transaction = async (fn) => {
      txCount += 1;
      return origTx(fn);
    };

    const execution = createExecutionService({
      store,
      identity,
      datasources,
      paramHashKey: "custom_instance_debug_hash_key_32b"
    });
    const actor = { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "core" };
    const definition = makeDebugDefinition();

    try {
      await execution.executeDebug({
        actor,
        apiId: "dbg-tx",
        definition,
        params: { id: "u-1" }
      });

      assert.equal(txCount, 1);
      const invs = await store.invocations.list({ apiId: "dbg-tx" });
      assert.equal(invs.length, 1);
      assert.equal(invs[0].channel, "debug");
      assert.equal(invs[0].outcome, "OK");
      assert.equal(invs[0].paramHash, hmacParamHash({ id: "u-1" }, "custom_instance_debug_hash_key_32b"));

      const audits = await store.auditEvents.list({ action: "api.debug" });
      assert.equal(audits.length, 1);
      assert.equal(audits[0].targetId, "dbg-tx");

      // Simulate audit failure inside transaction -> invocation must roll back
      const origAuditCreate = store.auditEvents.create.bind(store.auditEvents);
      store.auditEvents.create = async () => {
        throw new Error("audit store failure");
      };
      try {
        await assert.rejects(
          () =>
            execution.executeDebug({
              actor,
              apiId: "dbg-tx",
              definition,
              params: { id: "u-1" }
            }),
          /audit store failure/
        );
      } finally {
        store.auditEvents.create = origAuditCreate;
      }

      const invsAfterFail = await store.invocations.list({ apiId: "dbg-tx" });
      assert.equal(invsAfterFail.length, 1, "failed transaction must roll back debug invocation");
    } finally {
      await store.close();
    }
  });
});
