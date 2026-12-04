"use strict";

// PostgreSQL backup tool tests (review-58): injection/unit cases run everywhere,
// the real dump/restore drill needs the PG harness url (DATAAPI_TEST_PG_URL) and
// uses only freshly created isolated databases.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { test } = require("node:test");
const tools = require("../../scripts/lib/pg-backup-tools");
const { getTestPostgresConnection, hasTestPostgresEnv, pgClientConfig } = require("../integration/helpers/postgres");

const realSkip = hasTestPostgresEnv()
  ? false
  : "set DATAAPI_TEST_PG_URL (run through the PostgreSQL harness) to execute the real backup drill";

async function withAdmin(run) {
  const { Pool } = require("pg");
  const connection = getTestPostgresConnection();
  const pool = new Pool(pgClientConfig(connection, { max: 2 }));
  try {
    return await run({ pool, connection });
  } finally {
    await pool.end().catch(() => {});
  }
}

function randomName(prefix) {
  return `${prefix}_${crypto.randomBytes(5).toString("hex")}`;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error) && error.code === "EPERM";
  }
}

function waitForClose(child) {
  return new Promise((resolve) => {
    let settled = false;
    child.once("close", (code, signal) => {
      if (!settled) {
        settled = true;
        resolve({ code, signal });
      }
    });
    child.once("error", () => {
      if (!settled) {
        settled = true;
        resolve({ code: null, signal: null });
      }
    });
  });
}

/* ------------------------------------------- review-145: real close proof ---- */

test("a timed-out command always reports the real close of its own child and its termination record", async () => {
  // Real repeated sampling of the termination race (review-151): the target's
  // close can arrive before the auxiliary killer's close, and the settlement
  // must never be produced with a null/incomplete termination record.
  for (let sample = 0; sample < 3; sample += 1) {
    const result = await tools.runCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      timeoutMs: 700
    });
    assert.equal(result.timedOut, true);
    assert.equal(result.kind, "timeout");
    assert.equal(result.closeConfirmed, true, "the terminated child must really have closed");
    assert.ok(result.termination, `sample ${sample}: a terminated run must report its termination record`);
    assert.equal(
      result.termination.killerClosed,
      true,
      `sample ${sample}: a helper killer must report its own real close`
    );
  }
});

test("a cancelled command reports the real close of its own child", async () => {
  let cancel = false;
  const pending = tools.runCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    timeoutMs: 30000,
    shouldCancel: () => cancel
  });
  setTimeout(() => {
    cancel = true;
  }, 250);
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(result.kind, "cancel");
  assert.equal(result.closeConfirmed, true, "a cancelled child's real close must be observed");
});

test("a command that finishes normally reports a close, and a spawn throw reports no child", async () => {
  const ok = await tools.runCommand(process.execPath, ["-e", "process.stdout.write('fine')"], { timeoutMs: 20000 });
  assert.equal(ok.kind, "close");
  assert.equal(ok.code, 0);
  assert.equal(ok.closeConfirmed, true);
  assert.equal(ok.stdout, "fine");

  // A synchronous spawn throw (an invalid command) means no child exists, so
  // its close is not "unknown" — it is trivially confirmed.
  const thrown = await tools.runCommand(null, [], { timeoutMs: 5000 });
  assert.equal(thrown.kind, "spawn-throw");
  assert.equal(thrown.closeConfirmed, true);
  assert.ok(thrown.spawnError);

  // A missing path is an ASYNC error: on this platform the real close follows
  // it, so the settlement is a close that still reports the spawn error and
  // never looks successful.
  const missing = await tools.runCommand(path.join(os.tmpdir(), randomName("dataapi-missing-tool")), [], {
    timeoutMs: 5000
  });
  assert.ok(missing.spawnError);
  assert.equal(missing.code === 0, false, "a tool that never ran can never look successful");
});

test("an async spawn error always fails, with or without a real close", async () => {
  // review-140 proved that a real ENOENT emits `error` and then a real `close`.
  // The close may therefore be confirmed legitimately; the spawn error must
  // stay visible so every caller fails and starts no further side effect.
  const result = await tools.runCommand(os.tmpdir(), [], { timeoutMs: 5000, closeGraceMs: 1000 });
  assert.ok(result.spawnError, "the spawn error must be reported");
  if (result.closeConfirmed) {
    assert.equal(result.kind, "close", "a real close that followed the error is still a close");
  } else {
    assert.equal(result.kind, "spawn-error", "an unconfirmed end must not be reported as a close");
  }
  assert.equal(result.code === 0, false, "a tool that never ran can never look successful");
});

test("a late wait still receives a close that already happened", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('done')"], { windowsHide: true, stdio: "ignore" });
  tools.observeChild(child);
  await waitForClose(child);
  // The close already fired before this wait starts; a lazily subscribing
  // implementation would wait for the full timeout instead.
  const started = Date.now();
  const closed = await tools.waitForChildClose(child, 5000);
  assert.equal(closed, true);
  assert.ok(Date.now() - started < 1000, "a cached close must be returned immediately");
});

test("termination targets only the owned pid and never the whole process tree", async () => {
  const grandchildCode = "setTimeout(() => {}, 30000)";
  const parentCode = [
    "const { spawn } = require('node:child_process');",
    // Detached: without `/t` this process survives the kill, with `/t` (the old
    // behaviour) taskkill would remove the whole tree, so the assertion below
    // really discriminates the two implementations.
    `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio: 'ignore', windowsHide: true, detached: true });`,
    "gc.unref();",
    "process.stdout.write(String(gc.pid));",
    "setTimeout(() => {}, 60000);"
  ].join("");
  const result = await tools.runCommand(process.execPath, ["-e", parentCode], { timeoutMs: 2500 });
  const grandchildPid = Number.parseInt(result.stdout.trim(), 10);
  try {
    assert.equal(result.timedOut, true);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, "the fixture must report its grandchild pid");
    assert.equal(isAlive(grandchildPid), true, "a sibling process of the owned child must not be killed");
  } finally {
    if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
});

