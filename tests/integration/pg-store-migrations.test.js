"use strict";

// Migration integrity tests against a real PostgreSQL server (review-13 P02):
// ordered/contiguous history, no rewritten or gapped records, refusal of a
// newer database, single execution under concurrent startup, and a failing
// migration rolling back both its DDL and its recorded version.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { MIGRATIONS, CODE_SCHEMA_VERSION } = require("../../src/server/store/migrations");
const { CODES, KernelError } = require("../../src/kernel/errors");
const {
  createSchema,
  dropSchema,
  getTestPostgresConnection,
  pgClientConfig,
  randomSchemaName,
  withTestSchema
} = require("./helpers/postgres");

const connection = getTestPostgresConnection();

function isKernelError(code) {
  return (error) => error instanceof KernelError && error.code === code;
}

async function tableExists(executor, schema, table) {
  const result = await executor.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
    [schema, table]
  );
  return result.rowCount > 0;
}

async function readMigrations(executor, schema) {
  const result = await executor.query(
    `SELECT version, name, checksum FROM "${schema}".schema_migrations ORDER BY version ASC`
  );
  return result.rows.map((row) => ({ version: Number(row.version), name: row.name, checksum: row.checksum }));
}

test("fresh schema migrates once and re-running applies nothing", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const first = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    const firstResult = await first.ready;
    // Every registry version is applied, not only the last one: the cluster
    // coordination tables are appended to the same registry (review-184).
    const registryVersions = MIGRATIONS.map((migration) => migration.version);
    assert.deepEqual(firstResult.applied, registryVersions);
    assert.equal(firstResult.version, CODE_SCHEMA_VERSION);
    await first.close();

    const recorded = await readMigrations(executor, schema);
    assert.deepEqual(
      recorded.map((row) => row.version),
      registryVersions
    );
    assert.deepEqual(
      recorded.map((row) => row.name),
      MIGRATIONS.map((migration) => migration.name)
    );
    assert.deepEqual(
      recorded.map((row) => row.checksum),
      MIGRATIONS.map((migration) => migration.checksum)
    );

    const second = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    const secondResult = await second.ready;
    assert.deepEqual(secondResult.applied, []);
    assert.equal(secondResult.version, CODE_SCHEMA_VERSION);
    await second.close();
  });
});

test("concurrent startup on one schema runs exactly one set of migrations", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const a = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const b = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    try {
      const [resultA, resultB] = await Promise.all([a.ready, b.ready]);
      const appliedCounts = [resultA.applied.length, resultB.applied.length].sort();
      assert.deepEqual(appliedCounts, [0, MIGRATIONS.length], "exactly one store applies the migration set");
      assert.equal(resultA.version, CODE_SCHEMA_VERSION);
      assert.equal(resultB.version, CODE_SCHEMA_VERSION);
      assert.equal(await a.probeMigrated(), true);
      assert.equal(await b.probeMigrated(), true);
    } finally {
      await Promise.all([a.close().catch(() => {}), b.close().catch(() => {})]);
    }
  });
});

test("a database newer than the build refuses to start", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const store = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    await store.ready;
    await store.close();

    await executor.query(
      `INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES ($1, $2, $3)`,
      [CODE_SCHEMA_VERSION + 50, "from-the-future", "n/a"]
    );

    const upgraded = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    await assert.rejects(() => upgraded.ready, isKernelError(CODES.SQLAPI_VALIDATION_FAILED));
    assert.equal(upgraded.isMigrated(), false);
    await upgraded.close();
  });
});

test("gapped, unknown, renamed and checksum-rewritten history is refused", async (t) => {
  const cases = [
    {
      name: "gap: version 1 missing",
      // A registry of [1, 2] against a database that records only version 2.
      migrations: [MIGRATIONS[0], { version: 2, name: "second-migration", up: async () => {} }],
      codeSchemaVersion: 2,
      seed: async (executor, schema) => {
        await executor.query(
          `INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES (2, $1, $2)`,
          ["second-migration", null]
        );
      }
    },
    {
      name: "unknown old version",
      seed: async (executor, schema) => {
        await executor.query(
          `INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES (1, 'not-our-migration', $1)`,
          [MIGRATIONS[0].checksum]
        );
      }
    },
    {
      name: "descriptor checksum rewritten",
      seed: async (executor, schema) => {
        await executor.query(
          `INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES (1, $1, 'deadbeef')`,
          [MIGRATIONS[0].name]
        );
      }
    }
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const admin = new Pool(pgClientConfig(connection, { max: 1 }));
      const schema = randomSchemaName("dataapi_mig");
      try {
        await createSchema(admin, schema);
        await admin.query(`
          CREATE TABLE "${schema}".schema_migrations (
            version integer PRIMARY KEY,
            name text NOT NULL,
            checksum text,
            applied_at timestamptz NOT NULL DEFAULT now()
          )
        `);
        await scenario.seed(admin, schema);

        const store = createPostgresStore({
          schema,
          pool: pgClientConfig(connection),
          ...(scenario.migrations
            ? { migrations: scenario.migrations, codeSchemaVersion: scenario.codeSchemaVersion }
            : {})
        });
        await assert.rejects(() => store.ready, isKernelError(CODES.SQLAPI_STATE_CORRUPT));
        await store.close();
      } finally {
        await dropSchema(admin, schema).catch(() => {});
        await admin.end().catch(() => {});
      }
    });
  }
});

