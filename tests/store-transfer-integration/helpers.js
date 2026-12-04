"use strict";

/**
 * review-159/162/164/167/170 private helpers for the formal transfer suite.
 *
 * Only this package's own files. Production, the accepted
 * `tests/store-transfer-fixture/` module and the shared store-tools /
 * integration-PostgreSQL helpers are read-only inputs.
 *
 * One ownership ledger holds every owned server, store, closable (SQLite store
 * and raw connection), management pool, schema, database and temp directory.
 *
 * Close semantics (review-170):
 *   - a pool's real `end()` is called ONCE and its promise is cached; a retry
 *     observes that SAME operation, never re-ends the pool, and never assumes
 *     closure from `pool.ended`/client counts;
 *   - a resource reference is only cleared when its real operation settles
 *     successfully, so a successful retry lifts the block while a real failure
 *     keeps it (and stays in `errors` as history);
 *   - every management pool (standalone `withAdminPool`, schema creation, the
 *     DROP pools, and the rollback-journal SQLite store/quiesce) is registered
 *     at creation;
 *   - if a DROP pool's end is unconfirmed, no further DROP and no directory
 *     removal happens.
 *
 * The shared `withTestSchema`/`makeTempDir`/`cleanupTempDirs` are deliberately
 * NOT used, because their cleanup bypasses this decision.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const { createStudioServer } = require("../../src/server");
const { createSqliteStore } = require("../../src/server/store/sqlite");
const { buildConnectionUrl } = require("../../scripts/lib/postgres-harness");
const { pgClientConfig, randomSchemaName } = require("../integration/helpers/postgres");
const { seed: seedSnapshotSource } = require("../store-snapshot/snapshot-contract");

// The server and the PostgreSQL store close their own resources with an
// internal budget (5000ms and 40000ms); the close bounds below add a bounded
// margin and never enlarge the resources' own budgets. (The DROP statement
// budgets are the one deliberate exception to "one budget for admin SQL", and
// they are explained where they are declared.)
const ADMIN_CONNECT_TIMEOUT_MS = 15000;
const ADMIN_STATEMENT_TIMEOUT_MS = 15000;
const ADMIN_LOCK_TIMEOUT_MS = 5000;
const ADMIN_SQL_BUDGET_MS = 20000;
const ADMIN_END_BUDGET_MS = 15000;
// A DROP is not a trivial admin statement, and the budget that is generous for
// an inventory query is not generous for one. `DROP DATABASE ... WITH (FORCE)`
// terminates and reaps that database's backends and removes its files, so under
// a full parallel suite it legitimately needs longer than a management
// connection needs for everything else. Measured (2026-10-16, full embedded
// suite): `DROP DATABASE dataapi_xfer_src_…` was cancelled by the generic 15s
// statement timeout, and the ledger — correctly — refused to claim the database
// was gone. Only the budget changes: the drop still has to succeed and its pool
// end still has to be confirmed, or the database stays owned.
const ADMIN_DROP_STATEMENT_TIMEOUT_MS = 60000;
// The client deadline stays outside the server's own abort, so a genuinely
// stuck drop is reported as the server's cancellation rather than as an
// unobserved client timeout.
const ADMIN_DROP_BUDGET_MS = 75000;
const SERVER_CLOSE_OUTER_BUDGET_MS = 30000;
const STORE_CLOSE_OUTER_BUDGET_MS = 45000;
// A custom closer (for example the accepted fixture) closes several resources
// in sequence, so its outer bound is the sum of their own bounded budgets.
const CUSTOM_CLOSE_OUTER_BUDGET_MS = 120000;
const HTTP_BUDGET_MS = 30000;
const PRIVATE_TEMP_PREFIX = "dataapi-xfer-private-";

function describeError(error) {
  return error && error.stack ? error.stack : String(error);
}

/**
 * One line naming each distinct failure, for the aggregate message a test
 * reporter actually prints. Each error's own message is already a single
 * `"<label> ... failed: <stack>"` line, so only its first line is kept; repeats
 * collapse so one repeated pool-end timeout does not drown the others.
 */
