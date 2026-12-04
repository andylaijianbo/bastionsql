"use strict";

// review-126: the public read-only SQLite export entry must apply strict
// budgets. These tests use a real on-disk source (13 collections, >100 history
// rows) and a real read-only connection; nothing is mirrored from the
// implementation.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-readonly-export-test-secret-key";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { createSqliteStore, exportSqliteSnapshotReadOnly } = require("../../src/server/store/sqlite");
const { COLLECTIONS, SNAPSHOT_VERSION } = require("../../src/server/store/snapshot");
const { seed, HISTORY } = require("./snapshot-contract");

const directories = [];

function makeDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dataapi-readonly-${label}-`));
  directories.push(dir);
  return dir;
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    /* best effort */
  }
}

/** sha256 of one file, or null when it does not exist. */
function hashOf(file) {
  return fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
}

/** Hash of the durable source and its sidecars (a missing sidecar is null). */
function sourceHashes(file) {
  return {
    db: hashOf(file),
    wal: hashOf(`${file}-wal`),
    shm: hashOf(`${file}-shm`),
    journal: hashOf(`${file}-journal`)
  };
}

function changedSources(before, after) {
  return Object.keys(before).filter((key) => before[key] !== after[key] && !(before[key] === null && after[key] === null));
}

/**
 * Real on-disk source, seed()d (13 collections, 120 audit/invocation rows),
 * then settled to a DELETE journal so the read-only connection needs no WAL
 * sidecar. `extraInvocations` grows the row count for the deadline test.
 */
async function settledSourceFile(label, { extraInvocations = 0 } = {}) {
  const dir = makeDir(label);
  const file = path.join(dir, "source.sqlite");
  const store = createSqliteStore(file);
  try {
    await seed(store);
    for (let index = 0; index < extraInvocations; index++) {
      await store.invocations.create({
        id: `extra-inv-${String(index).padStart(5, "0")}`,
        apiId: "snap-api",
        consumerId: "snap-cons",
        outcome: "OK",
        at: new Date(Date.UTC(2026, 0, 2, 0, 0, 0, index)).toISOString()
      });
    }
  } finally {
    await store.close();
  }
  const quiesce = new DatabaseSync(file);
  try {
    quiesce.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    quiesce.exec("PRAGMA journal_mode = DELETE");
  } finally {
    quiesce.close();
  }
  return { dir, file };
}

function collectionTotal(snapshot) {
  let total = 0;
  for (const name of COLLECTIONS) total += snapshot.collections[name].length;
  return total;
}

/**
 * A real source whose LAST-read collection (`audit_events`) carries an invalid
 * JSON value, kept in WAL mode behind a live connection. The reader parses that
 * column, so an ample budget must fail; a small budget must abort on the
 * earlier collection before the corrupt row is ever parsed.
 */
async function walSourceWithCorruptAuditEvent(label) {
  const dir = makeDir(label);
  const file = path.join(dir, "source.sqlite");
  const store = createSqliteStore(file);
  try {
    await seed(store);
  } finally {
    await store.close();
  }
  const keeper = new DatabaseSync(file);
  keeper.exec("PRAGMA journal_mode = WAL");
  keeper.exec("UPDATE audit_events SET actor_roles = '{broken' WHERE id = 'snap-aud-000'");
  assert.ok(fs.existsSync(`${file}-wal`), "the corrupt-audit fixture must keep an existing WAL");
  return { dir, file, keeper };
}

after(() => {
  for (const dir of directories) cleanupDir(dir);
});

test("read-only export refuses illegal and unknown budgets before it opens the source", () => {
  const dir = makeDir("invalid-budget");
  const missing = path.join(dir, "does-not-exist.sqlite");
  const cases = [
    [{ totalTimeoutMs: 0 }, /totalTimeoutMs must be a positive safe integer/],
    [{ totalTimeoutMs: null }, /totalTimeoutMs must be a positive safe integer/],
    [{ totalTimeoutMs: Infinity }, /totalTimeoutMs must be a positive safe integer \(received non-finite number\)/],
    [{ totalTimeoutMs: -1 }, /totalTimeoutMs must be a positive safe integer/],
    [{ totalTimeoutMs: "1000" }, /totalTimeoutMs must be a positive safe integer/],
    [{ totalTimeoutMs: 1.5 }, /totalTimeoutMs must be a positive safe integer/],
    [{ totalTimeoutMs: Number.MAX_SAFE_INTEGER + 1 }, /totalTimeoutMs must be a positive safe integer/],
    [{ totalTimeoutMs: 60 * 60 * 1000 + 1 }, /totalTimeoutMs must not exceed the hard limit/],
    [{ maxTotalRecords: 0 }, /maxTotalRecords must be a positive safe integer/],
    [{ maxTotalRecords: null }, /maxTotalRecords must be a positive safe integer/],
    [{ maxTotalRecords: Infinity }, /maxTotalRecords must be a positive safe integer/],
    [{ maxTotalRecords: 10000001 }, /maxTotalRecords must not exceed the hard limit/],
    [{ maxBytes: 0 }, /maxBytes must be a positive safe integer/],
    [{ maxBytes: 2 * 1024 * 1024 * 1024 + 1 }, /maxBytes must not exceed the hard limit/],
    [{ batchSize: -5 }, /batchSize must be a positive safe integer/],
    [{ unknownOption: true }, /unknown option 'unknownOption'/],
    [{ crypto: {} }, /unknown option 'crypto'/]
  ];
  for (const [options, pattern] of cases) {
    assert.throws(
      () => exportSqliteSnapshotReadOnly(missing, options),
      (error) => {
        assert.equal(error.code, "SQLAPI_VALIDATION_FAILED", `${JSON.stringify(options)} must be a validation failure`);
        assert.match(error.message, pattern);
        // The rejection is a budget/option error, never "the file could not be
        // opened": that only holds if the check runs before the open.
        assert.doesNotMatch(error.message, /unable to open|SQLITE_CANTOPEN/i);
        return true;
      }
    );
  }

  const symbolOptions = { totalTimeoutMs: 1000 };
  symbolOptions[Symbol("hidden")] = 1;
  assert.throws(() => exportSqliteSnapshotReadOnly(missing, symbolOptions), /carries symbol keys/);

  const accessorOptions = {};
  Object.defineProperty(accessorOptions, "totalTimeoutMs", {
    enumerable: true,
    get() {
      return 1000;
    }
  });
  assert.throws(() => exportSqliteSnapshotReadOnly(missing, accessorOptions), /accessor property/);

  assert.equal(fs.existsSync(missing), false, "the source must not be created by a refused call");
});

test("read-only export verifies the schema version and rejects unsupported ones", async () => {
  const dir = makeDir("schema");

  const unsupported = path.join(dir, "unsupported.sqlite");
  const writer = new DatabaseSync(unsupported);
  writer.exec("CREATE TABLE placeholder (id TEXT)");
  writer.exec("PRAGMA user_version = 7");
  writer.close();
  assert.throws(
    () => exportSqliteSnapshotReadOnly(unsupported),
    /sqlite schema version 7 is not supported by this build/
  );

  const unfinished = path.join(dir, "unfinished.sqlite");
  const empty = new DatabaseSync(unfinished);
  empty.exec("CREATE TABLE placeholder (id TEXT)");
  empty.close();
  assert.throws(
    () => exportSqliteSnapshotReadOnly(unfinished),
    /sqlite schema version 0 is not supported by this build/
  );

  const { file } = await settledSourceFile("schema-valid");
  const snapshot = exportSqliteSnapshotReadOnly(file);
  assert.equal(snapshot.snapshotVersion, SNAPSHOT_VERSION);
  for (const name of COLLECTIONS) assert.ok(Array.isArray(snapshot.collections[name]), `${name} must be an array`);
});

test("read-only export enforces one shared record budget across every collection", async () => {
  const { file } = await settledSourceFile("record-budget");

  const full = exportSqliteSnapshotReadOnly(file);
  const total = collectionTotal(full);
  assert.ok(total > 2 * HISTORY, `the fixture must exceed a single collection (total ${total})`);
  assert.equal(full.collections.invocations.length, HISTORY, "history over 100 must stay complete");
  assert.equal(full.collections.auditEvents.length, HISTORY, "history over 100 must stay complete");

  const largestSingle = Math.max(...COLLECTIONS.map((name) => full.collections[name].length));
  assert.ok(largestSingle + 1 < total, "the shared-budget case needs a total above any single collection");

  // Every single collection fits under this cap, yet the shared total does not:
  // a per-collection budget would accept it, a shared budget must refuse it.
  assert.throws(
    () => exportSqliteSnapshotReadOnly(file, { maxTotalRecords: largestSingle + 1 }),
    /snapshot export exceeds the \d+ record budget/
  );
  assert.throws(
    () => exportSqliteSnapshotReadOnly(file, { maxTotalRecords: total - 1 }),
    /snapshot export exceeds the \d+ record budget/
  );
  assert.throws(
    () => exportSqliteSnapshotReadOnly(file, { maxTotalRecords: 1 }),
    /snapshot export exceeds the \d+ record budget/
  );

  const exact = exportSqliteSnapshotReadOnly(file, { maxTotalRecords: total });
  assert.equal(collectionTotal(exact), total, "a budget equal to the real total must still succeed");
});

test("read-only export enforces a shared byte budget", async () => {
  const { file } = await settledSourceFile("byte-budget");

  assert.throws(
    () => exportSqliteSnapshotReadOnly(file, { maxBytes: 64 }),
    /snapshot export exceeds the \d+ byte budget/
  );

  const full = exportSqliteSnapshotReadOnly(file);
  const bytes = Buffer.byteLength(JSON.stringify(full.collections), "utf8");
  const exact = exportSqliteSnapshotReadOnly(file, { maxBytes: bytes * 2 });
  assert.equal(collectionTotal(exact), collectionTotal(full), "a generous byte budget must not truncate the read");
});

test("a small record budget stops the read before a corrupt later collection is parsed", async () => {
  // The sentinel lives in `audit_events`, the last collection read, in a JSON
  // column that the reader parses. It is a real corrupt value on a real source.
  const { file, keeper } = await walSourceWithCorruptAuditEvent("early-abort");
  try {
    const before = sourceHashes(file);
    assert.ok(before.wal, "the fixture must have an existing WAL");

    // A small shared budget is already exceeded inside `invocations` (the 9th of
    // 13 collections), so execution must stop there: the failure is the record
    // budget, never a JSON parse error from the later corrupt row. A
    // read-everything-then-count implementation would instead hit the sentinel.
    assert.throws(
      () => exportSqliteSnapshotReadOnly(file, { maxTotalRecords: 10 }),
      (error) => {
        assert.match(error.message, /snapshot export exceeds the \d+ record budget/);
        assert.doesNotMatch(error.message, /JSON|Unexpected token/i);
        return true;
      }
    );
    const afterBudget = sourceHashes(file);
    assert.equal(afterBudget.db, before.db, "the db file must not change after a budget abort");
    assert.equal(afterBudget.wal, before.wal, "the existing WAL must not change after a budget abort");

    // The same source with an ample budget reads every collection and proves the
    // sentinel really is fatal: the corrupt JSON is reached and rejected.
    assert.throws(
      () => exportSqliteSnapshotReadOnly(file, { totalTimeoutMs: 60000 }),
      (error) => {
        assert.match(String(error.message), /JSON|Unexpected token/i, "the sentinel must fail on the corrupt JSON");
        return true;
      }
    );
    const afterSentinel = sourceHashes(file);
    assert.equal(afterSentinel.db, before.db, "the db file must not change after the sentinel failure");
    assert.equal(afterSentinel.wal, before.wal, "the existing WAL must not change after the sentinel failure");
  } finally {
    keeper.close();
  }
});

test("read-only export bounds a real read with the total deadline", async () => {
  const extraInvocations = 4000;
  const { file } = await settledSourceFile("deadline", { extraInvocations });

  const started = Date.now();
  await assert.rejects(
    async () => exportSqliteSnapshotReadOnly(file, { totalTimeoutMs: 1 }),
    (error) => {
      assert.equal(error.timedOut, true, "an expired budget must be a timeout, not a plain failure");
      assert.equal(error.deadlineLabel, "read-only SQLite export");
      assert.equal(typeof error.phase, "string");
      return true;
    }
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 30000, `the expired read must still return promptly (took ${elapsed}ms)`);

  // The same source completes when the budget is adequate: the rejection above
  // is the budget, not an unusable fixture.
  const full = exportSqliteSnapshotReadOnly(file, { totalTimeoutMs: 60000 });
  assert.equal(full.collections.invocations.length, HISTORY + extraInvocations);
});

test("read-only export accepts valid short integer budgets on a real source", async () => {
  const { file } = await settledSourceFile("short-budget");
  const expected = collectionTotal(exportSqliteSnapshotReadOnly(file));
  for (const totalTimeoutMs of [200, 1000, 5000]) {
    const snapshot = exportSqliteSnapshotReadOnly(file, { totalTimeoutMs });
    assert.equal(collectionTotal(snapshot), expected, `a ${totalTimeoutMs} ms budget must not reject or truncate`);
  }
});

test("a read-only export blocked by an independent writer fails bounded and leaves the source unchanged", async () => {
  const { file } = await settledSourceFile("lock-writer");
  const holder = new DatabaseSync(file);
  try {
    // A real exclusive writer lock on the very file being exported.
    holder.exec("BEGIN EXCLUSIVE");
    const before = sourceHashes(file);
    const started = Date.now();
    assert.throws(
      () => exportSqliteSnapshotReadOnly(file, { totalTimeoutMs: 200 }),
      (error) => {
        assert.equal(error.timedOut, true, "a lock wait bounded by the total budget must be a timeout");
        assert.equal(error.deadlineLabel, "read-only SQLite export");
        assert.match(error.message, /lock/i);
        return true;
      }
    );
    const elapsed = Date.now() - started;
    // Loose bounds only: the wait must be real, not instant, and must be bounded.
    // The exact native wait is node:sqlite's own busy retry, not a tight budget.
    assert.ok(elapsed >= 20, `the export must actually wait for the lock (took ${elapsed}ms)`);
    assert.ok(elapsed < 20000, `the lock wait must stay bounded (took ${elapsed}ms)`);
    assert.deepEqual(sourceHashes(file), before, "a lock failure must not change the source");
    assert.equal(hashOf(`${file}-wal`), null, "the read-only export must not create a WAL");
  } finally {
    try {
      holder.exec("ROLLBACK");
    } catch {
      /* the lock may already be released */
    }
    holder.close();
  }
});

test("read-only export leaves the source database and any existing WAL byte-identical", async () => {
  // (a) Settled DELETE-journal source: no sidecars, every byte must survive.
  const settled = await settledSourceFile("hash-settled");
  const settledBefore = sourceHashes(settled.file);
  exportSqliteSnapshotReadOnly(settled.file);
  assert.deepEqual(sourceHashes(settled.file), settledBefore, "a successful export must not write the source");
  assert.throws(() => exportSqliteSnapshotReadOnly(settled.file, { maxTotalRecords: 1 }), /record budget/);
  assert.deepEqual(sourceHashes(settled.file), settledBefore, "a failed export must not write the source");
  assert.equal(hashOf(`${settled.file}-wal`), null, "a read-only export must never create a WAL");

  // (b) Live WAL source: the store connection keeps -wal/-shm on disk while a
  // separate read-only connection exports. The durable db and the existing WAL
  // must be untouched; -shm is live shared memory a reader may touch.
  const dir = makeDir("hash-wal");
  const file = path.join(dir, "live.sqlite");
  const store = createSqliteStore(file);
  try {
    await seed(store);
    assert.ok(fs.existsSync(`${file}-wal`), "the live WAL fixture must have a WAL sidecar");
    const before = sourceHashes(file);
    const snapshot = exportSqliteSnapshotReadOnly(file);
    assert.equal(snapshot.collections.invocations.length, HISTORY);
    assert.equal(snapshot.collections.auditEvents.length, HISTORY);
    const afterSuccess = sourceHashes(file);
    assert.equal(afterSuccess.db, before.db, "the db file must not change");
    assert.equal(afterSuccess.wal, before.wal, "the existing WAL must not change");
    assert.deepEqual(
      changedSources(before, afterSuccess).filter((key) => key !== "shm"),
      [],
      "only the shared-memory sidecar may differ"
    );

    assert.throws(() => exportSqliteSnapshotReadOnly(file, { maxTotalRecords: 1 }), /record budget/);
    const afterFailure = sourceHashes(file);
    assert.equal(afterFailure.db, before.db, "the db file must not change on failure");
    assert.equal(afterFailure.wal, before.wal, "the existing WAL must not change on failure");
  } finally {
    await store.close();
  }
});

test("read-only export never returns plaintext connection secrets or rewrites ciphertext", async () => {
  const { file } = await settledSourceFile("ciphertext");
  const snapshot = exportSqliteSnapshotReadOnly(file);
  assert.match(snapshot.collections.datasources[0].connectionEnc, /^enc:/, "ciphertext must be preserved");
  assert.ok(!JSON.stringify(snapshot).includes("snapshot-plaintext-secret"), "no plaintext secret may leak");
  assert.equal(snapshot.collections.credentials[0].tokenHash, "hash-1", "token digests must be preserved");
  assert.equal(snapshot.collections.authorTokens[0].tokenHash, "tok-hash-1", "author token digests must be preserved");
});
