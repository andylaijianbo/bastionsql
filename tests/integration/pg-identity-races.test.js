"use strict";

/**
 * Review-135 / review-138 / review-140 acceptance: two real processes racing
 * for the first platform administrator, and two independent PostgreSQL-backed
 * services racing to demote / disable the last two platform administrators.
 *
 * Every scenario runs against a real PostgreSQL server (`npm run test:postgres`
 * or `DATAAPI_TEST_PG_URL`). There is no in-memory substitute: the CLI children
 * are real `node src/cli/bin.js server bootstrap` processes, and the service
 * races use two real stores that take the store's own transaction-scoped
 * advisory lock. Each test owns a random schema, its own temporary directory
 * and drops only its own schema.
 *
 * "Protected" means exactly one racer succeeded and the database still has at
 * least one active platform-admin. Both failing is NOT protection and fails
 * the test.
 *
 * Review-138/140 hardening, all inside this test and its preload:
 *   - a child's spawn `error` and its real `close` are two separate records;
 *     `error` is never accepted as proof of closure (Node really does emit
 *     `close` after ENOENT, so that is observed as its own event);
 *   - a confirmed cleanup `close` after a wait timeout never erases that
 *     timeout: the original timeout is still thrown, with the close outcome
 *     attached;
 *   - every poll/close/drop wait uses a *referenced* bounded timer;
 *   - if the gate is not released the child fails instead of continuing into a
 *     real bootstrap that would hide an unmet barrier;
 *   - the admin pool uses real server `statement_timeout`/`lock_timeout` (a
 *     `Promise.race` alone does not cancel running SQL) plus a bounded outer
 *     deadline and a bounded `end()`;
 *   - a primary failure is preserved while cleanup failures are attached;
 *   - a gate directory is never deleted while an owned child's close is
 *     unconfirmed.
 */

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { createIdentityService } = require("../../src/server/identity");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { CODES, KernelError } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, randomSchemaName } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const SECRET_KEY = "dataapi-integration-test-secret-key";
const PARAM_KEY = "dataapi-integration-param-hash-key-32b";
const URL_ENV = "DATAAPI_STORE_PG_URL";
const CLI_BIN = path.resolve(__dirname, "../../src/cli/bin.js");
const PRELOAD = path.resolve(__dirname, "helpers/identity-race-preload.js");

// The racer gate holds both children at the real bootstrapAdmin() entry point.
// The bound is generous but finite, so a missing sibling can never hang forever.
const GATE_BUDGET_MS = 60000;
// Short budget used only by the gate-failure case, so it fails in about a
// second instead of waiting the full racer budget. The value is a bound, not a
// fabricated proof: the child must still really hit the gate and fail.
const GATE_FAILURE_BUDGET_MS = 1500;
const READY_BUDGET_MS = 45000;
const CLI_EXIT_BUDGET_MS = 60000;
const CHILD_KILL_CLOSE_BUDGET_MS = 15000;

// Admin pool bounds. `ADMIN_STATEMENT_TIMEOUT_MS` is a real server setting that
// cancels the SQL itself; the outer deadline is a margin on top of it, not the
// only thing that stops the work.
const ADMIN_CONNECT_TIMEOUT_MS = 15000;
const ADMIN_STATEMENT_TIMEOUT_MS = 15000;
const ADMIN_LOCK_TIMEOUT_MS = 5000;
const ADMIN_IDLE_TX_TIMEOUT_MS = 15000;
const ADMIN_SQL_DEADLINE_MS = 20000;
const ADMIN_END_BUDGET_MS = 15000;

/** The embedded store's own close budget must stay below this hard bound. */
const STORE_CLOSE_BUDGET_MS = 45000;

function baseEnv(overrides = {}) {
  const env = {
    NODE_ENV: "test",
    DATAAPI_SECRET_KEY: SECRET_KEY,
    DATAAPI_PARAM_HASH_KEY: PARAM_KEY
  };
  delete env.DATAAPI_DEV_INSECURE;
  return { ...env, ...overrides };
}

/**
 * Referenced bounded sleep. The timer is deliberately NOT unref'd: these waits
 * are what keep the test alive while a poll is in progress, so an unreferenced
 * timer could be silently cancelled by an idle event loop.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bounded wait with a referenced timer. On timeout it rejects with a labelled
 * error that optionally carries the preserved `cause`.
 */