function summarise(errors) {
  const seen = [];
  for (const error of errors) {
    const line = String(error && error.message ? error.message : error).split("\n")[0].trim();
    if (line && !seen.includes(line)) seen.push(line);
  }
  return seen.join("; ") || "no detail was recorded";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Bounded wait with a referenced timer. */
function withDeadline(promise, timeoutMs, label, cause) {
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} did not complete within ${timeoutMs}ms`);
      error.timedOut = true;
      if (cause !== undefined) error.cause = cause;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function createAdminPool(connection, max = 4, options = {}) {
  const { Pool } = require("pg");
  const statementTimeoutMs = options.statementTimeoutMs || ADMIN_STATEMENT_TIMEOUT_MS;
  return new Pool(
    pgClientConfig(connection, {
      max,
      connectionTimeoutMillis: ADMIN_CONNECT_TIMEOUT_MS,
      statement_timeout: statementTimeoutMs,
      lock_timeout: ADMIN_LOCK_TIMEOUT_MS,
      idle_in_transaction_session_timeout: statementTimeoutMs,
      application_name: "dataapi-transfer-integration"
    })
  );
}

function adminQuery(pool, text, params, label, budgetMs = ADMIN_SQL_BUDGET_MS) {
  return withDeadline(pool.query(text, params), budgetMs, label);
}

/**
 * Admin pool with a bounded SQL budget and a bounded end. When a ledger is
 * supplied the pool is registered at creation, so an unconfirmed end blocks
 * every later DROP/delete.
 */
async function withAdminPool(connection, database, run, options = {}) {
  const ledger = options.ledger || null;
  const label = options.label || "admin pool";
  const pool = ledger ? ledger.adminPool(createAdminPool({ ...connection, database })) : createAdminPool({ ...connection, database });
  let mainError;
  let result;
  try {
    result = await run(pool);
  } catch (error) {
    mainError = error;
  }
  let ended = false;
  if (ledger) {
    ended = await ledger.closePool(pool, label);
  } else {
    try {
      await withDeadline(pool.end(), ADMIN_END_BUDGET_MS, `${label} end`);
      ended = true;
    } catch (error) {
      if (mainError) mainError.adminPoolEndError = error;
      else mainError = error;
    }
  }
  if (mainError) throw mainError;
  if (!ended) throw new Error(`${label} end was not confirmed`);
  return result;
}

function connectionFor(connection, database) {
  return { ...connection, database, url: connectionUrl(connection, database) };
}

function connectionUrl(connection, database) {
  return buildConnectionUrl({
    user: connection.user,
    password: connection.password,
    host: connection.host,
    port: connection.port,
    database
  });
}

function databaseName(prefix = "dataapi_xfer") {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

/** Private temp directory; the ledger decides when it is removed. */
function createPrivateTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${PRIVATE_TEMP_PREFIX}${label}-`));
}

function hashOf(file) {
  return fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
}

function sourceHashes(file) {
  return {
    db: hashOf(file),
    wal: hashOf(`${file}-wal`),
    shm: hashOf(`${file}-shm`),
    journal: hashOf(`${file}-journal`)
  };
}

/** Only durable content counts: `-shm` is live shared memory. */
function durableUnchanged(before, after) {
  return before.db === after.db && before.wal === after.wal && before.journal === after.journal;
}

/**
 * A separate, legitimate rollback-journal SQLite source with the official 13
 * collections. `journal_mode` is read back and REQUIRED to be `delete`, so a
 * native held writer lock really blocks a read (WAL does not).
 *
 * The store and the raw quiesce connection are registered with the ledger at
 * creation when one is supplied. A seed failure keeps its own cleanup errors
 * attached, and an unconfirmed close keeps the source directory (the ledger
 * will not remove it).
 */
