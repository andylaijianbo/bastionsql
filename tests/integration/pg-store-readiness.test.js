"use strict";

// Readiness version probe boundaries (review-43). The public
// `store.readSchemaVersion()` must go through the same bounded checkout /
// bounded query / closed guard as every other statement: it must read the real
// recorded version, respect the pool queue, time out against a silent network,
// and never acquire a connection after close.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

const net = require("node:net");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { MIGRATIONS, CODE_SCHEMA_VERSION } = require("../../src/server/store/migrations");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

function createBlockingProxy(targetPort) {
  const sockets = new Set();
  let blocked = false;
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: "127.0.0.1", port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.on("data", (chunk) => {
      if (!blocked && !upstream.destroyed) upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (!client.destroyed) client.write(chunk);
    });
  });
  return {
    server,
    block() {
      blocked = true;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
}

test("readSchemaVersion reports the real recorded version, never a cached one", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    try {
      await store.ready;
      // The default registry now carries the appended cluster coordination
      // migrations, so the real recorded version is the build's code version.
      assert.equal(await store.readSchemaVersion(), CODE_SCHEMA_VERSION);
      assert.equal(store.isMigrated(), true);

      // A newer version on disk is reported as-is (and readiness turns false).
      await executor.query(
        `INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES (99, 'future', NULL)`
      );
      assert.equal(await store.readSchemaVersion(), 99, "the probe must read the database, not a cached version");
      assert.equal(await store.probeMigrated(), false);
      assert.equal(store.isMigrated(), false);

      await executor.query(`DELETE FROM "${schema}".schema_migrations WHERE version = 99`);
      assert.equal(await store.readSchemaVersion(), CODE_SCHEMA_VERSION);
    } finally {
      await store.close();
    }
  });
});

test("readSchemaVersion refuses before ready and after close without acquiring a client", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const slow = {
      version: 2,
      name: "slow-migration",
      async up(client) {
        await client.query("SELECT pg_sleep(1)");
      }
    };
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [MIGRATIONS[0], slow],
      codeSchemaVersion: 2
    });

    // Called before the slow migration can finish: an explicit "not ready",
    // never a hang and never a guessed version.
    await assert.rejects(
      () => store.readSchemaVersion(),
      (error) => isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)(error) && /not ready/.test(error.message)
    );

    await store.ready;
    assert.equal(await store.readSchemaVersion(), 2);
    await store.close();
    assert.equal(store.poolStats().totalCount, 0);
    await assert.rejects(() => store.readSchemaVersion(), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
    assert.equal(store.poolStats().totalCount, 0, "a closed store must not acquire a client");
  });
});

test("readSchemaVersion waits in the pool queue instead of bypassing it", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1 });
    await store.ready;

    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });

    const transaction = store.transaction(async () => {
      await store.consumers.create({ id: "queue-holder", name: "Queue Holder" });
      signalStarted();
      await gate;
    });

    try {
      await started;
      let settled = false;
      const probe = store.readSchemaVersion().then(
        (value) => {
          settled = true;
          return value;
        },
        (error) => {
          settled = true;
          throw error;
        }
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(settled, false, "the probe must queue behind the held client");
      releaseGate();
      await transaction;
      assert.equal(await probe, CODE_SCHEMA_VERSION);
    } finally {
      releaseGate();
      await transaction.catch(() => {});
      await store.close();
    }
  });
});

test("readSchemaVersion is bounded against a handshaken but silent server", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    // Pre-migrate directly so the probe is what gets black-holed, not init.
    const seed = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1 });
    await seed.ready;
    await seed.close();

    const proxy = createBlockingProxy(connection.port);
    await listen(proxy.server);
    const store = createPostgresStore({
      schema,
      host: "127.0.0.1",
      port: proxy.server.address().port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      queryTimeoutMs: 300,
      connectTimeoutMs: 1000,
      closeTimeoutMs: 1000,
      applicationName: "dataapi-pg-readiness"
    });
    try {
      await store.ready;
      proxy.block();
      const startedAt = Date.now();
      await assert.rejects(() => store.readSchemaVersion(), isKernelError(CODES.SQLAPI_TIMEOUT));
      assert.ok(Date.now() - startedAt < 5000, "the probe must be bounded by the client-side deadline");
      assert.ok(!JSON.stringify(store.describe()).includes("SELECT"), "no raw SQL may leak");
    } finally {
      await store.close().catch(() => {});
      await proxy.close();
    }
    assert.equal(store.poolStats().totalCount, 0);
  });
});

test("a probe in flight while close runs is aborted and reports no version", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const seed = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1 });
    await seed.ready;
    await seed.close();

    const proxy = createBlockingProxy(connection.port);
    await listen(proxy.server);
    const store = createPostgresStore({
      schema,
      host: "127.0.0.1",
      port: proxy.server.address().port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      queryTimeoutMs: 5000,
      connectTimeoutMs: 1000,
      closeTimeoutMs: 300,
      applicationName: "dataapi-pg-readiness-race"
    });
    try {
      await store.ready;
      proxy.block();
      const probe = store.readSchemaVersion();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await store.close();
      await assert.rejects(() => probe, (error) => error instanceof KernelError);
      assert.equal(store.poolStats().totalCount, 0);
      await assert.rejects(() => store.readSchemaVersion(), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
    } finally {
      await store.close().catch(() => {});
      await proxy.close();
    }
  });
});
