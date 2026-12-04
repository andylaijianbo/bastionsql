"use strict";

/**
 * G1 formal transfer acceptance (review-107/134/137/143/147/159/162/164/167).
 *
 *   1. The accepted formal SQLite fixture (review-157) migrates into an empty
 *      PostgreSQL schema with the SAME key and with a DIFFERENT key; the target
 *      is compared field by field over all 13 collections, the source db/WAL
 *      stay intact, and a brand-new real service serves a real HTTP SQL call
 *      with the original consumer credential.
 *   2. The accepted formal PostgreSQL fixture is backed up through the real
 *      public pg_dump path, restored into a brand-new empty database (before any
 *      Store exists there), compared completely and served again with a real
 *      business HTTP call.
 *   3. The real negatives stay: wrong key, unsupported schema version,
 *      non-empty target, existing backup, corrupted dump, cancellation and an
 *      expired total budget. A refused run leaves no half-import / half-restore
 *      and keeps the source intact.
 *
 * WAL note (review-164): a normal WAL writer does NOT block readers, so the
 * blocking negatives use their own legitimate rollback-journal source, and the
 * signal/expiry is only armed after a private preload proves THIS run's real
 * export worker was spawned for THIS source (review-167). The positive
 * migrations keep the live WAL source.
 *
 * Every owned server/store/schema/database/temp directory is tracked by one
 * private ledger; nothing is dropped while a close is unconfirmed. The shared
 * `withTestSchema`/`makeTempDir`/`cleanupTempDirs` are deliberately not used.
 *
 * This suite proves the fixture/transfer is legal; it does not by itself move
 * the G1 goal.
 */

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-transfer-test-secret-key";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-transfer-param-hash-key-32b";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { createPostgresStore } = require("../../src/server/store/postgres");
const { createSecretBox } = require("../../src/server/store/crypto");
const { COLLECTIONS } = require("../../src/server/store/snapshot");
const { CODE_SCHEMA_VERSION } = require("../../src/server/store/migrations");
const { getTestPostgresConnection, pgClientConfig } = require("./helpers/postgres");
const {
  TRANSFER_FIXTURE,
  buildTransferFixture,
  compareSnapshots
} = require("../store-transfer-fixture/fixture");
const { runStoreTools } = require("../store-tools/helpers/store-tools");
const {
  adminQuery,
  businessRows,
  connectionFor,
  createDatabase,
  createPrivateTempDir,
  createRollbackJournalSource,
  databaseName,
  durableUnchanged,
  invokeService,
  openService,
  readJsonIfExists,
  sleep,
  sourceHashes,
  tableNames,
  userObjectInventory,
  waitForWorkerSpawn,
  withAdminPool,
  withLedger,
  withSqliteHolder
} = require("../store-transfer-integration/helpers");

const connection = getTestPostgresConnection();
const SECRET_KEY = process.env.DATAAPI_SECRET_KEY;
const PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY;

const SOURCE_KEY = "transfer-integration-source-key-32-aaaa";
const TARGET_KEY = "transfer-integration-target-key-32-cccc";
const WRONG_KEY = "transfer-integration-wrong-key-32-dddddd";

const ENV_TARGET_URL = "DATAAPI_XFER_TEST_TARGET_URL";
const ENV_SOURCE_KEY = "DATAAPI_XFER_TEST_SOURCE_KEY";
const ENV_TARGET_KEY = "DATAAPI_XFER_TEST_TARGET_KEY";
const ENV_BACKUP_URL = "DATAAPI_XFER_TEST_BACKUP_URL";

const TRANSFER_SCHEMA = "dataapi_xfer";
const WORKER_GATE = path.resolve(__dirname, "..", "store-transfer-integration", "worker-gate.js");

function migrateArgs(file, schema, extra = []) {
  return [
    "migrate",
    "--sqlite",
    file,
    "--target-env",
    ENV_TARGET_URL,
    "--target-key-env",
    ENV_TARGET_KEY,
    "--schema",
    schema,
    ...extra
  ];
}

function rowsOf(served) {
  return served.json.data.map((row) => ({ customer_id: row.customer_id, balance: row.balance }));
}