async function withDeadline(promise, timeoutMs, label, cause) {
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} did not happen within ${timeoutMs}ms`);
      error.timedOut = true;
      if (cause !== undefined) error.cause = cause;
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitForFile(filePath, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await sleep(25);
  }
  throw new Error(`${label} was not observed within ${timeoutMs}ms`);
}

function describeError(error) {
  return error && error.stack ? error.stack : String(error);
}

function jsonPayload(record) {
  try {
    return JSON.parse(record.stdout.trim());
  } catch {
    return null;
  }
}

function recordText(record) {
  return `${record.stdout}${record.stderr}`;
}

/**
 * Spawns one real child process and observes its end as two separate records.
 *
 * The spawn `error` (for example ENOENT) and the real `close` are independent
 * events. A spawn failure still produces a real close in Node, so this helper
 * records both with their arrival order and never lets the error resolve the
 * close contract.
 */
function spawnObserved(command, args, options) {
  const child = spawn(command, args, options);
  let stdout = "";
  let stderr = "";
  if (child.stdout) {
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
  }
  if (child.stderr) {
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
  }

  const observation = { errorOrder: 0, closeOrder: 0 };
  let errorSeen = null;
  let closeSeen = null;
  let sequence = 0;
  let resolveError = null;
  const errorPromise = new Promise((resolve) => {
    resolveError = resolve;
  });
  let resolveClose = null;
  const closePromise = new Promise((resolve) => {
    resolveClose = resolve;
  });

  child.once("error", (error) => {
    sequence += 1;
    observation.errorOrder = sequence;
    errorSeen = error;
    resolveError(error);
  });
  child.once("close", (code, signal) => {
    sequence += 1;
    observation.closeOrder = sequence;
    closeSeen = { code, signal };
    resolveClose({ code, signal });
  });

  return {
    command,
    child,
    // Only a real `close` event notifies this promise.
    close: closePromise,
    // Only a real `error` event notifies this promise.
    error: errorPromise,
    read: () => ({ stdout, stderr }),
    get spawnError() {
      return errorSeen;
    },
    get closeRecord() {
      return closeSeen;
    },
    get hasClosed() {
      return closeSeen !== null;
    },
    observation
  };
}

/**
 * Waits for a real close. On timeout, only this handle's own child is killed
 * and the real close is awaited once more within a bounded grace. The original
 * timeout is the primary failure in every outcome:
 *   - a confirmed cleanup close is attached, never returned as success;
 *   - an unconfirmed cleanup close is attached as a second failure.
 */
async function waitForRealClose(handle, timeoutMs, label) {
  try {
    return await withDeadline(handle.close, timeoutMs, `${label} close`);
  } catch (timeoutError) {
    if (handle.spawnError) timeoutError.spawnError = handle.spawnError;
    try {
      if (!handle.hasClosed && handle.child.exitCode === null && handle.child.signalCode === null) {
        handle.child.kill();
      }
    } catch (killError) {
      timeoutError.killError = killError;
    }
    let closeRecord = null;
    let confirmationError = null;
    try {
      closeRecord = await withDeadline(
        handle.close,
        CHILD_KILL_CLOSE_BUDGET_MS,
        `${label} forced close`,
        timeoutError
      );
    } catch (error) {
      confirmationError = error;
    }
    // A confirmed cleanup close must never be returned as success: the original
    // timeout stays the primary failure and the confirmed close is attached.
    const error = new AggregateError(
      confirmationError ? [timeoutError, confirmationError] : [timeoutError],
      confirmationError
        ? `${label} close was not confirmed within ${timeoutMs}ms (primary timeout preserved)`
        : `${label} timed out after ${timeoutMs}ms; the forced close was confirmed afterwards (primary timeout preserved)`,
      { cause: timeoutError }
    );
    error.primaryError = timeoutError;
    if (closeRecord) error.confirmedClose = closeRecord;
    if (confirmationError) error.confirmationError = confirmationError;
    throw error;
  }
}

/**
 * Spawn one real CLI child that runs `server bootstrap` behind the racer gate.
 * `env` carries the fixture values a child must not print, so the assertions
 * can prove they never leak.
 */
function runRaceCli({ args, raceDir, role, env, gateMs = GATE_BUDGET_MS }) {
  const childEnv = {
    ...env,
    DATAAPI_RACE_DIR: raceDir,
    DATAAPI_RACE_ROLE: role,
    DATAAPI_RACE_GATE_MS: String(gateMs)
  };
  const handle = spawnObserved(process.execPath, ["-r", PRELOAD, CLI_BIN, ...args], {
    cwd: path.resolve(__dirname, "../.."),
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  handle.role = role;
  return handle;
}

/** Idempotent owner of the racer gate directory. */
function createGate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-race-"));
  return {
    dir,
    release() {
      const gate = path.join(dir, "gate");
      if (!fs.existsSync(gate)) fs.writeFileSync(gate, "released", "utf8");
    },
    remove() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}

/**
 * Admin pool used only by the test for schema checks/cleanup. Real server-side
 * statement/lock/idle-transaction timeouts are configured on every connection,
 * so a running statement is genuinely cancelled instead of only being abandoned
 * by an outer promise race.
 */
function createAdminPool(max = 4) {
  const { Pool } = require("pg");
  const pool = new Pool(
    pgClientConfig(connection, {
      max,
      connectionTimeoutMillis: ADMIN_CONNECT_TIMEOUT_MS,
      idleTimeoutMillis: 5000,
      statement_timeout: ADMIN_STATEMENT_TIMEOUT_MS,
      lock_timeout: ADMIN_LOCK_TIMEOUT_MS,
      idle_in_transaction_session_timeout: ADMIN_IDLE_TX_TIMEOUT_MS,
      application_name: "dataapi-identity-race-admin"
    })
  );
  return pool;
}

/**
 * Bounded admin SQL. The server cancels the statement itself at
 * `statement_timeout`; the outer deadline is only a margin so a lost network
 * reply cannot make the test wait forever.
 */
function queryBounded(pool, text, params, label) {
  return withDeadline(pool.query(text, params), ADMIN_SQL_DEADLINE_MS, label);
}

async function createSchema(pool, name) {
  await queryBounded(pool, `CREATE SCHEMA "${name}"`, [], "create schema");
}

async function dropSchema(pool, name) {
  await queryBounded(pool, `DROP SCHEMA IF EXISTS "${name}" CASCADE`, [], "drop schema");
}

async function endBounded(pool, label) {
  await withDeadline(pool.end(), ADMIN_END_BUDGET_MS, label);
}

/**
 * One freshly created random schema with a bounded admin pool for the whole
 * test. The schema is dropped after the body and both cleanup steps are
 * bounded and reported. A primary failure is preserved: cleanup failures are
 * attached, never thrown over it.
 */
async function withRaceFixture(prefix, run) {
  const adminPool = createAdminPool();
  const schema = randomSchemaName(prefix);
  let schemaCreated = false;
  let mainError;
  const cleanupErrors = [];
  try {
    await createSchema(adminPool, schema);
    schemaCreated = true;
    return await run({ schema, adminPool, cleanupErrors });
  } catch (error) {
    mainError = error;
    throw error;
  } finally {
    const collect = async (label, action) => {
      try {
        await action();
      } catch (error) {
        cleanupErrors.push(new Error(`${label}: ${describeError(error)}`, { cause: error }));
      }
    };
    if (schemaCreated) {
      await collect(`drop schema ${schema}`, () => dropSchema(adminPool, schema));
    }
    await collect("end admin pool", () => endBounded(adminPool, "end admin pool"));
    if (cleanupErrors.length > 0) {
      if (mainError !== undefined && mainError !== null) {
        mainError.cleanupErrors = cleanupErrors;
        console.error(`[race-fixture] cleanup failed for schema ${schema}: ${cleanupErrors.map(describeError).join("; ")}`);
      } else {
        throw new AggregateError(cleanupErrors, `cleanup failed for schema ${schema}`);
      }
    }
  }
}

/**
 * Two independent real stores/services over one schema, plus their bounded
 * shutdown. A body primary error is never replaced by a close failure.
 */
async function withTwoServiceStores(schema, run) {
  const storeBase = { schema, ...pgClientConfig(connection, { max: 4 }) };
  const stores = [];
  const cleanupErrors = [];
  const closeStores = async () => {
    for (const store of stores) {
      try {
        await withDeadline(store.close(), STORE_CLOSE_BUDGET_MS, "store close");
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  };

  let mainError;
  let result;
  try {
    const storeA = createPostgresStore(storeBase);
    stores.push(storeA);
    const storeB = createPostgresStore(storeBase);
    stores.push(storeB);
    await Promise.all([
      withDeadline(storeA.ready, STORE_CLOSE_BUDGET_MS, "store A ready"),
      withDeadline(storeB.ready, STORE_CLOSE_BUDGET_MS, "store B ready")
    ]);
    result = await run({
      storeA,
      storeB,
      serviceA: createIdentityService(storeA),
      serviceB: createIdentityService(storeB)
    });
  } catch (error) {
    mainError = error;
  }

  await closeStores();
  if (mainError !== undefined && mainError !== null) {
    if (cleanupErrors.length > 0) mainError.cleanupErrors = cleanupErrors;
    throw mainError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "closing the race stores failed");
  }
  return result;
}

async function settle(service, id, patch, actor) {
  return service.updateAccount(id, patch, actor).then(
    (value) => ({ id, status: "fulfilled", value }),
    (error) => ({ id, status: "rejected", error })
  );
}

test("two real CLI bootstraps racing on an empty schema create exactly one initial admin", { timeout: 180000 }, async () => {
  const gate = createGate();
  const handles = [];
  const cleanupErrors = [];
  const adminPool = createAdminPool();
  const schema = randomSchemaName("dataapi_race_boot");
  let schemaCreated = false;
  let mainError;

  try {
    await createSchema(adminPool, schema);
    schemaCreated = true;
    const configFile = path.join(gate.dir, "server.yaml");
    fs.writeFileSync(
      configFile,
      ["store:", "  type: postgres", `  schema: ${schema}`, "  max: 4", ""].join("\n")
    );
    const cliEnv = baseEnv({ [URL_ENV]: connection.url });
    const sharedArgs = ["server", "bootstrap", "--config", configFile, "--json"];

    const childA = runRaceCli({ args: [...sharedArgs, "--admin", "race-admin-a"], raceDir: gate.dir, role: "a", env: cliEnv });
    const childB = runRaceCli({ args: [...sharedArgs, "--admin", "race-admin-b"], raceDir: gate.dir, role: "b", env: cliEnv });
    handles.push(childA, childB);

    await waitForFile(path.join(gate.dir, "a.ready"), READY_BUDGET_MS, "child A ready marker");
    await waitForFile(path.join(gate.dir, "b.ready"), READY_BUDGET_MS, "child B ready marker");

    // Two distinct real processes must be alive before the gate opens.
    assert.notEqual(childA.child.pid, childB.child.pid, "the two racers must be different processes");
    assert.ok(childA.child.pid > 0 && childB.child.pid > 0, "both racers must have a pid");
    for (const handle of handles) {
      assert.equal(handle.spawnError, null, `${handle.role} must not have a spawn error`);
      assert.equal(handle.hasClosed, false, `${handle.role} must still be running behind the gate`);
    }

    // Start observing each real close before the gate opens so no result is
    // ever reconstructed from a later event.
    const closes = {
      a: waitForRealClose(childA, CLI_EXIT_BUDGET_MS, "child A"),
      b: waitForRealClose(childB, CLI_EXIT_BUDGET_MS, "child B")
    };
    gate.release();
    const exitA = await closes.a;
    const exitB = await closes.b;

    for (const handle of handles) {
      await waitForFile(path.join(gate.dir, `${handle.role}.entered`), 5000, `${handle.role} entry marker`);
    }
    assert.equal(
      handles.some((handle) => fs.existsSync(path.join(gate.dir, `${handle.role}.gate-timeout`))),
      false,
      "the gate must be released within the bound; a gate timeout must not continue a real bootstrap"
    );

    const results = [
      { handle: childA, exit: exitA, payload: jsonPayload(childA.read()) },
      { handle: childB, exit: exitB, payload: jsonPayload(childB.read()) }
    ];
    for (const result of results) {
      assert.equal(result.exit.signal, null, `${result.handle.role} must close naturally`);
      assert.ok(Number.isInteger(result.exit.code), `${result.handle.role} must report an exit code`);
      assert.equal(result.handle.hasClosed, true, `${result.handle.role} must have a recorded real close`);
      assert.equal(result.handle.spawnError, null, `${result.handle.role} must not have a spawn error`);
    }

    const winners = results.filter((result) => result.exit.code === 0);
    const losers = results.filter((result) => result.exit.code !== 0);
    assert.equal(winners.length, 1, `exactly one bootstrap must succeed, saw ${winners.length}`);
    assert.equal(losers.length, 1, `exactly one bootstrap must fail, saw ${losers.length}`);

    const winner = winners[0];
    const loser = losers[0];
    assert.equal(winner.payload && winner.payload.account && winner.payload.account.id, `race-admin-${winner.handle.role}`);
    assert.equal(typeof (winner.payload && winner.payload.rawToken), "string", "the winner must return its one-time token");
    assert.ok(winner.payload.rawToken.startsWith("dpat_"), "the winner token must be a real author token");

    const loserText = recordText(loser.handle.read());
    assert.equal(loser.payload && loser.payload.code, CODES.SQLAPI_FORBIDDEN, "the loser must fail with the bootstrap contract error");
    assert.equal(loser.payload && loser.payload.rawToken, undefined, "the loser must never return a token");
    assert.equal(loserText.includes(winner.payload.rawToken), false, "the loser must never echo the winner token");
    assert.equal(loserText.includes("dpat_"), false, "the loser must never print any author token");
    assert.equal(loserText.includes(connection.url), false, "no connection URL may leak");
    assert.equal(loserText.includes(connection.password), false, "no connection password may leak");

    const accounts = await queryBounded(
      adminPool,
      `SELECT id, roles, status FROM "${schema}".accounts ORDER BY id`,
      [],
      "read accounts"
    );
    assert.equal(accounts.rowCount, 1, "exactly one account must exist");
    assert.equal(accounts.rows[0].id, `race-admin-${winner.handle.role}`);
    assert.deepEqual(accounts.rows[0].roles, [ROLES.PLATFORM_ADMIN]);
    assert.equal(accounts.rows[0].status, "active");

    const tokens = await queryBounded(
      adminPool,
      `SELECT account_id, revoked_at FROM "${schema}".author_tokens`,
      [],
      "read author tokens"
    );
    assert.equal(tokens.rowCount, 1, "exactly one author token must exist");
    assert.equal(tokens.rows[0].account_id, accounts.rows[0].id);
    assert.equal(tokens.rows[0].revoked_at, null);

    const bootAudits = await queryBounded(
      adminPool,
      `SELECT target_id, action FROM "${schema}".audit_events WHERE action = 'account.bootstrap'`,
      [],
      "read bootstrap audits"
    );
    assert.equal(bootAudits.rowCount, 1, "exactly one successful bootstrap audit event must exist");
    assert.equal(bootAudits.rows[0].target_id, accounts.rows[0].id);
    const partialAudits = await queryBounded(
      adminPool,
      `SELECT count(*)::int AS total FROM "${schema}".audit_events WHERE action = 'account.create'`,
      [],
      "read partial audits"
    );
    assert.equal(partialAudits.rows[0].total, 0, "the loser must not leave a partial account.create audit");
  } catch (error) {
    mainError = error;
    throw error;
  } finally {
    const notClosed = [];
    gate.release();
    for (const handle of handles) {
      if (handle.hasClosed) continue;
      try {
        if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill();
      } catch (error) {
        cleanupErrors.push(new Error(`kill ${handle.role}: ${describeError(error)}`, { cause: error }));
        notClosed.push(handle);
        continue;
      }
      try {
        await withDeadline(handle.close, CHILD_KILL_CLOSE_BUDGET_MS, `${handle.role} cleanup close`);
      } catch (error) {
        cleanupErrors.push(new Error(`${handle.role} cleanup close: ${describeError(error)}`, { cause: error }));
        notClosed.push(handle);
      }
    }

    // A gate directory and the schema are never dropped while an owned child's
    // close is unconfirmed: either may still be in use by that process. The
    // parent's own admin pool, however, is always closed on every path: a
    // sibling's unconfirmed close must not leak this process's own connections.
    if (notClosed.length === 0) {
      try {
        if (schemaCreated) await dropSchema(adminPool, schema);
      } catch (error) {
        cleanupErrors.push(new Error(`drop schema ${schema}: ${describeError(error)}`, { cause: error }));
      }
      try {
        gate.remove();
      } catch (error) {
        cleanupErrors.push(new Error(`remove gate dir: ${describeError(error)}`, { cause: error }));
      }
    } else {
      console.error(
        `[race-fixture] keeping gate dir ${gate.dir}; child close unconfirmed for: ${notClosed
          .map((handle) => handle.role)
          .join(", ")}`
      );
    }
    // Always bounded-close the parent's own admin pool, even when another
    // child's close could not be confirmed.
    try {
      await endBounded(adminPool, "end admin pool");
    } catch (error) {
      cleanupErrors.push(new Error(`end admin pool: ${describeError(error)}`, { cause: error }));
    }

    if (cleanupErrors.length > 0) {
      if (mainError !== undefined && mainError !== null) {
        mainError.cleanupErrors = cleanupErrors;
        console.error(`[race-fixture] cleanup failed: ${cleanupErrors.map(describeError).join("; ")}`);
      } else {
        throw new AggregateError(cleanupErrors, "cleanup failed for the CLI race");
      }
    }
  }
});

test("two independent stores racing to demote the last two admins demote exactly one", { timeout: 120000 }, async () => {
  const ids = ["race-demote-a", "race-demote-b"];
  await withRaceFixture("dataapi_race_demote", async ({ schema }) => {
    await withTwoServiceStores(schema, async ({ storeA, storeB, serviceA, serviceB }) => {
      const actor = { id: "race-operator", roles: [ROLES.PLATFORM_ADMIN], team: "platform" };
      for (const id of ids) {
        await serviceA.createAccount({ id, name: id, roles: [ROLES.PLATFORM_ADMIN], team: "platform", actor });
      }

      const attempts = await Promise.all([
        settle(serviceA, ids[0], { roles: [ROLES.DEVELOPER_OWNER] }, actor),
        settle(serviceB, ids[1], { roles: [ROLES.DEVELOPER_OWNER] }, actor)
      ]);
      const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
      const losers = attempts.filter((attempt) => attempt.status === "rejected");
      assert.equal(winners.length, 1, "exactly one demotion must succeed; both failing is not protection");
      assert.equal(losers.length, 1, "exactly one demotion must be refused");

      const loser = losers[0];
      assert.equal(loser.error instanceof KernelError, true, "the refused demotion must be a KernelError");
      assert.equal(loser.error.code, CODES.SQLAPI_FORBIDDEN, "the refused demotion must use the published contract error");

      const accounts = {};
      for (const id of ids) accounts[id] = await storeA.accounts.get(id);
      const activeAdmins = ids.filter(
        (id) => accounts[id].status === "active" && (accounts[id].roles || []).includes(ROLES.PLATFORM_ADMIN)
      );
      assert.equal(activeAdmins.length, 1, "exactly one active platform-admin must remain");
      assert.equal(accounts[loser.id].roles.includes(ROLES.PLATFORM_ADMIN), true, "the refused account must keep its role");
      assert.equal(accounts[loser.id].status, "active", "the refused account must stay active");

      const updates = await storeA.auditEvents.list({ action: "account.update", limit: 1000 });
      assert.equal(updates.length, 1, "only the successful demotion may be audited");
      assert.equal(updates[0].targetId, winners[0].id);
    });
  });
});

test("two independent stores racing to disable the last two admins disable exactly one", { timeout: 120000 }, async () => {
  const ids = ["race-disable-a", "race-disable-b"];
  await withRaceFixture("dataapi_race_disable", async ({ schema }) => {
    await withTwoServiceStores(schema, async ({ storeA, storeB, serviceA, serviceB }) => {
      const actor = { id: "race-operator", roles: [ROLES.PLATFORM_ADMIN], team: "platform" };
      for (const id of ids) {
        await serviceA.createAccount({ id, name: id, roles: [ROLES.PLATFORM_ADMIN], team: "platform", actor });
        await serviceA.issueAuthorToken({ accountId: id, name: `token-${id}`, actor });
      }

      const attempts = await Promise.all([
        settle(serviceA, ids[0], { status: "disabled" }, actor),
        settle(serviceB, ids[1], { status: "disabled" }, actor)
      ]);
      const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
      const losers = attempts.filter((attempt) => attempt.status === "rejected");
      assert.equal(winners.length, 1, "exactly one disable must succeed; both failing is not protection");
      assert.equal(losers.length, 1, "exactly one disable must be refused");

      const loser = losers[0];
      assert.equal(loser.error instanceof KernelError, true, "the refused disable must be a KernelError");
      assert.equal(loser.error.code, CODES.SQLAPI_FORBIDDEN, "the refused disable must use the published contract error");

      const accounts = {};
      for (const id of ids) accounts[id] = await storeA.accounts.get(id);
      const activeAdmins = ids.filter(
        (id) => accounts[id].status === "active" && (accounts[id].roles || []).includes(ROLES.PLATFORM_ADMIN)
      );
      assert.equal(activeAdmins.length, 1, "exactly one active platform-admin must remain");
      assert.equal(accounts[loser.id].status, "active", "the refused account must stay active");

      const disabledTokens = await storeA.authorTokens.list({ accountId: winners[0].id });
      assert.ok(disabledTokens.length > 0, "the disabled admin must have had a token");
      assert.equal(
        disabledTokens.every((token) => token.revokedAt !== null),
        true,
        "disabling an admin must revoke its token in the same transaction"
      );
      const remainingTokens = await storeA.authorTokens.list({ accountId: loser.id });
      assert.ok(remainingTokens.length > 0, "the surviving admin must still have its token");
      assert.equal(
        remainingTokens.every((token) => token.revokedAt === null),
        true,
        "the refused branch must not revoke the surviving admin's token"
      );

      const updates = await storeA.auditEvents.list({ action: "account.update", limit: 1000 });
      assert.equal(updates.length, 1, "only the successful disable may be audited");
      assert.equal(updates[0].targetId, winners[0].id);
    });
  });
});

test("a real child that cannot spawn records error and close as separate, ordered events", { timeout: 30000 }, async () => {
  const gate = createGate();
  const missingExecutable = path.join(gate.dir, "definitely-not-a-real-node-executable");
  const handle = spawnObserved(missingExecutable, ["server", "bootstrap"], {
    cwd: path.resolve(__dirname, "../.."),
    env: { ...process.env, DATAAPI_RACE_DIR: gate.dir, DATAAPI_RACE_ROLE: "missing" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  let assertionError = null;
  try {
    // Observe both real events independently and in real order. A spawn
    // failure still produces a real close in Node, so a close is expected, not
    // faked away.
    const error = await withDeadline(handle.error, 10000, "missing child spawn error");
    assert.equal(error.code, "ENOENT", "a missing own executable must surface as ENOENT");
    // The error event is not the close: at this point the close record is set
    // only if a real close already arrived, and it is a separate field.
    assert.equal(
      handle.observation.errorOrder > 0,
      true,
      "the error event must have a real arrival order"
    );

    const close = await withDeadline(handle.close, 10000, "missing child real close");
    assert.ok(close, "a real close must be observed for a spawn failure");
    assert.equal(typeof close.code, "number", "the real close must carry a numeric code");
    assert.equal(handle.hasClosed, true, "the close record must be set by the real close event");
    assert.deepEqual(handle.closeRecord, close, "the close record must match the observed close");
    assert.equal(handle.observation.closeOrder > 0, true, "the close event must have a real arrival order");
    assert.ok(
      handle.observation.errorOrder < handle.observation.closeOrder,
      "the error must be observed before the real close, and neither may be simulated"
    );
    assert.equal(handle.spawnError, error, "the spawn error must be recorded separately from the close");

    // Only after the real close is confirmed is it safe to remove this test's
    // own directory.
    gate.remove();
    assert.equal(fs.existsSync(gate.dir), false, "the gate dir may be removed only after a confirmed close");
  } catch (error) {
    assertionError = error;
  } finally {
    // Strictly require a confirmed real close before removing the directory.
    // If a wait failed before the close was recorded, the directory is kept and
    // the unknown closure is reported instead of deleting the directory a child
    // may still be using.
    if (handle.hasClosed) {
      try {
        if (fs.existsSync(gate.dir)) gate.remove();
      } catch (cleanupError) {
        if (assertionError) assertionError.cleanupErrors = [cleanupError];
        else assertionError = cleanupError;
      }
    } else {
      const kept = new Error(
        `kept gate dir ${gate.dir}: the child close was not confirmed, so the directory is not removed`
      );
      console.error(`[race-fixture] ${kept.message}`);
      if (assertionError) {
        assertionError.cleanupErrors = [kept];
      } else {
        assertionError = kept;
      }
    }
  }
  if (assertionError) throw assertionError;
});

test("a real CLI whose gate is never released fails through the CLI failure path and closes its store", { timeout: 60000 }, async () => {
  const gate = createGate();
  const adminPool = createAdminPool();
  const schema = randomSchemaName("dataapi_race_gatefail");
  const cleanupErrors = [];
  let schemaCreated = false;
  let handle = null;
  let mainError;

  try {
    await createSchema(adminPool, schema);
    schemaCreated = true;
    const configFile = path.join(gate.dir, "server.yaml");
    fs.writeFileSync(
      configFile,
      ["store:", "  type: postgres", `  schema: ${schema}`, "  max: 4", ""].join("\n")
    );
    const cliEnv = baseEnv({ [URL_ENV]: connection.url });

    // The gate is never released: the child must hit the short bounded gate
    // timeout and fail rather than continue into a real bootstrap.
    handle = runRaceCli({
      args: ["server", "bootstrap", "--config", configFile, "--json", "--admin", "gatefail-admin"],
      raceDir: gate.dir,
      role: "gatefail",
      env: cliEnv,
      gateMs: GATE_FAILURE_BUDGET_MS
    });

    await waitForFile(path.join(gate.dir, "gatefail.ready"), READY_BUDGET_MS, "gatefail ready marker");
    const close = await waitForRealClose(handle, CLI_EXIT_BUDGET_MS, "gatefail child");

    assert.equal(close.signal, null, "the gate-failure CLI must close naturally");
    assert.ok(Number.isInteger(close.code) && close.code !== 0, "the gate-failure CLI must exit non-zero");
    assert.equal(handle.hasClosed, true, "the real close must be recorded for the gate-failure child");
    assert.equal(handle.spawnError, null, "the gate-failure child must have spawned");

    assert.equal(
      fs.existsSync(path.join(gate.dir, "gatefail.gate-timeout")),
      true,
      "the gate timeout must be recorded on the child"
    );
    assert.equal(
      fs.existsSync(path.join(gate.dir, "gatefail.entered")),
      false,
      "the child must not enter the real bootstrap after a gate timeout"
    );
    assert.equal(
      fs.existsSync(path.join(gate.dir, "gatefail.close.called")),
      true,
      "the real CLI failure path must close the store it created"
    );

    const text = recordText(handle.read());
    assert.equal(text.includes("dpat_"), false, "no author token may be printed");
    assert.equal(text.includes(connection.url), false, "no connection URL may leak");
    assert.equal(text.includes(connection.password), false, "no connection password may leak");

    const accounts = await queryBounded(
      adminPool,
      `SELECT count(*)::int AS total FROM "${schema}".accounts`,
      [],
      "read gatefail accounts"
    );
    assert.equal(accounts.rows[0].total, 0, "no account may be created when the gate never releases");
    const tokens = await queryBounded(
      adminPool,
      `SELECT count(*)::int AS total FROM "${schema}".author_tokens`,
      [],
      "read gatefail tokens"
    );
    assert.equal(tokens.rows[0].total, 0, "no author token may be created");
    const audits = await queryBounded(
      adminPool,
      `SELECT count(*)::int AS total FROM "${schema}".audit_events WHERE action = 'account.bootstrap'`,
      [],
      "read gatefail audits"
    );
    assert.equal(audits.rows[0].total, 0, "no successful bootstrap audit may be recorded");
  } catch (error) {
    mainError = error;
    throw error;
  } finally {
    if (handle && !handle.hasClosed) {
      try {
        if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill();
      } catch (error) {
        cleanupErrors.push(new Error(`kill gatefail: ${describeError(error)}`, { cause: error }));
      }
      try {
        await withDeadline(handle.close, CHILD_KILL_CLOSE_BUDGET_MS, "gatefail cleanup close");
      } catch (error) {
        cleanupErrors.push(new Error(`gatefail cleanup close: ${describeError(error)}`, { cause: error }));
      }
    }
    const childClosed = !handle || handle.hasClosed;
    if (childClosed) {
      try {
        if (schemaCreated) await dropSchema(adminPool, schema);
      } catch (error) {
        cleanupErrors.push(new Error(`drop schema ${schema}: ${describeError(error)}`, { cause: error }));
      }
      try {
        gate.remove();
      } catch (error) {
        cleanupErrors.push(new Error(`remove gate dir: ${describeError(error)}`, { cause: error }));
      }
    } else {
      console.error(`[race-fixture] keeping gate dir ${gate.dir}; gate-failure child close unconfirmed`);
    }
    // The parent's own admin pool is always closed, even when the child close
    // could not be confirmed.
    try {
      await endBounded(adminPool, "end admin pool");
    } catch (error) {
      cleanupErrors.push(new Error(`end admin pool: ${describeError(error)}`, { cause: error }));
    }
    if (cleanupErrors.length > 0) {
      if (mainError !== undefined && mainError !== null) {
        mainError.cleanupErrors = cleanupErrors;
        console.error(`[race-fixture] cleanup failed: ${cleanupErrors.map(describeError).join("; ")}`);
      } else {
        throw new AggregateError(cleanupErrors, "cleanup failed for the gate-failure race");
      }
    }
  }
});
