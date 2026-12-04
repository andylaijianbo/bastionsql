"use strict";

/**
 * review-167/170/171/173/175 private close-verification suite.
 *
 * These cases exercise the private ownership ledger of the formal transfer
 * suite with REAL resources only. Every directory stays owned by the ledger and
 * is removed ONLY once the ledger has a real, confirmed close; the tests never
 * delete a directory by hand to fake a clean result.
 *
 *   1. a real HTTP server whose first close reports a controlled failure AFTER
 *      the real close, then a real retry that confirms it and lets the ledger
 *      remove the directory, while the historical error stays visible by exact
 *      object identity;
 *   2. a real PostgreSQL pool with a genuinely checked-out client, so its real
 *      `end()` stays pending past the budget and keeps the directory; the client
 *      is then released and the SAME cached end confirms (its real `end` is
 *      issued exactly once), after which the ledger removes the directory;
 *   3. a schema that really exists (proved through `pg_namespace`) while its
 *      management pool is unconfirmed, and is really dropped once that same end
 *      confirms;
 *   4. a main assertion that fails BEFORE the checked-out client is released:
 *      the client is still really released and its pool ends, while the main
 *      error keeps its own identity;
 *   5. an error produced only by the final cleanup that was never asserted: the
 *      cleanup runner must REJECT it instead of going green.
 *
 * Only the exact controlled error objects the body has already asserted
 * (`control.expect`) are tolerated in the final cleanup; a new error is never
 * excused by which resource it came from. A primary failure keeps its identity
 * and carries the new cleanup errors, and every close/release failure is
 * visible next to it.
 */

process.env.NODE_ENV = "test";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const { test } = require("node:test");

const { getTestPostgresConnection } = require("../integration/helpers/postgres");
const { createAdminPool, createLedger, createPrivateTempDir, schemaExists } = require("./helpers");

const connection = getTestPostgresConnection();

/**
 * Runs one private scenario and always closes the ledger afterwards, even when
 * the body fails. The body records the exact historical error objects it has
 * already asserted through `control.expect`; nothing else is excused.
 */
async function runWithCleanup(ledger, body) {
  const expected = new Set();
  const control = {
    expect(error) {
      expected.add(error);
      return error;
    }
  };

  let mainError = null;
  let result;
  try {
    result = await body(control);
  } catch (error) {
    mainError = error;
  }

  const cleanupErrors = await ledger.closeAll();
  const unexplained = cleanupErrors.filter((error) => !expected.has(error));

  if (mainError !== null && mainError !== undefined) {
    if (unexplained.length > 0) mainError.cleanupErrors = unexplained;
    if (ledger.notes.length > 0) mainError.cleanupNotes = [...ledger.notes];
    throw mainError;
  }
  if (unexplained.length > 0) {
    // An error that only appears in the final cleanup is never a green result.
    throw new AggregateError(unexplained, "the private ledger cleanup failed");
  }
  return result;
}

