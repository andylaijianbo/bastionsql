"use strict";

/**
 * G1 integration (review-106): the server factory and the CLI must use the
 * real PostgreSQL store as the production default.
 *
 * These tests run against a real PostgreSQL server (`npm run test:postgres`).
 * Every test creates its own random schema and drops only that schema; no real
 * business data is touched. A missing connection URL is always a hard failure,
 * never a silent SQLite/in-memory fallback.
 */

const path = require("node:path");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createStudioServer, createStoreFromConfig } = require("../../src/server");
const { normalizeServerConfig } = require("../../src/server/config");
const { MIGRATIONS, CODE_SCHEMA_VERSION } = require("../../src/server/store/migrations");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, randomSchemaName } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const SECRET_KEY = "dataapi-integration-test-secret-key";
const PARAM_KEY = "dataapi-integration-param-hash-key-32b";
const URL_ENV = "DATAAPI_STORE_PG_URL";
const CLI_BIN = path.resolve(__dirname, "../../src/cli/bin.js");
const SIGNAL_INJECT = path.resolve(__dirname, "helpers/cli-signal-inject.js");
const CLOSE_FAILURE_INJECT = path.resolve(__dirname, "helpers/cli-close-failure-inject.js");
const INIT_BARRIER_INJECT = path.resolve(__dirname, "helpers/cli-init-signal-barrier.js");
const EXTERNAL_HANDLER_PROBE = path.resolve(__dirname, "helpers/cli-external-handler-probe.js");

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

function baseEnv(overrides = {}) {
  const env = {
    NODE_ENV: "test",
    DATAAPI_SECRET_KEY: SECRET_KEY,
    DATAAPI_PARAM_HASH_KEY: PARAM_KEY
  };
  delete env.DATAAPI_DEV_INSECURE;
  return { ...env, ...overrides };
}

function pgConfig(schema, overrides = {}) {
  return { type: "postgres", urlEnv: URL_ENV, schema, ...overrides };
}

/**
 * Random schema created by the store's own migrations and dropped afterwards.
 * `withTestSchema` pre-creates the schema; this variant deliberately does not,
 * so the migration path that creates the schema is exercised too.
 */
