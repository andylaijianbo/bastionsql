"use strict";
// Real PostgreSQL evidence for bounded reads (D01/D02) and datasource security.
// Uses the shared real-PG helper; never an in-memory substitute, never skipped.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry } = require("../../src/server/datasource");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { getTestPostgresConnection, pgClientConfig } = require("./helpers/postgres");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-pg-security-test-secret";
const connection = getTestPostgresConnection();

async function makeRegistry() {
  const store = createMemoryStore();
  const registry = createDataSourceRegistry(store, { allowedHosts: [connection.host] });
  await store.datasources.create({
    id: "pg-security",
    name: "PG Security",
    dialect: "postgresql",
    status: "connected",
    connection: {
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: connection.password
    }
  });
  return { store, registry };
}

test("D01: real reads are bounded to maxRows + 1 rows", async () => {
  const { registry } = await makeRegistry();
  try {
    const result = await registry.executeQuery("pg-security", {
      sql: "SELECT g AS i FROM generate_series(1, 200000) AS g",
      params: {},
      maxRows: 10,
      timeoutMs: 15000
    });
    assert.equal(result.rows.length, 10);
    assert.equal(result.truncated, true);
    assert.equal(result.boundedLimit, 11);
    assert.match(result.driverSql, /LIMIT \$\d+$/);
    assert.equal(result.rows[0].i, 1);
    assert.equal(result.rows[9].i, 10);
  } finally {
    await registry.close();
  }
});

test("D01: LIMIT/OFFSET, ORDER BY and CTE keep their semantics", async () => {
  const { registry } = await makeRegistry();
  try {
    const limited = await registry.executeQuery("pg-security", {
      sql: "SELECT g AS i FROM generate_series(1, 100) AS g ORDER BY g LIMIT 5 OFFSET 3",
      params: {},
      maxRows: 10,
      timeoutMs: 15000
    });
    assert.equal(limited.rows.length, 5);
    assert.equal(limited.truncated, false);
    assert.equal(limited.rows[0].i, 4);

    const cte = await registry.executeQuery("pg-security", {
      sql: "WITH series AS (SELECT g AS i FROM generate_series(1, 50) AS g) SELECT i FROM series ORDER BY i DESC",
      params: {},
      maxRows: 3,
      timeoutMs: 15000
    });
    assert.equal(cte.rows.length, 3);
    assert.equal(cte.truncated, true);
    assert.equal(cte.rows[0].i, 50);

    const exact = await registry.executeQuery("pg-security", {
      sql: "SELECT g AS i FROM generate_series(1, 11) AS g",
      params: {},
      maxRows: 10,
      timeoutMs: 15000
    });
    assert.equal(exact.rows.length, 10);
    assert.equal(exact.truncated, true);
  } finally {
    await registry.close();
  }
});