function startRealServer() {
  const server = http.createServer((_request, response) => {
    response.end("ok");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function closeRealServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

/**
 * A real registered admin pool whose real `end` is counted, so a retry can be
 * proven to observe the ONE cached end instead of ending the pool again.
 */
function countedAdminPool(ledger) {
  const realPool = createAdminPool({ ...connection, database: connection.database }, 2);
  let endCalls = 0;
  const realEnd = realPool.end.bind(realPool);
  realPool.end = (...args) => {
    endCalls += 1;
    return realEnd(...args);
  };
  return { pool: ledger.adminPool(realPool), endCalls: () => endCalls };
}

/**
 * Checks out one real client and records it the moment it exists. The client is
 * ALWAYS released in a finally, even when a query or an assertion fails, and a
 * release failure is surfaced next to (never instead of) the primary error.
 */
async function withCheckedOutClient(pool, run) {
  const record = { pool, client: null };
  let mainError = null;
  let result;
  let releaseError = null;
  try {
    record.client = await pool.connect();
    await record.client.query("SELECT 1");
    result = await run(record);
  } catch (error) {
    mainError = error;
  } finally {
    if (record.client) {
      try {
        record.client.release();
      } catch (error) {
        releaseError = error;
      }
    }
  }
  if (releaseError) {
    const failure = new Error(`checked-out client release failed: ${releaseError.message}`, { cause: releaseError });
    if (mainError !== null && mainError !== undefined) {
      mainError.clientReleaseErrors = [failure];
      throw mainError;
    }
    throw failure;
  }
  if (mainError !== null && mainError !== undefined) throw mainError;
  return result;
}

test("a successful close retry lifts the delete block while the historical failure stays visible", { timeout: 60000 }, async () => {
  const ledger = createLedger(connection);
  const result = await runWithCleanup(ledger, async (control) => {
    const dir = ledger.tempDir(createPrivateTempDir("ledger-server"));
    const real = await startRealServer();

    let calls = 0;
    const observed = {
      close: async () => {
        calls += 1;
        if (calls === 1) {
          // The real close really happens; the controlled failure only reports
          // it as unconfirmed.
          await closeRealServer(real);
          throw new Error("controlled first close failure after the real close");
        }
        // The retry observes the already-closed real server.
        assert.equal(real.listening, false, "the retried close must observe the real closed server");
      }
    };
    ledger.server(observed);

    const first = await ledger.closeServer(observed, "controlled http server");
    assert.equal(first, false, "the controlled first close must be reported as unconfirmed");
    assert.equal(ledger.errors.length, 1, "exactly one controlled historical error must be recorded");
    assert.equal(real.listening, false, "the controlled failure happened after the real close");
    control.expect(ledger.errors[0]);
    assert.ok(fs.existsSync(dir), "an unconfirmed server must keep its own directory");

    const second = await ledger.closeServer(observed, "controlled http server");
    assert.equal(second, true, "the retry must observe the real close and confirm");
    assert.equal(calls, 2, "the observed close must run a second time to confirm");
    return { dir };
  });

  assert.equal(fs.existsSync(result.dir), false, "the confirmed server must let the ledger remove the directory");
});

test("a genuinely pending admin pool blocks deletion until the same real end confirms", { timeout: 60000 }, async () => {
  const ledger = createLedger(connection, { adminPoolEndBudgetMs: 400 });
  const result = await runWithCleanup(ledger, async (control) => {
    const dir = ledger.tempDir(createPrivateTempDir("ledger-pool"));
    const counted = countedAdminPool(ledger);

    await withCheckedOutClient(counted.pool, async () => {
      const first = await ledger.closePool(counted.pool, "pending admin pool");
      assert.equal(first, false, "a checked-out client must keep the real end pending past the budget");
      assert.equal(ledger.errors.length, 1, "the pending end must record exactly one historical error");
      control.expect(ledger.errors[0]);
      assert.ok(fs.existsSync(dir), "an unconfirmed pool must keep its own directory");
    });

    // The client has really been released; the retry must observe the SAME
    // cached end operation and confirm it.
    const second = await ledger.closePool(counted.pool, "pending admin pool");
    assert.equal(second, true, "the same cached end must confirm once the client is released");
    return { dir, endCalls: counted.endCalls() };
  });

  assert.equal(result.endCalls, 1, "the pool's real end must be issued exactly once for the retry");
  assert.equal(fs.existsSync(result.dir), false, "the confirmed pool must let the ledger remove the directory");
});

test("a schema stays owned while its management pool is pending and is dropped once that same end confirms", { timeout: 60000 }, async () => {
  const ledger = createLedger(connection, { adminPoolEndBudgetMs: 400 });
  const result = await runWithCleanup(ledger, async (control) => {
    const dir = ledger.tempDir(createPrivateTempDir("ledger-schema"));
    const schemaName = await ledger.createSchema(connection.database, "dataapi_xfer_ledger");
    assert.equal(
      await schemaExists(connection, connection.database, schemaName, { ledger, label: "ledger schema existence" }),
      true,
      "the created schema must really exist via pg_namespace"
    );

    const counted = countedAdminPool(ledger);
    await withCheckedOutClient(counted.pool, async () => {
      const first = await ledger.closePool(counted.pool, "pending schema management pool");
      assert.equal(first, false, "the pending management pool must not confirm within the budget");
      assert.equal(ledger.errors.length, 1, "the pending management pool must record exactly one historical error");
      control.expect(ledger.errors[0]);
      assert.equal(
        await schemaExists(connection, connection.database, schemaName, { ledger, label: "ledger schema existence" }),
        true,
        "the schema must really exist while its management pool is unconfirmed"
      );
      assert.ok(fs.existsSync(dir), "the unconfirmed management pool must keep the private directory");
    });

    const second = await ledger.closePool(counted.pool, "pending schema management pool");
    assert.equal(second, true, "the same cached end must confirm once the client is released");
    return { dir, schemaName, endCalls: counted.endCalls() };
  });

  assert.equal(result.endCalls, 1, "the management pool's real end must be issued exactly once");
  assert.equal(
    await schemaExists(connection, connection.database, result.schemaName),
    false,
    "the confirmed management pool must let the ledger really drop the schema"
  );
  assert.equal(fs.existsSync(result.dir), false, "the confirmed management pool must let the ledger remove the directory");
});

test("a main assertion failing before the client is released still ends its own pool and keeps the error identity", { timeout: 60000 }, async () => {
  const ledger = createLedger(connection, { adminPoolEndBudgetMs: 2000 });
  const marker = new Error("main assertion failed before the client was released");
  let dir = null;
  let endCallsSeen = 0;
  let thrown = null;

  try {
    await runWithCleanup(ledger, async () => {
      dir = ledger.tempDir(createPrivateTempDir("ledger-main-fail"));
      const realPool = createAdminPool({ ...connection, database: connection.database }, 2);
      const realEnd = realPool.end.bind(realPool);
      realPool.end = (...args) => {
        endCallsSeen += 1;
        return realEnd(...args);
      };
      const pool = ledger.adminPool(realPool);

      await withCheckedOutClient(pool, async () => {
        // The main assertion fails BEFORE any release; the finally in
        // withCheckedOutClient must still release the real client.
        throw marker;
      });
    });
  } catch (error) {
    thrown = error;
  }

  assert.equal(thrown, marker, "the main assertion error must keep its own identity");
  assert.equal(endCallsSeen, 1, "the pool's real end must be issued exactly once");
  assert.ok(ledger.isConfirmed(), "every resource of this scenario must be confirmed closed");
  assert.equal(fs.existsSync(dir), false, "the confirmed pool must let the ledger remove the directory");
});

test("an unexpected error from the final cleanup is rejected instead of going green", { timeout: 60000 }, async () => {
  const ledger = createLedger(connection);
  const real = await startRealServer();
  let calls = 0;
  const observed = {
    close: async () => {
      calls += 1;
      if (calls === 1) {
        await closeRealServer(real);
        throw new Error("unexpected final cleanup failure");
      }
      assert.equal(real.listening, false, "the retry must observe the real closed server");
    }
  };
  ledger.server(observed);
  const dir = ledger.tempDir(createPrivateTempDir("ledger-unexpected"));

  // The failure appears only in the final cleanup and was never asserted, so
  // the runner must reject it rather than report a green result.
  let rejected = null;
  await assert.rejects(
    runWithCleanup(ledger, async () => {}),
    (error) => {
      rejected = error;
      return true;
    }
  );
  assert.ok(rejected instanceof AggregateError, "an unexplained cleanup error must be rejected, not green");
  assert.equal(rejected.errors.length, 1, "the rejection must carry exactly the unexpected error");
  assert.equal(rejected.errors[0], ledger.errors[0], "the rejection must carry the exact recorded error");
  assert.equal(rejected.errors[0].cause.message, "unexpected final cleanup failure");
  assert.ok(fs.existsSync(dir), "an unconfirmed server must keep its own directory");

  // Lift the controlled fault, confirm through a real retry, and let the ledger
  // remove the directory. No manual rm.
  const confirmed = await ledger.closeServer(observed, "unexpected cleanup server");
  assert.equal(confirmed, true, "the real retry must confirm the server");
  await ledger.closeAll();
  assert.equal(fs.existsSync(dir), false, "the confirmed server must let the ledger remove the directory");
});