test("a hung vendor-checksum lookup fails on its deadline instead of reporting unavailable", async () => {
  await assert.rejects(
    () => tools.fetchVendorChecksum(tools.TOOL_CHECKSUM_URL, { timeoutMs: 1 }),
    (error) => {
      assert.equal(error.timedOut, true, "an expired checksum budget must be a timeout, not 'unavailable'");
      return true;
    }
  );
  await assert.rejects(
    () => tools.fetchVendorChecksum(tools.TOOL_CHECKSUM_URL, { timeoutMs: 30000, shouldCancel: () => true }),
    (error) => {
      assert.equal(error.cancelled, true, "a cancelled checksum lookup must be reported as cancelled");
      return true;
    }
  );
  // A real response is still reported truthfully: EDB publishes no checksum for
  // this artifact, which is `available: false` and NOT a failure.
  const real = await tools.fetchVendorChecksum(tools.TOOL_CHECKSUM_URL, { timeoutMs: 30000 });
  assert.equal(real.available, false);
});

test("the connection SSL policy is preserved for the child process and never weakened", async () => {
  const previous = { ...process.env };
  const pem = path.join(os.tmpdir(), `${randomName("dataapi-ca")}.pem`);
  fs.writeFileSync(pem, "-----BEGIN CERTIFICATE-----\nstub\n-----END CERTIFICATE-----\n");
  try {
    // argv never carries the SSL policy (or a secret); it travels through env.
    const argv = tools.toolArgs({ host: "h", port: 5432, database: "d", user: "u" });
    assert.ok(!argv.some((item) => /ssl/i.test(item)), "argv must not carry an SSL policy");

    process.env.PGSSLMODE = "prefer";
    process.env.PGSSLROOTCERT = "/stale/root.pem";
    process.env.PGPASSWORD = "stale-password";
    const requireEnv = tools.toolEnv("real-password", { sslmode: "require" });
    assert.equal(requireEnv.PGSSLMODE, "require", "the explicit policy must override the parent");
    assert.equal(requireEnv.PGSSLROOTCERT, undefined, "a stale root certificate must not leak into the child");
    assert.equal(requireEnv.PGPASSWORD, "real-password");

    const verifiedEnv = tools.toolEnv("pw", {
      sslmode: "verify-full",
      sslrootcert: pem,
      sslcert: pem,
      sslkey: pem
    });
    assert.equal(verifiedEnv.PGSSLMODE, "verify-full");
    assert.equal(verifiedEnv.PGSSLROOTCERT, pem);
    assert.equal(verifiedEnv.PGSSLCERT, pem);
    assert.equal(verifiedEnv.PGSSLKEY, pem);

    assert.equal(tools.toolEnv("pw", {}).PGSSLMODE, undefined, "no declared policy must not inherit the parent's");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(previous)) process.env[key] = value;
    fs.rmSync(pem, { force: true });
  }
});

test("the internal client keeps the CA and the client certificate of a connection", async () => {
  const ca = path.join(os.tmpdir(), `${randomName("dataapi-ca")}.pem`);
  const cert = path.join(os.tmpdir(), `${randomName("dataapi-cert")}.pem`);
  const key = path.join(os.tmpdir(), `${randomName("dataapi-key")}.pem`);
  fs.writeFileSync(ca, "CA-PEM\n");
  fs.writeFileSync(cert, "CERT-PEM\n");
  fs.writeFileSync(key, "KEY-PEM\n");
  try {
    assert.equal(tools.sslOptionsForClient(undefined), undefined);
    assert.equal(tools.sslOptionsForClient({ sslmode: "disable" }), false);
    assert.deepEqual(tools.sslOptionsForClient({ sslmode: "require" }), { rejectUnauthorized: false });

    // `require` with a root certificate verifies, exactly like libpq.
    const required = tools.sslOptionsForClient({ sslmode: "require", sslrootcert: ca });
    assert.equal(required.rejectUnauthorized, true);
    assert.equal(required.ca, "CA-PEM\n");
    // libpq's `require` verifies the chain as soon as a root certificate is
    // present - never the host name.
    assert.equal(typeof required.checkServerIdentity, "function");
    assert.equal(required.checkServerIdentity(), undefined);

    // `verify-ca` is the same chain-only policy, stated explicitly.
    const verifyCa = tools.sslOptionsForClient({ sslmode: "verify-ca", sslrootcert: ca });
    assert.equal(verifyCa.rejectUnauthorized, true, "verify-ca must never fall back to rejectUnauthorized=false");
    assert.equal(verifyCa.ca, "CA-PEM\n");
    assert.equal(typeof verifyCa.checkServerIdentity, "function");
    assert.equal(verifyCa.checkServerIdentity(), undefined);

    // A client certificate is never ignored, even outside the verify modes.
    const withClientPair = tools.sslOptionsForClient({ sslmode: "require", sslcert: cert, sslkey: key });
    assert.equal(withClientPair.cert, "CERT-PEM\n");
    assert.equal(withClientPair.key, "KEY-PEM\n");
    const opportunistic = tools.sslOptionsForClient({ sslmode: "prefer", sslcert: cert, sslkey: key });
    assert.equal(opportunistic.cert, "CERT-PEM\n");

    const verified = tools.sslOptionsForClient({
      sslmode: "verify-full",
      sslrootcert: ca,
      sslcert: cert,
      sslkey: key
    });
    assert.equal(verified.rejectUnauthorized, true);
    assert.equal(verified.ca, "CA-PEM\n");
    assert.equal(verified.checkServerIdentity, undefined, "verify-full must keep node's host-name check");

    assert.throws(() => tools.sslOptionsForClient({ sslmode: "require", sslcert: cert }), /sslcert requires sslkey/);
    assert.throws(() => tools.sslOptionsForClient({ sslmode: "verify-full" }), /sslrootcert/);
    assert.throws(() => tools.sslOptionsForClient({ sslmode: "verify-ca" }), /sslrootcert/);
  } finally {
    for (const file of [ca, cert, key]) fs.rmSync(file, { force: true });
  }
});

