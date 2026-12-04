"use strict";

// Network-boundary tests for the PostgreSQL store (review-28 P07).
//
// A real PostgreSQL server cannot be made to "accept the connection and then
// stop answering", so the failure is injected with real loopback TCP services:
//   - a fake backend that completes the PostgreSQL handshake and then ignores
//     every query,
//   - a proxy in front of the real test server that can block or delay the
//     client -> server direction on demand.
//
// These prove that every statement has a client-side deadline (a server
// statement_timeout cannot bound a silent network), that a timed-out connection
// is destroyed and never commits, and that no driver text leaks into state.

const net = require("node:net");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();

// Preparation runs the same statements as the injected fault, so the local
// deadline must be large enough that a loaded parallel suite cannot fail the
// setup first. The fault assertions below still use this same real deadline
// (with an explicit elapsed floor), they are not retried until they pass.
const PREPARE_AND_FAULT_TIMEOUT_MS = 1200;

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

function isNetworkDeadline(error) {
  return (
    error instanceof KernelError &&
    (error.code === CODES.SQLAPI_TIMEOUT || error.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );
}

function backendMessage(type, payload) {
  const header = Buffer.alloc(5);
  header.write(type, 0, 1, "ascii");
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function int32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value, 0);
  return buffer;
}

function cstring(value) {
  return Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);
}

// AuthenticationOk + parameters + BackendKeyData + ReadyForQuery: the client
// completes pg's connect() and then waits forever for a reply.
function handshakeFrames() {
  const parameter = (name, value) => Buffer.concat([cstring(name), cstring(value)]);
  return Buffer.concat([
    backendMessage("R", int32(0)),
    backendMessage("S", parameter("server_version", "16.14")),
    backendMessage("S", parameter("client_encoding", "UTF8")),
    backendMessage("S", parameter("DateStyle", "ISO, MDY")),
    backendMessage("K", Buffer.concat([int32(4242), int32(1)])),
    backendMessage("Z", Buffer.from("I", "ascii"))
  ]);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
}

// Pre-migrate a schema with a direct connection so a proxied store only runs
// quick statements; the assertion budget then targets the network deadline
// rather than the one-off cost of creating every table.
async function preMigrate(schema) {
  const seed = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1 });
  try {
    await seed.ready;
  } finally {
    await seed.close();
  }
}

