"use strict";

// Shared total-deadline contract for memory / SQLite / PostgreSQL (review-82/91).
//
// One monotonic budget must bound the whole operation: queueing, lock or
// connection wait, every read/insert, and the check directly before commit.
// An expired budget must leave an empty target — never a partial import.
//
// Every blocker is a real wait that signals when it is actually held
// (`ready`) and is always observed/settled in `finally` (`done`). A test that
// sleeps a fixed amount and hopes the lock is held is not evidence.

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { EMPTY_COLLECTIONS, seed } = require("./snapshot-contract");

const clone = (value) => JSON.parse(JSON.stringify(value));

async function disposeAll(harnesses) {
  // Reverse order: a reopened sibling store is disposed before the harness that
  // owns and removes the shared directory.
  for (const harness of [...harnesses].reverse()) {
    if (harness && typeof harness.dispose === "function") await harness.dispose().catch(() => {});
  }
}

/**
 * Waits until the blocker proves it holds the queue slot / advisory lock /
 * table lock, then returns it. `done` must be awaited in a finally so the
 * blocker never settles late and unobserved.
 */
async function startBlocker(blocker) {
  // A blocker factory may be asynchronous; await it before waiting for the
  // readiness signal, otherwise `blocker.ready` is undefined and resolves
  // instantly — the exact race this helper exists to remove.
  const resolved = await blocker;
  await resolved.ready;
  return resolved;
}

/**
 * Blocks a store that serializes all work behind one slot: the memory/SQLite
 * queue, or the PostgreSQL management advisory lock. `ready` resolves only once
 * the transaction body has actually started holding that slot.
 */
function queueBlocker(store, ms) {
  let signalReady;
  const ready = new Promise((resolve) => {
    signalReady = resolve;
  });
  const done = store.transaction(async () => {
    signalReady();
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
  return { ready, done: done.then(() => {}, () => {}) };
}

/**
 * Runs one import against a fake monotonic clock and returns how many times the
 * clock was read. The count depends only on the input and the code path, so it
 * is deterministic and lets a later run expire exactly on the pre-commit check.
 */
async function countImportClockReads(harness, snapshot) {
  const realNow = performance.now;
  let calls = 0;
  performance.now = () => {
    calls += 1;
    return 0;
  };
  try {
    await harness.store.importSnapshot(clone(snapshot));
    return calls;
  } finally {
    performance.now = realNow;
  }
}

function runSnapshotDeadlineContract(options) {
  describe(`snapshot deadline [${options.label}]`, () => {
    test("an import that waits past its total budget imports nothing", async () => {
      const harnesses = [];
      let blocker = null;
      try {
        const source = await options.createStore();
        harnesses.push(source);
        await seed(source.store);
        const snapshot = await source.store.exportSnapshot();

        const target = await options.createStore();
        harnesses.push(target);
        // Hold the store's serialization slot / advisory lock longer than the
        // import budget. `ready` proves the hold is real before we start.
        blocker = await startBlocker(options.blockStore(target, 400));
        const started = Date.now();
        await assert.rejects(
          () => target.store.importSnapshot(clone(snapshot), { totalTimeoutMs: 60 }),
          (error) => {
            assert.equal(error.timedOut, true, "the error must be a total-budget timeout");
            return true;
          }
        );
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 2000, `the wait must be bounded by the deadline (took ${elapsed}ms)`);
        await blocker.done;
        blocker = null;
        assert.deepEqual(
          (await target.store.exportSnapshot()).collections,
          EMPTY_COLLECTIONS(),
          "a timed-out import must leave the target empty"
        );
      } finally {
        if (blocker) await blocker.done;
        await disposeAll(harnesses);
      }
    });

    test("the deadline is re-checked directly before commit, so an expiry there publishes nothing", async () => {
      const harnesses = [];
      const realNow = performance.now;
      try {
        const source = await options.createStore();
        harnesses.push(source);
        await seed(source.store);
        const snapshot = await source.store.exportSnapshot();

        // Calibrate the number of monotonic clock reads of a successful import.
        const calibrateA = await options.createStore();
        harnesses.push(calibrateA);
        const calibrateB = await options.createStore();
        harnesses.push(calibrateB);
        const totalCalls = await countImportClockReads(calibrateA, snapshot);
        const repeatCalls = await countImportClockReads(calibrateB, snapshot);
        assert.equal(totalCalls, repeatCalls, "the clock-read count must be deterministic");
        assert.ok(totalCalls > 5, "a successful import must read the clock repeatedly");

        const target = await options.createStore();
        harnesses.push(target);
        let calls = 0;
        const limit = totalCalls - 1;
        performance.now = () => {
          calls += 1;
          return calls > limit ? 1e12 : 0;
        };
        let phase = null;
        await assert.rejects(
          () => target.store.importSnapshot(clone(snapshot)),
          (error) => {
            assert.equal(error.timedOut, true);
            phase = error.phase;
            return true;
          }
        );
        performance.now = realNow;
        assert.ok(
          ["commit", "transaction-commit"].includes(phase),
          `the expiry must land on the pre-commit check, saw '${phase}'`
        );
        assert.deepEqual(
          (await target.store.exportSnapshot()).collections,
          EMPTY_COLLECTIONS(),
          "an expiry on the pre-commit check must not publish rows"
        );
      } finally {
        performance.now = realNow;
        await disposeAll(harnesses);
      }
    });

    test("an export that overruns its budget returns nothing", async () => {
      const harnesses = [];
      let blocker = null;
      try {
        const source = await options.createStore();
        harnesses.push(source);
        await seed(source.store);

        // PostgreSQL exports run in their own REPEATABLE READ READ ONLY
        // transaction and take no management advisory lock, so a real table
        // lock (or an explicit queue slot for memory/SQLite) is what actually
        // blocks the read.
        const makeBlocker = options.blockExport || options.blockStore;
        blocker = await startBlocker(makeBlocker(source, 400));
        const started = Date.now();
        await assert.rejects(
          () => source.store.exportSnapshot({ totalTimeoutMs: 60 }),
          (error) => {
            assert.equal(error.timedOut, true);
            return true;
          }
        );
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 2000, `the export wait must be bounded (took ${elapsed}ms)`);
        await blocker.done;
        blocker = null;
      } finally {
        if (blocker) await blocker.done;
        await disposeAll(harnesses);
      }
    });
  });
}

module.exports = { queueBlocker, runSnapshotDeadlineContract, startBlocker };