test("D02: multi-statement, non-SELECT and invalid bounds are refused before the driver", async () => {
  const { registry } = await makeRegistry();
  try {
    for (const sql of ["SELECT 1 AS x; SELECT 2 AS x", "SET statement_timeout = 1"]) {
      await assert.rejects(
        () => registry.executeQuery("pg-security", { sql, params: {}, maxRows: 5, timeoutMs: 15000 }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED,
        `expected validation rejection for: ${sql}`
      );
    }
    await assert.rejects(
      () =>
        registry.executeQuery("pg-security", {
          sql: "SELECT 1 AS x; SELECT 2 AS x;",
          params: {},
          maxRows: 5,
          timeoutMs: 15000
        }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
    await assert.rejects(
      () => registry.executeQuery("pg-security", { sql: "SELECT 1 AS x", params: {}, maxRows: 0, timeoutMs: 1000 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
    await assert.rejects(
      () => registry.executeQuery("pg-security", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 0 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  } finally {
    await registry.close();
  }
});

test("D02: trailing semicolon, comments, escapes and parameter types behave correctly", async () => {
  const { registry } = await makeRegistry();
  try {
    const trailing = await registry.executeQuery("pg-security", {
      sql: "SELECT 1 AS x; -- trailing comment without newline",
      params: {},
      maxRows: 5,
      timeoutMs: 15000
    });
    assert.equal(trailing.rows.length, 1);
    assert.equal(trailing.rows[0].x, 1);

    const nested = await registry.executeQuery("pg-security", {
      sql: "SELECT /* outer /* inner */ still comment */ 2 AS x",
      params: {},
      maxRows: 5,
      timeoutMs: 15000
    });
    assert.equal(nested.rows[0].x, 2);

    const escaped = await registry.executeQuery("pg-security", {
      sql: "SELECT E'it\\'s; not a statement' AS x",
      params: {},
      maxRows: 5,
      timeoutMs: 15000
    });
    assert.equal(escaped.rows[0].x, "it's; not a statement");

    const injected = await registry.executeQuery("pg-security", {
      sql: "SELECT g AS i FROM generate_series(1, 3) AS g WHERE g::text = :value",
      params: { value: "1 OR 1=1" },
      maxRows: 5,
      timeoutMs: 15000
    });
    assert.equal(injected.rows.length, 0);

    await assert.rejects(() =>
      registry.executeQuery("pg-security", {
        sql: "SELECT g AS i FROM generate_series(1, 3) AS g WHERE g = :value",
        params: { value: "1 OR 1=1" },
        maxRows: 5,
        timeoutMs: 15000
      })
    );
  } finally {
    await registry.close();
  }
});

test("R05: domain-only whitelist works and re-resolution invalidates a healthy pool", async () => {
  const store = createMemoryStore();
  let resolveAddress = "127.0.0.1";
  let resolveCalls = 0;
  const controlled = {
    async resolve() {
      resolveCalls += 1;
      return [resolveAddress];
    }
  };
  const registry = createDataSourceRegistry(store, {
    allowedHosts: ["localhost"], // domain only: no IP entry
    dnsResolver: controlled
  });

  try {
    const registered = await registry.register({
      id: "pg-domain",
      name: "PG domain",
      dialect: "postgresql",
      connection: {
        host: "localhost",
        port: connection.port,
        database: connection.database,
        user: connection.user,
        password: connection.password
      }
    });
    assert.equal(registered.status, "connected", "domain-only whitelist must connect");

    const stored = await store.datasources.get("pg-domain");
    assert.equal(stored.connection.host, "localhost", "the original hostname is persisted");

    const probe = await registry.testConnection("pg-domain");
    assert.equal(probe.ok, true, "testConnection must not re-check the pinned IP against the domain whitelist");

    const executed = await registry.executeQuery("pg-domain", {
      sql: "SELECT 1 AS x",
      params: {},
      maxRows: 5,
      timeoutMs: 15000
    });
    assert.equal(executed.rows[0].x, 1);

    const callsBefore = resolveCalls;
    await registry.executeQuery("pg-domain", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 15000 });
    assert.ok(resolveCalls > callsBefore, "every execution re-resolves the host (TTL re-validation)");

    // Re-bind the name to metadata: the healthy old pool must not be reused.
    resolveAddress = "169.254.169.254";
    await assert.rejects(
      () => registry.executeQuery("pg-domain", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 15000 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  } finally {
    await registry.close();
  }
});

test("D02: the actual PostgreSQL read-only transaction rejects a writing function", async () => {
  const { Pool } = require("pg");
  const admin = new Pool(pgClientConfig(connection, { max: 1 }));
  const schema = `dataapi_ro_${Date.now().toString(36)}`;
  const { registry } = await makeRegistry();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`CREATE TABLE "${schema}".t (id int)`);
    await admin.query(
      `CREATE FUNCTION "${schema}".write_one() RETURNS int LANGUAGE sql AS $body$ INSERT INTO "${schema}".t VALUES (1); SELECT 1; $body$`
    );

    await assert.rejects(
      () =>
        registry.executeQuery("pg-security", {
          sql: `SELECT "${schema}".write_one() AS x`,
          params: {},
          maxRows: 5,
          timeoutMs: 15000
        }),
      (err) => {
        assert.ok(err instanceof KernelError, "must surface as a KernelError");
        assert.equal(err.code, CODES.SQLAPI_EXECUTION_FAILED);
        assert.match(err.message, /read-only/i, "must be the read-only protection");
        assert.equal(err.details?.sqlState, "25006", "stable SQLSTATE for isolation evidence");
        return true;
      }
    );

    const count = await admin.query(`SELECT count(*)::int AS n FROM "${schema}".t`);
    assert.equal(count.rows[0].n, 0, "the writing function must not have inserted a row");
  } finally {
    await registry.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await admin.end();
  }
});
test("R05: a TCP proxy that stalls the PG handshake is bounded by the checkout deadline", async () => {
  const netmod = require("node:net");
  const sockets = new Set();
  const upstream = new Set();
  const proxy = netmod.createServer((client) => {
    sockets.add(client);
    client.on("error", () => {});
    client.on("close", () => sockets.delete(client));
    const up = netmod.connect({ host: connection.host, port: connection.port }, () => {
      // Forward the client's startup traffic, but never return the server's
      // replies: the PG protocol handshake stalls after TCP connect.
      client.pipe(up);
    });
    upstream.add(up);
    up.on("error", () => {});
    up.on("close", () => upstream.delete(up));
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxy.address().port;

  const store = createMemoryStore();
  const registry = createDataSourceRegistry(store, {
    allowedHosts: ["127.0.0.1"],
    connectTimeoutMs: 400,
    closeTimeoutMs: 1000
  });
  await store.datasources.create({
    id: "pg-stall",
    name: "PG stall",
    dialect: "postgresql",
    status: "connected",
    connection: {
      host: "127.0.0.1",
      port: proxyPort,
      database: connection.database,
      user: connection.user,
      password: connection.password
    }
  });

  try {
    const started = Date.now();
    await assert.rejects(
      () => registry.executeQuery("pg-stall", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 15000 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
    );
    assert.ok(Date.now() - started < 10000, "the stalled handshake must hit the client checkout deadline");
  } finally {
    await registry.close().catch(() => {});
    for (const socket of sockets) socket.destroy();
    for (const socket of upstream) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  }
});
test("R05: post-handshake stall at the SELECT stage is bounded (TCP proxy to real PG)", async () => {
  const netmod = require("node:net");
  const sockets = new Set();
  const upstream = new Set();
  let stalled = false;
  const proxy = netmod.createServer((client) => {
    sockets.add(client);
    client.on("error", () => {});
    client.on("close", () => sockets.delete(client));
    const up = netmod.connect({ host: connection.host, port: connection.port }, () => {});
    upstream.add(up);
    up.on("error", () => {});
    up.on("close", () => upstream.delete(up));
    let seen = Buffer.alloc(0);
    client.on("data", (chunk) => {
      // The wrapped SELECT carries the dataapi_bounded alias; once it is seen
      // the handshake is complete and we stop returning server replies.
      seen = Buffer.concat([seen, chunk]).subarray(-512);
      if (!stalled && seen.includes("dataapi_bounded")) stalled = true;
      up.write(chunk);
    });
    up.on("data", (chunk) => {
      if (!stalled) client.write(chunk);
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxy.address().port;

  const store = createMemoryStore();
  const registry = createDataSourceRegistry(store, {
    allowedHosts: ["127.0.0.1"],
    connectTimeoutMs: 2000,
    closeTimeoutMs: 1000
  });
  await store.datasources.create({
    id: "pg-select-stall",
    name: "PG select stall",
    dialect: "postgresql",
    status: "connected",
    connection: {
      host: "127.0.0.1",
      port: proxyPort,
      database: connection.database,
      user: connection.user,
      password: connection.password
    }
  });

  try {
    const started = Date.now();
    await assert.rejects(
      () => registry.executeQuery("pg-select-stall", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 400 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT
    );
    assert.ok(stalled, "the proxy must have observed the post-handshake SELECT frame");
    assert.ok(Date.now() - started < 10000, "a stalled SELECT must hit the client deadline");
  } finally {
    await registry.close().catch(() => {});
    for (const socket of sockets) socket.destroy();
    for (const socket of upstream) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  }
});