function datasourceEnc(snapshot, id = TRANSFER_FIXTURE.dataSourceId) {
  return snapshot.collections.datasources.find((row) => row.id === id).connectionEnc;
}

/**
 * Runs a target scenario. The target store is already registered with the
 * ledger, the service is registered the moment it is created, and both are
 * closed (confirmed) before this returns. A primary failure is rethrown after
 * the close, and every close failure is already recorded on the ledger, so a
 * main assertion failure can never hide a cleanup failure.
 */
async function withTarget(ledger, store, label, run) {
  let service = null;
  let mainError;
  try {
    await run({
      async open(allowedHosts) {
        const opened = await openService(ledger, store, allowedHosts);
        service = opened.server;
        return opened;
      }
    });
  } catch (error) {
    mainError = error;
  }
  await ledger.closeServer(service, `${label} service`);
  await ledger.closeStore(store, `${label} store`);
  if (mainError !== undefined && mainError !== null) throw mainError;
}

/** Awaits a runStoreTools promise without letting a rejection escape early. */
function pendingStoreTools(args, options) {
  return runStoreTools(args, options).then(
    (run) => ({ kind: "run", run }),
    (error) => ({ kind: "error", error })
  );
}

/* ------------------------------------------- 1. formal SQLite migration ---- */

test("a read-only SQLite store migrates completely into an empty PostgreSQL schema with re-encryption", { timeout: 900000 }, async () => {
  await withLedger(connection, async (ledger) => {
    // The accepted formal fixture: real WAL SQLite source, 13 collections,
    // >100 history, published API + approval + consumer credential + binding.
    const source = await buildTransferFixture({ kind: "sqlite", secretKey: SOURCE_KEY, connection });
    ledger.custom("sqlite source fixture", () => source.close());

    const file = source.sqliteFile;
    assert.ok(fs.existsSync(`${file}-wal`), "the accepted positive source must be a live WAL database");
    const before = sourceHashes(file);
    const sourceSnapshot = source.snapshot;
    const apiPath = source.definition.api.path;

    // (a) SAME key: no source key is given, so the stored ciphertext must stay
    // byte-identical and still be readable by the target key.
    const sameSchema = await ledger.createSchema(connection.database, "dataapi_xfer_same");
    const sameRun = await runStoreTools([...migrateArgs(file, sameSchema), "--json"], {
      env: { [ENV_TARGET_URL]: connection.url, [ENV_TARGET_KEY]: SOURCE_KEY },
      timeoutMs: 300000
    });
    assert.equal(sameRun.code, 0, `the same-key migrate must succeed: ${sameRun.stdout}${sameRun.stderr}`);
    assert.equal(sameRun.json.ok, true);
    assert.equal(sameRun.json.reencrypted, false, "no re-encryption was requested");
    assert.equal(sameRun.json.imported, sameRun.json.records);
    assert.ok(sameRun.json.records > 200, `the fixture must carry full history (imported ${sameRun.json.records})`);
    assert.equal(sameRun.json.sourceHashes.durableUnchanged, true);

    const sameStore = ledger.store(
      createPostgresStore({
        schema: sameSchema,
        pool: pgClientConfig(connection, { max: 2 }),
        crypto: createSecretBox({ secretKey: SOURCE_KEY })
      })
    );
    await withTarget(ledger, sameStore, "same-key target", async ({ open }) => {
      await sameStore.ready;
      const migrated = await sameStore.exportSnapshot();
      for (const name of COLLECTIONS) {
        assert.equal(
          migrated.collections[name].length,
          sourceSnapshot.collections[name].length,
          `${name} must be migrated completely`
        );
      }
      const compared = compareSnapshots(sourceSnapshot, migrated);
      assert.equal(
        compared.equal,
        true,
        `the same-key migration must match every field: ${JSON.stringify(compared.differences.slice(0, 5))}`
      );
      assert.equal(
        datasourceEnc(migrated),
        datasourceEnc(sourceSnapshot),
        "a same-key migration must preserve the ciphertext, including the datasource"
      );

      const service = await open([connection.host, "127.0.0.1"]);
      const served = await invokeService(
        service.url,
        apiPath,
        source.consumerCredential.rawSecret,
        "same-key migrated invocation"
      );
      assert.equal(served.status, 200, `the migrated service must really serve: ${served.text}`);
      assert.deepEqual(rowsOf(served), source.expected.servedRows, "the migrated service must return the source rows");
      assert.equal(
        (await sameStore.invocations.list({ apiId: TRANSFER_FIXTURE.apiId })).length,
        migrated.collections.invocations.length + 1,
        "the real call must add one invocation record"
      );
    });

    // (b) DIFFERENT key: explicit source→target re-encryption. The ciphertext
    // changes, so the comparison must really decrypt both sides.
    const reencryptSchema = await ledger.createSchema(connection.database, "dataapi_xfer_reenc");
    const reencryptRun = await runStoreTools(
      [...migrateArgs(file, reencryptSchema), "--source-key-env", ENV_SOURCE_KEY, "--json"],
      {
        env: {
          [ENV_TARGET_URL]: connection.url,
          [ENV_TARGET_KEY]: TARGET_KEY,
          [ENV_SOURCE_KEY]: SOURCE_KEY
        },
        timeoutMs: 300000
      }
    );
    assert.equal(reencryptRun.code, 0, `the re-encrypting migrate must succeed: ${reencryptRun.stdout}${reencryptRun.stderr}`);
    assert.equal(reencryptRun.json.reencrypted, true);
    assert.equal(
      reencryptRun.elapsedMs < 300000 && reencryptRun.elapsedMs > 0,
      true,
      `the migration must fit its budget (${reencryptRun.elapsedMs}ms)`
    );

    const reencryptStore = ledger.store(
      createPostgresStore({
        schema: reencryptSchema,
        pool: pgClientConfig(connection, { max: 2 }),
        crypto: createSecretBox({ secretKey: TARGET_KEY })
      })
    );
    await withTarget(ledger, reencryptStore, "re-encrypted target", async ({ open }) => {
      await reencryptStore.ready;
      const migrated = await reencryptStore.exportSnapshot();
      const compared = compareSnapshots(sourceSnapshot, migrated, {
        sourceCrypto: createSecretBox({ secretKey: SOURCE_KEY }),
        targetCrypto: createSecretBox({ secretKey: TARGET_KEY })
      });
      assert.equal(
        compared.equal,
        true,
        `the re-encrypted migration must match after real decryption: ${JSON.stringify(compared.differences.slice(0, 5))}`
      );
      assert.ok(
        compared.reencryptedDatasources.includes(TRANSFER_FIXTURE.dataSourceId),
        "the datasource must be re-encrypted and decrypt-verified, never skipped"
      );
      assert.notEqual(
        datasourceEnc(migrated),
        datasourceEnc(sourceSnapshot),
        "explicit re-encryption must produce new ciphertext"
      );

      const service = await open([connection.host, "127.0.0.1"]);
      const served = await invokeService(
        service.url,
        apiPath,
        source.consumerCredential.rawSecret,
        "re-encrypted migrated invocation"
      );
      assert.equal(served.status, 200, `the re-encrypted migrated service must serve: ${served.text}`);
      assert.deepEqual(rowsOf(served), source.expected.servedRows);
    });

    assert.ok(
      durableUnchanged(before, sourceHashes(file)),
      "the live WAL source db and its existing WAL must stay byte-identical"
    );
  });
});