async function withEmptySchema(prefix, run) {
  const { Pool } = require("pg");
  const pool = new Pool(pgClientConfig(connection, { max: 4 }));
  const schema = randomSchemaName(prefix);
  try {
    return await run({ schema, executor: pool });
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await pool.end().catch(() => {});
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

function runCli(args, env, options = {}) {
  const preloads = Array.isArray(options.preload)
    ? options.preload
    : options.preload
      ? [typeof options.preload === "string" ? options.preload : SIGNAL_INJECT]
      : [];
  const nodeArgs = [...preloads.flatMap((entry) => ["-r", entry]), CLI_BIN, ...args];
  const child = spawn(process.execPath, nodeArgs, {
    cwd: options.cwd || path.resolve(__dirname, "../.."),
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  // Observation starts at spawn time. The real end of a child is the `close`
  // event (all stdio closed); `exit`/`exitCode` is NOT a substitute, because
  // buffered stdio may still be pending. Recording the settlement here means a
  // waiter that arrives after the child already closed still receives the
  // original code/signal instead of waiting for an event that already fired.
  let settled = null;
  const settlement = new Promise((resolve) => {
    const settleOnce = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("error", (error) => settleOnce({ kind: "error", error }));
    child.once("close", (code, signal) => settleOnce({ kind: "close", code, signal }));
  });
  settlement.catch(() => {});

  return { child, settlement, read: () => ({ stdout, stderr }) };
}

/** Bounded wait for a promise that must not hang the test file. */
function withDeadline(promise, timeoutMs, label) {
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not happen within ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Wait for a CLI child to really end.
 *
 * Only the handle returned by `runCli` is accepted: it recorded the real
 * `close` (all stdio closed) from spawn time. A raw ChildProcess is explicitly
 * refused — `exitCode`/`signalCode` describe the `exit` event and must never be
 * turned into a fabricated `close` result.
 *
 * The deadline is a real bounded wait — it is deliberately not `unref`'d, so a
 * missing `close` surfaces as a failure instead of being silently cancelled. On
 * timeout this only terminates its own child, then waits for the real close
 * before reporting the failure.
 */
async function waitForExit(handle, timeoutMs = 40000) {
  if (!handle || !handle.child || !handle.settlement) {
    throw new Error(
      "waitForExit requires the handle returned by runCli; a raw ChildProcess cannot prove the real close"
    );
  }
  const { child, settlement } = handle;

  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    // Intentionally referenced: the bounded wait must keep the test alive.
    timer = setTimeout(() => {
      const error = new Error("the CLI process did not exit within the deadline");
      error.timedOut = true;
      reject(error);
    }, timeoutMs);
  });

  let result;
  try {
    result = await Promise.race([settlement, deadline]);
  } catch (error) {
    // Terminate only our own child, then wait for the real close so the
    // failure never pretends the process was already reaped.
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      /* already gone */
    }
    let hardTimer = null;
    const hardBound = new Promise((resolve) => {
      hardTimer = setTimeout(resolve, 10000);
    });
    await Promise.race([settlement, hardBound]);
    clearTimeout(hardTimer);
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (result.kind === "error") throw result.error;
  return { code: result.code, signal: result.signal };
}

async function waitForLine(getOutput, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = getOutput()
      .split(/\r?\n/)
      .find(predicate);
    if (line) return line;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("expected CLI output line was not printed before the deadline");
}

function writeCliConfig(dir, schema) {
  const file = path.join(dir, "server.yaml");
  fs.writeFileSync(
    file,
    [
      "store:",
      "  type: postgres",
      `  urlEnv: ${URL_ENV}`,
      `  schema: ${schema}`,
      "  max: 4",
      "allowedHosts:",
      "  - 127.0.0.1",
      ""
    ].join("\n")
  );
  return file;
}

test("the factory defaults to PostgreSQL and reports real store facts", async () => {
  await withEmptySchema("dataapi_srv", async ({ schema }) => {
    const env = baseEnv({ [URL_ENV]: connection.url });
    const config = { store: pgConfig(schema) };
    const server = createStudioServer({ env, config });
    assert.equal(server.store.kind, "postgres", "the configured store type must be used");
    try {
      const { url } = await server.listen(0, "127.0.0.1");

      const ready = await fetch(`${url}/readyz`);
      assert.equal(ready.status, 200);
      assert.equal((await ready.json()).ready, true);

      const boot = await server.identity.bootstrapAdmin({ id: "srv-admin" });
      const settingsRes = await fetch(`${url}/manage/settings`, {
        headers: { Authorization: `Bearer ${boot.rawToken}` }
      });
      const body = await settingsRes.json();
      assert.equal(settingsRes.status, 200);
      assert.equal(body.storeType, "postgres");
      assert.equal(body.storeSchema, schema);
      // The registry now carries the appended cluster coordination migrations,
      // and a PostgreSQL deployment really is in shared mode (review-184/G2).
      assert.equal(body.storeSchemaVersion, CODE_SCHEMA_VERSION);
      assert.equal(body.cluster.enabled, true);
      assert.equal(body.cluster.mode, "postgres-shared");
      assert.equal(body.cluster.schema, schema);
      assert.ok(body.cluster.coordinationPool.max > 0, "the real coordination budget is reported");

      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes(connection.password), false, "no password may be returned");
      assert.equal(serialized.includes(`${connection.host}:${connection.port}`), false, "no endpoint may be returned");
      assert.equal(serialized.includes("postgresql://"), false, "no connection URL may be returned");
    } finally {
      await server.close();
    }
  });
});

test("a missing PostgreSQL URL refuses to start and never falls back", async () => {
  // No URL in the injected environment: the default store type is PostgreSQL,
  // so this is a configuration failure even under NODE_ENV=test.
  assert.throws(
    () => createStudioServer({ env: baseEnv(), config: { store: pgConfig("public") } }),
    (error) => isKernelError(CODES.SQLAPI_VALIDATION_FAILED)(error) && error.message.includes(URL_ENV),
    "a missing URL must be reported by variable name"
  );
  // Also with no store section at all (pure default).
  assert.throws(
    () => createStudioServer({ env: baseEnv(), config: {} }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  // A custom urlEnv is honoured and a missing value fails the same way.
  assert.throws(
    () =>
      createStudioServer({
        env: baseEnv(),
        config: { store: { type: "postgres", urlEnv: "CUSTOM_PG_URL" } }
      }),
    (error) => isKernelError(CODES.SQLAPI_VALIDATION_FAILED)(error) && error.message.includes("CUSTOM_PG_URL")
  );

  // Strict store keys: unknown, inapplicable and out-of-range values are
  // rejected during pure parsing.
  for (const [store, label] of [
    [{ type: "postgres", path: "dataapi.sqlite" }, "sqlite path on postgres"],
    [{ type: "postgres", max: 0 }, "pool max zero"],
    [{ type: "postgres", max: "5" }, "pool max string"],
    [{ type: "postgres", queryTimeoutMs: -1 }, "negative query budget"],
    [{ type: "postgres", closeTimeoutMs: 1.5 }, "fractional close budget"],
    [{ type: "sqlite", urlEnv: URL_ENV }, "urlEnv on sqlite"],
    [{ type: "sqlite", schema: "public" }, "schema on sqlite"],
    [{ type: "memory", max: 2 }, "pool budget on memory"],
    [{ type: "postgres", nope: 1 }, "unknown store key"]
  ]) {
    assert.throws(
      () => normalizeServerConfig({ store }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED),
      `${label} must be rejected`
    );
  }

  // Explicit SQLite and explicit memory stay available.
  const sqlite = normalizeServerConfig({ store: { type: "sqlite", path: "local.sqlite" } });
  assert.equal(sqlite.store.type, "sqlite");
  assert.equal(sqlite.store.path, "local.sqlite");
  assert.equal(normalizeServerConfig({ store: { type: "memory" } }).store.type, "memory");
});

test("an illegal environment reference is rejected without echoing the value", async () => {
  // A URL pasted into a reference field must never be echoed back: the raw
  // value (and its password) would otherwise reach the CLI's stderr.
  const leaked = connection.url;
  const password = connection.password;
  const assertRedacted = (label, fn) => {
    let thrown = null;
    assert.throws(
      fn,
      (error) => {
        thrown = error;
        return error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED;
      },
      label
    );
    assert.equal(thrown.message.includes(leaked), false, `${label}: the value must not be echoed`);
    assert.equal(thrown.message.includes(password), false, `${label}: the password must not be echoed`);
    assert.equal(thrown.message.includes("postgresql://"), false, `${label}: no URL may be echoed`);
    assert.match(thrown.message, /store\.urlEnv|secrets\.(secretKeyEnv|paramHashKeyEnv)/, label);
  };

  assertRedacted("config store.urlEnv", () => normalizeServerConfig({ store: { type: "postgres", urlEnv: leaked } }));
  assertRedacted("config secrets.secretKeyEnv", () =>
    normalizeServerConfig({ store: { type: "memory" }, secrets: { secretKeyEnv: leaked } })
  );
  assertRedacted("config secrets.paramHashKeyEnv", () =>
    normalizeServerConfig({ store: { type: "memory" }, secrets: { paramHashKeyEnv: leaked } })
  );
  assertRedacted("direct createStoreFromConfig store.urlEnv", () =>
    createStoreFromConfig({ store: { type: "postgres", urlEnv: leaked } }, baseEnv())
  );
  assertRedacted("direct createStoreFromConfig secrets", () =>
    createStoreFromConfig({ store: { type: "memory" }, secrets: { secretKeyEnv: leaked } }, baseEnv())
  );
  assertRedacted("createStudioServer store.urlEnv", () =>
    createStudioServer({
      env: baseEnv({ [URL_ENV]: leaked }),
      config: { store: { type: "postgres", urlEnv: leaked }, retention: { invocationsDays: 0, auditEventsDays: 0 } }
    })
  );
  assertRedacted("blank inside name", () => normalizeServerConfig({ store: { type: "postgres", urlEnv: "BAD NAME" } }));
  assertRedacted("over length name", () =>
    normalizeServerConfig({ store: { type: "postgres", urlEnv: `A${"a".repeat(128)}` } })
  );
  assertRedacted("non-string reference", () => normalizeServerConfig({ store: { type: "postgres", urlEnv: 42 } }));

  // Legal custom variable names keep working end to end.
  await withEmptySchema("dataapi_envref", async ({ schema }) => {
    const env = baseEnv({ CUSTOM_PG_URL: connection.url, CUSTOM_SK: SECRET_KEY, CUSTOM_PK: PARAM_KEY });
    const server = createStudioServer({
      env,
      config: {
        store: { type: "postgres", urlEnv: "CUSTOM_PG_URL", schema },
        secrets: { secretKeyEnv: "CUSTOM_SK", paramHashKeyEnv: "CUSTOM_PK" }
      }
    });
    try {
      assert.equal(server.store.kind, "postgres");
      const boot = await server.identity.bootstrapAdmin({ id: "envref-admin" });
      assert.ok(boot.rawToken);
      const accounts = await server.store.accounts.list();
      assert.ok(accounts.some((account) => account.id === "envref-admin"));
    } finally {
      await server.close();
    }
  });
});

test("a real port conflict releases the owned PG pool, stops retention and frees the port", async () => {
  await withEmptySchema("dataapi_eaddr", async ({ schema }) => {
    // Occupy a real port so the server's own bind fails with EADDRINUSE.
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", resolve);
    });
    const port = blocker.address().port;

    const env = baseEnv({ [URL_ENV]: connection.url });
    const server = createStudioServer({
      env,
      config: { store: pgConfig(schema), retention: { invocationsDays: 1, auditEventsDays: 0 } },
      retentionIntervalMs: 5000
    });
    try {
      await server.ready;
      assert.equal(server.retentionStatus().scheduled, true, "retention must be scheduled once ready");

      await assert.rejects(
        () => server.listen(port, "127.0.0.1"),
        (error) => error && error.code === "EADDRINUSE",
        "the original bind error must be preserved"
      );
      assert.equal(server.retentionStatus().scheduled, false, "retention must stop after a failed listen");
      assert.equal(server.store.poolStats().totalCount, 0, "the owned PG pool must be released");
      assert.equal(blocker.listening, true, "the blocker keeps its own port");

      // A repeated close is a safe no-op and a later listen is refused.
      await server.close();
      await assert.rejects(() => server.listen(port, "127.0.0.1"), (error) => error instanceof KernelError);
    } finally {
      await server.close().catch(() => {});
      await new Promise((resolve) => blocker.close(resolve));
    }
    assert.equal(await portIsFree(port), true, "the port is free once the blocker releases it");
  });
});

test("a refused non-loopback listen also stops retention and closes owned resources", async () => {
  const server = createStudioServer({
    env: baseEnv(),
    ephemeral: true,
    retentionIntervalMs: 5000,
    config: { store: { type: "memory" }, retention: { invocationsDays: 1, auditEventsDays: 0 } }
  });
  try {
    await server.ready;
    assert.equal(server.retentionStatus().scheduled, true);
    await assert.rejects(
      () => server.listen(0, "0.0.0.0"),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED),
      "a non-loopback listen without TLS must be refused"
    );
    assert.equal(server.retentionStatus().scheduled, false, "retention must stop after a refused listen");
  } finally {
    await server.close();
  }
});

test("a close failure during a failed start is recorded and retryable", async () => {
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", resolve);
  });
  const port = blocker.address().port;

  const server = createStudioServer({
    env: baseEnv(),
    ephemeral: true,
    retentionIntervalMs: 5000,
    config: { store: { type: "memory" }, retention: { invocationsDays: 1, auditEventsDays: 0 } }
  });
  try {
    await server.ready;
    const realClose = server.close.bind(server);
    let attempts = 0;
    server.close = async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "fixture close failure", { retry: true });
      }
      return realClose();
    };

    const error = await server.listen(port, "127.0.0.1").then(
      () => null,
      (err) => err
    );
    assert.ok(error, "the listen must fail");
    assert.equal(error.code, "EADDRINUSE", "the original bind error must be preserved");
    assert.equal(error.shutdownUnconfirmed, true, "an unconfirmed release must be recorded on the error");
    assert.equal(error.shutdownError instanceof KernelError, true);
    assert.equal(server.retentionStatus().scheduled, false, "retention must stop even when close failed");

    // The failed release is retryable: the next close uses the real close.
    await server.close();
    assert.ok(attempts >= 2, "the retry must reach the real close");
  } finally {
    await server.close().catch(() => {});
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test("a failed startup releases its own resources and never binds the port", async () => {
  await withEmptySchema("dataapi_srvfail", async ({ schema }) => {
    // Pre-migrate the schema to a "future" version so the server's own
    // migration registry must refuse it.
    const future = {
      version: 2,
      name: "future",
      async up() {
        /* no-op: only the recorded version matters here */
      }
    };
    const seed = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [MIGRATIONS[0], future],
      codeSchemaVersion: 2
    });
    await seed.ready;
    await seed.close();

    const port = await freePort();
    const env = baseEnv({ [URL_ENV]: connection.url });
    const server = createStudioServer({ env, config: { store: pgConfig(schema) } });

    await assert.rejects(() => server.listen(port, "127.0.0.1"), (error) => error instanceof KernelError);
    assert.equal(server.retentionStatus().scheduled, false, "no purge timer may be left behind");
    assert.equal(server.store.poolStats().totalCount, 0, "the owned pool must be released");
    assert.equal(await portIsFree(port), true, "a failed startup must not occupy the listen port");

    // A second listen attempt after the failure is refused, not silently bound.
    await assert.rejects(() => server.listen(port, "127.0.0.1"), (error) => error instanceof KernelError);
  });
});