test("a failing migration rolls back its DDL and its recorded version", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    // Baseline: the schema is already deployed at version 1, exactly as an
    // installation that predates the appended cluster versions would be.
    const installed = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [MIGRATIONS[0]],
      codeSchemaVersion: MIGRATIONS[0].version
    });
    await installed.ready;
    await installed.close();

    const failing = {
      version: 2,
      name: "intentional-failure",
      async up(client, context) {
        await client.query(`CREATE TABLE "${context.schema}".migration_two_artifact (id text)`);
        throw new Error("intentional migration failure");
      }
    };
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [MIGRATIONS[0], failing],
      codeSchemaVersion: 2
    });

    await assert.rejects(() => store.ready, /intentional migration failure/);
    assert.equal(store.isMigrated(), false);
    await store.close();

    const recorded = await readMigrations(executor, schema);
    assert.deepEqual(
      recorded.map((row) => row.version),
      [1],
      "the deployed version stays and the failed version is not recorded"
    );
    assert.equal(await tableExists(executor, schema, "migration_two_artifact"), false, "failed DDL must roll back");
    assert.equal(await tableExists(executor, schema, "apis"), true, "the successful migration stays applied");

    // The advisory lock must have been released by the failure, and the fixed
    // upgrade must apply on the unchanged version-1 baseline.
    const retry = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [MIGRATIONS[0], { ...failing, up: async (client, context) => {
        await client.query(`CREATE TABLE IF NOT EXISTS "${context.schema}".migration_two_artifact (id text)`);
      } }],
      codeSchemaVersion: 2
    });
    const result = await retry.ready;
    assert.deepEqual(result.applied, [2]);
    await retry.close();
  });
});

test("an existing version-1 deployment upgrades through the appended cluster versions", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const legacy = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      migrations: [MIGRATIONS[0]],
      codeSchemaVersion: MIGRATIONS[0].version
    });
    const legacyResult = await legacy.ready;
    assert.deepEqual(legacyResult.applied, [MIGRATIONS[0].version]);
    await legacy.close();

    const upgraded = createPostgresStore({ schema, pool: pgClientConfig(connection) });
    const upgradeResult = await upgraded.ready;
    assert.deepEqual(
      upgradeResult.applied,
      MIGRATIONS.slice(1).map((migration) => migration.version),
      "the upgrade applies exactly the appended versions"
    );
    assert.equal(upgradeResult.version, CODE_SCHEMA_VERSION);
    assert.equal(await upgraded.isMigrated(), true);
    await upgraded.close();

    // The original version-1 descriptor was not rewritten, and the coordination
    // tables really exist now.
    const recorded = await readMigrations(executor, schema);
    assert.equal(recorded[0].name, MIGRATIONS[0].name);
    assert.equal(recorded[0].checksum, MIGRATIONS[0].checksum);
    assert.equal(await tableExists(executor, schema, "cluster_jobs"), true);
    assert.equal(await tableExists(executor, schema, "cluster_rate_limit_windows"), true);
    assert.equal(await tableExists(executor, schema, "cluster_auth_failure_buckets"), true);
    assert.equal(await tableExists(executor, schema, "cluster_datasource_health"), true);
  });
});

test("an invalid migration registry is refused before any connection is opened", () => {
  const base = MIGRATIONS[0];
  const pool = { host: "127.0.0.1", port: 1 };
  const attempt = (migrations, codeSchemaVersion) =>
    createPostgresStore({ schema: "registry_check", pool, migrations, codeSchemaVersion, crypto: require("../../src/server/store/crypto") });

  assert.throws(
    () => attempt([base, { ...base, name: "duplicate-version" }], CODE_SCHEMA_VERSION),
    isKernelError(CODES.SQLAPI_STATE_CORRUPT)
  );
  assert.throws(
    () => attempt([base, { version: 3, name: "gap", up: async () => {} }], 3),
    isKernelError(CODES.SQLAPI_STATE_CORRUPT)
  );
  assert.throws(
    () => attempt([{ ...base, name: "  " }], CODE_SCHEMA_VERSION),
    isKernelError(CODES.SQLAPI_STATE_CORRUPT)
  );
  assert.throws(
    () => attempt([{ version: 1, name: "no-up" }], 1),
    isKernelError(CODES.SQLAPI_STATE_CORRUPT)
  );
  assert.throws(
    () => attempt([base], CODE_SCHEMA_VERSION + 1),
    isKernelError(CODES.SQLAPI_STATE_CORRUPT)
  );
});