/* ------------------------------------ 2. formal PG backup / restore ------- */

test("a real service is backed up, restored into a new database and serves a real invocation", { timeout: 900000 }, async () => {
  await withLedger(connection, async (ledger) => {
    const sourceDatabase = ledger.database(databaseName("dataapi_xfer_src"));
    await createDatabase(connection, sourceDatabase, { ledger, label: "source database" });
    const sourceConnection = connectionFor(connection, sourceDatabase);

    const source = await buildTransferFixture({
      kind: "postgres",
      schema: TRANSFER_SCHEMA,
      secretKey: SOURCE_KEY,
      connection: sourceConnection
    });
    ledger.custom("postgres source fixture", () => source.close());
    const sourceBefore = source.snapshot;
    const apiPath = source.definition.api.path;

    const dumpDir = ledger.tempDir(createPrivateTempDir("formal-backup"));
    const dumpFile = path.join(dumpDir, "store.dump");
    const brokenFile = path.join(dumpDir, "store-broken.dump");
    const env = {
      NODE_ENV: "test",
      DATAAPI_SECRET_KEY: SECRET_KEY,
      DATAAPI_PARAM_HASH_KEY: PARAM_HASH_KEY,
      [ENV_BACKUP_URL]: sourceConnection.url
    };

    const sourceBusinessBefore = await businessRows(
      sourceConnection,
      sourceConnection.database,
      source.businessSchema,
      TRANSFER_FIXTURE.businessTable,
      { ledger, label: "source business rows" }
    );

    // ---- real pg_dump through the public tool ---------------------------
    const backup = await runStoreTools(["backup", "--database-env", ENV_BACKUP_URL, "--out", dumpFile, "--json"], {
      env,
      timeoutMs: 300000
    });
    assert.equal(backup.code, 0, `the backup must succeed: ${backup.stdout}${backup.stderr}`);
    assert.equal(backup.json.ok, true);
    assert.match(backup.json.pgDumpVersion, /pg_dump \(PostgreSQL\) 16\./);
    assert.ok(backup.json.bytes > 0);
    const dumpHash = crypto.createHash("sha256").update(fs.readFileSync(dumpFile)).digest("hex");

    // An existing backup is never overwritten.
    const refusedBackup = await runStoreTools(["backup", "--database-env", ENV_BACKUP_URL, "--out", dumpFile], {
      env,
      timeoutMs: 300000
    });
    assert.notEqual(refusedBackup.code, 0);
    assert.match(
      `${refusedBackup.stdout}${refusedBackup.stderr}`,
      /refusing to overwrite the existing file given by --out/
    );
    assert.equal(
      crypto.createHash("sha256").update(fs.readFileSync(dumpFile)).digest("hex"),
      dumpHash,
      "the existing dump must stay byte-identical"
    );

    // A non-empty restore target is refused (the source database is not empty).
    const refusedRestore = await runStoreTools(["restore", "--database-env", ENV_BACKUP_URL, "--in", dumpFile], {
      env,
      timeoutMs: 300000
    });
    assert.notEqual(refusedRestore.code, 0);
    assert.match(`${refusedRestore.stdout}${refusedRestore.stderr}`, /not empty|TARGET_NOT_EMPTY/i);

    // A corrupted dump leaves no partial user object behind.
    const brokenDatabase = ledger.database(databaseName("dataapi_xfer_broken"));
    await createDatabase(connection, brokenDatabase, { ledger, label: "broken target database" });
    const brokenInventoryBefore = await userObjectInventory(connection, brokenDatabase, {
      ledger,
      label: "broken target inventory"
    });
    fs.copyFileSync(dumpFile, brokenFile);
    fs.truncateSync(brokenFile, Math.floor(fs.statSync(brokenFile).size / 2));
    const broken = await runStoreTools(["restore", "--database-env", ENV_BACKUP_URL, "--in", brokenFile], {
      env: { ...env, [ENV_BACKUP_URL]: connectionFor(connection, brokenDatabase).url },
      timeoutMs: 300000
    });
    assert.notEqual(broken.code, 0, "a corrupted dump must fail");
    assert.deepEqual(
      await userObjectInventory(connection, brokenDatabase, { ledger, label: "broken target inventory" }),
      brokenInventoryBefore,
      "a refused restore must leave the whole user-object inventory unchanged (schemas, relations, routines, types, extensions)"
    );

    // ---- restore into a brand-new empty database, before any Store ------
    const destinationDatabase = ledger.database(databaseName("dataapi_xfer_dst"));
    await createDatabase(connection, destinationDatabase, { ledger, label: "destination database" });
    const destinationConnection = connectionFor(connection, destinationDatabase);
    const restore = await runStoreTools(["restore", "--database-env", ENV_BACKUP_URL, "--in", dumpFile, "--json"], {
      env: { ...env, [ENV_BACKUP_URL]: destinationConnection.url },
      timeoutMs: 300000
    });
    assert.equal(restore.code, 0, `the restore must succeed: ${restore.stdout}${restore.stderr}`);
    assert.equal(restore.json.ok, true);
    assert.match(restore.json.pgRestoreVersion, /pg_restore \(PostgreSQL\) 16\./);

    // ---- a new service reads the restored store and serves a real call --
    const store = ledger.store(
      createPostgresStore({
        schema: TRANSFER_SCHEMA,
        pool: pgClientConfig(destinationConnection, { max: 2 }),
        crypto: createSecretBox({ secretKey: SOURCE_KEY })
      })
    );
    await withTarget(ledger, store, "restored target", async ({ open }) => {
      await store.ready;
      const restored = await store.exportSnapshot();
      for (const name of COLLECTIONS) {
        assert.equal(
          restored.collections[name].length,
          sourceBefore.collections[name].length,
          `${name} must survive the backup/restore`
        );
      }
      const compared = compareSnapshots(sourceBefore, restored);
      assert.equal(
        compared.equal,
        true,
        `the restored store must match every field: ${JSON.stringify(compared.differences.slice(0, 5))}`
      );
      // The restored datasource still names the backup-time database; the
      // documented operator step re-points it (the key is restored separately).
      await store.datasources.update(TRANSFER_FIXTURE.dataSourceId, {
        connection: { connectionString: destinationConnection.url }
      });

      const service = await open([connection.host, "127.0.0.1"]);
      const served = await invokeService(service.url, apiPath, source.consumerCredential.rawSecret, "restored invocation");
      assert.equal(served.status, 200, `the restored service must really serve: ${served.text}`);
      assert.deepEqual(rowsOf(served), source.expected.servedRows, "the restored call must read the restored business table");
      assert.equal(
        (await store.invocations.list({ apiId: TRANSFER_FIXTURE.apiId })).length,
        restored.collections.invocations.length + 1,
        "the restored real call must add one invocation record"
      );
    });

    // The source database is unchanged by backup/restore.
    const sourceAfter = await source.store.exportSnapshot();
    assert.deepEqual(sourceAfter.collections, sourceBefore.collections, "the source store must not change");
    assert.deepEqual(
      await businessRows(
        sourceConnection,
        sourceConnection.database,
        source.businessSchema,
        TRANSFER_FIXTURE.businessTable,
        { ledger, label: "source business rows" }
      ),
      sourceBusinessBefore,
      "the complete source business data must not change"
    );
  });
});

