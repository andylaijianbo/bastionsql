"use strict";

// Real-PostgreSQL snapshot verification (review-75): the shared contract plus
// cross-backend import, cross-process atomic empty-target enforcement and a
// database-level failure that must roll back completely.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-snapshot-test-secret-key";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { COLLECTIONS } = require("../../src/server/store/snapshot");
const { createSecretBox } = require("../../src/server/store/crypto");
const {
  getTestPostgresConnection,
  pgClientConfig,
  randomSchemaName,
  withTestSchema
} = require("./helpers/postgres");
const { runSnapshotContract, seed } = require("../store-snapshot/snapshot-contract");
const { runInstanceCryptoContract } = require("../store-snapshot/instance-crypto-contract");
const { queueBlocker, runSnapshotDeadlineContract, startBlocker } = require("../store-snapshot/deadline-contract");

const connection = getTestPostgresConnection();

const emptyCollections = () => Object.fromEntries(COLLECTIONS.map((name) => [name, []]));
const clone = (value) => JSON.parse(JSON.stringify(value));

/**
 * Creates an isolated real-PostgreSQL snapshot store. `secretKey` selects the
 * instance's own key provider when a test needs an explicit key; otherwise the
 * store keeps its configured default.
 */
async function createPgSnapshotStore({ secretKey, max = 2, poolOverrides } = {}) {
  const schema = randomSchemaName("dataapi_snap");
  const { Pool } = require("pg");
  const admin = new Pool(pgClientConfig(connection, { max: 1 }));
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const store = createPostgresStore({
    schema,
    pool: pgClientConfig(connection, poolOverrides),
    max,
    ...(secretKey === undefined ? {} : { crypto: createSecretBox({ secretKey }) })
  });
  await store.ready;
  return {
    schema,
    store,
    dispose: async () => {
      try {
        await store.close();
      } catch {
        /* ignore */
      }
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await admin.end().catch(() => {});
    }
  };
}

runSnapshotContract({ label: "postgres", createStore: createPgSnapshotStore });

runInstanceCryptoContract({
  label: "postgres",
  createStore: createPgSnapshotStore,
  makeCrypto: (secretKey) => createSecretBox({ secretKey }),
  // Opens a second store over the SAME schema with a different instance key.
  reopenWithKey: async (writer, secretKey) => {
    const store = createPostgresStore({
      schema: writer.schema,
      pool: pgClientConfig(connection),
      max: 1,
      crypto: createSecretBox({ secretKey })
    });
    await store.ready;
    return { store, dispose: async () => store.close().catch(() => {}) };
  }
});

runSnapshotDeadlineContract({
  label: "postgres",
  createStore: createPgSnapshotStore,
  // The import takes the management advisory lock, so holding that lock really
  // blocks it; `ready` fires only once the transaction body is running.
  blockStore: (harness, ms) => queueBlocker(harness.store, ms),
  // Exports run in their own REPEATABLE READ READ ONLY transaction and take no
  // advisory lock, so the export negative uses a real ACCESS EXCLUSIVE table
  // lock on the first table read. No production lock is added for the test.
  blockExport: (harness, ms) => pgTableLockBlocker(harness, ms)
});

/**
 * Holds a real ACCESS EXCLUSIVE lock on `<schema>.apis` from a separate
 * connection, so a snapshot export genuinely blocks in its read phase.
 * `ready` resolves only after the lock is actually held; `done` always releases
 * the lock and the connection, whether or not the lock was acquired.
 */
async function pgTableLockBlocker(harness, ms) {
  const { Pool } = require("pg");
  const pool = new Pool(pgClientConfig(connection, { max: 1 }));
  const client = await pool.connect();
  let settleReady;
  let settleFailure;
  const ready = new Promise((resolve, reject) => {
    settleReady = resolve;
    settleFailure = reject;
  });
  let settled = false;
  const signalReady = () => {
    if (!settled) {
      settled = true;
      settleReady();
    }
  };
  const signalFailure = (error) => {
    if (!settled) {
      settled = true;
      settleFailure(error);
    }
  };
  const done = (async () => {
    try {
      await client.query("BEGIN");
      await client.query(`LOCK TABLE "${harness.schema}"."apis" IN ACCESS EXCLUSIVE MODE`);
      signalReady();
      await new Promise((resolve) => setTimeout(resolve, ms));
    } catch (error) {
      signalFailure(error);
      throw error;
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
      await pool.end().catch(() => {});
    }
  })().then(
    () => {},
    () => {}
  );
  return { ready, done };
}

