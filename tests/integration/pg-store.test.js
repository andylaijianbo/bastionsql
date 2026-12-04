"use strict";

// PostgreSQL store integration tests against a real server:
//   - migrations produce the full table set with 14 primary keys and 9 foreign
//     keys (review-13 P01),
//   - orphan references are refused by the database and by the store,
//   - releases / audit / invocation history are immutable in the database,
//   - connection secrets are encrypted at rest,
//   - duplicate and stale activation attempts are refused,
//   - close is idempotent and refuses later work.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODE_SCHEMA_VERSION } = require("../../src/server/store/migrations");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const DAY_MS = 24 * 60 * 60 * 1000;

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

function isPgCode(code) {
  return (error) => error && error.code === code;
}

async function withStore(run, options = {}) {
  return withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection, options.pool || {}),
      ...(options.store || {})
    });
    try {
      await store.ready;
      return await run({ store, schema, executor });
    } finally {
      try {
        await store.close();
      } catch {
        // close() is retryable by design; retry once so schema cleanup is safe.
        await store.close();
      }
    }
  });
}

test("migrated schema has the expected primary and foreign keys", async () => {
  await withStore(async ({ store, schema, executor }) => {
    assert.equal(store.kind, "postgres");
    // The registry carries the initial schema plus the appended cluster
    // coordination migrations (review-184).
    assert.equal(store.schemaVersion, CODE_SCHEMA_VERSION);
    assert.equal(await store.probeMigrated(), true);
    assert.equal(store.isMigrated(), true);
    assert.equal(await store.readSchemaVersion(), CODE_SCHEMA_VERSION);
    assert.equal(store.describe().poolMax, 5);
    assert.ok(!JSON.stringify(store.describe()).includes(connection.password));

    const tables = await executor.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
      [schema]
    );
    const tableNames = tables.rows.map((row) => row.table_name);
    for (const expected of [
      "apis",
      "candidates",
      "approvals",
      "releases",
      "activations",
      "consumers",
      "credentials",
      "bindings",
      "invocations",
      "datasources",
      "accounts",
      "author_tokens",
      "audit_events",
      "schema_migrations",
      // The cluster coordination tables are appended to the same registry
      // (review-184): shared rate limits, job state/history, authentication
      // failure buckets and data source health.
      "cluster_rate_limit_windows",
      "cluster_jobs",
      "cluster_job_runs",
      "cluster_auth_failure_buckets",
      "cluster_datasource_health",
      // Person sessions and one-time login-flow records (review-05 §2).
      "sessions",
      "one_time_records",
      // Notification outbox (review-06 §3).
      "notifications",
      // Versioned approval policy / identity and the audit retention boundary
      // (R207-01/R207-02/R207-05).
      "store_meta"
    ]) {
      assert.ok(tableNames.includes(expected), `missing table ${expected}`);
    }

    const constraints = await executor.query(
      "SELECT constraint_type, count(*)::int AS total FROM information_schema.table_constraints WHERE table_schema = $1 GROUP BY constraint_type",
      [schema]
    );
    const byType = Object.fromEntries(constraints.rows.map((row) => [row.constraint_type, row.total]));
    assert.equal(byType["PRIMARY KEY"], 23, "every table has a primary key");
    assert.equal(byType["FOREIGN KEY"], 9, "identity/reference columns carry real foreign keys");

    const foreignKeys = await executor.query(
      `SELECT tc.table_name, kcu.column_name, ccu.table_name AS foreign_table
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
        WHERE tc.table_schema = $1 AND tc.constraint_type = 'FOREIGN KEY'`,
      [schema]
    );
    const fkSet = new Set(
      foreignKeys.rows.map((row) => `${row.table_name}.${row.column_name}->${row.foreign_table}`)
    );
    for (const expected of [
      "candidates.api_id->apis",
      "approvals.candidate_id->candidates",
      "releases.api_id->apis",
      "releases.candidate_id->candidates",
      "activations.api_id->apis",
      "credentials.consumer_id->consumers",
      "bindings.consumer_id->consumers",
      "bindings.api_id->apis",
      "author_tokens.account_id->accounts"
    ]) {
      assert.ok(fkSet.has(expected), `missing foreign key ${expected}`);
    }
  });
});

