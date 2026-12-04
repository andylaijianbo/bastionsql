const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry, normalizeAndValidateConnection } = require("../../src/server/datasource");
const { CODES, KernelError } = require("../../src/kernel/errors");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test-secret-key";

// A real TCP listener that accepts and never speaks: a blackholed PostgreSQL
// endpoint for exercising client deadlines against real sockets.
function startBlackhole() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        sockets,
        port: server.address().port,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          })
      });
    });
  });
}

async function blackholeRegistry(blackhole, extra = {}) {
  const store = createMemoryStore();
  const registry = createDataSourceRegistry(store, {
    allowedHosts: ["127.0.0.1"],
    connectTimeoutMs: 150,
    probeTimeoutMs: 150,
    resolveTimeoutMs: 150,
    closeTimeoutMs: 1000,
    ...extra
  });
  await store.datasources.create({
    id: "blackhole",
    name: "Blackhole",
    dialect: "postgresql",
    status: "connected",
    connection: { host: "127.0.0.1", port: blackhole.port, database: "d", user: "u", password: "p" }
  });
  return { store, registry };
}

describe("R05 fault evidence (real sockets)", () => {
  test("checkout deadline fires, the socket is destroyed, and listeners stay bounded", async () => {
    const blackhole = await startBlackhole();
    const { registry } = await blackholeRegistry(blackhole);
    const warnings = [];
    const onWarning = (warning) => warnings.push(String(warning.name || warning));
    process.on("warning", onWarning);
    try {
      const started = Date.now();
      for (let i = 0; i < 12; i++) {
        await assert.rejects(
          () => registry.executeQuery("blackhole", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }),
          (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
        );
      }
      assert.ok(Date.now() - started < 10000, "each checkout must hit the client deadline");
      assert.equal(
        warnings.some((w) => w.includes("MaxListenersExceededWarning")),
        false,
        "pool error listeners must not accumulate per request"
      );
      assert.ok(blackhole.sockets.size <= 12, "blackholed sockets are bounded");
    } finally {
      process.removeListener("warning", onWarning);
      await registry.close();
      await blackhole.close();
    }
  });

  test("DNS deadline applies to a non-responsive resolver and does not exit early", async () => {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["db.internal"],
      resolveTimeoutMs: 120,
      dnsResolver: { resolve: () => new Promise(() => {}) }
    });
    await store.datasources.create({
      id: "dns-stall",
      name: "DNS stall",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "db.internal", port: 5432, database: "d", user: "u" }
    });
    try {
      await assert.rejects(
        () => registry.executeQuery("dns-stall", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    } finally {
      await registry.close();
    }
  });

  test("invalid resolver results are rejected without a TypeError", async () => {
    for (const returned of ["not-an-array", [42], [], [null]]) {
      const store = createMemoryStore();
      const registry = createDataSourceRegistry(store, {
        allowedHosts: ["db.internal"],
        resolveTimeoutMs: 200,
        dnsResolver: { resolve: async () => returned }
      });
      await store.datasources.create({
        id: "bad-resolver",
        name: "Bad resolver",
        dialect: "postgresql",
        status: "connected",
        connection: { host: "db.internal", port: 5432, database: "d", user: "u" }
      });
      await assert.rejects(
        () => registry.executeQuery("bad-resolver", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED,
        `resolver result ${JSON.stringify(returned)} must be rejected`
      );
      await registry.close();
    }
  });

  test("closed registry refuses new work, including temp connection probes", async () => {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, { allowedHosts: ["127.0.0.1"] });
    await registry.close();
    await assert.rejects(
      () => registry.testConnection({ host: "127.0.0.1", port: 5432, database: "d" }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
    );
    await assert.rejects(
      () => registry.register({ id: "after-close", dialect: "postgresql", connection: { host: "127.0.0.1", database: "d" } }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
    );
    await registry.close();
  });

  test("TLS negative cases: types, disabled verification, and URL parameters", () => {
    const cases = [
      { ssl: "true" },
      { ssl: 1 },
      { ssl: 0 },
      { ssl: { rejectUnauthorized: "yes" } },
      { ssl: { rejectUnauthorized: false } },
      { ssl: { unknownOption: true } },
      { connectionString: "postgresql://u:p@db.internal:5432/d?sslmode=disable" },
      { connectionString: "postgresql://u:p@db.internal:5432/d?ssl=false" },
      { connectionString: "postgresql://u:p@db.internal:5432/d?ssl=true&ssl=true" },
      { connectionString: "mysql://u:p@db.internal:5432/d" }
    ];
    for (const extra of cases) {
      assert.throws(
        () => normalizeAndValidateConnection({ host: "db.internal", database: "d", ...extra }, ["db.internal"], false),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED,
        `expected rejection for ${JSON.stringify(extra)}`
      );
    }
  });
});
describe("R05 lease/close races with an injected pool factory", () => {
  function fakeRegistry(poolFactory) {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["127.0.0.1"],
      connectTimeoutMs: 80,
      probeTimeoutMs: 80,
      resolveTimeoutMs: 80,
      closeTimeoutMs: 500,
      poolFactory
    });
    return { store, registry };
  }

  test("late checkout is destroyed, never returned to the pool", async () => {
    const released = [];
    let resolveConnect;
    const pool = {
      on() {},
      connect: () => new Promise((resolve) => { resolveConnect = resolve; }),
      end: async () => {}
    };
    const { store, registry } = fakeRegistry(() => pool);
    await store.datasources.create({
      id: "late",
      name: "late",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "d", user: "u" }
    });

    await assert.rejects(() => registry.executeQuery("late", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }));
    resolveConnect({ query: async () => ({ rows: [] }), release: (destroy) => released.push(Boolean(destroy)) });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(released, [true], "a late checkout must be destroyed");
    await registry.close();
  });

  test("close during an in-flight checkout waits and then destroys the late client", async () => {
    let resolveConnect;
    const pool = { on() {}, connect: () => new Promise((resolve) => { resolveConnect = resolve; }), end: async () => {} };
    const { store, registry } = fakeRegistry(() => pool);
    await store.datasources.create({
      id: "closing",
      name: "closing",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "d", user: "u" }
    });

    const inFlight = registry.executeQuery("closing", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });
    await new Promise((resolve) => setImmediate(resolve));
    const closing = registry.close();
    resolveConnect({ query: async () => ({ rows: [] }), release: () => {} });
    await inFlight.catch(() => {});
    await closing;
    await assert.rejects(
      () => registry.executeQuery("closing", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
    );
  });

  test("close retries a pool whose end failed once, then succeeds", async () => {
    let endCalls = 0;
    const pool = {
      on() {},
      connect: async () => ({ query: async () => ({ rows: [{ x: 1 }] }), release: () => {} }),
      end: async () => {
        endCalls += 1;
        if (endCalls === 1) throw new Error("end failed once");
      }
    };
    const { store, registry } = fakeRegistry(() => pool);
    await store.datasources.create({
      id: "retry",
      name: "retry",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "d", user: "u" }
    });
    await registry.executeQuery("retry", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });
    await assert.rejects(() => registry.close());
    await registry.close();
    assert.ok(endCalls >= 2, "the failed pool must be retried with its retained reference");
  });
});
describe("R05 per-statement stage deadlines (controlled client)", () => {
  const never = () => new Promise(() => {});
  const ok = () => Promise.resolve({ rows: [] });

  function stageRegistry(queryImpl) {
    const calls = [];
    const releases = [];
    const client = {
      query: (text, values) => {
        calls.push(String(text));
        return queryImpl(String(text), values);
      },
      release: (destroy) => releases.push(Boolean(destroy))
    };
    const pool = { on() {}, connect: async () => client, end: async () => {} };
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["127.0.0.1"],
      connectTimeoutMs: 80,
      probeTimeoutMs: 80,
      resolveTimeoutMs: 80,
      rollbackTimeoutMs: 80,
      closeTimeoutMs: 500,
      poolFactory: () => pool
    });
    return { store, registry, calls, releases };
  }

  async function prepared(queryImpl) {
    const ctx = stageRegistry(queryImpl);
    await ctx.store.datasources.create({
      id: "stage",
      name: "stage",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "d", user: "u" }
    });
    return ctx;
  }

  const run = (ctx) =>
    ctx.registry.executeQuery("stage", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 150 });

  test("BEGIN stall hits the deadline, destroys the client, and does not rollback", async () => {
    const ctx = await prepared(() => never());
    await assert.rejects(() => run(ctx), (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT);
    assert.deepEqual(ctx.releases, [true], "a stalled BEGIN must destroy the connection");
    assert.equal(ctx.calls.some((c) => /ROLLBACK/i.test(c)), false, "no rollback after a stalled BEGIN");
    await ctx.registry.close();
  });

  test("SET stall hits the deadline and destroys the client", async () => {
    const ctx = await prepared((text) => (/BEGIN/i.test(text) ? ok() : never()));
    await assert.rejects(() => run(ctx), (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT);
    assert.deepEqual(ctx.releases, [true]);
    assert.equal(ctx.calls.some((c) => /ROLLBACK/i.test(c)), false);
    await ctx.registry.close();
  });

  test("SELECT stall hits the client deadline and destroys the client", async () => {
    const ctx = await prepared((text) => (/SELECT \* FROM/i.test(text) ? never() : ok()));
    await assert.rejects(() => run(ctx), (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT);
    assert.deepEqual(ctx.releases, [true]);
    assert.equal(ctx.calls.some((c) => /ROLLBACK/i.test(c)), false, "no rollback after a stalled SELECT");
    await ctx.registry.close();
  });

  test("COMMIT stall hits the deadline and destroys the client", async () => {
    const ctx = await prepared((text) => (/COMMIT/i.test(text) ? never() : ok()));
    await assert.rejects(() => run(ctx), (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT);
    assert.deepEqual(ctx.releases, [true]);
    await ctx.registry.close();
  });

  test("ROLLBACK stall destroys the client instead of returning it to the pool", async () => {
    const ctx = await prepared((text) => {
      if (/ROLLBACK/i.test(text)) return never();
      if (/SELECT \* FROM/i.test(text)) return Promise.reject(new Error("boom"));
      return ok();
    });
    await assert.rejects(() => run(ctx));
    assert.equal(ctx.calls.some((c) => /ROLLBACK/i.test(c)), true, "rollback is attempted once");
    assert.deepEqual(ctx.releases, [true], "a stalled rollback must destroy the connection");
    await ctx.registry.close();
  });
});
test("R05: a new legal DNS address replaces the pool and retires the old one", async () => {
  const created = [];
  const ended = [];
  const makePool = (label) => ({
    on() {},
    connect: async () => ({ query: async () => ({ rows: [{ x: 1 }] }), release: () => {} }),
    end: async () => {
      ended.push(label);
    }
  });
  let address = "127.0.0.1";
  const store = createMemoryStore();
  const registry = createDataSourceRegistry(store, {
    allowedHosts: ["127.0.0.1", "127.0.0.2"],
    resolveTimeoutMs: 80,
    connectTimeoutMs: 80,
    closeTimeoutMs: 500,
    dnsResolver: { resolve: async () => [address] },
    poolFactory: (config) => {
      const pool = makePool(config.host);
      created.push(config.host);
      return pool;
    }
  });
  await store.datasources.create({
    id: "swap",
    name: "swap",
    dialect: "postgresql",
    status: "connected",
    connection: { host: "db.internal", port: 5432, database: "d", user: "u" }
  });

  await registry.executeQuery("swap", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });
  address = "127.0.0.2";
  await registry.executeQuery("swap", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });
  assert.deepEqual(created, ["127.0.0.1", "127.0.0.2"], "a new legal address creates a new pool");
  assert.deepEqual(ended, ["127.0.0.1"], "the old pool is retired");
  await registry.close();
});
describe("R05 close retry ownership and late closed guards", () => {
  function fakePool(behaviour) {
    const calls = { end: 0 };
    const pool = {
      on() {},
      connect: async () => ({ query: async () => ({ rows: [{ x: 1 }] }), release: () => {} }),
      end: () => {
        calls.end += 1;
        return behaviour(calls.end);
      }
    };
    return { pool, calls };
  }

  async function registryWith(pool) {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["127.0.0.1"],
      connectTimeoutMs: 80,
      probeTimeoutMs: 80,
      resolveTimeoutMs: 80,
      closeTimeoutMs: 200,
      stageTimeoutMs: 120,
      rollbackTimeoutMs: 80,
      poolFactory: () => pool
    });
    await store.datasources.create({
      id: "life",
      name: "life",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "d", user: "u" }
    });
    return { store, registry };
  }

  test("close retry is bounded: first failure, second stall, third success", async () => {
    const { pool, calls } = fakePool((n) => {
      if (n === 1) return Promise.reject(new Error("first end fails"));
      if (n === 2) {
        // Fails only after the close budget: the retry is bounded, and the pool
        // reference becomes retryable again once the attempt settles.
        return new Promise((_, reject) => setTimeout(() => reject(new Error("second end fails late")), 400));
      }
      return Promise.resolve();
    });
    const { registry } = await registryWith(pool);
    await registry.executeQuery("life", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });

    const first = Date.now();
    await assert.rejects(() => registry.close());
    assert.ok(Date.now() - first < 2000, "the first close must not hang");

    const second = Date.now();
    await assert.rejects(() => registry.close(), (err) => err instanceof KernelError);
    const secondMs = Date.now() - second;
    assert.ok(secondMs < 2000, `the stalled retry must be bounded by the close budget (took ${secondMs}ms)`);

    await new Promise((resolve) => setTimeout(resolve, 300));
    await registry.close();
    assert.ok(calls.end >= 3, "close must retry the retained pool until it ends");
  });

  test("temporary probe pool end failure is retried by close", async () => {
    const { pool, calls } = fakePool((n) => (n === 1 ? Promise.reject(new Error("temp end fails")) : Promise.resolve()));
    const { registry, store } = await registryWith(pool);
    const probe = await registry.testConnection("life");
    assert.equal(probe.ok, true);
    assert.equal(calls.end, 1, "the probe attempted to release its temporary pool");
    await registry.close();
    assert.ok(calls.end >= 2, "registry.close must retry the failed temporary pool");
  });

  test("register and update do not write after close during DNS/probe waits", async () => {
    const store = createMemoryStore();
    let releaseResolve;
    const gate = new Promise((resolve) => {
      releaseResolve = resolve;
    });
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["db.internal"],
      resolveTimeoutMs: 2000,
      dnsResolver: {
        resolve: async () => {
          await gate;
          return ["10.0.0.5"];
        }
      }
    });
    const registering = registry.register({
      id: "late-write",
      name: "late",
      dialect: "postgresql",
      connection: { host: "db.internal", port: 5432, database: "d", user: "u" }
    });
    await new Promise((resolve) => setImmediate(resolve));
    await registry.close();
    releaseResolve();
    await assert.rejects(() => registering, (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
    assert.equal(await store.datasources.get("late-write"), null, "no data source may be written after close");
  });

  test("adapter execution is refused after close", async () => {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["127.0.0.1"],
      datasourceAdapters: {
        postgresql: {
          testConnection: async () => ({ ok: true }),
          executeQuery: async () => ({ rows: [{ x: 1 }], rowCount: 1, truncated: false })
        }
      }
    });
    await store.datasources.create({
      id: "mock",
      name: "mock",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, database: "d" }
    });
    await registry.executeQuery("mock", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });
    await registry.close();
    await assert.rejects(
      () => registry.executeQuery("mock", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE
    );
  });

  test("stage budget is injectable and enforced with a duration bound", async () => {
    const client = { query: () => new Promise(() => {}), release: () => {} };
    const pool = { on() {}, connect: async () => client, end: async () => {} };
    const { registry } = await registryWith(pool);
    const started = Date.now();
    await assert.rejects(
      () => registry.executeQuery("life", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 }),
      (err) => err instanceof KernelError && err.code === CODES.SQLAPI_TIMEOUT
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `BEGIN stall must respect the injected stage budget (took ${elapsed}ms)`);
    await registry.close();
  });
});
describe("R05 retiring pool lifecycle (review 51)", () => {
  test("close fails while a retired pool end never resolves, and succeeds after it settles", async () => {
    const pools = [];
    let resolveLateEnd;
    const store = createMemoryStore();
    let address = "127.0.0.1";
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["127.0.0.1", "127.0.0.2"],
      resolveTimeoutMs: 80,
      connectTimeoutMs: 80,
      closeTimeoutMs: 200,
      dnsResolver: { resolve: async () => [address] },
      poolFactory: (config) => {
        const isFirst = pools.length === 0;
        const pool = {
          on() {},
          connect: async () => ({ query: async () => ({ rows: [{ x: 1 }] }), release: () => {} }),
          end: isFirst
            ? () => new Promise((resolve) => { resolveLateEnd = resolve; })
            : async () => {}
        };
        pools.push(pool);
        return pool;
      }
    });
    await store.datasources.create({
      id: "retire",
      name: "retire",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "db.internal", port: 5432, database: "d", user: "u" }
    });

    await registry.executeQuery("retire", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });
    address = "127.0.0.2";
    await registry.executeQuery("retire", { sql: "SELECT 1 AS x", params: {}, maxRows: 5, timeoutMs: 1000 });

    const started = Date.now();
    await assert.rejects(() => registry.close(), (err) => err instanceof KernelError);
    assert.ok(Date.now() - started < 2000, "close must be bounded even with a stuck retired pool");

    resolveLateEnd();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await registry.close();
    assert.equal(pools.length, 2);
  });

  test("invalid budget options are rejected", () => {
    for (const bad of [0, -1, 1.5, "200", 10 ** 9]) {
      assert.throws(
        () => createDataSourceRegistry(createMemoryStore(), { closeTimeoutMs: bad }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED,
        `budget ${JSON.stringify(bad)} must be rejected`
      );
    }
  });
});
