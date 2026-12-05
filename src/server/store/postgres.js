"use strict";

// PostgreSQL-backed implementation of the DataAPI Studio Store interface
// (ADR-0026). It is a drop-in peer of createMemoryStore()/createSqliteStore():
// same namespaces, same method names, same result shapes.
//
// Construction is synchronous and returns a store with a `ready` promise so the
// existing synchronous server factory keeps working. Every store method awaits
// `ready` (or runs on the caller's transaction client) before touching the
// database, so no statement can run before migrations finished.

const crypto = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { Client, Pool } = require("pg");
const { createSqlSessionNamespaces } = require("./sql-session");
const { createSqlOutbox } = require("./sql-outbox");
const {
  createSqlRepositories,
  mapAccountRow,
  mapAuthorTokenRow,
  mapBindingRow,
  mapCredentialRow
} = require("./sql-repositories.ts");
const { createAuditStoreChain, deriveAuditChainKey } = require("../operations/audit-store-chain");
const { CODES, KernelError } = require("../../kernel/errors");
const CHANGE_CHANNEL_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

function assertChangeChannelName(name) {
  if (typeof name !== "string" || !CHANGE_CHANNEL_PATTERN.test(name)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "change-channel name is invalid");
  }
  return name;
}
const defaultCrypto = require("./crypto");
const {
  COLLECTIONS,
  SNAPSHOT_VERSION,
  assertEmptyImportAllowed,
  assertNoCryptoOverride,
  assertSnapshotCiphertexts,
  countSnapshotRecords,
  createExportCounter,
  EXPORT_OPTION_KEYS,
  IMPORT_OPTION_KEYS,
  normalizeBudgets,
  prepareSnapshotInput,
  readStoredConnection,
  readOptions,
  raceDeadline,
  reencryptConnections,
  snapshotError,
  createSnapshotDeadline
} = require("./snapshot");
const {
  MIGRATIONS,
  CODE_SCHEMA_VERSION,
  migrationLockKeys,
  normalizeMigrations,
  readSchemaVersion,
  runMigrations
} = require("./migrations");

const IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_SCHEMA = "public";
const DEFAULT_POOL_MAX = 5;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
const DEFAULT_IDLE_TRANSACTION_TIMEOUT_MS = 60000;
const DEFAULT_CLOSE_TIMEOUT_MS = 40000;
const DEFAULT_COORDINATION_POOL_MAX = 2;
// A ROLLBACK is the unwind path: it must never be blocked by an already
// expired snapshot deadline, and it must not inherit the 30s statement timeout.
const ROLLBACK_TIMEOUT_MS = 5000;
const DEFAULT_APPLICATION_NAME = "dataapi-store";
const CLUSTER_JOBS_TABLE = "cluster_jobs";
const TASK_JOB_NAME_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;
const RETENTION_MARKER = "dataapi.retention_purge";
// PostgreSQL identifiers are 63 bytes; budgets are strictly bounded so an
// explicit value can never remove the "bounded resource" guarantee.
const MAX_SCHEMA_BYTES = 63;
const MAX_POOL_SIZE = 100;
const MAX_BUDGET_MS = 3600000;

function assertSchemaName(name) {
  if (typeof name !== "string" || !IDENTIFIER_REGEX.test(name)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Unsafe PostgreSQL schema identifier: ${JSON.stringify(name)}`
    );
  }
  if (Buffer.byteLength(name, "utf8") > MAX_SCHEMA_BYTES) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `PostgreSQL schema identifier must be at most ${MAX_SCHEMA_BYTES} bytes`
    );
  }
  return name;
}

// Strict budget validation: an explicit value must be a positive, finite,
// bounded integer. Zero, negatives, floats, numeric strings and huge values are
// rejected instead of silently falling back to a default.
function normalizeBudget(value, options) {
  const name = options.name;
  const fallback = options.fallback;
  const max = options.max === undefined ? MAX_BUDGET_MS : options.max;
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `${name} must be an integer between 1 and ${max}, got ${JSON.stringify(value)}`
    );
  }
  return value;
}

function normalizePoolSize(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_POOL_SIZE) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `max must be an integer between 1 and ${MAX_POOL_SIZE}, got ${JSON.stringify(value)}`
    );
  }
  return value;
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function toNumberOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function pgJsonOut(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  if (Array.isArray(fallback)) return Array.isArray(value) ? value : fallback;
  if (fallback !== null && typeof fallback === "object") {
    return typeof value === "object" && !Array.isArray(value) ? value : fallback;
  }
  return value;
}

const pgMapperHelpers = { toIso, toNum: toNumberOrNull, jsonOut: pgJsonOut };

// Snapshots a caller-supplied value at call time. Store writes must not be
// affected by the caller mutating its input after the call returns (including
// while the write is still queued behind a transaction or connection).
function snapshotValue(value) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

// Stable, leak-free classification. Driver text, SQL and parameters are never
// stored or logged: only a stable code, a category and the phase.
function classifyDatabaseError(error) {
  const code = error && typeof error.code === "string" ? error.code : null;
  if (code && NODE_NETWORK_CODES.has(code)) return { code, category: "network" };
  if (code && PG_SQLSTATE.test(code)) {
    if (code.startsWith("08")) return { code, category: "connection" };
    if (code === "57014") return { code, category: "timeout" };
    if (code === "28P01" || code === "28000") return { code, category: "auth" };
    if (code === "3D000") return { code, category: "database" };
    if (code === "42501") return { code, category: "permission" };
    if (code === "42P01") return { code, category: "missing-object" };
    return { code, category: "server" };
  }
  return { code, category: "unknown" };
}

const PG_ERROR_MAP = new Map([
  ["23503", CODES.SQLAPI_VALIDATION_FAILED],
  ["23502", CODES.SQLAPI_VALIDATION_FAILED],
  ["22P02", CODES.SQLAPI_VALIDATION_FAILED],
  ["22001", CODES.SQLAPI_VALIDATION_FAILED],
  ["22003", CODES.SQLAPI_VALIDATION_FAILED],
  ["55000", CODES.SQLAPI_VALIDATION_FAILED],
  ["23505", CODES.SQLAPI_VALIDATION_FAILED],
  ["57014", CODES.SQLAPI_TIMEOUT],
  ["57P01", CODES.SQLAPI_DATASOURCE_UNAVAILABLE],
  ["57P02", CODES.SQLAPI_DATASOURCE_UNAVAILABLE],
  ["57P03", CODES.SQLAPI_DATASOURCE_UNAVAILABLE]
]);

const PG_SQLSTATE = /^[0-9A-Z]{5}$/;
const NODE_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "EAI_AGAIN"
]);

// A PostgreSQL server error carries both a SQLSTATE and a severity field. The
// severity requirement keeps a business error that merely happens to have a
// five-character uppercase `code` from being treated as a driver error.
function isPgServerError(error) {
  return (
    Boolean(error) &&
    typeof error.code === "string" &&
    PG_SQLSTATE.test(error.code) &&
    typeof error.severity === "string" &&
    error.severity.length > 0
  );
}

function mapDatabaseError(error) {
  if (error instanceof KernelError) return error;
  const code = error && error.code;
  if (typeof code === "string" && NODE_NETWORK_CODES.has(code)) {
    return new KernelError(
      CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
      "PostgreSQL store is unavailable",
      { pgCode: code }
    );
  }
  // Only a structured PostgreSQL server error is mapped. A business error
  // thrown by a transaction body keeps its identity even when its message
  // mentions timeouts or its `code` looks like a SQLSTATE; mapping by message
  // text or by a bare five-character code would misclassify application errors.
  if (!isPgServerError(error)) {
    return error;
  }
  if (code.startsWith("08")) {
    return new KernelError(
      CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
      "PostgreSQL store is unavailable",
      { pgCode: code }
    );
  }
  const mapped = PG_ERROR_MAP.get(code);
  if (mapped) {
    const message =
      code === "23505"
        ? "A record with the same identifier already exists"
        : code === "23503"
          ? `Referenced record does not exist (constraint ${error.constraint || "unknown"})`
          : code === "55000"
            ? "The store refused this change because the record is append-only"
            : "PostgreSQL rejected the store operation";
    return new KernelError(mapped, message, { pgCode: code, constraint: error.constraint || null });
  }
  return new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "PostgreSQL store operation failed", { pgCode: code });
}

/**
 * Mapping for a real database call boundary (connect / statement). Business
 * errors thrown by callbacks never pass through here, so an unclassified
 * driver failure can safely become a stable store error instead of leaking raw
 * driver text to the caller.
 */
function mapBoundaryError(error, fallbackMessage) {
  if (error instanceof KernelError) return error;
  const mapped = mapDatabaseError(error);
  if (mapped instanceof KernelError) return mapped;
  return new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, fallbackMessage);
}

function resolvePoolConfig(config) {
  const source = config.pool && typeof config.pool === "object" ? config.pool : {};
  const envUrl = config.urlEnv ? process.env[config.urlEnv] : undefined;
  const url = config.connectionString || config.url || source.connectionString || source.url || envUrl;

  const poolConfig = { ...source };
  delete poolConfig.connectionString;
  delete poolConfig.url;

  if (url) poolConfig.connectionString = url;

  for (const key of [
    "host",
    "port",
    "database",
    "user",
    "password",
    "ssl",
    "application_name",
    "keepAlive",
    "keepAliveInitialDelayMillis"
  ]) {
    if (config[key] !== undefined) poolConfig[key] = config[key];
  }
  if (config.applicationName !== undefined) poolConfig.application_name = config.applicationName;

  function conflict(name, alias) {
    return new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Conflicting budget configuration: ${name} and pool.${alias} disagree`
    );
  }
  function pick(direct, alias, aliasName) {
    if (direct !== undefined && alias !== undefined && direct !== alias) {
      throw conflict(aliasName, aliasName);
    }
    return direct !== undefined ? direct : alias;
  }

  // A client-side query timeout produces an error without a SQLSTATE that we
  // refuse to classify by message text, so the supported bound is the
  // server-enforced statement timeout.
  if (source.query_timeout !== undefined) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "pool.query_timeout is not supported; use queryTimeoutMs for the server-enforced statement timeout"
    );
  }

  const max = normalizePoolSize(pick(config.max, source.max, "max"), DEFAULT_POOL_MAX);
  poolConfig.max = max;

  // Bounded connect and query: an unreachable server or a stuck statement must
  // surface as a failure instead of hanging the caller, ready or close forever.
  const connectTimeout = normalizeBudget(pick(config.connectTimeoutMs, source.connectionTimeoutMillis, "connectTimeoutMs"), {
    name: "connectTimeoutMs",
    fallback: DEFAULT_CONNECT_TIMEOUT_MS
  });
  poolConfig.connectionTimeoutMillis = connectTimeout;

  const statementTimeout = normalizeBudget(pick(config.queryTimeoutMs, source.statement_timeout, "queryTimeoutMs"), {
    name: "queryTimeoutMs",
    fallback: DEFAULT_QUERY_TIMEOUT_MS
  });
  poolConfig.statement_timeout = statementTimeout;

  // A transaction left idle (for example by a caller that never settles) is
  // terminated by the server rather than holding the advisory lock forever.
  const idleTransactionTimeout = normalizeBudget(
    pick(config.idleInTransactionTimeoutMs, source.idle_in_transaction_session_timeout, "idleInTransactionTimeoutMs"),
    { name: "idleInTransactionTimeoutMs", fallback: DEFAULT_IDLE_TRANSACTION_TIMEOUT_MS }
  );
  poolConfig.idle_in_transaction_session_timeout = idleTransactionTimeout;

  if (source.idleTimeoutMillis !== undefined) {
    if (
      typeof source.idleTimeoutMillis !== "number" ||
      !Number.isInteger(source.idleTimeoutMillis) ||
      source.idleTimeoutMillis < 0 ||
      source.idleTimeoutMillis > MAX_BUDGET_MS
    ) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `idleTimeoutMillis must be an integer between 0 and ${MAX_BUDGET_MS}, got ${JSON.stringify(source.idleTimeoutMillis)}`
      );
    }
    poolConfig.idleTimeoutMillis = source.idleTimeoutMillis;
  }

  const closeTimeout = normalizeBudget(config.closeTimeoutMs, {
    name: "closeTimeoutMs",
    fallback: DEFAULT_CLOSE_TIMEOUT_MS
  });

  if (poolConfig.application_name === undefined) {
    poolConfig.application_name = DEFAULT_APPLICATION_NAME;
  }

  if (!poolConfig.connectionString && !poolConfig.host) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "createPostgresStore requires a connection url (config.url / config.connectionString) or explicit host options"
    );
  }
  return {
    poolConfig,
    budgets: { max, connectTimeout, statementTimeout, idleTransactionTimeout, closeTimeout }
  };
}