test("a SQLite snapshot imports into PostgreSQL with identical data", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const { createSqliteStore } = require("../../src/server/store/sqlite");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-snap-cross-"));
  const sqlite = createSqliteStore(path.join(dir, "source.sqlite"));
  try {
    await seed(sqlite);
    const snapshot = await sqlite.exportSnapshot();
    await sqlite.close();

    await withTestSchema(connection, async ({ schema }) => {
      const store = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
      try {
        await store.ready;
        await store.importSnapshot(snapshot);
        const restored = await store.exportSnapshot();
        for (const name of COLLECTIONS) {
          const byId = (rows) => [...rows].sort((left, right) => String(left.id ?? "").localeCompare(String(right.id ?? "")));
          assert.deepEqual(byId(restored.collections[name]), byId(snapshot.collections[name]), `${name} must match`);
        }
      } finally {
        await store.close();
      }
    });
  } finally {
    try {
      await sqlite.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("concurrent imports into one schema: at most one wins, cross-process", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const a = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const b = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const [seededSchema] = [schema];
    try {
      await source.ready;
      await seed(source);
      const snapshot = await source.exportSnapshot();
      // Fresh empty sibling schema for the two concurrent importers.
      const { Pool } = require("pg");
      const admin = new Pool(pgClientConfig(connection, { max: 1 }));
      const targetSchema = `${seededSchema}_tgt`;
      await admin.query(`CREATE SCHEMA "${targetSchema}"`);
      const first = createPostgresStore({ schema: targetSchema, pool: pgClientConfig(connection), max: 2 });
      const second = createPostgresStore({ schema: targetSchema, pool: pgClientConfig(connection), max: 2 });
      try {
        await Promise.all([first.ready, second.ready]);
        const results = await Promise.allSettled([first.importSnapshot(snapshot), second.importSnapshot(snapshot)]);
        const fulfilled = results.filter((result) => result.status === "fulfilled");
        assert.equal(fulfilled.length, 1, "exactly one concurrent import may succeed");
        const restored = await first.exportSnapshot();
        assert.equal(restored.collections.auditEvents.length, snapshot.collections.auditEvents.length);
        assert.equal(restored.collections.apis.length, snapshot.collections.apis.length);
      } finally {
        await Promise.all([first.close().catch(() => {}), second.close().catch(() => {})]);
        await admin.query(`DROP SCHEMA IF EXISTS "${targetSchema}" CASCADE`).catch(() => {});
        await admin.end().catch(() => {});
      }
    } finally {
      await Promise.all([source.close().catch(() => {}), a.close().catch(() => {}), b.close().catch(() => {})]);
    }
  });
});

test("a database-level failure rolls the whole import back", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const target = createPostgresStore({ schema: `${schema}_x`, pool: pgClientConfig(connection), max: 2 });
    const { Pool } = require("pg");
    const admin = new Pool(pgClientConfig(connection, { max: 1 }));
    try {
      // The store creates its own schema during migration (CREATE SCHEMA IF NOT EXISTS).
      await Promise.all([source.ready, target.ready]);
      await seed(source);
      const snapshot = await source.exportSnapshot();
      const broken = JSON.parse(JSON.stringify(snapshot));
      // candidates.state is NOT NULL in PostgreSQL; validation allows null, so
      // this fails in the middle of the import and must roll everything back.
      broken.collections.candidates[0].state = null;
      await assert.rejects(() => target.importSnapshot(broken));
      const after = await target.exportSnapshot();
      assert.deepEqual(after.collections, emptyCollections(), "a failed import must leave the target empty");
    } finally {
      await Promise.all([source.close().catch(() => {}), target.close().catch(() => {})]);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}_x" CASCADE`).catch(() => {});
      await admin.end().catch(() => {});
    }
  });
});

test("an import blocked on a locked table is bounded by the deadline and inserts nothing", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const source = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const target = createPostgresStore({ schema: `${schema}_t`, pool: pgClientConfig(connection), max: 2 });
    const locker = await executor.connect();
    try {
      await Promise.all([source.ready, target.ready]);
      await seed(source);
      const snapshot = await source.exportSnapshot();

      // An ACCESS EXCLUSIVE lock blocks the target's empty-target SELECT on the
      // last table, so the import can only wait — and that wait must obey the
      // client-side snapshot deadline, not the default server timeout.
      await locker.query("BEGIN");
      await locker.query(`LOCK TABLE "${schema}_t"."audit_events" IN ACCESS EXCLUSIVE MODE`);

      const started = Date.now();
      await assert.rejects(
        () => target.importSnapshot(JSON.parse(JSON.stringify(snapshot)), { totalTimeoutMs: 400 }),
        (error) => {
          assert.equal(error.timedOut, true, "a blocked import must time out on the snapshot deadline");
          return true;
        }
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 3000, `the blocked import must be bounded (took ${elapsed}ms)`);

      await locker.query("ROLLBACK");
      assert.deepEqual(
        (await target.exportSnapshot()).collections,
        emptyCollections(),
        "a timed-out import must leave the target empty"
      );
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      locker.release();
      await Promise.all([source.close().catch(() => {}), target.close().catch(() => {})]);
      await executor.query(`DROP SCHEMA IF EXISTS "${schema}_t" CASCADE`).catch(() => {});
    }
  });
});