test("an injected store is never closed by a failed startup", async () => {
  await withEmptySchema("dataapi_srvinj", async ({ schema }) => {
    const future = {
      version: 2,
      name: "future",
      async up() {}
    };
    const seed = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [MIGRATIONS[0], future],
      codeSchemaVersion: 2
    });
    await seed.ready;
    await seed.close();

    const injected = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    const originalClose = injected.close.bind(injected);
    let closeCalls = 0;
    injected.close = async () => {
      closeCalls += 1;
      return originalClose();
    };

    const server = createStudioServer({ store: injected, allowedHosts: ["127.0.0.1"] });
    await assert.rejects(() => server.listen(0, "127.0.0.1"), (error) => error instanceof KernelError);
    assert.equal(closeCalls, 0, "an injected store must not be closed by the server");
    await server.close();
    assert.equal(closeCalls, 0, "close() must still not close an injected store");
    await injected.close();
  });
});

test("two instances with different secret keys do not share ciphertext", async () => {
  await withEmptySchema("dataapi_keys", async ({ schema }) => {
    const serverA = createStudioServer({
      env: baseEnv({ [URL_ENV]: connection.url, DATAAPI_SECRET_KEY: "instance-a-key-32-bytes-long-xx" }),
      config: { store: pgConfig(schema), allowedHosts: ["127.0.0.1"] }
    });
    const serverB = createStudioServer({
      env: baseEnv({ [URL_ENV]: connection.url, DATAAPI_SECRET_KEY: "instance-b-key-32-bytes-long-yy" }),
      config: { store: pgConfig(schema), allowedHosts: ["127.0.0.1"] }
    });
    try {
      await serverA.ready;
      await serverB.ready;
      await serverA.store.datasources.create({
        id: "key-ds",
        name: "Key DS",
        dialect: "postgresql",
        connection: { host: "127.0.0.1", port: 5432, database: "db", password: "s3cret" }
      });

      const fromA = await serverA.store.datasources.get("key-ds");
      assert.equal(fromA.connection.password, "s3cret", "the owning instance must decrypt its own value");
      await assert.rejects(
        () => serverB.store.datasources.get("key-ds"),
        (error) => error instanceof KernelError,
        "a different instance key must not decrypt the ciphertext"
      );
    } finally {
      await serverA.close().catch(() => {});
      await serverB.close().catch(() => {});
    }
  });
});