function createPostgresStore(config = {}) {
  // Only an omitted schema falls back to public; an explicit empty or
  // non-string value is a configuration error, not a silent default.
  const schema = assertSchemaName(config.schema === undefined || config.schema === null ? DEFAULT_SCHEMA : config.schema);
  const secretCrypto = config.crypto || config.cryptoProvider || defaultCrypto;
  if (!secretCrypto || typeof secretCrypto.encryptSecret !== "function" || typeof secretCrypto.decryptSecret !== "function") {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "createPostgresStore requires a crypto provider with encryptSecret/decryptSecret"
    );
  }
  // Tamper-evident chain over the stored audit rows (review-07 §2, ADR-0033).
  // The key is an explicit `auditHmacKey` when configured, otherwise derived
  // from the instance secret. A custom crypto provider without a readable
  // instance key leaves the chain unavailable rather than storing unverifiable
  // rows that would later be reported as valid.
  const auditChainKeyMaterial =
    config.auditHmacKey !== undefined && config.auditHmacKey !== null
      ? config.auditHmacKey
      : typeof secretCrypto.getSecretKey === "function"
        ? secretCrypto.getSecretKey()
        : null;
  const auditChain =
    auditChainKeyMaterial === null ? null : createAuditStoreChain({ hmacKey: deriveAuditChainKey(auditChainKeyMaterial) });
  // Registry validation and checksums happen before any connection is opened so
  // an invalid descriptor set fails fast without leaking a pool.
  const migrations = normalizeMigrations(
    Array.isArray(config.migrations) ? config.migrations : MIGRATIONS,
    Number.isInteger(config.codeSchemaVersion) ? config.codeSchemaVersion : CODE_SCHEMA_VERSION
  );
  const codeVersion = migrations[migrations.length - 1].version;
  const { poolConfig, budgets } = resolvePoolConfig(config);
  const closeTimeoutMs = budgets.closeTimeout;
  const connectTimeoutMs = budgets.connectTimeout;
  const pool = new Pool(poolConfig);
  const als = new AsyncLocalStorage();
  const table = (name) => `"${schema}"."${name}"`;
  const lockKeys = migrationLockKeys(schema);
  // Clients and transaction contexts owned by THIS instance. Used only to
  // abort our own in-flight work on close; other instances are never touched.
  const inUseLeases = new Set();
  const transactionContexts = new Set();

  const state = {
    closed: false,
    closing: false,
    migrated: false,
    initialised: false,
    version: 0,
    closePromise: null,
    endPromise: null,
    probeInFlight: null,
    lastError: null
  };

  // pg emits 'error' on the pool when a client fails while idle. Without a
  // listener that becomes an unhandled exception and kills the process, so the
  // failure is recorded (redacted) and readiness is dropped until a probe
  // proves the database is reachable again.
  pool.on("error", (error) => {
    recordConnectionError(error, "pool-idle");
    state.migrated = false;
    if (!state.closed) {
      console.error(
        `[store:postgres] background ${state.lastError.category} error (${state.lastError.code || "UNKNOWN"}) during ${state.lastError.phase}`
      );
    }
  });

  // Stable, leak-free state: never the raw driver text (it can contain
  // connection details, JSON payloads, tokens or SQL).
  function recordConnectionError(error, phase) {
    const { code, category } = classifyDatabaseError(error);
    state.lastError = {
      code,
      category,
      phase: phase || "unknown",
      at: new Date().toISOString()
    };
  }

  function attachClientGuards(client) {
    const onError = (error) => {
      recordConnectionError(error);
      state.migrated = false;
    };
    const onEnd = () => {
      state.migrated = false;
    };
    client.on("error", onError);
    client.on("end", onEnd);
    return () => {
      client.removeListener("error", onError);
      client.removeListener("end", onEnd);
    };
  }

  // Checked-out clients lose pg-pool's idle error listener, so an in-use client
  // that the server terminates would otherwise emit an unhandled 'error' event.
  // Every checkout gets its own guard and a single explicit release path.
  // Remaining milliseconds for a phase: a snapshot deadline can only tighten
  // the store's own budget, never extend it. An already-expired deadline throws
  // the caller's total-budget error before any connection work starts.
  //
  // The result also says WHICH bound is binding, so a timeout is reported
  // accurately: the total snapshot budget when it is the tighter one, and the
  // store's own connect/statement budget otherwise. Driver, auth and business
  // errors are never reclassified into timeouts.
  function phaseBudget(deadline, fallback, phase) {
    if (!deadline) return { budget: fallback, deadlineLimited: false };
    const left = deadline.remaining();
    if (left <= 0) throw deadline.expiredError(phase);
    if (left <= fallback) return { budget: Math.max(1, left), deadlineLimited: true };
    return { budget: fallback, deadlineLimited: false };
  }

  async function checkout(snapshotDeadline, phase) {
    let timer = null;
    // The budget is checked BEFORE a connection is requested: an already
    // expired deadline must not open a pool slot that then has no owner.
    const plan = phaseBudget(snapshotDeadline, connectTimeoutMs, phase || "checkout");
    const pending = pool.connect();
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            plan.deadlineLimited && snapshotDeadline
              ? snapshotDeadline.expiredError(phase || "checkout")
              : new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Timed out acquiring a PostgreSQL connection")
          ),
        plan.budget
      );
      if (timer && typeof timer.unref === "function") timer.unref();
    });

    let client;
    try {
      client = await Promise.race([pending, timeout]);
    } catch (error) {
      // Never leak a connection that arrives after our deadline.
      pending.then((late) => late.release(true)).catch(() => {});
      // The connect boundary reports a stable store error even when the driver
      // hands back a plain error with no SQLSTATE (for example a destroyed
      // pooled connection); the raw driver text is never propagated.
      throw mapBoundaryError(error, "PostgreSQL connection could not be acquired");
    } finally {
      clearTimeout(timer);
    }

    const detach = attachClientGuards(client);
    const lease = {
      client,
      released: false,
      release(destroy) {
        if (lease.released) return;
        lease.released = true;
        inUseLeases.delete(lease);
        detach();
        try {
          client.release(destroy ? true : undefined);
        } catch {
          // pg-pool throws on a double release; the lease flag already guards
          // that, and a destroyed connection needs no further cleanup.
        }
      }
    };
    inUseLeases.add(lease);
    return lease;
  }

  // Every statement carries a real client-side deadline. A server-side
  // statement_timeout cannot bound a connection that has completed the
  // handshake and then stops answering, so the promise race is authoritative.
  // On expiry the connection is untrusted: it is destroyed (never returned to
  // the pool) and a late reply is ignored.
  function closedError() {
    return new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
  }

  async function boundedQuery(lease, text, params, phase, options = {}) {
    if (lease.released) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL client is no longer available");
    }
    // A closed store must not issue new work. The only exception is the
    // controlled ROLLBACK that unwinds an already-open transaction.
    if (state.closed && !options.allowWhenClosed) {
      throw closedError();
    }
    // A snapshot deadline is an additional, tighter bound on the same
    // statement: a server-side statement_timeout cannot stop a connection that
    // finished the handshake and then goes silent, so this client-side race is
    // authoritative. An expired budget throws before the statement is sent.
    const snapshotDeadline = options.deadline || null;
    let statementBudget;
    let deadlineLimited = false;
    if (options.timeoutMs !== undefined) {
      statementBudget = options.timeoutMs;
    } else {
      const plan = phaseBudget(snapshotDeadline, budgets.statementTimeout, phase || "query");
      statementBudget = plan.budget;
      deadlineLimited = plan.deadlineLimited;
    }
    const TIMED_OUT = Symbol("timed-out");
    let timer = null;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), statementBudget);
      if (timer && typeof timer.unref === "function") timer.unref();
    });

    let pending;
    try {
      pending = lease.client.query(text, params);
    } catch (error) {
      clearTimeout(timer);
      throw mapBoundaryError(error, "PostgreSQL statement could not be executed");
    }
    // The abandoned query must never become an unhandled rejection.
    pending.catch(() => {});

    const outcome = await Promise.race([
      pending.then(
        (result) => ({ ok: true, result }),
        (error) => ({ ok: false, error })
      ),
      deadline
    ]);
    clearTimeout(timer);

    if (outcome === TIMED_OUT) {
      lease.release(true);
      if (deadlineLimited && snapshotDeadline) {
        throw snapshotDeadline.expiredError(phase || "query");
      }
      throw new KernelError(
        CODES.SQLAPI_TIMEOUT,
        `PostgreSQL statement exceeded its client-side deadline during ${phase || "query"}`
      );
    }
    if (outcome.ok) return outcome.result;
    throw mapBoundaryError(outcome.error, "PostgreSQL statement could not be executed");
  }

  /**
   * Arm the session's server-enforced `statement_timeout` for the statements
   * that follow (review-198).
   *
   * The client-side race in `boundedQuery` only proves that this process
   * stopped waiting: a statement blocked inside PostgreSQL keeps running on the
   * server, and destroying the socket does not end it either. `set_config(...,
   * true)` is the transaction-local `SET LOCAL`, so the budget applies to every
   * statement up to COMMIT/ROLLBACK and is then undone automatically - a
   * successful task can never shorten the ordinary store budget.
   */
  async function armStatementBudget(lease, budgetMs, phase, options) {
    const value = String(Math.max(1, Math.floor(budgetMs)));
    return boundedQuery(
      lease,
      "SELECT set_config('statement_timeout', $1, true)",
      [value],
      phase || "statement-server-budget",
      options || {}
    );
  }

  const initPromise = (async () => {
    const lease = await checkout();
    let failure = null;
    try {
      // close() may have been called while the connection was being acquired;
      // a closed store must never run migrations (least of all create tables).
      if (state.closed) {
        throw closedError();
      }
      // The migration runner is handed the same bounded query interface as the
      // business paths, so BEGIN / DDL / COMMIT all have a local deadline.
      const boundedClient = {
        query: (text, params) => boundedQuery(lease, text, params, "migration")
      };
      const result = await runMigrations(boundedClient, { schema, migrations, codeVersion });
      if (state.closed) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
      }
      state.initialised = true;
      state.version = result.version;
      state.migrated = result.version === codeVersion;
      return { schema, version: result.version, applied: result.applied };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      lease.release(Boolean(failure));
    }
  })();

  const ready = initPromise.catch((error) => {
    // Only the query boundary maps driver errors; anything raised by init
    // itself (closed store, migration descriptor, business code) keeps its
    // identity.
    throw error;
  });
  // Keep a handled reference so an unawaited failed init never crashes the host
  // process with an unhandled rejection; awaiting `store.ready` still rejects.
  ready.catch(() => {});

  function activeContext() {
    const context = als.getStore();
    return context && !context.finished ? context : null;
  }

  async function q(text, params = []) {
    if (state.closed) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
    }
    const context = activeContext();
    if (context) {
      if (context.aborted) throw context.aborted;
      // Inside a task transaction every statement re-arms the server-side
      // budget from the same monotonic remainder, so a statement that blocks
      // inside PostgreSQL is cancelled by the database at that deadline
      // instead of only being abandoned by this process (review-198).
      if (context.armServerBudget) await context.armServerBudget("transaction");
      // Inside a deadline-bound transaction every statement inherits the same
      // total budget instead of falling back to the store statement timeout.
      return boundedQuery(context.lease, text, params, "transaction", context.deadline ? { deadline: context.deadline } : {});
    }
    await ready;
    if (state.closed) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
    }
    // No plain pool.query: every statement holds an explicitly tracked lease so
    // close() can abort it and a timeout can destroy exactly this connection.
    const lease = await checkout();
    let failure = null;
    try {
      if (state.closed) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
      }
      return await boundedQuery(lease, text, params, "query");
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      lease.release(Boolean(failure));
    }
  }

  /**
   * Internal bounded read for trusted server-side callers (review-190): one
   * statement on a tracked lease under the caller's monotonic deadline. It
   * never exposes the client, never falls back to the ordinary statement budget
   * when the remaining budget is zero, and destroys a connection whose deadline
   * left it in an unknown state.
   *
   * The client-side race only proves that this process stopped waiting: a
   * statement that is blocked inside PostgreSQL (a table lock, for example)
   * keeps running server-side. Review-195 therefore arms the same remaining
   * budget as the leased session's server-enforced `statement_timeout`, so the
   * database itself cancels the statement at the round deadline. On success the
   * documented server budget is restored before the connection can be reused;
   * every failure destroys the lease instead of leaving a shortened timeout (or
   * a still-running backend) behind for the ordinary store path.
   */
  async function boundedRead(text, params, snapshotDeadline, phase) {
    const label = phase || "bounded-read";
    if (snapshotDeadline && typeof snapshotDeadline.assertAlive === "function") {
      snapshotDeadline.assertAlive(label);
    }
    if (state.closed) throw closedError();
    const lease = await checkout(snapshotDeadline, label);
    let failure = null;
    let serverBudgetArmed = false;
    try {
      if (state.closed) throw closedError();
      if (snapshotDeadline) {
        if (typeof snapshotDeadline.assertAlive === "function") {
          // Re-check after the connection wait: the borrow may have consumed
          // the whole remaining budget.
          snapshotDeadline.assertAlive(label);
        }
        if (typeof snapshotDeadline.remaining === "function") {
          const left = snapshotDeadline.remaining();
          if (!(left > 0)) {
            throw typeof snapshotDeadline.expiredError === "function"
              ? snapshotDeadline.expiredError(label)
              : new KernelError(CODES.SQLAPI_TIMEOUT, `PostgreSQL read exceeded its deadline during ${label}`);
          }
          const serverBudget = Math.max(1, Math.floor(left));
          // Session-scoped on purpose: the statement timeout must be in force
          // before the read is sent, and there is no transaction to scope it to.
          await boundedQuery(
            lease,
            "SELECT set_config('statement_timeout', $1, false)",
            [String(serverBudget)],
            `${label}-server-budget`,
            { timeoutMs: serverBudget }
          );
          serverBudgetArmed = true;
        }
      }
      const result = await boundedQuery(lease, text, params, label, snapshotDeadline ? { deadline: snapshotDeadline } : {});
      if (snapshotDeadline && typeof snapshotDeadline.assertAlive === "function") {
        // A statement that only came back after the round ended is not a result
        // the caller may keep.
        snapshotDeadline.assertAlive(label);
      }
      if (serverBudgetArmed) {
        // The restored *value* is the documented budget, but the restore call
        // itself still runs inside the caller's monotonic round: an exhausted or
        // cancelled round refuses before the statement is sent (phaseBudget
        // throws first) and a silent server cannot be waited on for the full
        // ordinary budget. Either way the lease is destroyed below instead of
        // reporting success on a connection that was never restored.
        const restorePhase = `${label}-server-budget-restore`;
        if (snapshotDeadline && typeof snapshotDeadline.assertAlive === "function") {
          snapshotDeadline.assertAlive(restorePhase);
        }
        await boundedQuery(
          lease,
          "SELECT set_config('statement_timeout', $1, false)",
          [String(budgets.statementTimeout)],
          restorePhase,
          snapshotDeadline ? { deadline: snapshotDeadline } : {}
        );
        if (snapshotDeadline && typeof snapshotDeadline.assertAlive === "function") {
          snapshotDeadline.assertAlive(restorePhase);
        }
        serverBudgetArmed = false;
      }
      return result;
    } catch (error) {
      // The database cancelled this statement because of the budget armed on
      // this same lease: that is the round deadline, never a generic store
      // timeout. The lease is destroyed in the finally block either way.
      if (
        serverBudgetArmed &&
        snapshotDeadline &&
        typeof snapshotDeadline.expiredError === "function" &&
        error &&
        error.details &&
        error.details.pgCode === "57014"
      ) {
        failure = snapshotDeadline.expiredError(label);
      } else {
        failure = error;
      }
      throw failure;
    } finally {
      lease.release(Boolean(failure));
    }
  }

  // Serializes management transactions across every store instance that shares
  // this server/schema with one transaction-scoped advisory lock. This bounds
  // write throughput by design (one management transaction at a time) and is
  // the mechanism that makes activation allocate-or-fail atomically.
  async function withSerializedTransaction(fn, options = {}) {
    const snapshotDeadline = options.deadline || null;
    // A caller that needs the *database* to stop a blocked statement (a
    // scheduled task transaction, review-198) supplies a plan for the
    // server-enforced budget of every statement. Ordinary transactions and
    // snapshot imports pass nothing and keep the pool's own statement timeout.
    const planServerBudget =
      typeof options.serverBudgetPlan === "function" ? options.serverBudgetPlan : null;
    const existing = activeContext();
    if (existing) {
      if (!snapshotDeadline) return fn(existing.client);
      // A snapshot import nested inside an outer transaction still honours its
      // own budget: the tighter of the two deadlines applies for this call.
      const previous = existing.deadline || null;
      existing.deadline =
        previous && previous.remaining() <= snapshotDeadline.remaining() ? previous : snapshotDeadline;
      try {
        return await fn(existing.client);
      } finally {
        existing.deadline = previous;
      }
    }
    if (state.closed) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
    }
    // Waiting for startup is part of the operation: it must not ignore the
    // caller's total budget and fall back to the connect timeout.
    await (snapshotDeadline ? raceDeadline(ready, snapshotDeadline, "ready") : ready);
    if (state.closed) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
    }
    const lease = await checkout(snapshotDeadline, "checkout");
    const client = lease.client;
    const context = {
      client,
      lease,
      finished: false,
      aborted: null,
      deadline: snapshotDeadline,
      // Set per statement: true when the transaction's own monotonic budget,
      // not the store's ordinary statement timeout, was the binding bound.
      serverBudgetDeadlineLimited: false,
      armServerBudget: null
    };
    transactionContexts.add(context);
    let failure = null;
    let began = false;
    // Inside this transaction every statement is bounded by the caller's total
    // budget: BEGIN, the serialization lock, the body and COMMIT all share one
    // monotonic deadline. Expiry on any statement rolls back.
    const boundOptions = snapshotDeadline ? { deadline: snapshotDeadline } : {};
    // Runs one statement of the transaction. With a planned server budget the
    // session's `statement_timeout` is first set transaction-locally to the
    // same remaining budget, so a statement blocked inside PostgreSQL is
    // cancelled by the database itself at that deadline (review-198).
    const armServerBudget = async (phase) => {
      const plan = planServerBudget(phase);
      context.serverBudgetDeadlineLimited = plan.deadlineLimited === true;
      await armStatementBudget(lease, plan.budget, `${phase}-server-budget`, boundOptions);
    };
    context.armServerBudget = planServerBudget ? armServerBudget : null;
    const runStatement = async (text, params, phase) => {
      if (planServerBudget) await armServerBudget(phase);
      return boundedQuery(lease, text, params, phase, boundOptions);
    };
    try {
      if (state.closed) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
      }
      await boundedQuery(lease, "BEGIN", [], "transaction", boundOptions);
      began = true;
      await runStatement("SELECT pg_advisory_xact_lock($1, $2)", lockKeys, "transaction-lock");
      if (state.closed || context.aborted) {
        throw context.aborted || new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
      }
      const result = await als.run(context, () => fn(client));
      // Re-check after the callback returns and directly before COMMIT: a close
      // or an abort during the callback must not be able to commit.
      if (context.aborted) throw context.aborted;
      if (state.closed) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
      }
      if (snapshotDeadline) snapshotDeadline.assertAlive("commit");
      await runStatement("COMMIT", [], "transaction-commit");
      return result;
    } catch (error) {
      failure = error;
      // A statement the database cancelled because of the budget this
      // transaction armed is this transaction's own deadline, never a generic
      // store timeout.
      if (
        planServerBudget &&
        context.serverBudgetDeadlineLimited &&
        snapshotDeadline &&
        failure &&
        failure.details &&
        failure.details.pgCode === "57014"
      ) {
        failure = snapshotDeadline.expiredError("statement");
      }
      if (began) {
        try {
          await boundedQuery(lease, "ROLLBACK", [], "transaction-rollback", {
            allowWhenClosed: true,
            timeoutMs: ROLLBACK_TIMEOUT_MS
          });
        } catch {
          // Best effort only: the original failure is what the caller sees, and
          // a destroyed connection rolls the transaction back server-side.
        }
      }
      // The callback owns its own errors: only a query boundary maps a driver
      // failure, so a business error is rethrown exactly as raised even when it
      // carries a SQLSTATE-shaped code, a severity or a socket code.
      throw failure;
    } finally {
      transactionContexts.delete(context);
      context.finished = true;
      lease.release(Boolean(failure));
    }
  }

  async function transaction(fn) {
    if (typeof fn !== "function") {
      throw new TypeError("store.transaction(fn) requires a function");
    }
    if (activeContext()) return fn();
    if (state.closed) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "PostgreSQL store is closed");
    }
    return withSerializedTransaction(async () => fn());
  }

  /**
   * Internal, bounded, run-fenced task transaction (review-187).
   *
   * A scheduled job's protected writes must not be able to land after its run
   * stopped being the current one - and a plain `transaction()` cannot express
   * that. This runs `fn` inside one serialized transaction, exactly like the
   * ordinary transaction path (same ALS context, same lease, same rollback and
   * close semantics), but first takes the job row `FOR SHARE` inside that
   * transaction and refuses the whole body unless the row still points at
   * `runId` with `last_status = 'running'`. Holding that row lock for the whole
   * body also means a takeover waits for this transaction instead of racing it,
   * so the decision is linearizable rather than snapshot-based.
   *
   * The whole call shares one monotonic deadline: `ctx.assertAlive(phase)` fails
   * once the budget is gone or the caller's cancellation signal fires, and the
   * transaction is rolled back. `timeoutMs` is required so a caller cannot
   * accidentally run an unbounded task transaction.
   */
  async function taskTransaction(options = {}, fn) {
    if (typeof fn !== "function") {
      throw new TypeError("store.taskTransaction(options, fn) requires a function");
    }
    const jobName = options.jobName;
    if (typeof jobName !== "string" || !TASK_JOB_NAME_REGEX.test(jobName)) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "taskTransaction requires a safe job name");
    }
    const runId = options.runId;
    if (!Number.isSafeInteger(runId) || runId <= 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "taskTransaction requires the fencing run id");
    }
    // An explicit business budget is required: falling back to a default would
    // silently turn a bounded task into an unbounded one.
    if (options.timeoutMs === undefined || options.timeoutMs === null) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "taskTransaction requires an explicit timeoutMs");
    }
    const signal = options.signal || null;
    const label = typeof options.description === "string" && options.description ? options.description : "task";
    const deadline = createSnapshotDeadline(options.timeoutMs, `${label} transaction`);
    const cancelledError = () =>
      new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `${label} was cancelled`, { retry: true });

    const assertAlive = (phase) => {
      if (signal && signal.aborted) throw cancelledError();
      deadline.assertAlive(phase);
    };
    assertAlive("start");

    return withSerializedTransaction(
      async (client) => {
        // The fence query goes through the bounded query path, so it shares this
        // task's remaining budget instead of bypassing it.
        const fence = await q(
          `SELECT current_run_id, last_status FROM ${table(CLUSTER_JOBS_TABLE)} WHERE name = $1 FOR SHARE`,
          [jobName]
        );
        const row = fence.rows[0];
        const currentRunId = row && row.current_run_id !== null ? Number(row.current_run_id) : null;
        if (!row || currentRunId !== runId || row.last_status !== "running") {
          throw new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            `${label} is no longer the current run of '${jobName}'`,
            { retry: true }
          );
        }
        assertAlive("start");
        const context = {
          // A bounded, fenced query capability instead of the raw driver
          // client: a body statement goes through the same armed/bounded path
          // as the transaction's own statements, so the body cannot bypass the
          // budget and wait for the ordinary statement timeout (review-198).
          client: { query: (text, params) => q(text, params) },
          remaining: () => deadline.remaining(),
          assertAlive
        };
        const result = await fn(context);
        // Re-check before COMMIT: a cancellation or an exhausted budget during
        // the body must roll the protected writes back.
        assertAlive("commit");
        return result;
      },
      {
        deadline,
        // The plan is the same monotonic remainder the client-side race uses
        // (never longer than the store's own statement budget), so the database
        // cancels a blocked statement at exactly this transaction's deadline.
        serverBudgetPlan: (phase) => {
          if (signal && signal.aborted) throw cancelledError();
          return phaseBudget(deadline, budgets.statementTimeout, phase);
        }
      }
    );
  }

  // Returns the in-flight probe promise so concurrent callers (and the interval)
  // never overlap two version checks on the same store instance.
  function probeMigrated() {
    if (state.closed) {
      state.migrated = false;
      return Promise.resolve(false);
    }
    if (state.probeInFlight) return state.probeInFlight;
    const run = (async () => {
      let lease = null;
      let failure = null;
      try {
        lease = await checkout();
        if (state.closed) {
          state.migrated = false;
          return false;
        }
        const result = await boundedQuery(
          lease,
          `SELECT COALESCE(MAX(version), 0)::int AS version FROM ${table("schema_migrations")}`,
          [],
          "probe"
        );
        // A probe that completes during close must not restore readiness.
        if (state.closed) {
          state.migrated = false;
          return false;
        }
        const version = Number(result.rows[0].version) || 0;
        state.version = version;
        state.migrated = version === codeVersion;
        if (state.migrated) state.lastError = null;
        return state.migrated;
      } catch (error) {
        failure = error;
        state.migrated = false;
        recordConnectionError(error, "probe");
        return false;
      } finally {
        if (lease) lease.release(Boolean(failure));
      }
    })();
    state.probeInFlight = run.finally(() => {
      state.probeInFlight = null;
    });
    return state.probeInFlight;
  }

  // Ready checks read a synchronously cached value, so refresh that value from
  // the live database on a bounded interval. The timer is unreferenced and is
  // cleared on close, so it never keeps the process alive.
  const probeTimer = setInterval(() => {
    if (!state.closed) probeMigrated();
  }, 5000);
  if (typeof probeTimer.unref === "function") probeTimer.unref();

  // ---------------------------------------------------------------------------
  // Internal coordination pool (ADR-0027, review-184).
  //
  // Cluster coordination (shared rate limiting, single-run jobs, data source
  // health) needs connections with a budget of their own, and it must also work
  // for an *injected* store whose caller never supplied a connection url. This
  // factory creates a brand-new pg.Pool from the connection settings this store
  // already resolved - host or url, TLS material, timeouts - so a PostgreSQL
  // deployment always coordinates through PostgreSQL instead of silently
  // degrading to a per-process limit.
  //
  // It is a trusted server-side capability: a caller may override coordination
  // budgets only, never the target, its credentials or its TLS policy. The pool
  // belongs to the caller (the server owns and closes it); this store never
  // closes it. No connection detail is exposed for logging or responses - only
  // safe counts.
  // ---------------------------------------------------------------------------
  const COORDINATION_OPTION_KEYS = new Set([
    "max",
    "connectTimeoutMs",
    "statementTimeoutMs",
    "idleInTransactionTimeoutMs",
    "closeTimeoutMs"
  ]);
  const coordinationPools = new Set();
  // LISTEN channels this store handed out; closed with the store so a missed
  // caller-side close cannot leave a background connection behind.
  const changeChannels = new Set();

  function endCoordinationPool(record, timeoutMsValue) {
    if (!record.endPromise) {
      // pool.end() may be called exactly once; a retry reuses the same promise.
      record.endPromise = Promise.resolve().then(() => record.pool.end());
      record.endPromise.catch(() => {});
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        record.ended = false;
        record.lastError = "close deadline exceeded";
        reject(
          new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            "Coordination pool close did not complete within its deadline; retry close()",
            { retry: true }
          )
        );
      }, timeoutMsValue);
      // Deliberately referenced: an unconfirmed close must be decided by the
      // deadline instead of being dropped by an empty event loop.
      record.endPromise.then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          record.ended = true;
          record.lastError = null;
          coordinationPools.delete(record);
          resolve({ closed: true, max: record.max });
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // The real end did NOT complete. The pool stays in the owned set with
          // its failure recorded, so statistics can never show a false zero and
          // a retry observes the same underlying end promise.
          record.ended = false;
          record.lastError = error && error.message ? String(error.message).slice(0, 200) : "end failed";
          reject(
            new KernelError(
              CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
              "Coordination pool close failed",
              { retry: true }
            )
          );
        }
      );
    });
  }

  function createCoordinationPool(options = {}) {
    // A closed (or closing) store must never hand out a pool whose migrations
    // and readiness are no longer guaranteed.
    if (state.closing || state.closed) {
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        "The PostgreSQL store is closed; no new coordination pool can be created",
        { retry: false }
      );
    }
    for (const key of Object.keys(options)) {
      if (!COORDINATION_OPTION_KEYS.has(key)) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `Unknown coordination pool option '${key}': only bounded budgets may be overridden`
        );
      }
    }
    const max = normalizePoolSize(options.max, DEFAULT_COORDINATION_POOL_MAX);
    const connectTimeout = normalizeBudget(options.connectTimeoutMs, {
      name: "connectTimeoutMs",
      fallback: budgets.connectTimeout
    });
    const statementTimeout = normalizeBudget(options.statementTimeoutMs, {
      name: "statementTimeoutMs",
      fallback: budgets.statementTimeout
    });
    const idleTransactionTimeout = normalizeBudget(options.idleInTransactionTimeoutMs, {
      name: "idleInTransactionTimeoutMs",
      fallback: budgets.idleTransactionTimeout
    });
    const closeTimeout = normalizeBudget(options.closeTimeoutMs, {
      name: "closeTimeoutMs",
      fallback: budgets.closeTimeout
    });

    // Everything target-related is inherited from the resolved store config.
    const coordinationConfig = {
      ...poolConfig,
      max,
      connectionTimeoutMillis: connectTimeout,
      statement_timeout: statementTimeout,
      idle_in_transaction_session_timeout: idleTransactionTimeout,
      application_name: `${poolConfig.application_name || DEFAULT_APPLICATION_NAME}-coordination`
    };
    const coordinationPool = new Pool(coordinationConfig);
    // A pool that fails while idle must never become an unhandled exception.
    coordinationPool.on("error", () => {});

    const record = { pool: coordinationPool, max, ended: false, endPromise: null, lastError: null };
    coordinationPools.add(record);

    return {
      kind: "postgres",
      schema,
      pool: coordinationPool,
      max,
      timeouts: {
        connectTimeoutMs: connectTimeout,
        statementTimeoutMs: statementTimeout,
        idleInTransactionTimeoutMs: idleTransactionTimeout,
        closeTimeoutMs: closeTimeout
      },
      // Safe counts only: never a host, url, user or option object.
      stats() {
        return {
          max,
          totalCount: coordinationPool.totalCount,
          idleCount: coordinationPool.idleCount,
          waitingCount: coordinationPool.waitingCount,
          ended: record.ended,
          // A close that did not complete is never reported as ended.
          unconfirmed: Boolean(record.lastError)
        };
      },
      close(closeOptions = {}) {
        const timeoutMsValue =
          closeOptions.timeoutMs === undefined
            ? closeTimeout
            : normalizeBudget(closeOptions.timeoutMs, { name: "timeoutMs", fallback: closeTimeout });
        return endCoordinationPool(record, timeoutMsValue);
      }
    };
  }

  const store = {
    kind: "postgres",
    schema,
    schemaVersion: codeVersion,
    ready,

    transaction,

    // Internal trusted capability for scheduled jobs (ADR-0027, review-187):
    // one bounded transaction whose protected writes are fenced by the current
    // job run. The ordinary transaction() and the 13 collections are unchanged.
    taskTransaction,

    // Synchronous by contract: readyz and callers read the last verified
    // database version, never a hard-coded true.
    isMigrated() {
      return state.closed ? false : state.migrated === true;
    },

    probeMigrated,

    describe() {
      return {
        kind: "postgres",
        schema,
        schemaVersion: codeVersion,
        poolMax: poolConfig.max,
        budgets: {
          connectTimeoutMs: budgets.connectTimeout,
          queryTimeoutMs: budgets.statementTimeout,
          idleInTransactionTimeoutMs: budgets.idleTransactionTimeout,
          closeTimeoutMs: budgets.closeTimeout
        },
        lastError: state.lastError
      };
    },

    // Read-only diagnostics: never exposes connection options or secrets.
    poolStats() {
      return {
        max: poolConfig.max,
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
        closed: state.closed
      };
    },

    // Trusted server-side coordination capability (ADR-0027, review-184).
    createCoordinationPool,

    // Tamper-evident audit chain helper, or null when no audit key is available
    // (a custom crypto provider without a readable instance secret).
    auditChain,

    /** Key-ring facts only: versions, the active version and where the material
     *  came from — never key material. */
    describeKeys() {
      const ring = secretCrypto.keyRing || null;
      return {
        configured: Boolean(ring),
        activeVersion: ring ? ring.activeVersion : null,
        versions: ring ? ring.versions() : [],
        legacyVersion: ring ? ring.legacyVersion || null : null,
        source: secretCrypto.keySource || null
      };
    },

    /**
     * Cross-instance change channel (review-06 §1 / review-08 §2). A dedicated
     * LISTEN connection receives notifications from other instances, so an
     * event produced on instance B reaches a stream held by instance A. The
     * payload is bounded and the channel name is validated: nothing else can be
     * sent over it.
     */
    createChangeChannel(channelOptions = {}) {
      const name = assertChangeChannelName(channelOptions.name || "dataapi_changes");
      const maxPayloadBytes = 7000;
      let client = null;
      let handler = null;
      let closed = false;
      let reconnectTimer = null;
      const channel = {
        name,
        async publish(payload) {
          const text = JSON.stringify(payload === undefined ? null : payload);
          if (Buffer.byteLength(text, "utf8") > maxPayloadBytes) {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "change-channel payload is too large");
          }
          await q("SELECT pg_notify($1, $2)", [name, text]);
        },
        async subscribe(nextHandler) {
          if (typeof nextHandler !== "function") {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "change-channel subscribe requires a handler");
          }
          handler = nextHandler;
          await connect();
          return () => {
            handler = null;
          };
        },
        async close() {
          closed = true;
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = null;
          const current = client;
          client = null;
          if (current) {
            try {
              await current.end();
            } catch {
              // A connection that is already gone needs no further cleanup.
            }
          }
        }
      };

      changeChannels.add(channel);
      async function connect() {
        if (closed) return;
        const next = new Client({ ...poolConfig, max: undefined, connectionTimeoutMillis: budgets.connectTimeout });
        next.on("notification", (message) => {
          if (!handler) return;
          try {
            handler(JSON.parse(message.payload));
          } catch {
            // A malformed payload from another instance is ignored, never fatal.
          }
        });
        next.on("error", () => {
          scheduleReconnect();
        });
        next.on("end", () => {
          scheduleReconnect();
        });
        await next.connect();
        await next.query(`LISTEN ${JSON.stringify(name)}`);
        // A background LISTEN connection must never keep the process alive: the
        // server closes it explicitly, and this makes a missed close harmless
        // instead of a hung test run or a container that never exits.
        const rawSocket = next.connection && next.connection.stream;
        if (rawSocket && typeof rawSocket.unref === "function") rawSocket.unref();
        client = next;
      }

      function scheduleReconnect() {
        if (closed || !handler || reconnectTimer) return;
        const failed = client;
        client = null;
        if (failed) failed.end().catch(() => {});
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect().catch(() => scheduleReconnect());
        }, 1000);
        if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
      }

      return channel;
    },

    // Safe aggregate only: how many coordination pools this store handed out
    // and how many connections they hold. No connection detail.
    coordinationPoolStats() {
      let max = 0;
      let totalCount = 0;
      let idleCount = 0;
      let waitingCount = 0;
      let unconfirmed = 0;
      for (const record of coordinationPools) {
        max += record.max;
        totalCount += record.pool.totalCount;
        idleCount += record.pool.idleCount;
        waitingCount += record.pool.waitingCount;
        if (record.lastError) unconfirmed += 1;
      }
      // `open` counts pools whose end is not confirmed; a failed end keeps its
      // record so this never becomes a false zero.
      return {
        open: coordinationPools.size,
        unconfirmed,
        max,
        totalCount,
        idleCount,
        waitingCount,
        closed: state.closed
      };
    },

    ...createSqlRepositories({
      query: async (sql, params = []) => (await q(sql, params)).rows,
      execute: async (sql, params = []) => Number((await q(sql, params)).rowCount || 0),
      ph: (index) => `$${index}`,
      table,
      toIso,
      toNum: toNumberOrNull,
      boolIn: (value) => Boolean(value),
      jsonOut: pgJsonOut,
      snapshot: snapshotValue,
      secretBox: secretCrypto,
      auditChain,
      withWriteTx: (fn) => withSerializedTransaction(fn),
      withAuditTx: (fn) => transaction(fn),
      isUniqueViolation: (error) => Boolean(error && error.details && error.details.pgCode === "23505"),
      forUpdateSql: " FOR UPDATE",
      strictReleaseGuard: true,
      resolveAuditLimit: (limit, defaultValue = 100) => {
        if (limit !== undefined && limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `auditEvents limit must be a positive integer`
          );
        }
        return toNumberOrNull(limit) || defaultValue;
      },
      beforeRetentionDelete: async () => {
        await q(`SELECT set_config($1, 'on', true)`, [RETENTION_MARKER]);
      },
      deleteAuditByIds: async (ids) => {
        const result = await q(`DELETE FROM ${table("audit_events")} WHERE id = ANY($1::text[])`, [ids]);
        return result.rowCount || ids.length;
      },
      boundedRead
    }),

    async close() {
      if (state.closePromise) return state.closePromise;
      state.closing = true;
      state.closed = true;
      state.migrated = false;
      clearInterval(probeTimer);

      // Release every LISTEN channel this store handed out before the pool is
      // ended, so a background connection can never outlive the store.
      for (const channel of changeChannels) {
        try {
          await channel.close();
        } catch {
          // An already-closed channel needs no further cleanup.
        }
      }
      changeChannels.clear();

      // pool.end() may be called exactly once; every attempt reuses this promise.
      if (!state.endPromise) {
        state.endPromise = pool.end();
      }

      const attempt = (async () => {
        const deadline = Date.now() + closeTimeoutMs;
        const remaining = () => Math.max(0, deadline - Date.now());
        const sleep = (ms) =>
          new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            if (timer && typeof timer.unref === "function") timer.unref();
          });

        let endSettled = false;
        const settled = state.endPromise.then(
          () => {
            endSettled = true;
          },
          (error) => {
            recordConnectionError(error);
            endSettled = true;
          }
        );

        // Phase 1: let the in-flight init and any well-behaved client drain.
        await Promise.race([ready.catch(() => {}), sleep(remaining())]);
        await Promise.race([settled, sleep(remaining())]);

        if (!endSettled) {
          // Phase 2: the deadline is up. Abort this instance's own in-flight
          // work and destroy its checked-out clients; the server rolls back
          // their open transactions when the connections drop.
          const aborted = new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            "PostgreSQL store was closed while a client was still in use"
          );
          for (const context of transactionContexts) {
            context.aborted = aborted;
          }
          for (const lease of [...inUseLeases]) {
            lease.release(true);
          }
          await Promise.race([settled, sleep(Math.max(500, remaining()))]);
        }

        if (!endSettled || inUseLeases.size > 0) {
          throw new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            "PostgreSQL store close did not complete; retry close()"
          );
        }
      })();

      // A failed close must not be cached as success: clear the memo so a
      // later close() can retry safely.
      state.closePromise = attempt.catch((error) => {
        state.closePromise = null;
        throw error;
      });
      return state.closePromise;
    }
  };

  /**
   * Reads the schema version recorded in the database right now — never a cached
   * value — through the store's own bounded checkout and bounded query path.
   *
   * The readiness diagnostic must not be a bypass: it takes a tracked lease
   * (so a pool queue is respected and close() can abort it), runs the query
   * under the same client-side deadline as every other statement, refuses to run
   * while the store is closed, and reports only stable store errors (no raw
   * driver text). A store that is not migrated yet has no version to report and
   * says so explicitly instead of hanging on `ready`.
   */
  store.readSchemaVersion = () => probeVersion();

  const PG_TABLES = [
    "apis",
    "candidates",
    "approvals",
    "releases",
    "activations",
    "consumers",
    "credentials",
    "bindings",
    "invocations",
    "datasources",
    "accounts",
    "author_tokens",
    "audit_events"
  ];

  /**
   * Reads one table in bounded batches, mapping and counting every row against
   * the shared export budget as it is read. A budget or deadline breach stops
   * the read immediately — later tables are never touched, instead of reading
   * the whole store and only then discovering it was too large.
   */
  async function readCollection(lease, collectionName, tableName, orderBy, mapRow, budgets, deadline, counter) {
    const rows = [];
    let offset = 0;
    for (;;) {
      deadline.assertAlive(`read:${collectionName}`);
      const result = await boundedQuery(
        lease,
        `SELECT * FROM ${table(tableName)} ORDER BY ${orderBy} LIMIT $1 OFFSET $2`,
        [budgets.batchSize, offset],
        `snapshot export ${collectionName}`,
        { deadline }
      );
      for (const row of result.rows) {
        const mapped = mapRow(row);
        counter.add(mapped);
        rows.push(mapped);
      }
      if (result.rows.length < budgets.batchSize) return rows;
      offset += result.rows.length;
    }
  }

  const mapExportApi = (row) => ({
    id: row.id,
    name: row.name,
    ownerTeam: row.owner_team,
    activeReleaseNo: toNumberOrNull(row.active_release_no),
    updatedAt: toIso(row.updated_at),
    ...(row.data || {})
  });
  const mapExportActivation = (row) => ({
    id: row.id,
    apiId: row.api_id,
    fromReleaseNo: toNumberOrNull(row.from_release_no),
    toReleaseNo: toNumberOrNull(row.to_release_no),
    kind: row.kind,
    environment: row.environment || "prod",
    actor: row.actor,
    at: toIso(row.at)
  });
  const mapExportConsumer = (row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    team: row.team,
    responsiblePerson: row.responsible_person,
    revokedAt: toIso(row.revoked_at),
    createdAt: toIso(row.created_at)
  });
  const mapExportInvocation = (row) => ({
    id: row.id,
    traceId: row.trace_id,
    consumerId: row.consumer_id,
    bindingId: row.binding_id,
    apiId: row.api_id,
    releaseNo: toNumberOrNull(row.release_no),
    environment: row.environment || "prod",
    channel: row.channel,
    paramHash: row.param_hash,
    fieldsReturned: row.fields_returned || [],
    rowCount: toNumberOrNull(row.row_count),
    truncated: Boolean(row.truncated),
    outcome: row.outcome,
    durationMs: toNumberOrNull(row.duration_ms),
    requestId: row.request_id,
    at: toIso(row.at)
  });
  const mapExportDatasource = (row) => ({
    id: row.id,
    name: row.name,
    dialect: row.dialect,
    status: row.status,
    environment: row.environment || "prod",
    connectionEnc: row.connection_enc,
    createdAt: toIso(row.created_at)
  });
  const mapExportAuditEvent = (row) => ({
    id: row.id,
    traceId: row.trace_id,
    actorId: row.actor_id,
    actorRoles: row.actor_roles || [],
    actorTeam: row.actor_team,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    summary: row.summary,
    details: row.details || {},
    at: toIso(row.at)
  });

  /** Consistent point-in-time export: one repeatable-read, read-only transaction. */
  store.exportSnapshot = async function exportSnapshot(exportOptions = {}) {
    const options = readOptions(exportOptions, EXPORT_OPTION_KEYS, "snapshot export options");
    // Strict normalisation at the real entry: null / Infinity / unsafe values
    // and values above the hard limit are refused, never defaulted.
    const budgets = normalizeBudgets(options);
    const deadline = createSnapshotDeadline(budgets.totalTimeoutMs, "snapshot export");
    if (state.closed) throw closedError();
    if (!state.initialised) throw closedError();
    const lease = await checkout(deadline, "checkout");
    const counter = createExportCounter(budgets, deadline);
    let failure = null;
    try {
      await boundedQuery(
        lease,
        "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        [],
        "snapshot export",
        { deadline }
      );
      const read = (name, tableName, orderBy, mapRow) =>
        readCollection(lease, name, tableName, orderBy, mapRow, budgets, deadline, counter);
      // Sequential, in COLLECTIONS order: the shared counter sees every row of
      // every table exactly once while the read is still in progress.
      const collections = {};
      collections.apis = await read("apis", "apis", "id", mapExportApi);
      collections.candidates = await read("candidates", "candidates", "id", (row) => row.data);
      collections.approvals = await read("approvals", "approvals", "id", (row) => row.data);
      collections.releases = await read("releases", "releases", "api_id, release_no", (row) => row.data);
      collections.activations = await read("activations", "activations", "id", mapExportActivation);
      collections.consumers = await read("consumers", "consumers", "id", mapExportConsumer);
      collections.credentials = await read("credentials", "credentials", "id", (row) => mapCredentialRow(row, pgMapperHelpers));
      collections.bindings = await read("bindings", "bindings", "id", (row) => mapBindingRow(row, pgMapperHelpers));
      collections.invocations = await read("invocations", "invocations", "id", mapExportInvocation);
      collections.datasources = await read("datasources", "datasources", "id", mapExportDatasource);
      collections.accounts = await read("accounts", "accounts", "id", (row) => mapAccountRow(row, pgMapperHelpers));
      collections.authorTokens = await read("authorTokens", "author_tokens", "token_hash", (row) => mapAuthorTokenRow(row, pgMapperHelpers));
      collections.auditEvents = await read("auditEvents", "audit_events", "id", mapExportAuditEvent);
      // Checked directly before COMMIT: an expired budget rolls the read
      // transaction back instead of publishing a truncated snapshot.
      deadline.assertAlive("commit");
      await boundedQuery(lease, "COMMIT", [], "snapshot export", { deadline });
      return { snapshotVersion: SNAPSHOT_VERSION, exportedAt: new Date().toISOString(), collections };
    } catch (error) {
      failure = error;
      try {
        // The rollback is never blocked by the expired snapshot deadline: the
        // transaction must be able to unwind.
        await boundedQuery(lease, "ROLLBACK", [], "snapshot export", {
          allowWhenClosed: true,
          timeoutMs: ROLLBACK_TIMEOUT_MS
        });
      } catch {
        /* the transaction may already be gone */
      }
      throw error;
    } finally {
      lease.release(Boolean(failure));
    }
  };

  async function probeVersion() {
    if (state.closed) throw closedError();
    // A readiness downgrade (for example a database recorded as newer than this
    // build) must not stop the diagnostic: it exists to report exactly that.
    // Only a store whose migrations never completed has nothing to report.
    if (!state.initialised) {
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        "PostgreSQL store is not ready: migrations have not completed"
      );
    }
    const lease = await checkout();
    let failure = null;
    try {
      if (state.closed) throw closedError();
      // Reuse the migration helper through a controlled query wrapper so the
      // client itself is never exposed outside the store.
      const boundedClient = {
        query: (text, params) => boundedQuery(lease, text, params, "readiness probe")
      };
      const version = await readSchemaVersion(boundedClient, schema);
      // A probe that finished during close must not report a version.
      if (state.closed) throw closedError();
      return version;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      lease.release(Boolean(failure));
    }
  }

  /** Atomic import into an empty target under the store's serialization lock. */
  store.importSnapshot = async function importSnapshot(snapshot, importOptions = {}) {
    const prepared = prepareSnapshotInput(snapshot, importOptions, IMPORT_OPTION_KEYS, "snapshot import");
    const options = prepared.options;
    assertEmptyImportAllowed(options);
    assertNoCryptoOverride(options);
    // The target key is always this store instance's configured key; a caller
    // can never substitute a provider that accepts ciphertext the store cannot
    // actually decrypt.
    const targetCrypto = secretCrypto;
    if (options.reencrypt) reencryptConnections(prepared.collections, options.sourceCrypto, targetCrypto);
    else assertSnapshotCiphertexts(prepared.collections, targetCrypto);
    const payload = prepared.snapshot;
    const deadline = prepared.deadline;

    return withSerializedTransaction(async () => {
      deadline.assertAlive("queue");
      for (const tableName of PG_TABLES) {
        deadline.assertAlive("empty-check");
        const result = await q(`SELECT count(*)::int AS total FROM ${table(tableName)}`);
        if (Number(result.rows[0].total) > 0) {
          const error = snapshotError("target is not empty; snapshot import requires an empty target");
          error.emptyTargetRequired = true;
          throw error;
        }
      }
      const insert = async (tableName, columns, values) => {
        // Every row re-checks the same total deadline; an expired budget aborts
        // before COMMIT and the transaction rolls back.
        deadline.assertAlive("insert");
        const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
        await q(
          `INSERT INTO ${table(tableName)} (${columns.join(", ")}) VALUES (${placeholders})`,
          values
        );
      };
      const collections = payload.collections;
      for (const item of collections.apis) {
        const { id, name, ownerTeam, activeReleaseNo, updatedAt, ...rest } = item;
        await insert(
          "apis",
          ["id", "name", "owner_team", "active_release_no", "updated_at", "data"],
          [id, name || id, ownerTeam || "default", toNumberOrNull(activeReleaseNo), updatedAt || null, JSON.stringify(rest)]
        );
      }
      for (const item of collections.candidates) {
        await insert(
          "candidates",
          ["id", "api_id", "definition_hash", "state", "base_release_no", "proposed_by", "created_at", "data"],
          [item.id, item.apiId, item.definitionHash, item.state, toNumberOrNull(item.baseReleaseNo), item.proposedBy ?? null, item.createdAt ?? null, JSON.stringify(item)]
        );
      }
      for (const item of collections.approvals) {
        await insert(
          "approvals",
          ["id", "candidate_id", "definition_hash", "reviewer", "role", "decision", "comment", "at", "data"],
          [item.id, item.candidateId, item.definitionHash ?? null, item.reviewer ?? null, item.role ?? null, item.decision ?? null, item.comment ?? "", item.at ?? null, JSON.stringify(item)]
        );
      }
      for (const item of collections.releases) {
        await insert(
          "releases",
          ["api_id", "release_no", "candidate_id", "definition_hash", "activated_by", "activated_at", "data"],
          [item.apiId, item.releaseNo, item.candidateId ?? null, item.definitionHash ?? null, item.activatedBy ?? "unknown", item.activatedAt ?? null, JSON.stringify(item)]
        );
      }
      for (const item of collections.activations) {
        await insert(
          "activations",
          ["id", "api_id", "from_release_no", "to_release_no", "kind", "environment", "actor", "at"],
          [
            item.id,
            item.apiId,
            toNumberOrNull(item.fromReleaseNo),
            toNumberOrNull(item.toReleaseNo),
            item.kind ?? "publish",
            item.environment ?? "prod",
            item.actor ?? "unknown",
            item.at ?? null
          ]
        );
      }
      for (const item of collections.consumers) {
        await insert(
          "consumers",
          ["id", "name", "kind", "team", "responsible_person", "revoked_at", "created_at"],
          [item.id, item.name, item.kind ?? "system", item.team ?? null, item.responsiblePerson ?? null, item.revokedAt ?? null, item.createdAt ?? null]
        );
      }
      for (const item of collections.credentials) {
        await insert(
          "credentials",
          ["id", "consumer_id", "name", "token_hash", "token_prefix", "expires_at", "last_used_at", "revoked_at", "created_at"],
          [item.id, item.consumerId ?? null, item.name ?? null, item.tokenHash ?? null, item.tokenPrefix ?? null, item.expiresAt ?? null, item.lastUsedAt ?? null, item.revokedAt ?? null, item.createdAt ?? null]
        );
      }
      for (const item of collections.bindings) {
        await insert(
          "bindings",
          ["id", "consumer_id", "api_id", "environment", "allowed_fields", "rate_limit_per_min", "expires_at", "approved_by", "revoked_at", "created_at"],
          [item.id, item.consumerId, item.apiId, item.environment ?? "prod", JSON.stringify(item.allowedFields || []), toNumberOrNull(item.rateLimitPerMin) ?? 100, item.expiresAt ?? null, item.approvedBy ?? null, item.revokedAt ?? null, item.createdAt ?? null]
        );
      }
      for (const item of collections.invocations) {
        await insert(
          "invocations",
          ["id", "trace_id", "consumer_id", "binding_id", "api_id", "release_no", "environment", "channel", "param_hash", "fields_returned", "row_count", "truncated", "outcome", "duration_ms", "request_id", "at"],
          [item.id, item.traceId ?? null, item.consumerId ?? null, item.bindingId ?? null, item.apiId ?? null, toNumberOrNull(item.releaseNo), item.environment ?? "prod", item.channel ?? "http", item.paramHash ?? "none", JSON.stringify(item.fieldsReturned || []), toNumberOrNull(item.rowCount) ?? 0, Boolean(item.truncated), item.outcome ?? "OK", toNumberOrNull(item.durationMs) ?? 0, item.requestId ?? null, item.at ?? null]
        );
      }
      for (const item of collections.datasources) {
        await insert(
          "datasources",
          ["id", "name", "dialect", "status", "environment", "connection_enc", "created_at"],
          [item.id, item.name ?? item.id, item.dialect ?? "postgresql", item.status ?? "connected", item.environment ?? "prod", item.connectionEnc ?? null, item.createdAt ?? null]
        );
      }
      for (const item of collections.accounts) {
        await insert(
          "accounts",
          ["id", "name", "kind", "roles", "team", "status", "created_at"],
          [item.id, item.name ?? item.id, item.kind === "service" ? "service" : "person", JSON.stringify(item.roles || []), item.team ?? "default", item.status ?? "active", item.createdAt ?? null]
        );
      }
      for (const item of collections.authorTokens) {
        await insert(
          "author_tokens",
          ["id", "token_hash", "account_id", "roles", "team", "scope", "token_kind", "ip_allowlist", "name", "token_prefix", "last_used_at", "expires_at", "revoked_at", "created_at"],
          [item.id ?? null, item.tokenHash, item.accountId, JSON.stringify(item.roles || []), item.team ?? "default", item.scope ?? "author", item.tokenKind ?? null, JSON.stringify(item.ipAllowlist || []), item.name ?? "author-token", item.tokenPrefix ?? null, item.lastUsedAt ?? null, item.expiresAt ?? null, item.revokedAt ?? null, item.createdAt ?? null]
        );
      }
      for (const item of collections.auditEvents) {
        await insert(
          "audit_events",
          ["id", "trace_id", "actor_id", "actor_roles", "actor_team", "action", "target_type", "target_id", "summary", "details", "at"],
          [item.id, item.traceId ?? null, item.actorId ?? null, JSON.stringify(item.actorRoles || []), item.actorTeam ?? null, item.action ?? "UNKNOWN", item.targetType ?? null, item.targetId ?? null, item.summary ?? "", JSON.stringify(typeof item.details === "object" && item.details !== null ? item.details : {}), item.at ?? null]
        );
      }
      return { imported: countSnapshotRecords(payload) };
    }, { deadline });
  };

  // Person sessions and one-time login-flow records (review-05 §2). They use
  // the same `q()`/`transaction()` plumbing as every other namespace, so a
  // session write joins the caller's transaction and the audit event with it.
  const sqlSessionNamespaces = createSqlSessionNamespaces({
    tx: (fn) => store.transaction(fn),
    query: async (sql, params) => (await q(sql, params)).rows,
    ph: (index) => "$" + index,
    jsonParam: (index) => "$" + index,
    clock: "(extract(epoch from now()) * 1000)::bigint",
    clockText: "now()",
    parseJson: (value) => (typeof value === "string" ? JSON.parse(value) : value),
    table: (name) => `"${schema}"."${name}"`
  });
  store.sessions = sqlSessionNamespaces.sessions;
  store.oneTime = sqlSessionNamespaces.oneTime;
  store.notifications = createSqlOutbox({
    query: async (sql, params) => (await q(sql, params)).rows,
    ph: (index) => "$" + index,
    parseJson: (value) => (typeof value === "string" ? JSON.parse(value) : value),
    table: (name) => `"${schema}"."${name}"`
  });

  return store;
}

module.exports = { createPostgresStore, CODE_SCHEMA_VERSION };