test("a slow insert that overruns the deadline rolls back every earlier row", async () => {
  await withTestSchema(connection, async ({ schema, executor }) => {
    const source = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const target = createPostgresStore({ schema: `${schema}_t`, pool: pgClientConfig(connection), max: 2 });
    try {
      await Promise.all([source.ready, target.ready]);
      await seed(source);
      const snapshot = await source.exportSnapshot();

      // A real, schema-local BEFORE INSERT trigger makes the invocations inserts
      // slower than the remaining budget: the import reaches the insert phase
      // only to be stopped by the same monotonic deadline, and the whole
      // transaction (including the rows already inserted) rolls back.
      await executor.query(
        `CREATE FUNCTION "${schema}_t".slow_invocation() RETURNS trigger AS $$
           BEGIN PERFORM pg_sleep(0.15); RETURN NEW; END
         $$ LANGUAGE plpgsql`
      );
      await executor.query(
        `CREATE TRIGGER slow_invocation BEFORE INSERT ON "${schema}_t"."invocations"
           FOR EACH ROW EXECUTE FUNCTION "${schema}_t".slow_invocation()`
      );

      const started = Date.now();
      await assert.rejects(
        () => target.importSnapshot(JSON.parse(JSON.stringify(snapshot)), { totalTimeoutMs: 500 }),
        (error) => {
          assert.equal(error.timedOut, true, "a slow insert must time out on the snapshot deadline");
          return true;
        }
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 3000, `the slow insert must be bounded (took ${elapsed}ms)`);
      assert.deepEqual(
        (await target.exportSnapshot()).collections,
        emptyCollections(),
        "an expiry during the insert phase must roll back every earlier row"
      );
    } finally {
      await Promise.all([source.close().catch(() => {}), target.close().catch(() => {})]);
      await executor.query(`DROP SCHEMA IF EXISTS "${schema}_t" CASCADE`).catch(() => {});
    }
  });
});

test("a nested snapshot import commits only with its outer transaction", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const source = createPostgresStore({ schema, pool: pgClientConfig(connection), max: 2 });
    const target = createPostgresStore({ schema: `${schema}_n`, pool: pgClientConfig(connection), max: 2 });
    try {
      await Promise.all([source.ready, target.ready]);
      await seed(source);
      const snapshot = await source.exportSnapshot();

      // The import shares the outer transaction: a rollback of the outer block
      // must discard the already-inserted snapshot rows.
      await assert.rejects(
        () =>
          target.transaction(async () => {
            await target.importSnapshot(JSON.parse(JSON.stringify(snapshot)));
            throw new Error("outer rollback requested");
          }),
        /outer rollback requested/
      );
      assert.deepEqual(
        (await target.exportSnapshot()).collections,
        emptyCollections(),
        "an aborted outer transaction must not publish the nested import"
      );

      // A committed outer transaction publishes exactly the imported rows.
      await target.transaction(async () => {
        await target.importSnapshot(JSON.parse(JSON.stringify(snapshot)));
      });
      const restored = await target.exportSnapshot();
      assert.equal(restored.collections.apis.length, snapshot.collections.apis.length);
      assert.equal(restored.collections.auditEvents.length, snapshot.collections.auditEvents.length);
    } finally {
      await Promise.all([source.close().catch(() => {}), target.close().catch(() => {})]);
      const { Pool } = require("pg");
      const admin = new Pool(pgClientConfig(connection, { max: 1 }));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}_n" CASCADE`).catch(() => {});
      await admin.end().catch(() => {});
    }
  });
});

test("an import whose checkout outlives the budget times out and leaks no late connection", async () => {
  // max:1 means the blocker owns the ONLY pooled connection, so the import's
  // checkout must wait for the pool — and that wait is the snapshot budget.
  const harness = await createPgSnapshotStore({ max: 1 });
  const source = await createPgSnapshotStore();
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  let blocker = null;
  try {
    await seed(source.store);
    const snapshot = await source.store.exportSnapshot();

    blocker = await startBlocker(queueBlocker(harness.store, 700));
    const started = Date.now();
    await assert.rejects(
      () => harness.store.importSnapshot(clone(snapshot), { totalTimeoutMs: 150 }),
      (error) => {
        assert.equal(error.timedOut, true, "a checkout bounded by the total budget must report a timeout");
        assert.equal(error.phase, "checkout");
        return true;
      }
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 600, `the checkout wait must be bounded by the budget (took ${elapsed}ms)`);

    await blocker.done;
    blocker = null;
    // The connection that arrived after the deadline must have been destroyed,
    // not parked in the pool: the block releases after 700ms, long after the
    // 150ms budget, and the late release(true) removes it.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.store.poolStats().totalCount, 0, "the late connection must be destroyed");
    // The store must still be usable, and nothing may have been imported.
    assert.equal(await harness.store.probeMigrated(), true);
    assert.deepEqual((await harness.store.exportSnapshot()).collections, emptyCollections());
    assert.deepEqual(unhandled, [], "no unhandled rejection may escape");
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    if (blocker) await blocker.done;
    await harness.dispose();
    await source.dispose();
  }
});