async function createRollbackJournalSource(dir, sourceKey, ledger) {
  const file = path.join(dir, "source.sqlite");
  const store = createSqliteStore(file, { secretKey: sourceKey });
  if (ledger) ledger.closable(store, "rollback source store");
  let mainError = null;
  try {
    await seedSnapshotSource(store);
  } catch (error) {
    mainError = error;
  }
  const storeCleanup = [];
  if (ledger) {
    if (!(await ledger.closeClosable(store, "rollback source store"))) {
      storeCleanup.push(new Error("the rollback source store close was not confirmed"));
    }
  } else {
    try {
      await store.close();
    } catch (error) {
      storeCleanup.push(new Error(`rollback source store close failed: ${describeError(error)}`, { cause: error }));
    }
  }
  if (mainError) {
    if (storeCleanup.length > 0) mainError.sourceCleanupErrors = storeCleanup;
    throw mainError;
  }
  if (storeCleanup.length > 0) {
    throw new AggregateError(storeCleanup, "the rollback source store did not close");
  }

  const quiesce = new DatabaseSync(file);
  if (ledger) ledger.closable(quiesce, "rollback quiesce");
  let quiesceError = null;
  try {
    quiesce.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    quiesce.exec("PRAGMA journal_mode = DELETE");
    const row = quiesce.prepare("PRAGMA journal_mode").get();
    const mode = String(Object.values(row)[0]).toLowerCase();
    if (mode !== "delete") {
      throw new Error(`the negative source must be a rollback-journal database, got journal_mode=${mode}`);
    }
  } catch (error) {
    quiesceError = error;
  }
  const quiesceCleanup = [];
  if (ledger) {
    if (!(await ledger.closeClosable(quiesce, "rollback quiesce"))) {
      quiesceCleanup.push(new Error("the rollback quiesce close was not confirmed"));
    }
  } else {
    try {
      quiesce.close();
    } catch (error) {
      quiesceCleanup.push(new Error(`rollback quiesce close failed: ${describeError(error)}`, { cause: error }));
    }
  }
  if (quiesceError) {
    if (quiesceCleanup.length > 0) quiesceError.quiesceCleanupErrors = quiesceCleanup;
    throw quiesceError;
  }
  if (quiesceCleanup.length > 0) {
    throw new AggregateError(quiesceCleanup, "the rollback quiesce did not close");
  }
  return { dir, file, hashes: sourceHashes(file) };
}

async function createDatabase(connection, name, options = {}) {
  await withAdminPool(
    connection,
    connection.database,
    (pool) => adminQuery(pool, `CREATE DATABASE "${name}"`, [], "create database"),
    options
  );
  return name;
}