test("orphan references are refused by the store and by direct SQL, with no partial row", async () => {
  await withStore(async ({ store, schema, executor }) => {
    await assert.rejects(
      () => store.credentials.create({ consumerId: "missing-consumer", tokenHash: "orphan-cred", name: "orphan" }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
    );
    await assert.rejects(
      () => store.bindings.create({ consumerId: "missing-consumer", apiId: "missing-api", environment: "prod" }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
    );
    await assert.rejects(
      () => store.authorTokens.create({ tokenHash: "orphan-token", accountId: "missing-account" }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
    );
    await assert.rejects(
      () => store.candidates.create({ apiId: "missing-api", state: "Ready", definitionHash: "h" }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
    );
    await assert.rejects(
      () => store.releases.create({ apiId: "missing-api", releaseNo: 1, candidateId: null }),
      isKernelError(CODES.SQLAPI_VALIDATION_FAILED)
    );

    const leftovers = await executor.query(
      `SELECT
         (SELECT count(*)::int FROM ${schema}.credentials) AS credentials,
         (SELECT count(*)::int FROM ${schema}.bindings) AS bindings,
         (SELECT count(*)::int FROM ${schema}.author_tokens) AS tokens,
         (SELECT count(*)::int FROM ${schema}.candidates) AS candidates,
         (SELECT count(*)::int FROM ${schema}.releases) AS releases`
    );
    assert.deepEqual(leftovers.rows[0], {
      credentials: 0,
      bindings: 0,
      tokens: 0,
      candidates: 0,
      releases: 0
    });

    await assert.rejects(
      () =>
        executor.query(`INSERT INTO ${schema}.credentials (id, consumer_id, token_hash) VALUES ($1, $2, $3)`, [
          "direct-orphan",
          "missing-consumer",
          "direct-orphan-hash"
        ]),
      isPgCode("23503")
    );
  });
});

test("foreign keys restrict deletion and never cascade away history", async () => {
  await withStore(async ({ store, schema, executor }) => {
    await store.apis.upsert({ id: "fk-api", name: "FK API" });
    await store.consumers.create({ id: "fk-consumer", name: "FK Consumer" });
    await store.credentials.create({
      consumerId: "fk-consumer",
      tokenHash: "fk-hash",
      name: "key"
    });
    await store.bindings.create({ consumerId: "fk-consumer", apiId: "fk-api", environment: "prod" });

    await assert.rejects(
      () => executor.query(`DELETE FROM ${schema}.consumers WHERE id = $1`, ["fk-consumer"]),
      isPgCode("23503")
    );
    await assert.rejects(
      () => executor.query(`DELETE FROM ${schema}.apis WHERE id = $1`, ["fk-api"]),
      isPgCode("23503")
    );
    assert.ok(await store.consumers.get("fk-consumer"), "consumer survives the refused delete");
    assert.ok(await store.apis.get("fk-api"), "api survives the refused delete");
  });
});

test("releases and history tables are immutable; retention is the only delete path", async () => {
  await withStore(async ({ store, schema, executor }) => {
    await store.apis.upsert({ id: "imm-api", name: "Immutable API" });
    await store.releases.create({ apiId: "imm-api", releaseNo: 1, candidateId: null, definitionHash: "h1" });
    await store.activations.create({ apiId: "imm-api", fromReleaseNo: 0, toReleaseNo: 1, kind: "publish", actor: "t" });
    await store.auditEvents.create({ id: "aud-keep", action: "imm.event", targetId: "t-1", at: new Date().toISOString() });
    await store.invocations.create({ id: "inv-keep", apiId: "imm-api", outcome: "OK", at: new Date().toISOString() });

    await assert.rejects(
      () => executor.query(`UPDATE ${schema}.releases SET definition_hash = 'rewritten'`),
      isPgCode("55000")
    );
    await assert.rejects(() => executor.query(`DELETE FROM ${schema}.releases`), isPgCode("55000"));
    await assert.rejects(
      () => executor.query(`UPDATE ${schema}.audit_events SET summary = 'rewritten'`),
      isPgCode("55000")
    );
    await assert.rejects(() => executor.query(`DELETE FROM ${schema}.audit_events`), isPgCode("55000"));
    await assert.rejects(
      () => executor.query(`UPDATE ${schema}.invocations SET outcome = 'rewritten'`),
      isPgCode("55000")
    );
    await assert.rejects(() => executor.query(`DELETE FROM ${schema}.invocations`), isPgCode("55000"));

    assert.equal((await store.releases.get("imm-api", 1)).definitionHash, "h1");
    assert.equal((await store.auditEvents.list({ action: "imm.event" })).length, 1);
    assert.equal((await store.invocations.list({ apiId: "imm-api" })).length, 1);

    // The controlled retention path is the only way to remove old history.
    const old = new Date(Date.now() - 400 * DAY_MS).toISOString();
    await store.auditEvents.create({ id: "aud-old", action: "imm.event", at: old });
    await store.invocations.create({ id: "inv-old", apiId: "imm-api", outcome: "OK", at: old });
    assert.equal(await store.auditEvents.purgeOlderThan(30), 1);
    assert.equal(await store.invocations.purgeOlderThan(30), 1);
    assert.equal((await store.auditEvents.list({ action: "imm.event" })).length, 1);
    assert.equal((await store.invocations.list({ apiId: "imm-api" })).length, 1);

    // R207-05: the purge records a signed boundary, so the surviving chain still
    // verifies on the real PostgreSQL store instead of reporting a hole.
    const boundary = await store.auditEvents.getChainStart();
    assert.ok(boundary, "a retention boundary is recorded in store_meta");
    assert.equal(store.auditChain.verifyBoundary(boundary).valid, true);
    const chained = await store.auditEvents.chain({ limit: 100 });
    assert.equal(store.auditChain.verify(chained, { start: boundary }).valid, true);
    const head = await store.auditEvents.chainHead();
    assert.ok(Number.isInteger(head.headSequence) && head.headSequence >= 1);

    // The retention marker is transaction-local: outside the purge it is unset.
    const marker = await executor.query("SELECT current_setting('dataapi.retention_purge', true) AS value");
    assert.notEqual(marker.rows[0].value, "on");
  });
});

test("connection secrets are encrypted at rest and never listed", async () => {
  await withStore(async ({ store, schema, executor }) => {
    const secret = "pg-store-top-secret-password";
    await store.datasources.create({
      id: "enc-ds",
      name: "Encrypted DS",
      dialect: "postgresql",
      status: "connected",
      connection: { host: "127.0.0.1", port: 5432, user: "u", password: secret }
    });

    const raw = await executor.query(`SELECT connection_enc FROM ${schema}.datasources WHERE id = $1`, ["enc-ds"]);
    assert.match(raw.rows[0].connection_enc, /^enc:/);
    assert.ok(!raw.rows[0].connection_enc.includes(secret), "ciphertext must not contain the plaintext");

    assert.equal((await store.datasources.get("enc-ds")).connection.password, secret);
    assert.ok(!JSON.stringify(await store.datasources.list()).includes(secret));
  });
});

test("duplicate and stale release creation is refused without overwriting history", async () => {
  await withStore(async ({ store }) => {
    await store.apis.upsert({ id: "rel-guard", name: "Guard API" });
    await store.releases.create({ apiId: "rel-guard", releaseNo: 1, candidateId: null, definitionHash: "r1" });

    await assert.rejects(
      () => store.releases.create({ apiId: "rel-guard", releaseNo: 1, candidateId: null, definitionHash: "overwrite" }),
      isKernelError(CODES.SQLAPI_RELEASE_BASE_STALE)
    );
    assert.equal((await store.releases.get("rel-guard", 1)).definitionHash, "r1");

    await store.apis.upsert({ id: "rel-guard", activeReleaseNo: 1 });
    await store.candidates.create({
      id: "stale-candidate",
      apiId: "rel-guard",
      definitionHash: "h2",
      state: "Ready",
      baseReleaseNo: 0
    });
    await assert.rejects(
      () =>
        store.releases.create({
          apiId: "rel-guard",
          releaseNo: 2,
          candidateId: "stale-candidate",
          definitionHash: "r2"
        }),
      isKernelError(CODES.SQLAPI_RELEASE_BASE_STALE)
    );
    assert.deepEqual((await store.releases.list("rel-guard")).map((release) => release.releaseNo), [1]);
  });
});

test("close is idempotent and refuses further work", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    await store.ready;
    await store.apis.upsert({ id: "close-api", name: "Close API" });

    await Promise.all([store.close(), store.close()]);
    await store.close();

    assert.equal(store.poolStats().closed, true);
    assert.equal(await store.probeMigrated(), false);
    assert.equal(store.isMigrated(), false);
    await assert.rejects(() => store.apis.get("close-api"), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
    await assert.rejects(() => store.transaction(async () => {}), isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE));
    await assert.rejects(
      () => store.releases.create({ apiId: "close-api", releaseNo: 1, candidateId: null }),
      isKernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE)
    );
  });
});