test("two services on one schema: A writes, B reads and serves a real invocation", async () => {
  await withEmptySchema("dataapi_pair", async ({ schema, executor }) => {
    // This schema is not pre-created (the migrations create it), so create it
    // before adding the fixture table the API reads from.
    await executor.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await executor.query(
      `CREATE TABLE "${schema}".pair_accounts (id serial PRIMARY KEY, customer_id text NOT NULL, balance numeric NOT NULL)`
    );
    await executor.query(
      `INSERT INTO "${schema}".pair_accounts (customer_id, balance) VALUES ('c-1', 1000), ('c-2', 2000)`
    );

    const env = baseEnv({ [URL_ENV]: connection.url });
    const config = { store: pgConfig(schema), allowedHosts: [connection.host] };
    const serverA = createStudioServer({ env, config });
    const serverB = createStudioServer({ env, config });
    try {
      const { url: urlA } = await serverA.listen(0, "127.0.0.1");
      const { url: urlB } = await serverB.listen(0, "127.0.0.1");

      const boot = await serverA.identity.bootstrapAdmin({ id: "pair-admin" });
      // B reads the account written by A through its own HTTP surface.
      const accountsRes = await fetch(`${urlB}/manage/accounts`, {
        headers: { Authorization: `Bearer ${boot.rawToken}` }
      });
      const accounts = await accountsRes.json();
      assert.equal(accountsRes.status, 200);
      assert.ok(accounts.some((account) => account.id === "pair-admin"), "B must see the account created by A");
      assert.equal(urlA.startsWith("http://127.0.0.1:"), true);

      await serverA.datasources.register({
        id: "pair-ds",
        name: "Pair live PostgreSQL",
        dialect: "postgresql",
        connection: { connectionString: connection.url }
      });
      const definition = {
        api: {
          name: "Pair Accounts",
          description: "Cross-instance invocation probe",
          path: "/pair-accounts",
          method: "GET",
          operation: "SELECT",
          dataSource: "pair-ds",
          limits: { maxRows: 10, timeoutMs: 2000 }
        },
        sql: `SELECT customer_id, balance FROM "${schema}".pair_accounts ORDER BY id`,
        params: [],
        fields: [
          { name: "customer_id", type: "TEXT", permission: "Allowed" },
          { name: "balance", type: "NUMERIC", permission: "Allowed" }
        ]
      };
      const proposed = await serverA.publication.propose({
        apiId: "pair-api",
        definition,
        proposedBy: { id: "pair-admin", roles: [ROLES.DEVELOPER_OWNER], team: "platform" }
      });
      await serverA.publication.activate({
        candidateId: proposed.candidate.id,
        actor: {
          id: "pair-admin",
          roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
          team: "platform"
        }
      });

      await serverB.store.consumers.create({ id: "pair-consumer", name: "Pair Consumer" });
      const credential = await serverB.identity.issueConsumerCredential("pair-consumer");
      await serverB.store.bindings.create({
        consumerId: "pair-consumer",
        apiId: "pair-api",
        environment: "prod",
        allowedFields: ["customer_id", "balance"]
      });

      const invoked = await fetch(`${urlB}/svc/pair-accounts`, {
        headers: { Authorization: `Bearer ${credential.rawSecret}` }
      });
      const body = await invoked.json();
      assert.equal(invoked.status, 200, `expected 200, got ${invoked.status}: ${JSON.stringify(body)}`);
      assert.equal(body.data.length, 2);
      assert.equal(body.meta.release, 1);
      const invocations = await serverA.store.invocations.list({ apiId: "pair-api" });
      assert.equal(invocations.length, 1, "A must observe the invocation recorded by B");
    } finally {
      await serverA.close().catch(() => {});
      await serverB.close().catch(() => {});
    }
  });
});