async function dropDatabase(connection, name, options = {}) {
  if (!name) return;
  await withAdminPool(
    connection,
    connection.database,
    (pool) => adminQuery(pool, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`, [], "drop database"),
    options
  );
}

const USER_NAMESPACE_FILTER = `n.nspname NOT IN ('pg_catalog','information_schema')
          AND n.nspname NOT LIKE 'pg\\_temp%' AND n.nspname NOT LIKE 'pg\\_toast%'`;

/**
 * Complete inventory of every user object in a database: schemas, relations of
 * every kind, routines, user types and non-default extensions. Comparing the
 * whole sorted inventory (not a table count) is what proves a refused restore
 * left no partial structure behind.
 */
async function userObjectInventory(connection, database, options = {}) {
  return withAdminPool(
    connection,
    database,
    async (pool) => {
      const items = [];
      const schemas = await adminQuery(
        pool,
        `SELECT nspname FROM pg_namespace n WHERE ${USER_NAMESPACE_FILTER} ORDER BY nspname`,
        [],
        "inventory schemas"
      );
      for (const row of schemas.rows) items.push(`schema:${row.nspname}`);

      const relations = await adminQuery(
        pool,
        `SELECT n.nspname, c.relname, c.relkind
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE ${USER_NAMESPACE_FILTER} ORDER BY n.nspname, c.relname, c.relkind`,
        [],
        "inventory relations"
      );
      for (const row of relations.rows) items.push(`relation:${row.relkind}:${row.nspname}.${row.relname}`);

      const routines = await adminQuery(
        pool,
        `SELECT n.nspname, p.proname, p.prokind, pg_get_function_identity_arguments(p.oid) AS args
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE ${USER_NAMESPACE_FILTER} ORDER BY n.nspname, p.proname, args`,
        [],
        "inventory routines"
      );
      for (const row of routines.rows) items.push(`routine:${row.prokind}:${row.nspname}.${row.proname}(${row.args})`);

      const types = await adminQuery(
        pool,
        `SELECT n.nspname, t.typname, t.typtype
           FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE ${USER_NAMESPACE_FILTER} AND t.typrelid = 0 ORDER BY n.nspname, t.typname`,
        [],
        "inventory types"
      );
      for (const row of types.rows) items.push(`type:${row.typtype}:${row.nspname}.${row.typname}`);

      const extensions = await adminQuery(
        pool,
        "SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY extname",
        [],
        "inventory extensions"
      );
      for (const row of extensions.rows) items.push(`extension:${row.extname}`);

      return items.sort();
    },
    options
  );
}

async function tableNames(connection, database, schema, options = {}) {
  return withAdminPool(
    connection,
    database,
    async (pool) => {
      const result = await adminQuery(
        pool,
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
        [schema],
        "list target tables"
      );
      return result.rows.map((row) => row.table_name);
    },
    options
  );
}

/** Real existence of a schema, proven through `pg_namespace` (not a table list). */
async function schemaExists(connection, database, schema, options = {}) {
  return withAdminPool(
    connection,
    database,
    async (pool) => {
      const result = await adminQuery(
        pool,
        "SELECT 1 FROM pg_namespace WHERE nspname = $1",
        [schema],
        "schema existence"
      );
      return result.rowCount > 0;
    },
    options
  );
}

/** Every row of one fixture business table, in a stable order. */
async function businessRows(connection, database, schema, table, options = {}) {
  return withAdminPool(
    connection,
    database,
    async (pool) => {
      const result = await adminQuery(pool, `SELECT * FROM "${schema}"."${table}" ORDER BY id`, [], "read business rows");
      return result.rows;
    },
    options
  );
}

/**
 * Opens a real service over an existing store. The server is registered with
 * the ledger BEFORE listen, so a listen failure closes the server this call
 * created even though the caller never received a reference.
 *
 * The service is opened with retention deletion DISABLED
 * (`retention.invocationsDays = 0`, `retention.auditEventsDays = 0`) and the
 * periodic scheduler off (`retentionIntervalMs = 0`). This is a legal config
 * (0 disables the matching purge in production) and is required here because
 * the transfer fixture carries controlled history dated 2026-01-01: the
 * documented initial purge runs on start-up regardless of the interval, and
 * would delete that history before the migration/restore content is verified.
 * It does not replace the real service, the real consumer credential/SQL, the
 * host whitelist, the budgets or this ledger's close rules.
 */
async function openService(ledger, store, allowedHosts) {
  const server = ledger.server(
    createStudioServer({
      store,
      allowedHosts,
      config: { retention: { invocationsDays: 0, auditEventsDays: 0 } },
      retentionIntervalMs: 0
    })
  );
  try {
    const listening = await server.listen(0, "127.0.0.1");
    return { server, url: listening.url };
  } catch (error) {
    const closed = await ledger.closeServer(server, "service that failed to listen");
    if (!closed) {
      throw new AggregateError(
        [error, ...ledger.errors.slice(-1)],
        "the service could not start and its own server did not confirm a close",
        { cause: error }
      );
    }
    throw error;
  }
}

/**
 * One referenced total deadline covers the service request and reading its
 * response body; on expiry this client aborts its own request. No raw token is
 * ever logged.
 */
async function invokeService(url, apiPath, rawSecret, label) {
  const requestLabel = label || "transfer invocation";
  const controller = new AbortController();
  let timer = null;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${requestLabel} did not complete within ${HTTP_BUDGET_MS}ms`);
      error.timedOut = true;
      reject(error);
      controller.abort();
    }, HTTP_BUDGET_MS);
  });
  const work = (async () => {
    const response = await fetch(`${url}/svc${apiPath}`, {
      headers: { Authorization: `Bearer ${rawSecret}` },
      signal: controller.signal
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Holds a real SQLite write lock while `run` executes. The rollback and the
 * holder close are each observed, and neither failure replaces the primary
 * business error.
 */
async function withSqliteHolder(file, run) {
  const holder = new DatabaseSync(file);
  let mainError;
  let result;
  try {
    holder.exec("BEGIN EXCLUSIVE");
    result = await run();
  } catch (error) {
    mainError = error;
  }
  const cleanupErrors = [];
  try {
    holder.exec("ROLLBACK");
  } catch (error) {
    cleanupErrors.push(new Error(`sqlite holder rollback failed: ${describeError(error)}`, { cause: error }));
  }
  try {
    holder.close();
  } catch (error) {
    cleanupErrors.push(new Error(`sqlite holder close failed: ${describeError(error)}`, { cause: error }));
  }
  if (mainError !== undefined && mainError !== null) {
    if (cleanupErrors.length > 0) mainError.holderCleanupErrors = cleanupErrors;
    throw mainError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, "the SQLite holder did not clean up");
  }
  return result;
}

function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Waits for the private worker gate to report that THIS run's real export
 * worker was spawned (`--file` equals the expected source). The record carries
 * the real pid and entry, so it is tied to this run and not to a stray process.
 */
async function waitForWorkerSpawn(gateDir, expectedSource, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = readJsonIfExists(path.join(gateDir, "spawned.json"));
    if (record) {
      if (record.file !== expectedSource) {
        throw new Error("the observed export worker does not read this run's source");
      }
      return record;
    }
    await sleep(10);
  }
  return null;
}

/**
 * Owns the servers, stores, closables, management pools, schemas, databases and
 * temp directories of one test.
 *
 * `pending` holds only the resources that are still open. A successful retry
 * removes the resource and lifts the block; a real failure keeps it pending and
 * stays in `errors` as history. Databases, schemas and directories are only
 * dropped/removed when nothing is pending, and a DROP pool whose end is
 * unconfirmed stops all further drops.
 */
function createLedger(connection, options = {}) {
  // A pool options argument is forwarded so the DROP pools can carry their own
  // statement budget; an injected `makeAdminPool` may ignore it.
  const makeAdminPool = options.makeAdminPool || ((database, poolOptions) => createAdminPool({ ...connection, database }, 4, poolOptions));
  const endBudgetMs = options.adminPoolEndBudgetMs || ADMIN_END_BUDGET_MS;
  const state = {
    custom: [],
    servers: new Set(),
    stores: new Set(),
    pools: new Set(),
    closables: new Map(),
    schemas: new Map(),
    databases: new Set(),
    tempDirs: new Set()
  };
  const errors = [];
  const notes = [];
  // The real end/close operation per resource is called exactly once and cached;
  // a retry observes the SAME operation instead of re-ending it.
  const poolEnds = new WeakMap();
  const closableEnds = new WeakMap();

  function isConfirmed() {
    return (
      state.custom.length === 0 &&
      state.servers.size === 0 &&
      state.stores.size === 0 &&
      state.pools.size === 0 &&
      state.closables.size === 0
    );
  }

  function registerPool(pool) {
    if (pool) state.pools.add(pool);
    return pool;
  }

  async function closeServer(server, label) {
    if (!server) return true;
    try {
      await withDeadline(server.close(), SERVER_CLOSE_OUTER_BUDGET_MS, `${label} close`);
      state.servers.delete(server);
      return true;
    } catch (error) {
      errors.push(new Error(`${label} close failed: ${describeError(error)}`, { cause: error }));
      return false;
    }
  }

  async function closeStore(store, label) {
    if (!store) return true;
    try {
      await withDeadline(store.close(), STORE_CLOSE_OUTER_BUDGET_MS, `${label} close`);
      state.stores.delete(store);
      return true;
    } catch (error) {
      errors.push(new Error(`${label} close failed: ${describeError(error)}`, { cause: error }));
      return false;
    }
  }

  /**
   * Closes a registered management pool by observing its ONE real `end()`
   * operation. A bounded wait that expires does not end the pool again and does
   * not assume closure from counters: the retry awaits the same operation.
   */
  async function closePool(pool, label) {
    if (!pool) return true;
    let ending = poolEnds.get(pool);
    if (!ending) {
      ending = Promise.resolve().then(() => pool.end());
      ending.catch(() => {});
      poolEnds.set(pool, ending);
    }
    try {
      await withDeadline(ending, endBudgetMs, `${label} end`);
      state.pools.delete(pool);
      return true;
    } catch (error) {
      errors.push(new Error(`${label} end failed: ${describeError(error)}`, { cause: error }));
      return false;
    }
  }

  async function closeClosable(obj, label) {
    if (!obj) return true;
    let closing = closableEnds.get(obj);
    if (!closing) {
      closing = Promise.resolve().then(() => obj.close());
      closing.catch(() => {});
      closableEnds.set(obj, closing);
    }
    try {
      await withDeadline(closing, STORE_CLOSE_OUTER_BUDGET_MS, `${label} close`);
      state.closables.delete(obj);
      return true;
    } catch (error) {
      errors.push(new Error(`${label} close failed: ${describeError(error)}`, { cause: error }));
      return false;
    }
  }

  /**
   * The management pool one DROP runs on. A DROP is not a trivial admin
   * statement: `DROP DATABASE ... WITH (FORCE)` terminates and reaps the
   * database's backends and removes its files, so it is given its own budget
   * instead of the budget a management connection needs for everything else —
   * see `ADMIN_DROP_STATEMENT_TIMEOUT_MS` for the measurement that forced this.
   */
  function dropPool(database) {
    return registerPool(makeAdminPool(database, { statementTimeoutMs: ADMIN_DROP_STATEMENT_TIMEOUT_MS }));
  }

  return {
    errors,
    notes,
    custom(label, fn) {
      state.custom.push({ label, fn });
      return fn;
    },
    server(server) {
      if (server) state.servers.add(server);
      return server;
    },
    store(store) {
      if (store) state.stores.add(store);
      return store;
    },
    adminPool(pool) {
      return registerPool(pool);
    },
    closable(obj, label) {
      if (obj) state.closables.set(obj, label || "closable");
      return obj;
    },
    tempDir(dir) {
      if (dir) state.tempDirs.add(dir);
      return dir;
    },
    database(name) {
      if (name) state.databases.add(name);
      return name;
    },
    /**
     * Creates and registers a private schema. The schema is registered BEFORE
     * its CREATE side effect is attempted, so a management-pool end failure can
     * never lose ownership of a schema that may already exist.
     */
    async createSchema(database, prefix) {
      const name = randomSchemaName(prefix);
      state.schemas.set(`${database}:${name}`, { database, name });
      const pool = registerPool(makeAdminPool(database));
      let createError = null;
      try {
        await adminQuery(pool, `CREATE SCHEMA "${name}"`, [], "create schema");
      } catch (error) {
        createError = error;
      }
      const ended = await closePool(pool, "schema admin pool");
      if (createError) {
        createError.ownedSchema = name;
        throw createError;
      }
      if (!ended) {
        const error = new Error("the schema admin pool did not confirm its end; the schema stays owned for a retry");
        error.ownedSchema = name;
        throw error;
      }
      return name;
    },
    isConfirmed,
    closeServer,
    closeStore,
    closePool,
    closeClosable,
    async closeAll() {
      // A failed custom closer stays pending so a retry can attempt it again.
      for (const entry of [...state.custom]) {
        try {
          await withDeadline(Promise.resolve().then(entry.fn), CUSTOM_CLOSE_OUTER_BUDGET_MS, `${entry.label} cleanup`);
          state.custom = state.custom.filter((candidate) => candidate !== entry);
        } catch (error) {
          errors.push(new Error(`${entry.label} cleanup failed: ${describeError(error)}`, { cause: error }));
        }
      }
      for (const server of [...state.servers]) {
        await closeServer(server, "ledger server");
      }
      for (const store of [...state.stores]) {
        await closeStore(store, "ledger store");
      }
      for (const pool of [...state.pools]) {
        await closePool(pool, "ledger admin pool");
      }
      for (const [obj, label] of [...state.closables]) {
        await closeClosable(obj, label);
      }

      if (isConfirmed()) {
        for (const [key, entry] of [...state.schemas]) {
          const pool = dropPool(entry.database);
          let dropError = null;
          try {
            await adminQuery(pool, `DROP SCHEMA IF EXISTS "${entry.name}" CASCADE`, [], "drop schema", ADMIN_DROP_BUDGET_MS);
          } catch (error) {
            dropError = error;
          }
          const ended = await closePool(pool, "schema drop pool");
          if (!ended) {
            notes.push("kept schemas/databases/dirs: a schema drop pool was not confirmed");
            return [...errors];
          }
          if (dropError) {
            errors.push(new Error(`drop schema ${entry.name} failed: ${describeError(dropError)}`, { cause: dropError }));
          } else {
            state.schemas.delete(key);
          }
        }
        for (const database of [...state.databases]) {
          const pool = dropPool(connection.database);
          let dropError = null;
          try {
            await adminQuery(pool, `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`, [], "drop database", ADMIN_DROP_BUDGET_MS);
          } catch (error) {
            dropError = error;
          }
          const ended = await closePool(pool, "database drop pool");
          if (!ended) {
            notes.push("kept databases/dirs: a database drop pool was not confirmed");
            return [...errors];
          }
          if (dropError) {
            errors.push(new Error(`drop database ${database} failed: ${describeError(dropError)}`, { cause: dropError }));
          } else {
            state.databases.delete(database);
          }
        }
        for (const dir of [...state.tempDirs]) {
          try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
            state.tempDirs.delete(dir);
          } catch (error) {
            errors.push(new Error(`remove temp dir failed: ${describeError(error)}`, { cause: error }));
          }
        }
      } else {
        if (state.schemas.size > 0) notes.push(`kept ${state.schemas.size} schema(s) for a retry`);
        if (state.databases.size > 0) notes.push(`kept databases for a retry: ${[...state.databases].join(", ")}`);
        if (state.tempDirs.size > 0) notes.push(`kept ${state.tempDirs.size} temp dir(s) for a retry`);
        if (state.servers.size > 0) notes.push(`kept ${state.servers.size} unclosed server record(s) for a retry`);
        if (state.stores.size > 0) notes.push(`kept ${state.stores.size} unclosed store record(s) for a retry`);
        if (state.pools.size > 0) notes.push(`kept ${state.pools.size} unclosed admin pool record(s) for a retry`);
        if (state.closables.size > 0) notes.push(`kept ${state.closables.size} unclosed connection record(s) for a retry`);
      }
      return [...errors];
    }
  };
}

/** Runs a test body, then closes the ledger; never hides either failure. */
async function withLedger(connection, run) {
  const ledger = createLedger(connection);
  let mainError;
  let result;
  try {
    result = await run(ledger);
  } catch (error) {
    mainError = error;
  }
  const cleanupErrors = await ledger.closeAll();
  if (mainError !== undefined && mainError !== null) {
    if (cleanupErrors.length > 0) mainError.transferCleanupErrors = cleanupErrors;
    if (ledger.notes.length > 0) mainError.transferCleanupNotes = ledger.notes;
    throw mainError;
  }
  if (cleanupErrors.length > 0) {
    // The test reporter prints only the aggregate message for an
    // AggregateError, so an unnamed failure would tell a reader nothing about
    // WHICH resource failed. The individual messages go into the summary line.
    throw new AggregateError(cleanupErrors, `closing the transfer resources failed: ${summarise(cleanupErrors)}`);
  }
  if (ledger.notes.length > 0) {
    // Same reason: the kept-resource notes are the only record of what was left
    // behind, so they belong in the message the reporter shows.
    throw new AggregateError(ledger.notes.map((note) => new Error(note)), `transfer resources were kept: ${ledger.notes.join("; ")}`);
  }
  return result;
}

module.exports = {
  ADMIN_CONNECT_TIMEOUT_MS,
  ADMIN_DROP_BUDGET_MS,
  ADMIN_DROP_STATEMENT_TIMEOUT_MS,
  ADMIN_END_BUDGET_MS,
  ADMIN_SQL_BUDGET_MS,
  CUSTOM_CLOSE_OUTER_BUDGET_MS,
  PRIVATE_TEMP_PREFIX,
  STORE_CLOSE_OUTER_BUDGET_MS,
  adminQuery,
  businessRows,
  connectionFor,
  connectionUrl,
  createAdminPool,
  createDatabase,
  createLedger,
  createPrivateTempDir,
  createRollbackJournalSource,
  databaseName,
  describeError,
  dropDatabase,
  durableUnchanged,
  invokeService,
  openService,
  readJsonIfExists,
  schemaExists,
  sleep,
  sourceHashes,
  tableNames,
  userObjectInventory,
  waitForWorkerSpawn,
  withAdminPool,
  withDeadline,
  withLedger,
  withSqliteHolder
};
