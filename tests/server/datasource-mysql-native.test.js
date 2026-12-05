"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "mysql_native_secret_key_strictly_32bytes";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "mysql_native_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { CODES } = require("../../src/kernel/errors");

test("DataSourceRegistry natively registers MySQL, enforces host rules, rejects unsupported dialects, and closes cleanly", async () => {
  const store = createMemoryStore({ secretKey: process.env.DATAAPI_SECRET_KEY });
  const registry = createDataSourceRegistry(store, {
    allowedHosts: ["mysql.internal.example"]
  });

  try {
    // Host allow-list & IP-literal TLS check apply even for native MySQL without injected adapters
    await assert.rejects(
      () =>
        registry.register({
          id: "mysql-bad-host",
          dialect: "mysql",
          connection: { host: "evil.external.example", port: 3306, database: "shop", user: "u", password: "p" }
        }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
    );

    await assert.rejects(
      () =>
        registry.register({
          id: "oracle-ds",
          dialect: "oracle",
          connection: { host: "mysql.internal.example", port: 1521, database: "orcl" }
        }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED && /unsupported/i.test(err.message)
    );

    // Valid MySQL registration succeeds cleanly without caller injecting datasourceAdapters
    const reg = await registry.register({
      id: "mysql-orders",
      name: "MySQL Orders",
      dialect: "mysql",
      environment: "prod",
      connection: {
        host: "mysql.internal.example",
        port: 3306,
        database: "orders",
        user: "svc",
        password: "secret"
      }
    });
    assert.equal(reg.id, "mysql-orders");
    assert.equal(reg.dialect, "mysql");
    assert.equal(reg.environment, "prod");
    assert.equal(reg.status, "unavailable");

    // testConnection probes through the built-in MySQL adapter
    const probe = await registry.testConnection("mysql-orders");
    assert.equal(probe.ok, false);
  } finally {
    await registry.close();
  }
});

test("createStudioServer natively wires MySQL execution and propagates ds.dialect to ExecutionService", async (t) => {
  const calls = [];
  const server = createStudioServer({
    ephemeral: true,
    isDevInsecure: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: {
      mysql: {
        async testConnection() {
          return { ok: true };
        },
        async executeQuery(ds, req) {
          calls.push({ op: "query", dialect: ds.dialect, sql: req.sql, params: req.params });
          return {
            rows: [{ id: 1, label: "mysql-row" }],
            rowCount: 1,
            truncated: false
          };
        },
        async estimateWriteRows() {
          return 1;
        },
        async executeWrite(ds, req) {
          calls.push({ op: "write", dialect: ds.dialect, sql: req.sql, params: req.params, idem: req.idempotencyKey });
          return {
            rows: [],
            rowCount: 1,
            truncated: false,
            metadata: { idempotencyKey: req.idempotencyKey, replayed: false }
          };
        },
        async close() {}
      }
    }
  });
  const running = await server.listen(0, "127.0.0.1");
  t.after(async () => {
    await server.close();
  });

  await server.datasources.register({
    id: "mysql-main",
    name: "MySQL Main",
    dialect: "mysql",
    environment: "prod",
    connection: { host: "127.0.0.1", port: 3306, database: "shop", user: "dataapi", password: "pw" }
  });

  await server.identity.createConsumer({ id: "app-mysql", name: "App MySQL", team: "alpha" });
  const cred = await server.identity.issueConsumerCredential("app-mysql");

  // Publish a read API without specifying api.dialect (inferred from ds.dialect = mysql)
  const readDef = {
    api: {
      name: "MySQL Read",
      description: "Read rows from MySQL",
      operation: "SELECT",
      method: "GET",
      path: "/mysql/items",
      dataSource: "mysql-main",
      limits: { timeoutMs: 3000, maxRows: 50 }
    },
    sql: "SELECT id, label FROM items WHERE id = :id",
    params: [{ name: "id", type: "INTEGER", required: true, source: "query", description: "Item ID" }],
    fields: [
      { name: "id", type: "INTEGER", permission: "Allowed", description: "ID" },
      { name: "label", type: "TEXT", permission: "Allowed", description: "Label" }
    ]
  };
  await server.store.apis.upsert({ id: "mysql-read", name: "MySQL Read", ownerTeam: "alpha" });
  await server.store.releases.create({
    apiId: "mysql-read",
    releaseNo: 1,
    definition: readDef,
    definitionHash: "sha256:mysql-read-1",
    environment: "prod"
  });
  await server.store.apis.upsert({
    id: "mysql-read",
    name: "MySQL Read",
    ownerTeam: "alpha",
    activeReleaseNo: 1,
    activeReleases: { prod: 1 }
  });
  await server.store.bindings.create({
    consumerId: "app-mysql",
    apiId: "mysql-read",
    environment: "prod",
    allowedFields: ["id", "label"]
  });

  const res = await fetch(`${running.url}/svc/mysql/items?id=1`, {
    headers: { Authorization: `Bearer ${cred.rawSecret}` }
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.data, [{ id: 1, label: "mysql-row" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dialect, "mysql");
});