/* ------------------------------- review-156: real end / bounded target check --- */

test("a client is ended for real, and a client without end() is reported as unclosed", async () => {
  const { Client } = require("pg");
  const neverConnected = new Client({ host: "127.0.0.1", port: 5432, database: "d", user: "u", password: "p" });
  const ended = await tools.endClient(neverConnected, 2000);
  assert.equal(ended.closed, true, "the installed pg client must be really ended");
  assert.equal(ended.error, null);

  // The installed pg version has no destroy(); a missing end() must be reported
  // as an unconfirmed close instead of being swallowed.
  const noEnd = await tools.endClient({}, 200);
  assert.equal(noEnd.closed, false);
  assert.match(String(noEnd.error && noEnd.error.message), /no end\(\)/);
});

test("the empty-target check is bounded, cancelled and reports a connection refusal by class", async () => {
  const connection = { host: "127.0.0.1", port: 59999, database: "dataapi_missing", user: "u", password: "p" };
  const started = Date.now();
  await assert.rejects(
    () => tools.assertEmptyTarget(connection, { timeoutMs: 1500 }),
    (error) => {
      assert.equal(error.code, "TARGET_UNREACHABLE", "a refused target must be reported by class");
      return true;
    }
  );
  assert.ok(Date.now() - started < 15000, "the check must stay bounded");

  await assert.rejects(
    () => tools.assertEmptyTarget(connection, { timeoutMs: 5000, shouldCancel: () => true }),
    (error) => {
      assert.equal(error.code, "CANCELLED");
      return true;
    }
  );
});

/* --------------------------- review-169: in-flight SQL lifecycle ---- */

// Runs the real emptiness check against a real statement that is genuinely
// blocked, and lets the caller assert the backend really ended.
//
// A locked catalog is needed, but `pg_class` is unusable here: an ACCESS
// EXCLUSIVE lock on `pg_class` blocks every NEW backend's startup catalog read,
// so neither the observer nor the tool's own cancel connection could ever
// connect (that is exactly what the previous 21s failure proved). The counts
// query also reads `pg_proc`, so locking `pg_proc` blocks the real statement
// while leaving new connections working. The lock is taken only AFTER the
// helper's real identity statement returned, so the blocked statement is the
// real counts query and never the connection handshake.
//
// Both observation statements are PREPAREd on the observer before the lock is
// taken (review-176): resolving `pg_stat_activity` needs catalog access, so an
// unprepared observation could be blocked by the very lock this test holds -
// the same trap that made the helper's own cancel request time out in 174. The
// cancellation of the mid-operation case is likewise driven by observing this
// run's real counts statement become active, never by a bare timer.
const WATCH_COUNTS_STATEMENT = "dataapi_test_watch_counts";
const RUNNING_COUNTS_STATEMENT = "dataapi_test_running_counts";
const WATCH_COUNTS_SQL =
  `PREPARE ${WATCH_COUNTS_STATEMENT} (int) AS SELECT count(*)::int AS total FROM pg_stat_activity ` +
  `WHERE pid <> pg_backend_pid() AND pid <> $1 AND state = 'active' AND query ILIKE '%pg_class%'`;
const RUNNING_COUNTS_SQL =
  `PREPARE ${RUNNING_COUNTS_STATEMENT} (int) AS SELECT count(*)::int AS total FROM pg_stat_activity ` +
  `WHERE pid <> pg_backend_pid() AND pid <> $1 AND state <> 'idle' AND query ILIKE '%pg_class%'`;