/* ----------------------------------------------- 3. migrate negatives ----- */

test("a read-only SQLite store refuses a wrong key, a future schema, a non-empty target and an expired budget without a half-import", { timeout: 900000 }, async () => {
  await withLedger(connection, async (ledger) => {
    const source = await buildTransferFixture({ kind: "sqlite", secretKey: SOURCE_KEY, connection });
    ledger.custom("sqlite source fixture", () => source.close());
    const file = source.sqliteFile;
    const before = sourceHashes(file);
    const baseEnv = {
      [ENV_TARGET_URL]: connection.url,
      [ENV_TARGET_KEY]: TARGET_KEY,
      [ENV_SOURCE_KEY]: SOURCE_KEY
    };

    // A wrong source key is refused even though re-encryption was requested.
    const wrongSourceSchema = await ledger.createSchema(connection.database, "dataapi_xfer_wrongsrc");
    const wrongSource = await runStoreTools(
      [...migrateArgs(file, wrongSourceSchema), "--source-key-env", ENV_SOURCE_KEY, "--json"],
      { env: { ...baseEnv, [ENV_SOURCE_KEY]: WRONG_KEY }, timeoutMs: 180000 }
    );
    assert.notEqual(wrongSource.code, 0);
    assert.match(String(wrongSource.json && wrongSource.json.message), /cannot be decrypted with the provided source key/);
    assert.deepEqual(
      await tableNames(connection, connection.database, wrongSourceSchema, { ledger, label: "wrong source schema tables" }),
      [],
      "a wrong key must not create the target"
    );

    // A wrong target key is refused before the target schema is created.
    const wrongTargetSchema = await ledger.createSchema(connection.database, "dataapi_xfer_wrongtgt");
    const wrongTarget = await runStoreTools([...migrateArgs(file, wrongTargetSchema), "--json"], {
      env: { [ENV_TARGET_URL]: connection.url, [ENV_TARGET_KEY]: WRONG_KEY },
      timeoutMs: 180000
    });
    assert.notEqual(wrongTarget.code, 0);
    assert.match(String(wrongTarget.json && wrongTarget.json.message), /cannot be decrypted with the target key/);
    assert.deepEqual(
      await tableNames(connection, connection.database, wrongTargetSchema, { ledger, label: "wrong target schema tables" }),
      [],
      "a wrong target key must not create the target"
    );

    // An unsupported (future) recorded schema version is refused.
    const futureSchema = await ledger.createSchema(connection.database, "dataapi_xfer_future");
    await withAdminPool(
      connection,
      connection.database,
      async (pool) => {
        await adminQuery(
          pool,
          `CREATE TABLE "${futureSchema}".schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text, applied_at timestamptz NOT NULL DEFAULT now())`,
          [],
          "create future version ledger"
        );
        await adminQuery(
          pool,
          // One version above this build's registry, so the value stays a real
          // future version regardless of how many migrations are appended.
          `INSERT INTO "${futureSchema}".schema_migrations (version, name, checksum) VALUES ($1, 'future', NULL)`,
          [CODE_SCHEMA_VERSION + 1],
          "record future version"
        );
      },
      { ledger, label: "future version admin pool" }
    );
    const future = await runStoreTools([...migrateArgs(file, futureSchema), "--source-key-env", ENV_SOURCE_KEY, "--json"], {
      env: baseEnv,
      timeoutMs: 180000
    });
    assert.notEqual(future.code, 0);
    assert.match(String(future.json && future.json.message), /newer than this build/);
    assert.deepEqual(
      await tableNames(connection, connection.database, futureSchema, { ledger, label: "future version schema tables" }),
      ["schema_migrations"],
      "a future version must not import any store table"
    );

    // A non-empty target is refused and its existing rows stay untouched.
    const nonEmptySchema = await ledger.createSchema(connection.database, "dataapi_xfer_nonempty");
    const pre = ledger.store(createPostgresStore({ schema: nonEmptySchema, pool: pgClientConfig(connection, { max: 2 }) }));
    let preError;
    try {
      await pre.ready;
      await pre.apis.upsert({ id: "existing-api", name: "Existing" });
    } catch (error) {
      preError = error;
    }
    await ledger.closeStore(pre, "pre-existing target store");
    if (preError) throw preError;

    const nonEmpty = await runStoreTools([...migrateArgs(file, nonEmptySchema), "--source-key-env", ENV_SOURCE_KEY, "--json"], {
      env: baseEnv,
      timeoutMs: 180000
    });
    assert.notEqual(nonEmpty.code, 0);
    assert.match(String(nonEmpty.json && nonEmpty.json.message), /not empty/);

    const check = ledger.store(createPostgresStore({ schema: nonEmptySchema, pool: pgClientConfig(connection, { max: 2 }) }));
    let checkError;
    try {
      await check.ready;
      assert.equal((await check.apis.get("existing-api")).name, "Existing", "the existing row must stay untouched");
      assert.equal(await check.apis.get(TRANSFER_FIXTURE.apiId), null, "no snapshot row may be imported");
      assert.equal((await check.invocations.list({ apiId: TRANSFER_FIXTURE.apiId })).length, 0);
    } catch (error) {
      checkError = error;
    }
    await ledger.closeStore(check, "non-empty target verification store");
    if (checkError) throw checkError;

    // An expired total budget: a separate legitimate rollback-journal source is
    // used because a WAL writer does not block readers. A private preload proves
    // THIS run's real export worker was spawned for THIS source before the
    // budget expires.
    const budgetDir = ledger.tempDir(createPrivateTempDir("xfer-budget"));
    const budgetSource = await createRollbackJournalSource(budgetDir, SOURCE_KEY, ledger);
    const budgetGateDir = ledger.tempDir(createPrivateTempDir("xfer-budget-gate"));
    const budgetSchema = await ledger.createSchema(connection.database, "dataapi_xfer_budget");
    let budgetWorker = null;
    await withSqliteHolder(budgetSource.file, async () => {
      const pending = pendingStoreTools(
        [
          ...migrateArgs(budgetSource.file, budgetSchema),
          "--source-key-env",
          ENV_SOURCE_KEY,
          "--total-timeout-ms",
          "3000",
          "--close-grace-ms",
          "1200",
          "--json"
        ],
        {
          env: {
            ...baseEnv,
            DATAAPI_XFER_WORKER_GATE: budgetGateDir,
            DATAAPI_XFER_WORKER_SOURCE: budgetSource.file
          },
          preload: WORKER_GATE,
          timeoutMs: 60000
        }
      );
      budgetWorker = await waitForWorkerSpawn(budgetGateDir, budgetSource.file, 30000);
      const outcome = await pending;
      assert.ok(budgetWorker, "the real export worker must be spawned for this run's source");
      assert.match(budgetWorker.entry, /export-worker\.js$/, "the observed entry must be the real export worker");
      assert.ok(Number.isInteger(budgetWorker.pid) && budgetWorker.pid > 0, "the worker pid must be real");
      if (outcome.kind === "error") throw outcome.error;
      const run = outcome.run;
      assert.notEqual(run.code, 0);
      assert.equal(run.json && run.json.timedOut, true, `expected a bounded timeout, got ${run.stdout}${run.stderr}`);
      assert.match(String(run.json.message), /store-tools migrate exceeded its total budget/);
      assert.ok(run.elapsedMs < 30000, `the failure must stay bounded (took ${run.elapsedMs}ms)`);
      assert.deepEqual(
        await tableNames(connection, connection.database, budgetSchema, { ledger, label: "budget schema tables" }),
        [],
        "a bounded failure must never start the import"
      );
    });
    assert.ok(
      durableUnchanged(budgetSource.hashes, sourceHashes(budgetSource.file)),
      "a bounded failure must not write the rollback-journal source"
    );

    assert.ok(durableUnchanged(before, sourceHashes(file)), "every refused migrate must keep the live WAL source intact");
  });
});

