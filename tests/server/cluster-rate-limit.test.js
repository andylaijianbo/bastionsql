"use strict";

/**
 * Contract tests for src/server/cluster/rate-limit.js (review-16 K01/K02/K04).
 *
 * The real semantics (one shared sliding window across instances, database
 * time read after the row lock, per-row expiry pruning, fail-closed on
 * database failure and bounded waits) are verified against a real PostgreSQL
 * server in tests/integration/pg-cluster-rate-limit.test.js. Everything here
 * runs without a database and uses a scripted client, so a mock can never be
 * mistaken for cluster verification.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { createPgRateLimiter, rateLimitKey } = require("../../src/server/cluster");

const NOW_MS = 1_700_000_000_000;
const SECRET_URL = "postgresql://sync:sup3r-secret@db.internal:5432/directory?password=hunter2";

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

function createScriptedClient(options = {}) {
  const queries = [];
  const state = { released: false, releaseArg: null };
  const client = {
    queries,
    get released() {
      return state.released;
    },
    get releaseArg() {
      return state.releaseArg;
    },
    async query(text, params) {
      queries.push({ text, params });
      const failure = options.failOn ? options.failOn(text, params) : null;
      if (failure) throw failure;
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET)/i.test(text)) return { rows: [], rowCount: 0 };
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(text)) return { rows: [], rowCount: options.rowCount ?? 1 };
      if (/now_ms/i.test(text)) {
        return { rows: [{ now_ms: String(options.nowMs ?? NOW_MS) }], rowCount: 1 };
      }
      if (/FOR UPDATE/i.test(text)) {
        return { rows: [{ events: options.events ?? [] }], rowCount: 1 };
      }
      return { rows: [], rowCount: options.rowCount ?? 1 };
    },
    release(arg) {
      state.released = true;
      state.releaseArg = arg === undefined ? null : arg;
    }
  };
  return client;
}

function createScriptedPool(options = {}) {
  const clients = [];
  const queries = [];
  let connectCalls = 0;
  const pool = {
    clients,
    queries,
    get connectCalls() {
      return connectCalls;
    },
    async connect() {
      connectCalls += 1;
      if (options.connectError) throw options.connectError;
      if (options.connectPending) return options.connectPending;
      const client = createScriptedClient(options);
      clients.push(client);
      return client;
    },
    async query(text, params) {
      queries.push({ text, params });
      return createScriptedClient(options).query(text, params);
    }
  };
  return pool;
}

test("rate limiter rejects unsafe configuration without touching the pool", async () => {
  assert.throws(() => createPgRateLimiter(), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(
    () => createPgRateLimiter({ pool: {}, schema: "public" }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  for (const schema of ["", "public; DROP SCHEMA public", "Public", "1bad", "a-b", "x".repeat(64)]) {
    const pool = createScriptedPool();
    assert.throws(
      () => createPgRateLimiter({ pool, schema }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED),
      `schema ${JSON.stringify(schema)} must be rejected`
    );
    assert.equal(pool.connectCalls, 0);
  }
  for (const overrides of [
    { statementTimeoutMs: 0 },
    { statementTimeoutMs: -1 },
    { statementTimeoutMs: 1.5 },
    { statementTimeoutMs: "5000" },
    { lockTimeoutMs: 0 },
    { lockTimeoutMs: Number.POSITIVE_INFINITY },
    { connectTimeoutMs: 0 }
  ]) {
    assert.throws(
      () => createPgRateLimiter({ pool: createScriptedPool(), schema: "public", ...overrides }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED),
      `${JSON.stringify(overrides)} must be rejected`
    );
  }
});

test("rate limiter validates consume parameters before opening a connection", async () => {
  const pool = createScriptedPool();
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  const invalid = [
    { key: "", limit: 1, windowMs: 1000 },
    { key: null, limit: 1, windowMs: 1000 },
    { key: 42, limit: 1, windowMs: 1000 },
    { key: "k".repeat(513), limit: 1, windowMs: 1000 },
    { key: "with\u0000nul", limit: 1, windowMs: 1000 },
    { key: "k", limit: 0, windowMs: 1000 },
    { key: "k", limit: -1, windowMs: 1000 },
    { key: "k", limit: 1.5, windowMs: 1000 },
    { key: "k", limit: "5", windowMs: 1000 },
    { key: "k", limit: Number.POSITIVE_INFINITY, windowMs: 1000 },
    { key: "k", limit: 100_001, windowMs: 1000 },
    { key: "k", limit: 1, windowMs: 0 },
    { key: "k", limit: 1, windowMs: 86_400_001 },
    { key: "k", limit: 1, windowMs: Number.NaN },
    { key: "k", limit: 1, windowMs: "1000" }
  ];

  for (const args of invalid) {
    await assert.rejects(
      () => limiter.consume(args),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED),
      `consume(${JSON.stringify(args)}) must be rejected`
    );
  }
  assert.equal(pool.connectCalls, 0, "invalid input must not open a database connection");
});

test("rate limiter locks the window before reading the database clock", async () => {
  const pool = createScriptedPool({ nowMs: NOW_MS, events: [] });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  const result = await limiter.consume({ key: "k", limit: 2, windowMs: 1000 });
  assert.equal(result.allowed, true);

  const client = pool.clients[0];
  const lockIndex = client.queries.findIndex((entry) => /FOR UPDATE/i.test(entry.text));
  const clockIndex = client.queries.findIndex((entry) => /now_ms/i.test(entry.text));
  assert.ok(lockIndex >= 0, "the window row must be locked");
  assert.ok(
    !/clock_timestamp/i.test(client.queries[lockIndex].text),
    "the row-lock statement must not read the clock before the lock is held"
  );
  assert.ok(clockIndex > lockIndex, "the database clock must be read after the row lock is acquired");
  assert.ok(
    client.queries.some((entry) => /SET LOCAL statement_timeout/i.test(entry.text)),
    "every consume must bound its statements"
  );
  assert.ok(
    client.queries.some((entry) => /SET LOCAL lock_timeout/i.test(entry.text)),
    "waiting for the window row must be bounded"
  );
});

test("rate limiter allows a call below the limit and reports remaining budget", async () => {
  const pool = createScriptedPool({ nowMs: NOW_MS, events: [NOW_MS - 10] });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  const result = await limiter.consume({ key: "binding:b-1|env:prod", limit: 3, windowMs: 1000 });

  assert.equal(result.allowed, true);
  assert.equal(result.remaining, 1);
  assert.equal(result.limit, 3);
  assert.equal(result.retryAfterMs, 0);

  const client = pool.clients[0];
  const update = client.queries.find((entry) => /^UPDATE/i.test(entry.text.trim()));
  assert.deepEqual(JSON.parse(update.params[1]), [NOW_MS - 10, NOW_MS]);
  assert.equal(update.params[2], NOW_MS + 1000, "the row must record its own expiry");
  assert.equal(client.released, true);
  assert.equal(client.releaseArg, null);
});

test("rate limiter prunes expired events before counting", async () => {
  const pool = createScriptedPool({ nowMs: NOW_MS, events: [NOW_MS - 1200, NOW_MS - 200] });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  const result = await limiter.consume({ key: "k", limit: 2, windowMs: 1000 });

  assert.equal(result.allowed, true);
  assert.equal(result.remaining, 0);
  const update = pool.clients[0].queries.find((entry) => /^UPDATE/i.test(entry.text.trim()));
  assert.deepEqual(JSON.parse(update.params[1]), [NOW_MS - 200, NOW_MS]);
});

test("rate limiter denies a full window with an exact retry delay and keeps state pruned", async () => {
  const pool = createScriptedPool({ nowMs: NOW_MS, events: [NOW_MS - 1200, NOW_MS - 400, NOW_MS] });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  const result = await limiter.consume({ key: "k", limit: 2, windowMs: 1000 });

  assert.equal(result.allowed, false);
  assert.equal(result.remaining, 0);
  assert.equal(result.limit, 2);
  assert.equal(result.retryAfterMs, 600, "retry delay must be derived from the oldest live event");

  const update = pool.clients[0].queries.find((entry) => /^UPDATE/i.test(entry.text.trim()));
  assert.deepEqual(
    JSON.parse(update.params[1]),
    [NOW_MS - 400, NOW_MS],
    "expired entries must be dropped and a refused call must not be recorded as a used slot"
  );
  assert.ok(pool.clients[0].queries.some((entry) => /COMMIT/i.test(entry.text)));
});

test("rate limiter failures never expose driver text, urls or credentials", async () => {
  const secretError = Object.assign(new Error(`connect failed for ${SECRET_URL}`), { code: "ECONNREFUSED" });
  const pool = createScriptedPool({ connectError: secretError });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  await assert.rejects(
    () => limiter.consume({ key: "k", limit: 1, windowMs: 1000 }),
    (error) => {
      assert.ok(error instanceof KernelError);
      assert.equal(error.code, CODES.SQLAPI_DATASOURCE_UNAVAILABLE);
      assert.equal(error.details.failClosed, true);
      assert.ok(typeof error.details.category === "string" && error.details.category.length > 0);
      assert.ok(typeof error.traceId === "string" && error.traceId.length > 0);
      assert.deepEqual(
        Object.keys(error.details).sort(),
        ["category", "failClosed", "phase"],
        "details must carry a stable classification, not the driver error"
      );
      const serialized = JSON.stringify(error.toJSON());
      for (const secret of ["sup3r-secret", "hunter2", "db.internal", "ECONNREFUSED"]) {
        assert.ok(!serialized.includes(secret), `details must not contain ${secret}`);
      }
      return true;
    }
  );
});

test("rate limiter fails closed when the database is unavailable", async () => {
  const pool = createScriptedPool({ connectError: new Error("pool is down") });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  await assert.rejects(
    () => limiter.consume({ key: "k", limit: 1, windowMs: 1000 }),
    isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );
});

test("rate limiter can be configured to refuse instead of throwing while the database is down", async () => {
  const pool = createScriptedPool({ connectError: new Error("pool is down") });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  const denied = await limiter.consume({ key: "k", limit: 1, windowMs: 1000 }, { onUnavailable: "deny" });

  assert.equal(denied.allowed, false);
  assert.equal(denied.remaining, 0);
  assert.equal(denied.unavailable, true);
  assert.ok(denied.retryAfterMs > 0);
});

test("rate limiter gives up on a pool that never hands out a connection", async () => {
  let lateClient = null;
  const neverResolves = new Promise((resolve) => {
    lateClient = resolve;
  });
  const pool = createScriptedPool({ connectPending: neverResolves });
  const limiter = createPgRateLimiter({ pool, schema: "public", connectTimeoutMs: 30 });

  await assert.rejects(
    () => limiter.consume({ key: "k", limit: 1, windowMs: 1000 }),
    isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );

  const client = createScriptedClient();
  lateClient(client);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.released, true, "a connection that arrives after the deadline must be returned");
});

test("rate limiter rolls back and releases the connection when a statement fails", async () => {
  const pool = createScriptedPool({
    nowMs: NOW_MS,
    events: [],
    failOn: (text) =>
      /^(UPDATE|ROLLBACK)/i.test(text.trim()) ? new Error("connection terminated during update") : null
  });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  await assert.rejects(
    () => limiter.consume({ key: "k", limit: 1, windowMs: 1000 }),
    isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );

  const client = pool.clients[0];
  assert.ok(client.queries.some((entry) => /ROLLBACK/i.test(entry.text)), "failed consume must roll back");
  assert.equal(client.released, true);
  assert.equal(client.releaseArg, true, "a connection that cannot roll back must be destroyed");
});

test("rate limiter returns the connection to the pool when the failed statement rolled back cleanly", async () => {
  const pool = createScriptedPool({
    nowMs: NOW_MS,
    events: [],
    failOn: (text) => (/^UPDATE/i.test(text.trim()) ? new Error("update failed") : null)
  });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  await assert.rejects(
    () => limiter.consume({ key: "k", limit: 1, windowMs: 1000 }),
    isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );

  const client = pool.clients[0];
  assert.ok(client.queries.some((entry) => /ROLLBACK/i.test(entry.text)));
  assert.equal(client.released, true);
  assert.equal(client.releaseArg, null, "a cleanly rolled back connection is reusable");
});

test("rate limiter key helper composes binding and environment and refuses unsafe parts", () => {
  assert.equal(rateLimitKey({ bindingId: "binding-1", environment: "prod" }), "binding:binding-1|env:prod");
  assert.equal(
    rateLimitKey({ bindingId: "b", environment: "dev", subject: "team-a" }),
    "binding:b|env:dev|subject:team-a"
  );
  assert.throws(() => rateLimitKey({ bindingId: "", environment: "prod" }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(() => rateLimitKey({ bindingId: "b", environment: "" }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  assert.throws(
    () => rateLimitKey({ bindingId: "b", environment: "p".repeat(129) }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  assert.throws(
    () => rateLimitKey({ bindingId: "b\nx", environment: "prod" }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
  assert.throws(
    () => rateLimitKey({ bindingId: "b", environment: "prod", subject: "" }),
    isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
  );
});

test("rate limiter prunes only windows that really expired", async () => {
  const pool = createScriptedPool({ rowCount: 4 });
  const limiter = createPgRateLimiter({ pool, schema: "public" });

  const pruned = await limiter.pruneIdle();
  assert.equal(pruned.deleted, 4);

  const pruneClient = pool.clients[0];
  const pruneSql = pruneClient.queries.find((entry) => /^DELETE/i.test(entry.text.trim())).text;
  assert.match(pruneSql, /expires_at/, "pruning must use each row's own expiry, not the caller's window");
  assert.ok(
    !/updated_at/.test(pruneSql),
    "pruning must never compare the last-write time, which a short window could reset"
  );
  assert.equal(pruneClient.released, true, "pruning must return its bounded connection");
  await assert.rejects(() => limiter.pruneIdle({ graceMs: -1 }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
  await assert.rejects(() => limiter.pruneIdle({ graceMs: "1000" }), isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
});

test("cluster modules never read the local process clock", () => {
  for (const file of ["rate-limit.js", "jobs.js"]) {
    const source = fs.readFileSync(path.join(__dirname, "..", "..", "src", "server", "cluster", file), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.ok(!/Date\.now\s*\(/.test(code), `${file} must not call Date.now()`);
    assert.ok(!/performance\.now\s*\(/.test(code), `${file} must not call performance.now()`);
    assert.ok(!/new Date\s*\(/.test(code), `${file} must not build local timestamps`);
  }
});

test("rate limiter destroys a connection whose statement exceeded its client deadline", async () => {
  const pool = createScriptedPool({ nowMs: NOW_MS, events: [] });
  const originalConnect = pool.connect.bind(pool);
  pool.connect = async () => {
    const client = await originalConnect();
    const originalQuery = client.query.bind(client);
    client.query = (text, params) =>
      /FOR UPDATE/i.test(String(text)) ? new Promise(() => {}) : originalQuery(text, params);
    return client;
  };
  const limiter = createPgRateLimiter({ pool, schema: "public", statementTimeoutMs: 30 });

  await assert.rejects(
    () => limiter.consume({ key: "k", limit: 1, windowMs: 1000 }),
    isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
  );

  const client = pool.clients[0];
  assert.equal(client.released, true);
  assert.equal(client.releaseArg, true, "a black-holed connection must be destroyed, never returned healthy");
});