function createHandshakeBlackhole() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let greeted = false;
    socket.on("data", () => {
      if (greeted) return;
      greeted = true;
      socket.write(handshakeFrames());
    });
  });
  return {
    server,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

// Pass-through TCP proxy in front of the real test server. `block()` stops
// forwarding client -> server; `delayNext(ms)` forwards the next payload only
// after the delay, which models a reply that arrives after the local deadline.
function createControllableProxy(targetPort) {
  const sockets = new Set();
  let blocked = false;
  let delayMs = 0;
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: "127.0.0.1", port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.on("data", (chunk) => {
      if (blocked) return;
      if (delayMs > 0) {
        const wait = delayMs;
        delayMs = 0;
        setTimeout(() => {
          if (!upstream.destroyed) upstream.write(chunk);
        }, wait);
        return;
      }
      if (!upstream.destroyed) upstream.write(chunk);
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
    delayNext(ms) {
      delayMs = ms;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

test("a handshaken but silent server fails ready within the local deadline", async () => {
  const blackhole = createHandshakeBlackhole();
  await listen(blackhole.server);
  const store = createPostgresStore({
    host: "127.0.0.1",
    port: blackhole.server.address().port,
    database: "dataapi_test",
    user: "postgres",
    password: "not-a-real-password",
    queryTimeoutMs: 200,
    connectTimeoutMs: 1000,
    closeTimeoutMs: 400,
    applicationName: "dataapi-net-blackhole"
  });

  try {
    const startedAt = Date.now();
    await assert.rejects(() => store.ready, isKernelError(CODES.SQLAPI_TIMEOUT));
    assert.ok(Date.now() - startedAt < 4000, "the client-side deadline must bound the wait");
    assert.equal(store.isMigrated(), false);

    // The timed-out connection must be destroyed, not returned to the pool.
    await store.close();
    assert.equal(store.poolStats().totalCount, 0);
    assert.equal(store.poolStats().idleCount, 0);
  } finally {
    await store.close().catch(() => {});
    await blackhole.close();
  }
});

test("queries, probes and transactions have local deadlines through a stalled proxy", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    await preMigrate(schema);
    const proxy = createControllableProxy(connection.port);
    await listen(proxy.server);
    const store = createPostgresStore({
      schema,
      host: "127.0.0.1",
      port: proxy.server.address().port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      // Preparation (the one-off migration/version check through an unblocked
      // proxy) gets a budget that survives a loaded parallel suite; the fault
      // phase below still runs on this same real local deadline.
      queryTimeoutMs: PREPARE_AND_FAULT_TIMEOUT_MS,
      connectTimeoutMs: 1000,
      closeTimeoutMs: 500,
      max: 3,
      applicationName: "dataapi-net-proxy"
    });

    try {
      await store.ready;
      await store.consumers.create({ id: "net-consumer", name: "Net" });
      assert.equal(await store.probeMigrated(), true);

      proxy.block();

      const queryStartedAt = Date.now();
      await assert.rejects(() => store.apis.list(), isNetworkDeadline, "a silent SELECT must hit the local deadline");
      const queryElapsed = Date.now() - queryStartedAt;
      // A floor proves the call really entered the stalled path instead of
      // failing early for an unrelated reason; the ceiling proves it is bounded.
      assert.ok(queryElapsed >= 600, `the stalled SELECT must actually wait (took ${queryElapsed}ms)`);
      assert.ok(queryElapsed < 4000, "the plain query path must be bounded");

      // A stalled probe must drop readiness rather than hang or claim success.
      assert.equal(await store.probeMigrated(), false);
      assert.equal(store.isMigrated(), false);

      const transactionStartedAt = Date.now();
      await assert.rejects(
        () => store.transaction(async () => store.consumers.create({ id: "never", name: "Never" })),
        isNetworkDeadline,
        "a transaction that can never acquire its lock must hit the local deadline"
      );
      assert.ok(Date.now() - transactionStartedAt < 6000, "the transaction boundary must be bounded");

      // close must still finish by destroying this instance's stalled clients.
      await store.close();
      assert.equal(store.poolStats().totalCount, 0);
      assert.equal(store.poolStats().idleCount, 0);
    } finally {
      await store.close().catch(() => {});
      await proxy.close();
    }
  });
});

test("a commit that is delayed past the deadline cannot commit", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    await preMigrate(schema);
    const proxy = createControllableProxy(connection.port);
    await listen(proxy.server);
    const store = createPostgresStore({
      schema,
      host: "127.0.0.1",
      port: proxy.server.address().port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      queryTimeoutMs: PREPARE_AND_FAULT_TIMEOUT_MS,
      connectTimeoutMs: 1000,
      closeTimeoutMs: 500,
      applicationName: "dataapi-net-commit"
    });

    try {
      await store.ready;
      await assert.rejects(
        () =>
          store.transaction(async () => {
            await store.consumers.create({ id: "late-commit", name: "Late Commit" });
            // COMMIT reaches the server only long after the local deadline.
            proxy.delayNext(PREPARE_AND_FAULT_TIMEOUT_MS + 800);
          }),
        isNetworkDeadline,
        "a commit delayed past the deadline must fail"
      );
    } finally {
      await store.close().catch(() => {});
      await proxy.close();
    }

    // A late delivery must not have committed the transaction.
    // Wait past the injected COMMIT delay before proving it never applied.
    await new Promise((resolve) => setTimeout(resolve, PREPARE_AND_FAULT_TIMEOUT_MS + 1500));
    const checker = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 1 });
    try {
      await checker.ready;
      assert.equal(await checker.consumers.get("late-commit"), null, "the delayed commit must not be applied");
    } finally {
      await checker.close();
    }
  });
});

test("stored failure state carries only a stable code, category and phase", async () => {
  const blackhole = createHandshakeBlackhole();
  await listen(blackhole.server);
  const store = createPostgresStore({
    host: "127.0.0.1",
    port: blackhole.server.address().port,
    database: "dataapi_test",
    user: "postgres",
    password: "super-secret-password-value",
    queryTimeoutMs: 150,
    connectTimeoutMs: 800,
    closeTimeoutMs: 400,
    applicationName: "dataapi-net-state"
  });
  try {
    await store.ready.catch(() => {});
    await store.probeMigrated();
    const lastError = store.describe().lastError;
    assert.ok(lastError, "a failure must be recorded");
    assert.deepEqual(Object.keys(lastError).sort(), ["at", "category", "code", "phase"]);
    const serialized = JSON.stringify(lastError);
    assert.ok(!serialized.includes("super-secret-password-value"), "no password may be stored");
    assert.ok(!serialized.includes("SELECT"), "no SQL may be stored");
  } finally {
    await store.close().catch(() => {});
    await blackhole.close();
  }
});