test("a restart with the same key reads the persisted datasource", async () => {
  await withEmptySchema("dataapi_restart", async ({ schema }) => {
    const env = baseEnv({ [URL_ENV]: connection.url });
    const config = { store: pgConfig(schema), allowedHosts: ["127.0.0.1"] };

    const first = createStudioServer({ env, config });
    await first.store.datasources.create({
      id: "persist-ds",
      name: "Persist DS",
      dialect: "postgresql",
      connection: { host: "127.0.0.1", port: 5432, database: "db", password: "persisted" }
    });
    await first.identity.bootstrapAdmin({ id: "restart-admin" });
    await first.close();

    const second = createStudioServer({ env, config });
    try {
      const restored = await second.store.datasources.get("persist-ds");
      assert.equal(restored.connection.password, "persisted");
      const accounts = await second.store.accounts.list();
      assert.ok(accounts.some((account) => account.id === "restart-admin"));
    } finally {
      await second.close();
    }
  });
});

test("CLI bootstrap, start, signal shutdown and restart use the configured PostgreSQL store", async () => {
  await withEmptySchema("dataapi_cli", async ({ schema, executor }) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-cli-"));
    const configFile = writeCliConfig(tmp, schema);
    const cliEnv = baseEnv({ [URL_ENV]: connection.url });
    delete cliEnv.NODE_ENV; // production-like: secrets must come from the environment
    try {
      // 1. Bootstrap the first administrator (no forced SQLite).
      const boot = runCli(["server", "bootstrap", "--config", configFile, "--admin", "cli-admin", "--json"], cliEnv);
      const bootExit = await waitForExit(boot, 30000);
      const bootOut = boot.read();
      assert.equal(bootExit.code, 0, `bootstrap failed: ${bootOut.stdout}\n${bootOut.stderr}`);
      const bootPayload = JSON.parse(bootOut.stdout);
      assert.equal(bootPayload.account.id, "cli-admin");
      assert.ok(typeof bootPayload.rawToken === "string" && bootPayload.rawToken.length > 10);

      // A second bootstrap is refused and must not re-print a token.
      const again = runCli(["server", "bootstrap", "--config", configFile, "--admin", "cli-admin", "--json"], cliEnv);
      const againExit = await waitForExit(again, 30000);
      const againOut = again.read();
      assert.notEqual(againExit.code, 0, "a second bootstrap must not succeed");
      assert.equal(againOut.stdout.includes(bootPayload.rawToken), false, "no token may be echoed");
      assert.equal(againOut.stderr.includes(connection.password), false, "no password may leak");
      assert.equal(againOut.stderr.includes(connection.url), false, "no connection URL may leak");

      const counts = await executor.query(`SELECT count(*)::int AS total FROM "${schema}".accounts`);
      assert.equal(counts.rows[0].total, 1);

      // 2. Start the server and shut it down through the real signal handler.
      const port = await freePort();
      const started = runCli(
        ["server", "start", "--config", configFile, "--host", "127.0.0.1", "--port", String(port)],
        {
          ...cliEnv,
          DATAAPI_CLI_TEST_SIGNAL: "SIGTERM",
          DATAAPI_CLI_TEST_SIGNAL_AFTER_MS: "1000",
          // Shut down the server that really started: the signal follows the
          // listening line instead of racing real startup time.
          DATAAPI_CLI_TEST_SIGNAL_ON_LISTENING: "1"
        },
        { preload: true }
      );
      const listeningLine = await waitForLine(
        () => started.read().stdout,
        (line) => line.startsWith("Studio Server listening on ")
      );
      assert.equal(listeningLine, `Studio Server listening on http://127.0.0.1:${port}`);

      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      assert.equal(ready.status, 200);

      const startExit = await waitForExit(started, 40000);
      const startOut = started.read();
      assert.equal(startExit.code, 0, `start exited with ${startExit.code}\n${startOut.stdout}\n${startOut.stderr}`);
      assert.equal(startExit.signal, null, "the process must end naturally, not be killed");
      assert.match(startOut.stderr, /Shut down cleanly on SIGTERM/);
      assert.equal(startOut.stderr.includes(connection.url), false);
      assert.equal(await portIsFree(port), true, "the port must be released after shutdown");

      // 3. Restart against the persisted schema and stop it again.
      const restarted = runCli(
        ["server", "start", "--config", configFile, "--host", "127.0.0.1", "--port", String(port)],
        {
          ...cliEnv,
          DATAAPI_CLI_TEST_SIGNAL: "SIGINT",
          DATAAPI_CLI_TEST_SIGNAL_AFTER_MS: "800",
          DATAAPI_CLI_TEST_SIGNAL_ON_LISTENING: "1"
        },
        { preload: true }
      );
      await waitForLine(() => restarted.read().stdout, (line) => line.startsWith("Studio Server listening on "));
      const restartExit = await waitForExit(restarted, 40000);
      const restartOut = restarted.read();
      assert.equal(restartExit.code, 0, `restart exited with ${restartExit.code}\n${restartOut.stderr}`);
      assert.equal(restartExit.signal, null);
      assert.match(restartOut.stderr, /Shut down cleanly on SIGINT/);
      assert.equal(await portIsFree(port), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

test("the CLI reports an unconfirmed bootstrap shutdown with a non-zero exit", async () => {
  const result = runCli(
    ["server", "bootstrap", "--ephemeral", "--admin", "close-admin", "--json"],
    baseEnv(),
    { preload: CLOSE_FAILURE_INJECT }
  );
  const exit = await waitForExit(result, 30000);
  const out = result.read();
  assert.notEqual(exit.code, 0, "a close failure must not be reported as success");
  const payload = JSON.parse(out.stdout);
  assert.equal(payload.account.id, "close-admin", "the account was really created");
  assert.ok(typeof payload.rawToken === "string" && payload.rawToken.length > 10);
  assert.match(out.stderr, /not confirmed/);
  assert.equal(out.stderr.includes(payload.rawToken), false, "the one-time token must not reach stderr");
  assert.equal(out.stderr.includes("://"), false, "no connection URL may be printed");
});

test("the CLI reports an unconfirmed close after a listen failure and keeps the original error", async () => {
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", resolve);
  });
  const port = blocker.address().port;
  try {
    const result = runCli(
      ["server", "start", "--ephemeral", "--host", "127.0.0.1", "--port", String(port)],
      baseEnv(),
      { preload: CLOSE_FAILURE_INJECT, cwd: os.tmpdir() }
    );
    const exit = await waitForExit(result, 30000);
    const out = result.read();
    const combined = `${out.stdout}${out.stderr}`;
    assert.notEqual(exit.code, 0, "an unconfirmed shutdown must be non-zero");
    assert.match(combined, /EADDRINUSE/, "the original bind error must be preserved");
    assert.match(combined, /not confirmed/, "the unconfirmed shutdown must be reported");
    assert.equal(combined.includes("Studio Server listening"), false, "no success line may be printed");
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test("a signal during initialisation cancels the start, closes resources and never listens", async () => {
  const port = await freePort();
  const result = runCli(
    ["server", "start", "--ephemeral", "--host", "127.0.0.1", "--port", String(port)],
    {
      ...baseEnv(),
      DATAAPI_BOOTSTRAP_ADMIN: "barrier-admin",
      DATAAPI_CLI_TEST_BARRIER_MS: "3000",
      DATAAPI_CLI_TEST_SIGNAL: "SIGTERM",
      DATAAPI_CLI_TEST_SIGNAL_AFTER_MS: "500"
    },
    { preload: [INIT_BARRIER_INJECT, SIGNAL_INJECT], cwd: os.tmpdir() }
  );
  const exit = await waitForExit(result, 40000);
  const out = result.read();
  const combined = `${out.stdout}${out.stderr}`;
  assert.notEqual(exit.code, 0, "a cancelled start must be non-zero");
  assert.equal(exit.signal, null, "the process must end naturally");
  assert.match(out.stderr, /\[fixture\] init barrier engaged/, "the barrier must hold initialisation");
  assert.match(out.stderr, /\[fixture\] init barrier released/, "the barrier must be released after the signal");
  assert.match(
    out.stderr,
    /\[fixture\] list returned n=0/,
    "the cancelled start must be proven on the empty-list path (not skipped by a non-empty list)"
  );
  assert.match(out.stderr, /\[fixture\] close called/, "the signal must close the already-created resources");
  assert.equal(
    out.stderr.includes("[fixture] bootstrap called"),
    false,
    "no bootstrapAdmin side effect may start after the cancellation"
  );
  assert.equal(out.stderr.includes("[fixture] listen called"), false, "no late listen may start");
  assert.match(
    out.stderr,
    /\[fixture\] exit sigint-listeners=0 sigterm-listeners=0/,
    "the CLI must remove only its own signal listeners"
  );
  assert.match(combined, /Startup cancelled by SIGTERM/);
  assert.equal(combined.includes("Studio Server listening"), false, "no late listen success may be reported");
  assert.equal(combined.includes("Author Token"), false, "no bootstrap token may be created before a cancelled start");
  assert.equal(await portIsFree(port), true, "the port must never stay bound");
});

test("a running server removes only its own signal listeners after a clean shutdown", async () => {
  const port = await freePort();
  const result = runCli(
    ["server", "start", "--ephemeral", "--host", "127.0.0.1", "--port", String(port)],
    {
      ...baseEnv(),
      DATAAPI_CLI_TEST_SIGNAL: "SIGTERM",
      DATAAPI_CLI_TEST_SIGNAL_AFTER_MS: "500",
      DATAAPI_CLI_TEST_SIGNAL_ON_LISTENING: "1"
    },
    { preload: [EXTERNAL_HANDLER_PROBE, SIGNAL_INJECT], cwd: os.tmpdir() }
  );
  await waitForLine(() => result.read().stdout, (line) => line.startsWith("Studio Server listening on "));
  const exit = await waitForExit(result, 40000);
  const out = result.read();
  assert.equal(exit.code, 0, `expected a clean exit: ${out.stderr}`);
  assert.equal(exit.signal, null);
  assert.match(out.stderr, /Shut down cleanly on SIGTERM/);
  // Both of the CLI's own listeners are gone; the caller's two handlers remain.
  assert.match(
    out.stderr,
    /\[ext\] exit sigint=1 sigterm=1 own-sigint=true own-sigterm=true/,
    "the CLI must remove only its own signal listeners"
  );
  assert.equal(await portIsFree(port), true);
});

test("a failed running shutdown also removes only the CLI's own signal listeners", async () => {
  const port = await freePort();
  const result = runCli(
    ["server", "start", "--ephemeral", "--host", "127.0.0.1", "--port", String(port)],
    {
      ...baseEnv(),
      DATAAPI_CLI_TEST_SIGNAL: "SIGTERM",
      DATAAPI_CLI_TEST_SIGNAL_AFTER_MS: "500",
      DATAAPI_CLI_TEST_SIGNAL_ON_LISTENING: "1"
    },
    { preload: [EXTERNAL_HANDLER_PROBE, CLOSE_FAILURE_INJECT, SIGNAL_INJECT], cwd: os.tmpdir() }
  );
  await waitForLine(() => result.read().stdout, (line) => line.startsWith("Studio Server listening on "));
  const exit = await waitForExit(result, 40000);
  const out = result.read();
  assert.notEqual(exit.code, 0, "an unconfirmed shutdown must be non-zero");
  assert.match(out.stderr, /Shutdown on SIGTERM was not confirmed/);
  assert.match(
    out.stderr,
    /\[ext\] exit sigint=1 sigterm=1 own-sigint=true own-sigterm=true/,
    "the CLI must remove only its own signal listeners"
  );
  assert.equal(await portIsFree(port), true);
});

test("waitForExit returns the real close result for a child that already closed", async () => {
  // A controlled real child that ends immediately: an unknown command exits
  // with a non-zero status without touching a database or a port.
  const handle = runCli(["definitely-not-a-command"], baseEnv(), { cwd: os.tmpdir() });

  // Wait for the real end *without* waitForExit, so the close has definitely
  // happened before the waiter is created.
  const settlement = await handle.settlement;
  assert.equal(settlement.kind, "close", "the child must really close");

  // A waiter created after the close must still receive the original result.
  // (No exit-code field is consulted: only the recorded close is reused.)
  const first = await waitForExit(handle, 20000);
  assert.equal(first.code, settlement.code);
  assert.equal(first.signal, settlement.signal);
  assert.notEqual(first.code, 0, "the unknown command must fail");

  // Multiple waiters, including one that never saw the close event, agree.
  const [second, third] = await Promise.all([waitForExit(handle, 20000), waitForExit(handle, 20000)]);
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
});

test("waitForExit refuses an unobserved raw ChildProcess instead of inventing a close", async () => {
  // A real child that exits with a known status. `exitCode` becomes available
  // before the pipes are necessarily drained, which is exactly why it cannot be
  // used as a stand-in for the real `close` record.
  const raw = spawn(process.execPath, ["-e", "process.exit(3)"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  // Observe both events at spawn time: `close` can fire in the same turn as
  // `exit`, so a listener registered after awaiting `exit` could miss it.
  const exited = new Promise((resolve) => raw.once("exit", resolve));
  const closed = new Promise((resolve) => raw.once("close", resolve));
  try {
    await withDeadline(exited, 20000, "the raw child exit");
    assert.equal(raw.exitCode, 3, "the raw child exited with a known status");
    await assert.rejects(
      () => waitForExit(raw, 5000),
      /requires the handle returned by runCli/,
      "an unobserved raw ChildProcess must be refused"
    );

    // Even after the real close has happened, a child this helper never
    // observed is still refused rather than reconstructed from exit fields.
    await withDeadline(closed, 20000, "the raw child close");
    await assert.rejects(() => waitForExit(raw, 5000), /requires the handle returned by runCli/);
  } finally {
    if (raw.exitCode === null && raw.signalCode === null) raw.kill();
  }
});

test("the CLI refuses to start without a PostgreSQL URL instead of using SQLite", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-cli-nourl-"));
  const configFile = path.join(tmp, "server.yaml");
  fs.writeFileSync(configFile, ["store:", "  type: postgres", "  schema: public", ""].join("\n"));
  try {
    const env = baseEnv();
    delete env.NODE_ENV;
    const port = await freePort();
    const result = runCli(["server", "start", "--config", configFile, "--port", String(port)], env, { cwd: tmp });
    const exit = await waitForExit(result, 30000);
    const out = result.read();
    assert.notEqual(exit.code, 0, "a missing URL must fail the start");
    assert.equal(`${out.stdout}${out.stderr}`.includes(URL_ENV), true, "the failure must name the variable");
    assert.equal(fs.existsSync(path.join(tmp, "dataapi.sqlite")), false, "no SQLite fallback may be created");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("the CLI never prints an illegal environment reference or its password", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-cli-envref-"));
  const configFile = path.join(tmp, "server.yaml");
  // The mistake this guards against: a real connection URL pasted into the
  // variable-name field.
  fs.writeFileSync(
    configFile,
    ["store:", "  type: postgres", `  urlEnv: ${JSON.stringify(connection.url)}`, "  schema: public", ""].join("\n")
  );
  try {
    const env = baseEnv();
    delete env.NODE_ENV;
    const port = await freePort();
    const result = runCli(["server", "start", "--config", configFile, "--port", String(port)], env, { cwd: tmp });
    const exit = await waitForExit(result, 30000);
    const out = result.read();
    const combined = `${out.stdout}${out.stderr}`;
    assert.notEqual(exit.code, 0, "an illegal reference must fail the start");
    assert.equal(combined.includes(connection.url), false, "the URL must never be printed");
    assert.equal(combined.includes(connection.password), false, "the password must never be printed");
    assert.equal(combined.includes("postgresql://"), false, "no connection URL may be printed");
    assert.equal(combined.includes("store.urlEnv"), true, "the failure must name the field");
    assert.equal(fs.existsSync(path.join(tmp, "dataapi.sqlite")), false, "no fallback store may be created");
    assert.equal(await portIsFree(port), true, "the port must not be bound");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