test("a termination signal cancels the migration, closes its child and never imports", { timeout: 300000 }, async () => {
  await withLedger(connection, async (ledger) => {
    // A separate legitimate rollback-journal source is used so the held writer
    // lock really blocks the isolated read; WAL is never assumed to block.
    const sourceDir = ledger.tempDir(createPrivateTempDir("xfer-cancel"));
    const source = await createRollbackJournalSource(sourceDir, SOURCE_KEY, ledger);
    const gateDir = ledger.tempDir(createPrivateTempDir("xfer-cancel-gate"));
    const signalGateFile = path.join(gateDir, "signal-gate");
    const signalSchema = await ledger.createSchema(connection.database, "dataapi_xfer_cancel");
    let worker = null;

    await withSqliteHolder(source.file, async () => {
      const pending = pendingStoreTools(
        [...migrateArgs(source.file, signalSchema), "--source-key-env", ENV_SOURCE_KEY, "--close-grace-ms", "3000", "--json"],
        {
          env: {
            [ENV_TARGET_URL]: connection.url,
            [ENV_TARGET_KEY]: TARGET_KEY,
            [ENV_SOURCE_KEY]: SOURCE_KEY,
            DATAAPI_XFER_WORKER_GATE: gateDir,
            DATAAPI_XFER_WORKER_SOURCE: source.file,
            DATAAPI_XFER_TEST_SIGNAL: "SIGINT",
            DATAAPI_XFER_TEST_SIGNAL_GATE: signalGateFile
          },
          preload: WORKER_GATE,
          timeoutMs: 120000
        }
      );
      worker = await waitForWorkerSpawn(gateDir, source.file, 60000);
      assert.ok(worker, "the real export worker must be spawned for this run's source");
      assert.match(worker.entry, /export-worker\.js$/, "the observed entry must be the real export worker");
      assert.ok(Number.isInteger(worker.pid) && worker.pid > 0, "the worker pid must be real");

      // The held rollback-journal lock must really block the worker: it must
      // still be running inside a bounded window, and the target must have no
      // side effect.
      const observedAt = Date.now();
      while (Date.now() - observedAt < 1200 && !readJsonIfExists(path.join(gateDir, "closed.json"))) {
        await sleep(20);
      }
      assert.equal(
        readJsonIfExists(path.join(gateDir, "closed.json")),
        null,
        "the held rollback-journal lock must still block the export worker"
      );
      assert.deepEqual(
        await tableNames(connection, connection.database, signalSchema, { ledger, label: "cancel schema tables" }),
        [],
        "the blocked export must not have written the target"
      );

      fs.writeFileSync(signalGateFile, "go");
      const outcome = await pending;
      if (outcome.kind === "error") throw outcome.error;
      const run = outcome.run;
      assert.equal(run.code, 130, `expected the SIGINT exit code, got ${run.code}: ${run.stderr}`);
      assert.equal(run.json && run.json.cancelled, true);
      assert.match(`${run.stdout}${run.stderr}`, /cancelled by SIGINT/);
      assert.ok(run.elapsedMs < 60000, `a cancel must be bounded (took ${run.elapsedMs}ms)`);
      assert.deepEqual(
        await tableNames(connection, connection.database, signalSchema, { ledger, label: "cancel schema tables" }),
        [],
        "a cancelled migration must not import"
      );
    });

    assert.ok(
      durableUnchanged(source.hashes, sourceHashes(source.file)),
      "a cancelled migration must not write the rollback-journal source"
    );
  });
});

