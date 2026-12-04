"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-snapshot-test-secret-key";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSqliteStore, exportSqliteSnapshotReadOnly } = require("../../src/server/store/sqlite");
const { createSecretBox } = require("../../src/server/store/crypto");
const { runSnapshotContract, seed, HISTORY } = require("./snapshot-contract");
const { runInstanceCryptoContract } = require("./instance-crypto-contract");
const { queueBlocker, runSnapshotDeadlineContract } = require("./deadline-contract");
const { createHash } = require("node:crypto");

const directories = [];

function makeSqliteStore(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dataapi-snapshot-${label}-`));
  directories.push(dir);
  return {
    file: path.join(dir, "snapshot.sqlite"),
    dir
  };
}

runSnapshotContract({
  label: "sqlite",
  createStore: async () => {
    const { file, dir } = makeSqliteStore("contract");
    const store = createSqliteStore(file);
    return {
      store,
      dispose: async () => {
        try {
          await store.close();
        } catch {
          /* ignore */
        }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    };
  }
});

const createInstanceStore = async ({ secretKey } = {}) => {
  const { file, dir } = makeSqliteStore("instance");
  const store = createSqliteStore(file, secretKey === undefined ? {} : { secretKey });
  return {
    file,
    store,
    dispose: async () => {
      try {
        await store.close();
      } catch {
        /* ignore */
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  };
};

runInstanceCryptoContract({
  label: "sqlite",
  createStore: createInstanceStore,
  makeCrypto: (secretKey) => createSecretBox({ secretKey }),
  // Opens a second store over the SAME file with a different instance key.
  reopenWithKey: async (writer, secretKey) => ({
    store: createSqliteStore(writer.file, { secretKey }),
    dispose: async () => {}
  })
});

runSnapshotDeadlineContract({
  label: "sqlite",
  createStore: createInstanceStore,
  blockStore: (harness, ms) => queueBlocker(harness.store, ms)
});

const { test } = require("node:test");
const assert = require("node:assert/strict");

test("read-only SQLite export never writes to the source file", async (t) => {
  const { file, dir } = makeSqliteStore("readonly");
  const store = createSqliteStore(file);
  try {
    await seed(store.store || store);
    await (store.store || store).close();

    // Quiesce the source so the hash baseline covers a settled file: a WAL
    // database cannot be opened read-only without an -shm sidecar, and this test
    // is about "the read-only export writes nothing", not about WAL recovery.
    const { DatabaseSync } = require("node:sqlite");
    const quiesce = new DatabaseSync(file);
    try {
      quiesce.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      quiesce.exec("PRAGMA journal_mode = DELETE");
    } finally {
      quiesce.close();
    }

    const hashOf = () => {
      const hash = createHash("sha256");
      hash.update(fs.readFileSync(file));
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(`${file}${suffix}`)) hash.update(fs.readFileSync(`${file}${suffix}`));
      }
      return hash.digest("hex");
    };
    const before = hashOf();
    const snapshot = exportSqliteSnapshotReadOnly(file);
    assert.equal(snapshot.collections.auditEvents.length, HISTORY);
    assert.equal(snapshot.collections.invocations.length, HISTORY);
    assert.equal(hashOf(), before, "the source file and its sidecars must be byte-identical");
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  }
});

test("a SQLite import waiting on an external writer is bounded by its deadline", async () => {
  const { COLLECTIONS } = require("../../src/server/store/snapshot");
  const { DatabaseSync } = require("node:sqlite");
  const sourceLocation = makeSqliteStore("lock-source");
  const targetLocation = makeSqliteStore("lock-target");
  const source = createSqliteStore(sourceLocation.file);
  let target = null;
  let holder = null;
  try {
    await seed(source);
    const snapshot = await source.exportSnapshot();
    await source.close();

    target = createSqliteStore(targetLocation.file);
    // A second connection takes a write lock on the same file. The store's
    // BEGIN IMMEDIATE can then only wait — and that wait must obey the budget.
    holder = new DatabaseSync(targetLocation.file);
    holder.exec("BEGIN IMMEDIATE");

    const started = Date.now();
    await assert.rejects(
      () => target.importSnapshot(JSON.parse(JSON.stringify(snapshot)), { totalTimeoutMs: 200 }),
      (error) => {
        assert.equal(error.timedOut, true, "a bounded lock wait must be a timeout");
        return true;
      }
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `the lock wait must be bounded (took ${elapsed}ms)`);

    holder.exec("ROLLBACK");
    holder.close();
    holder = null;

    const empty = Object.fromEntries(COLLECTIONS.map((name) => [name, []]));
    assert.deepEqual(
      (await target.exportSnapshot()).collections,
      empty,
      "an import that timed out on the writer lock must import nothing"
    );
  } finally {
    try {
      if (holder) holder.close();
    } catch {
      /* ignore */
    }
    try {
      if (target) await target.close();
    } catch {
      /* ignore */
    }
    try {
      await source.close();
    } catch {
      /* already closed */
    }
    for (const dir of [sourceLocation.dir, targetLocation.dir]) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
});