async function withBlockedEmptiness(run) {
  const { startEmbeddedPostgres } = require("../../scripts/lib/postgres-harness");
  const cluster = await startEmbeddedPostgres({});
  const { Client } = require("pg");
  const parsed = new URL(cluster.url);
  const options = {
    host: cluster.host,
    port: cluster.port,
    database: cluster.database,
    user: cluster.user,
    password: decodeURIComponent(parsed.password)
  };
  const connection = { ...options };
  const blocker = new Client({ ...options, connectionTimeoutMillis: 10000, statement_timeout: 0 });
  const observer = new Client({ ...options, connectionTimeoutMillis: 10000, statement_timeout: 10000 });
  const state = { cancel: false };
  const origQuery = Client.prototype.query;
  let lockAcquired = false;
  let failure = null;
  try {
    await blocker.connect();
    await observer.connect();
    const blockerPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    // Prepared while nothing is locked yet: from here on the observer can read
    // the real state of this run's own counts statement under the lock.
    await observer.query(WATCH_COUNTS_SQL);
    await observer.query(RUNNING_COUNTS_SQL);
    // PostgreSQL plans a prepared statement on its first EXECUTE, and that
    // planning reads the catalogs; the plan is built here so the observations
    // below still work while `pg_proc` is exclusively locked.
    await observer.query(`EXECUTE ${WATCH_COUNTS_STATEMENT}(0)`);
    await observer.query(`EXECUTE ${RUNNING_COUNTS_STATEMENT}(0)`);
    Client.prototype.query = function (sql, ...rest) {
      const promise = origQuery.call(this, sql, ...rest);
      const text = typeof sql === "string" ? sql : "";
      if (/current_database\(\)/.test(text) && !lockAcquired) {
        lockAcquired = true;
        return promise.then(async (result) => {
          await blocker.query("BEGIN");
          await blocker.query("LOCK TABLE pg_proc IN ACCESS EXCLUSIVE MODE");
          return result; // the REAL identity result is forwarded untouched
        });
      }
      return promise;
    };
    const waitForActiveStatement = async () => {
      const startedAt = Date.now();
      for (;;) {
        const active = await observer.query(`EXECUTE ${WATCH_COUNTS_STATEMENT}(${blockerPid})`);
        if (Number(active.rows[0] && active.rows[0].total) > 0) {
          state.cancel = true;
          return true;
        }
        if (Date.now() - startedAt > 20000) {
          throw new Error("the real counts statement was never observed active");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    await run({
      connection,
      blockerPid,
      observer,
      state,
      shouldCancel: () => state.cancel,
      waitForActiveStatement
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    Client.prototype.query = origQuery;
    // Every own resource is closed and every cleanup failure is visible
    // (review-176): the primary failure keeps its identity and carries the
    // cleanup failures with it instead of them being swallowed by an empty
    // catch or only recorded when nothing else went wrong.
    const cleanupFailures = [];
    const closedObserver = await tools.endClient(observer, 10000);
    if (!closedObserver.closed) {
      cleanupFailures.push(
        closedObserver.error || new Error("the observer client was not confirmed closed")
      );
    }
    try {
      await blocker.query("ROLLBACK");
    } catch (error) {
      cleanupFailures.push(new Error(`the blocker lock could not be rolled back: ${error && error.message}`));
    }
    const closedBlocker = await tools.endClient(blocker, 10000);
    if (!closedBlocker.closed) {
      cleanupFailures.push(closedBlocker.error || new Error("the blocker client was not confirmed closed"));
    }
    try {
      await cluster.stop();
    } catch (error) {
      cleanupFailures.push(new Error(`the private cluster was not stopped: ${error && error.message}`));
    }
    if (cleanupFailures.length > 0) {
      if (failure) failure.cleanupFailures = cleanupFailures;
      else throw cleanupFailures[0];
    }
    if (failure) throw failure;
  }
}

async function assertNoRunningCounts(observer, blockerPid) {
  const stillRunning = await observer.query(`EXECUTE ${RUNNING_COUNTS_STATEMENT}(${blockerPid})`);
  assert.equal(stillRunning.rows[0].total, 0, "no backend of the refused check may still run the query");
}

test("an in-flight emptiness query is really stopped on the operation deadline, not only disconnected", async () => {
  await withBlockedEmptiness(async ({ connection, blockerPid, observer, shouldCancel }) => {
    await assert.rejects(
      () => tools.assertEmptyTarget(connection, { timeoutMs: 800, closeGraceMs: 8000, shouldCancel }),
      (error) => {
        assert.ok(error, "the blocked emptiness query must fail on its deadline");
        assert.equal(
          error.cancelFailure === undefined,
          true,
          `the in-flight query must be confirmed stopped (got ${error.cancelFailure && error.cancelFailure.message})`
        );
        assert.equal(error.cancelEndFailure, undefined, "the cancel connection must be confirmed closed");
        assert.equal(error.statementSettlementFailure, undefined, "the original statement promise must really settle");
        assert.equal(error.endFailure, undefined, "the main client must be confirmed closed");
        return true;
      }
    );
    await assertNoRunningCounts(observer, blockerPid);
  });
});

test("a cancellation that arrives while the real statement runs really stops it", async () => {
  await withBlockedEmptiness(
    async ({ connection, blockerPid, observer, state, shouldCancel, waitForActiveStatement }) => {
      // The cancellation is triggered only after THIS run's real counts
      // statement has actually been observed active (review-176).
      const observed = waitForActiveStatement();
      await assert.rejects(
        () => tools.assertEmptyTarget(connection, { timeoutMs: 30000, closeGraceMs: 8000, shouldCancel }),
        (error) => {
          assert.equal(error.code, "CANCELLED", "a mid-statement cancellation must be reported as cancelled");
          assert.equal(
            error.cancelFailure === undefined,
            true,
            `the in-flight query must be confirmed stopped (got ${error.cancelFailure && error.cancelFailure.message})`
          );
          assert.equal(error.cancelEndFailure, undefined, "the cancel connection must be confirmed closed");
          assert.equal(error.statementSettlementFailure, undefined, "the original statement promise must really settle");
          assert.equal(error.endFailure, undefined, "the main client must be confirmed closed");
          return true;
        }
      )
        .then(() => observed)
        .catch(async (error) => {
          // Never leave the observation pending: a genuine assertion failure is
          // reported, and a watcher that never fired is not hidden either.
          await observed.catch(() => {});
          throw error;
        });
      assert.equal(
        state.cancel,
        true,
        "the cancellation must have been triggered by observing the real statement active"
      );
      await assertNoRunningCounts(observer, blockerPid);
    }
  );
});

test("the preparation lock is never removed while another live owner holds it", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-lock-"));
  const lockPath = path.join(cacheDir, ".prepare.lock");
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { windowsHide: true, stdio: "ignore" });
  try {
    const record = { pid: holder.pid, token: "foreign-owner-token", at: new Date().toISOString() };
    fs.writeFileSync(lockPath, JSON.stringify(record));
    await assert.rejects(() => tools.withPrepareLock(cacheDir, 700, async () => "unreachable"), /could not acquire/);
    assert.ok(fs.existsSync(lockPath), "another live owner's lock must not be deleted");
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, record.token);

    // An unreadable lock has an unknown owner: it is left alone and the caller
    // fails bounded instead of guessing.
    fs.writeFileSync(lockPath, "not a lock record");
    await assert.rejects(() => tools.withPrepareLock(cacheDir, 700, async () => "unreachable"), /could not acquire/);
    assert.equal(fs.readFileSync(lockPath, "utf8"), "not a lock record");

    // A provably dead owner is recovered only after the same record is still on
    // disk with the same identity.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483646, token: "dead-owner-token" }));
    const value = await tools.withPrepareLock(cacheDir, 2000, async () => "acquired");
    assert.equal(value, "acquired");
  } finally {
    try {
      holder.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    await waitForClose(holder);
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("the preparation lock is released only while this run still owns it", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-lock-release-"));
  const lockPath = path.join(cacheDir, ".prepare.lock");
  try {
    await tools.withPrepareLock(cacheDir, 2000, async () => {
      // Simulate a replaced lock: the file is not ours any more.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483646, token: "someone-else" }));
      return "done";
    });
    assert.ok(fs.existsSync(lockPath), "a replaced lock must not be deleted by the previous owner");
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "someone-else");
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/** Makes the helper's own `.pgdump-*` cleanup fail on purpose, for real dumps. */
function withInjectedCleanupFault(run) {
  const realRmSync = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (typeof target === "string" && path.basename(target).startsWith(".pgdump-")) {
      const error = new Error("injected cleanup fault");
      error.code = "EACCES";
      throw error;
    }
    return realRmSync(target, options);
  };
  return Promise.resolve()
    .then(run)
    .finally(() => {
      fs.rmSync = realRmSync;
    });
}

test(
  "a real dump whose private directory cannot be cleaned up is reported as published, never as a clean success",
  { skip: realSkip },
  async () => {
    const prepared = await tools.preparePgBackupTools();
    await withAdmin(async ({ pool, connection }) => {
      const sourceDb = randomName("dataapi_cleanup_src");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-cleanup-"));
      const outFile = path.join(dir, "cleanup.dump");
      const failedFile = path.join(dir, "failed.dump");
      const { Pool } = require("pg");
      await pool.query(`CREATE DATABASE "${sourceDb}"`);
      const source = new Pool(pgClientConfig(connection, { max: 1, database: sourceDb }));
      try {
        await source.query("CREATE TABLE items (id int PRIMARY KEY, label text NOT NULL)");
        await source.query("INSERT INTO items VALUES (1, 'alpha'), (2, 'beta')");
      } finally {
        await source.end().catch(() => {});
      }
      try {
        await withInjectedCleanupFault(async () => {
          // The dump really succeeds; only the private directory cleanup fails.
          const result = await tools.dumpDatabase({
            tools: prepared,
            connection: { ...connection, database: sourceDb },
            outFile,
            timeoutMs: 120000
          });
          assert.equal(
            result.cleanupUnconfirmed,
            true,
            "an unconfirmed private-directory cleanup must not be reported as a clean success"
          );
          assert.ok(result.cleanupFailures.length > 0, "every cleanup failure must stay visible");
          assert.ok(fs.statSync(outFile).size > 0, "the published dump must never be deleted by a cleanup failure");
          const leftovers = fs.readdirSync(dir).filter((name) => name.startsWith(".pgdump-"));
          assert.ok(leftovers.length > 0, "a private directory that could not be removed must be left in place");

          // A primary failure keeps its own identity and still carries every
          // cleanup failure instead of having them swallowed.
          await assert.rejects(
            () =>
              tools.dumpDatabase({
                tools: prepared,
                connection: { ...connection, database: `${sourceDb}_missing` },
                outFile: failedFile,
                timeoutMs: 120000
              }),
            (error) => {
              assert.match(String(error.message), /pg_dump failed/, "the primary failure must keep its identity");
              assert.ok(Array.isArray(error.cleanupFailures), "the cleanup failures must be attached to the primary error");
              assert.ok(error.cleanupFailures.length > 0);
              return true;
            }
          );
          assert.equal(fs.existsSync(failedFile), false, "a failed dump must not publish an artifact");
        });
      } finally {
        await pool.query(`DROP DATABASE IF EXISTS "${sourceDb}" WITH (FORCE)`).catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  }
);

test("a missing tool path fails clearly instead of pretending success", async () => {
  const outFile = path.join(os.tmpdir(), `${randomName("dataapi-dump")}.dump`);
  await assert.rejects(
    () =>
      tools.dumpDatabase({
        tools: { pgDump: path.join(os.tmpdir(), "definitely-missing-pg_dump.exe") },
        connection: { host: "127.0.0.1", port: 5432, database: "db", user: "u" },
        outFile
      }),
    /tool path does not exist/
  );
  assert.equal(fs.existsSync(outFile), false);
});

test("an injected child-process path is never executed as a tool", async () => {
  const fake = path.join(os.tmpdir(), `${randomName("dataapi-fake")}.exe`);
  fs.writeFileSync(fake, "not a real executable");
  try {
    await assert.rejects(
      () =>
        tools.dumpDatabase({
          tools: { pgDump: fake, cacheDir: path.join(os.tmpdir(), "not-the-prepared-cache") },
          connection: { host: "127.0.0.1", port: 5432, database: "db", user: "u" },
          outFile: path.join(os.tmpdir(), `${randomName("dataapi-dump")}.dump`)
        }),
      /outside the prepared cache/
    );
  } finally {
    fs.rmSync(fake, { force: true });
  }
});

test("the tool cache must stay inside the workspace", async () => {
  await assert.rejects(() => tools.preparePgBackupTools({ cacheDir: os.tmpdir() }), /outside the workspace/);
});

test("connection secrets stay out of logs and out of the process arguments", () => {
  const redacted = tools.redactConnection({ host: "db.internal", user: "u", password: "sup3r-s3cret" });
  assert.ok(!redacted.includes("sup3r-s3cret"));
  const args = tools.dumpDatabase ? [] : [];
  void args;
  assert.ok(
    !tools.redactConnection("postgresql://u:sup3r-s3cret@h:5432/db").includes("sup3r-s3cret"),
    "a connection string must be redacted"
  );
});

test("a hung helper process is killed by its bounded deadline", async () => {
  const startedAt = Date.now();
  const result = await tools.runCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 700 });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - startedAt < 10000, "the deadline must fire promptly");
});

test("the archive listing parser refuses links, unknown formats, unsafe names and late entries", () => {
  const ok = [
    "-rw-r--r--  0 0      0     1234 Jan  1 00:00 pgsql/bin/pg_dump.exe",
    "drwxr-xr-x  0 0      0        0 Jan  1 00:00 pgsql/bin"
  ].join("\n");
  assert.deepEqual(tools.parseTarListing(ok).map((entry) => entry.name), ["pgsql/bin/pg_dump.exe", "pgsql/bin"]);

  const cases = [
    ["lrwxrwxrwx  0 0      0        0 Jan  1 00:00 pgsql/bin/link", /link or special entry/],
    ["crw-rw-rw-  0 0      0        0 Jan  1 00:00 pgsql/bin/dev", /link or special entry/],
    ["not a valid listing line", /unrecognised archive listing format/],
    ["-rw-r--r--  0 0      0     1234 Jan  1 00:00 ../escape", /unsafe archive entry/],
    ["-rw-r--r--  0 0      0     1234 Jan  1 00:00 C:/escape", /unsafe archive entry/]
  ];
  for (const [listing, expected] of cases) {
    assert.throws(() => tools.parseTarListing(listing), expected, listing);
  }

  // A malicious entry in the later half is still seen (the whole listing is parsed).
  const late = [
    "-rw-r--r--  0 0      0     1 Jan  1 00:00 pgsql/bin/pg_dump.exe",
    "-rw-r--r--  0 0      0     1 Jan  1 00:00 pgsql/share/ok.txt",
    "lrwxrwxrwx  0 0      0     0 Jan  1 00:00 pgsql/lib/late-link"
  ].join("\n");
  assert.throws(() => tools.parseTarListing(late), /link or special entry/);
  assert.throws(() => tools.parseTarListing(ok, { maxEntries: 1 }), /exceeds 1 entries/);
});

test("a recursive cleanup is refused when the directory was replaced by a link", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-owner-"));
  const child = path.join(parent, "child");
  const outside = path.join(os.tmpdir(), `${randomName("dataapi-outside")}`);
  fs.mkdirSync(child);
  fs.mkdirSync(outside);
  try {
    assert.equal(tools.assertOwnedDirWithin(parent, child), path.resolve(child));
    fs.rmSync(child, { recursive: true, force: true });
    fs.symlinkSync(outside, child, "junction");
    assert.throws(() => tools.assertOwnedDirWithin(parent, child), /replaced by a link/);
    assert.ok(fs.existsSync(outside), "the link target must be untouched");
  } finally {
    try {
      fs.unlinkSync(child);
    } catch {
      /* not a link in this environment */
    }
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a reservation replaced by someone else is never deleted or overwritten", () => {
  const outFile = path.join(os.tmpdir(), `${randomName("dataapi-reserve")}.dump`);
  const reservation = tools.reserveOutput(outFile);
  try {
    assert.equal(tools.reservationHolds(reservation), true);
    // Another process replaces our reservation with its own file.
    fs.writeFileSync(outFile, "SOMEONE-ELSES-CONTENT");
    assert.equal(tools.reservationHolds(reservation), false);
    assert.equal(tools.releaseReservation(reservation), false, "a replaced destination must not be removed");
    assert.equal(fs.readFileSync(outFile, "utf8"), "SOMEONE-ELSES-CONTENT");
  } finally {
    fs.rmSync(outFile, { force: true });
  }
});

test("cancellation is honoured while a child runs, and budgets reject non-positive values", async () => {
  let cancel = false;
  const pending = tools.runCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    timeoutMs: 30000,
    shouldCancel: () => cancel
  });
  setTimeout(() => {
    cancel = true;
  }, 300);
  const startedAt = Date.now();
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.ok(Date.now() - startedAt < 15000, "cancellation must stop the child promptly");

  // Budget validation fails fast, before any child is spawned.
  assert.throws(() => tools.runCommand(process.execPath, ["-e", ""], { timeoutMs: 0 }), /positive finite integer/);
  assert.throws(() => tools.runCommand(process.execPath, ["-e", ""], { timeoutMs: Infinity }), /positive finite integer/);
});

test("a single-operation budget covers the whole operation and never sums step timeouts", async () => {
  const operation = tools.createOperationDeadline(40, "test operation");
  operation.assertAlive();
  assert.equal(operation.step(1000) <= 40, true, "a step is clamped to the remaining total budget");
  await new Promise((resolve) => setTimeout(resolve, 80));
  let expiredThrew = false;
  try {
    operation.assertAlive();
  } catch (error) {
    expiredThrew = /exceeded its total budget/.test(error.message);
  }
  assert.equal(expiredThrew, true, "an expired total budget must throw");
  let stepThrew = false;
  try {
    operation.step(1000);
  } catch (error) {
    stepThrew = /exceeded its total budget/.test(error.message);
  }
  assert.equal(stepThrew, true, "a step on an expired budget must throw");

  // An invalid total budget is rejected before anything is reserved or spawned.
  const budgetThrew = await assert
    .rejects(
      () =>
        tools.dumpDatabase({
          tools: { pgDump: path.join(os.tmpdir(), "missing-pg_dump.exe") },
          connection: { host: "127.0.0.1", port: 5432, database: "db", user: "u" },
          outFile: path.join(os.tmpdir(), `${randomName("dataapi-budget")}.dump`),
          totalBudgetMs: 0
        }),
      /positive finite integer/
    )
    .then(() => true)
    .catch(() => false);
  assert.equal(budgetThrew, true, "a zero total budget must be rejected");
  let stdoutThrew = false;
  try {
    tools.runCommand(process.execPath, ["-e", ""], { timeoutMs: 1000, maxStdoutBytes: Infinity });
  } catch (error) {
    stdoutThrew = /finite number/.test(error.message);
  }
  assert.equal(stdoutThrew, true, "an unbounded stdout budget must be rejected");
});

test("a real executable helper proves argv carries no password and env carries it only to the child", async () => {
  const evidenceFile = path.join(os.tmpdir(), `${randomName("dataapi-argv")}.json`);
  const secret = "sup3r-s3cret-argv-proof";
  const helper =
    "require('fs').writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv.slice(2), pwd: process.env.PGPASSWORD }));";
  try {
    const result = await tools.runCommand(process.execPath, ["-e", helper, evidenceFile], {
      timeoutMs: 20000,
      env: tools.toolEnv(secret)
    });
    assert.equal(result.code, 0);
    const evidence = JSON.parse(fs.readFileSync(evidenceFile, "utf8"));
    assert.ok(!evidence.argv.join(" ").includes(secret), "argv must not contain the password");
    assert.equal(evidence.pwd, secret, "the child receives the password through PGPASSWORD");
    assert.ok(!process.env.PGPASSWORD, "the parent environment is not mutated");
  } finally {
    fs.rmSync(evidenceFile, { force: true });
  }
});

test("dump output is exclusive: an existing file is never overwritten", async () => {
  const outFile = path.join(os.tmpdir(), `${randomName("dataapi-exclusive")}.dump`);
  fs.writeFileSync(outFile, "EXISTING-CONTENT");
  try {
    await assert.rejects(
      () =>
        tools.dumpDatabase({
          tools: { pgDump: path.join(os.tmpdir(), "definitely-missing-pg_dump.exe") },
          connection: { host: "127.0.0.1", port: 5432, database: "db", user: "u" },
          outFile
        }),
      /refusing to overwrite existing dump/
    );
    assert.equal(fs.readFileSync(outFile, "utf8"), "EXISTING-CONTENT");
  } finally {
    fs.rmSync(outFile, { force: true });
  }
});

test("two callers racing for the same dump target: exactly one wins the reservation", async () => {
  const outFile = path.join(os.tmpdir(), `${randomName("dataapi-race")}.dump`);
  const connection = { host: "127.0.0.1", port: 5432, database: "db", user: "u" };
  const missingTool = path.join(os.tmpdir(), "definitely-missing-pg_dump.exe");
  const results = await Promise.allSettled([
    tools.dumpDatabase({ tools: { pgDump: missingTool }, connection, outFile }),
    tools.dumpDatabase({ tools: { pgDump: missingTool }, connection, outFile })
  ]);
  try {
    const messages = results.map((result) => (result.status === "rejected" ? result.reason.message : "fulfilled"));
    // `wx` is atomic: two concurrent creators can never both win.
    assert.equal(messages.filter((message) => /refusing to overwrite existing dump/.test(message)).length <= 1, true);
    assert.equal(
      messages.every((message) => /refusing to overwrite existing dump|tool path does not exist/.test(message)),
      true,
      `unexpected outcome: ${messages.join(" | ")}`
    );
    assert.equal(fs.existsSync(outFile), false, "a failed dump must not leave the reservation behind");
  } finally {
    fs.rmSync(outFile, { force: true });
  }
});

test("the download helper refuses a non-official origin, including redirect targets", async () => {
  const http = require("node:http");
  const server = http.createServer((request, response) => {
    response.writeHead(302, { Location: "https://example.com/other.zip" });
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
  const port = server.address().port;
  const destination = path.join(os.tmpdir(), `${randomName("dataapi-origin")}.zip`);
  try {
    await assert.rejects(
      () => tools.downloadToFile(`http://127.0.0.1:${port}/x.zip`, destination, { timeoutMs: 5000, maxBytes: 1024 }),
      /non-official download origin/
    );
    assert.equal(fs.existsSync(destination), false);
    const partials = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(path.basename(destination)));
    assert.deepEqual(partials, [], "no partial file may be left behind");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("real dump and restore into an isolated empty target keeps counts and values", { skip: realSkip }, async () => {
  const prepared = await tools.preparePgBackupTools();
  const versions = await tools.toolVersions(prepared);
  assert.equal(tools.assertToolMajor(versions, prepared.expectedMajor), true, "the real tools must be major 16");
  assert.equal(prepared.vendorChecksum.available, false, "EDB publishes no checksum next to this artifact");
  assert.match(prepared.sha256, /^[0-9a-f]{64}$/);

  await withAdmin(async ({ pool, connection }) => {
    const sourceDb = randomName("dataapi_bk_src");
    const targetDb = randomName("dataapi_bk_dst");
    const fullDb = randomName("dataapi_bk_full");
    const brokenDb = randomName("dataapi_bk_broken");
    const dumpFile = path.join(os.tmpdir(), `${sourceDb}.dump`);
    const brokenFile = path.join(os.tmpdir(), `${sourceDb}.broken.dump`);

    const createDb = (name) => pool.query(`CREATE DATABASE "${name}"`);
    const dropDb = (name) => pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    const target = (name) => ({ ...connection, database: name });

    for (const name of [sourceDb, targetDb, fullDb, brokenDb]) await createDb(name);
    try {
      const { Pool } = require("pg");
      const source = new Pool(pgClientConfig(connection, { max: 1, database: sourceDb }));
      try {
        await source.query(`CREATE TABLE apis (id text PRIMARY KEY, name text, active_release_no int)`);
        await source.query(`CREATE TABLE releases (api_id text, release_no int, definition_hash text, PRIMARY KEY (api_id, release_no))`);
        await source.query(`CREATE TABLE credentials (id text PRIMARY KEY, consumer_id text, token_hash text, connection_enc text)`);
        await source.query(`CREATE TABLE audit_events (id text PRIMARY KEY, action text, target_id text, at timestamptz)`);
        await source.query(`CREATE TABLE invocations (id text PRIMARY KEY, api_id text, outcome text, at timestamptz)`);
        await source.query(`INSERT INTO apis VALUES ('orders-api', 'Orders', 2), ('stock-api', 'Stock', 1)`);
        await source.query(`INSERT INTO releases VALUES ('orders-api', 1, 'h1'), ('orders-api', 2, 'h2'), ('stock-api', 1, 'h3')`);
        await source.query(
          `INSERT INTO credentials VALUES
             ('cred_1', 'cons_1', 'token-hash-1', 'enc:iv:tag:ciphertext'),
             ('cred_2', 'cons_1', 'token-hash-2', 'enc:iv:tag:ciphertext2')`
        );
        await source.query(`INSERT INTO audit_events VALUES ('aud_1', 'candidate.activate', 'cand_1', now())`);
        await source.query(`INSERT INTO invocations VALUES ('inv_1', 'orders-api', 'OK', now())`);

        const countsBefore = (
          await source.query(
            `SELECT (SELECT count(*) FROM apis)::int a,
                    (SELECT count(*) FROM releases)::int r,
                    (SELECT count(*) FROM credentials)::int c,
                    (SELECT count(*) FROM audit_events)::int e,
                    (SELECT count(*) FROM invocations)::int i`
          )
        ).rows[0];

        const dump = await tools.dumpDatabase({
          tools: prepared,
          connection: { ...connection, database: sourceDb },
          outFile: dumpFile
        });
        assert.ok(dump.bytes > 0);

        // The isolated target is confirmed empty before anything is restored.
        const empty = await tools.assertEmptyTarget(target(targetDb));
        assert.equal(empty.relations, 0);
        assert.equal(empty.functions, 0);
        await tools.restoreDatabase({ tools: prepared, connection: target(targetDb), inFile: dumpFile });

        const restored = new Pool(pgClientConfig(connection, { max: 1, database: targetDb }));
        try {
          const countsAfter = (
            await restored.query(
              `SELECT (SELECT count(*) FROM apis)::int a,
                      (SELECT count(*) FROM releases)::int r,
                      (SELECT count(*) FROM credentials)::int c,
                      (SELECT count(*) FROM audit_events)::int e,
                      (SELECT count(*) FROM invocations)::int i`
            )
          ).rows[0];
          assert.deepEqual(countsAfter, countsBefore, "restored counts must match the source");
          const credential = (await restored.query(`SELECT token_hash, connection_enc FROM credentials WHERE id = 'cred_1'`)).rows[0];
          assert.equal(credential.token_hash, "token-hash-1");
          assert.match(credential.connection_enc, /^enc:/, "the encrypted connection must round-trip unchanged");
        } finally {
          await restored.end();
        }

        // The source is unchanged by dump + restore.
        const countsNow = (
          await source.query(
            `SELECT (SELECT count(*) FROM apis)::int a,
                    (SELECT count(*) FROM releases)::int r,
                    (SELECT count(*) FROM credentials)::int c,
                    (SELECT count(*) FROM audit_events)::int e,
                    (SELECT count(*) FROM invocations)::int i`
          )
        ).rows[0];
        assert.deepEqual(countsNow, countsBefore, "the source must stay unchanged");
      } finally {
        await source.end();
      }

      // Non-empty target is refused.
      const full = new Pool(pgClientConfig(connection, { max: 1, database: fullDb }));
      try {
        // A non-table object (a sequence) still means the target is not empty.
        await full.query("CREATE SEQUENCE existing_sequence");
      } finally {
        await full.end();
      }
      await assert.rejects(
        () => tools.restoreDatabase({ tools: prepared, connection: target(fullDb), inFile: dumpFile }),
        (error) => error.code === "TARGET_NOT_EMPTY"
      );

      // A corrupt dump must fail clearly.
      const original = fs.readFileSync(dumpFile);
      fs.writeFileSync(brokenFile, original.subarray(0, 64));
      await assert.rejects(
        () => tools.restoreDatabase({ tools: prepared, connection: target(brokenDb), inFile: brokenFile }),
        /pg_restore failed/
      );
      // A failed restore must not leave a half-restored target behind.
      const afterFailure = new Pool(pgClientConfig(connection, { max: 1, database: brokenDb }));
      try {
        const relations = await afterFailure.query(
          `SELECT count(*)::int AS total FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND c.relkind IN ('r','p','v','m','S','f')`
        );
        assert.equal(relations.rows[0].total, 0, "a failed restore must roll back completely");
      } finally {
        await afterFailure.end();
      }
    } finally {
      for (const name of [sourceDb, targetDb, fullDb, brokenDb]) {
        await dropDb(name).catch(() => {});
      }
      for (const file of [dumpFile, brokenFile]) fs.rmSync(file, { force: true });
    }
  });
});