/* ------------------------------------------------ 4. restore negatives ---- */

test("restore refuses a corrupted dump without leaving a partial structure", { timeout: 600000 }, async () => {
  await withLedger(connection, async (ledger) => {
    const sourceDatabase = ledger.database(databaseName("dataapi_neg_src"));
    const targetDatabase = ledger.database(databaseName("dataapi_neg_dst"));
    await createDatabase(connection, sourceDatabase, { ledger, label: "negative source database" });
    await createDatabase(connection, targetDatabase, { ledger, label: "negative target database" });
    const sourceConnection = connectionFor(connection, sourceDatabase);
    const targetConnection = connectionFor(connection, targetDatabase);
    const targetInventoryBefore = await userObjectInventory(connection, targetDatabase, {
      ledger,
      label: "negative target inventory"
    });

    await withAdminPool(
      sourceConnection,
      sourceDatabase,
      async (pool) => {
        await adminQuery(pool, "CREATE TABLE only_table (id integer PRIMARY KEY, note text)", [], "create negative table");
        await adminQuery(pool, "INSERT INTO only_table (id, note) VALUES (1, 'kept')", [], "seed negative table");
      },
      { ledger, label: "negative source seed pool" }
    );

    const dumpDir = ledger.tempDir(createPrivateTempDir("negatives"));
    const dumpFile = path.join(dumpDir, "small.dump");
    const brokenFile = path.join(dumpDir, "small-broken.dump");
    const env = { [ENV_BACKUP_URL]: sourceConnection.url };

    const backup = await runStoreTools(["backup", "--database-env", ENV_BACKUP_URL, "--out", dumpFile], {
      env,
      timeoutMs: 300000
    });
    assert.equal(backup.code, 0, `${backup.stdout}${backup.stderr}`);

    fs.copyFileSync(dumpFile, brokenFile);
    fs.truncateSync(brokenFile, Math.floor(fs.statSync(brokenFile).size / 3));
    const broken = await runStoreTools(["restore", "--database-env", ENV_BACKUP_URL, "--in", brokenFile], {
      env: { [ENV_BACKUP_URL]: targetConnection.url },
      timeoutMs: 300000
    });
    assert.notEqual(broken.code, 0);
    assert.match(`${broken.stdout}${broken.stderr}`, /pg_restore failed/);
    assert.deepEqual(
      await userObjectInventory(connection, targetDatabase, { ledger, label: "negative target inventory" }),
      targetInventoryBefore,
      "a failed restore must leave the whole user-object inventory unchanged"
    );

    const restored = await runStoreTools(["restore", "--database-env", ENV_BACKUP_URL, "--in", dumpFile], {
      env: { [ENV_BACKUP_URL]: targetConnection.url },
      timeoutMs: 300000
    });
    assert.equal(restored.code, 0, `the intact dump must restore: ${restored.stdout}${restored.stderr}`);

    const second = await runStoreTools(["restore", "--database-env", ENV_BACKUP_URL, "--in", dumpFile], {
      env: { [ENV_BACKUP_URL]: targetConnection.url },
      timeoutMs: 300000
    });
    assert.notEqual(second.code, 0, "restoring over an existing target must be refused");
    assert.match(`${second.stdout}${second.stderr}`, /not empty|TARGET_NOT_EMPTY/i);
  });
});
