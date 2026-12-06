const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { rewritePlaceholders } = require("../../kernel/sql");
const { withTransaction, recordAudit, auditActor } = require("../support");
const { pinConnection, withTimeout, StageTimeoutError } = require("./net");
const {
  validateSingleWriteSql,
  bindWriteParams,
  extractPgExplainRows,
  createWriteIdempotencyCache
} = require("./write.ts");

const SUPPORTED_DIALECTS = new Set(["postgresql", "mysql"]);
const ALLOWED_CONNECTION_KEYS = new Set(["host", "port", "database", "user", "password", "ssl"]);
const ALLOWED_SSL_KEYS = new Set(["ca", "cert", "key", "servername", "rejectUnauthorized"]);

// Environments are a closed set (review-06 §1): a data source, candidate,
// approval, release, binding or invocation can only belong to one of them.
const ENVIRONMENTS = Object.freeze(["dev", "test", "prod"]);

function requireEnvironment(value, fallback = "prod") {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || !ENVIRONMENTS.includes(value)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `environment must be one of: ${ENVIRONMENTS.join(", ")}`);
  }
  return value;
}

// Reduces a driver SQL string to a single statement and strips one trailing
// semicolon, while ignoring semicolons inside strings, comments and dollar
// quotes. Anything else (multi-statement, unterminated literal) is rejected.
function toSingleStatement(sql) {
  let index = 0;
  const length = sql.length;
  let lastMeaningful = -1;
  let semicolonAt = -1;

  while (index < length) {
    const ch = sql[index];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const isEscapeString =
        quote === "'" &&
        index > 0 &&
        (sql[index - 1] === "E" || sql[index - 1] === "e") &&
        !/[A-Za-z0-9_]/.test(sql[index - 2] || "");
      index += 1;
      let closed = false;
      while (index < length) {
        if (isEscapeString && sql[index] === "\\") {
          index += 2;
          continue;
        }
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) return { error: "unterminated quoted literal" };
      lastMeaningful = index - 1;
      continue;
    }
    if (ch === "-" && sql[index + 1] === "-") {
      while (index < length && sql[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && sql[index + 1] === "*") {
      // PostgreSQL block comments nest.
      let depth = 1;
      index += 2;
      while (index < length && depth > 0) {
        if (sql[index] === "/" && sql[index + 1] === "*") {
          depth += 1;
          index += 2;
          continue;
        }
        if (sql[index] === "*" && sql[index + 1] === "/") {
          depth -= 1;
          index += 2;
          continue;
        }
        index += 1;
      }
      if (depth > 0) return { error: "unterminated block comment" };
      continue;
    }
    if (ch === "$") {
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(index));
      if (tag) {
        const end = sql.indexOf(tag[0], index + tag[0].length);
        if (end === -1) return { error: "unterminated dollar-quoted string" };
        index = end + tag[0].length;
        lastMeaningful = index - 1;
        continue;
      }
    }
    if (ch === ";") {
      if (semicolonAt !== -1) return { error: "multiple statements are not allowed" };
      semicolonAt = index;
      lastMeaningful = index;
      index += 1;
      continue;
    }
    if (!/\s/.test(ch)) lastMeaningful = index;
    index += 1;
  }

  // A single top-level semicolon is only allowed as the final meaningful
  // character; SQL after it is a second statement.
  if (semicolonAt !== -1 && lastMeaningful !== semicolonAt) {
    return { error: "multiple statements are not allowed" };
  }
  let trimmed = sql;
  if (semicolonAt !== -1) trimmed = sql.slice(0, semicolonAt);
  const stripped = trimmed.trim();
  if (!stripped) return { error: "empty statement" };
  if (!/^\s*(SELECT|WITH|VALUES|TABLE)\b/i.test(stripped)) {
    return { error: "only read-only SELECT statements can be bounded" };
  }
  return { sql: stripped };
}

function normalizeAndValidateConnection(connInput, allowedHosts = [], isDevInsecure = false, hasAdapter = false) {
  if (typeof connInput === "string") {
    connInput = { connectionString: connInput };
  }
  if (!connInput) {
    if (hasAdapter || isDevInsecure) connInput = {};
    else throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Missing connection configuration");
  }

  // Reject custom options / statement_timeout injection (N6)
  if (connInput.options !== undefined || connInput.statement_timeout !== undefined) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Custom connection options are not permitted");
  }
  for (const key of Object.keys(connInput)) {
    if (!ALLOWED_CONNECTION_KEYS.has(key) && key !== "connectionString") {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unknown connection field '${key}' is not permitted`);
    }
  }

  if (connInput.ssl !== undefined && connInput.ssl !== true) {
    if (typeof connInput.ssl !== "object" || connInput.ssl === null) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Connection 'ssl' must be true or a supported object");
    }
    for (const key of Object.keys(connInput.ssl)) {
      if (!ALLOWED_SSL_KEYS.has(key)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unknown ssl option '${key}' is not permitted`);
      }
    }
    if (connInput.ssl.rejectUnauthorized !== undefined && typeof connInput.ssl.rejectUnauthorized !== "boolean") {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "ssl.rejectUnauthorized must be a boolean");
    }
    if (connInput.ssl.rejectUnauthorized === false) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "TLS certificate verification cannot be disabled");
    }
  }

  let host = "";
  let port = 5432;
  let database = "";
  let user = "";
  let password = "";
  let ssl = undefined;

  if (connInput.connectionString) {
    let parsedUrl;
    try {
      parsedUrl = new URL(connInput.connectionString);
    } catch {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Invalid connectionString format");
    }
    if (!["postgres:", "postgresql:"].includes(parsedUrl.protocol)) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Unsupported connection protocol '${parsedUrl.protocol}'; only postgres/postgresql are allowed`
      );
    }

    if (parsedUrl.search && parsedUrl.search.length > 1) {
      const searchParams = parsedUrl.searchParams;
      const seen = new Set();
      for (const [key] of searchParams) {
        if (key !== "ssl" && key !== "sslmode") {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `Unsupported or dangerous query parameter '${key}' in connectionString`
          );
        }
        if (seen.has(key)) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Duplicate query parameter '${key}' in connectionString`);
        }
        seen.add(key);
      }
      const sslValue = searchParams.get("ssl");
      if (sslValue !== null && !["true", "1"].includes(sslValue)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "TLS is required for data source connections");
      }
      const sslMode = searchParams.get("sslmode");
      if (sslMode !== null && !["require", "verify-ca", "verify-full"].includes(sslMode.toLowerCase())) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `Unsupported sslmode '${sslMode}'; certificate verification cannot be disabled`
        );
      }
    }

    host = parsedUrl.hostname;
    port = parsedUrl.port ? parseInt(parsedUrl.port, 10) : 5432;
    database = parsedUrl.pathname ? parsedUrl.pathname.replace(/^\//, "") : "";
    user = parsedUrl.username ? decodeURIComponent(parsedUrl.username) : "";
    password = parsedUrl.password ? decodeURIComponent(parsedUrl.password) : "";
    if (parsedUrl.searchParams.get("ssl") === "true" || parsedUrl.searchParams.get("sslmode") === "require") {
      ssl = true;
    }
  } else {
    host = connInput.host || ((hasAdapter || isDevInsecure) ? "127.0.0.1" : "");
    port = connInput.port || 5432;
    database = connInput.database || "";
    user = connInput.user || "";
    password = connInput.password || "";
    ssl = connInput.ssl;
  }

  validateHost(host, allowedHosts, isDevInsecure || hasAdapter);

  const cleanConfig = { host, port, database, user, password };
  if (ssl !== undefined) cleanConfig.ssl = ssl;
  return cleanConfig;
}

function validateHost(host, allowedHosts = [], isDevInsecure = false) {
  if (!host) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Host cannot be empty");
  }

  // Block cloud metadata addresses (IPv4 & IPv6 SSRF prevention)
  if (
    host === "169.254.169.254" ||
    host.startsWith("169.254.") ||
    host === "fd00:ec2::254" ||
    host.toLowerCase() === "[fd00:ec2::254]"
  ) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Connection to metadata service address '${host}' is forbidden`
    );
  }

  const hasAllowedHosts = Array.isArray(allowedHosts) && allowedHosts.length > 0;
  if (!hasAllowedHosts) {
    if (!isDevInsecure) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        "Production requires 'allowedHosts' to be explicitly configured for data sources"
      );
    }
  } else {
    const isAllowed = allowedHosts.some((ah) => ah === host || (ah.startsWith("*.") && host.endsWith(ah.slice(1))));
    if (!isAllowed) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Host '${host}' is not in allowedHosts whitelist`
      );
    }
  }
}

function createDataSourceRegistry(store, options = {}) {
  const datasourceAdapters = { ...(options.datasourceAdapters || {}) };
  const allowedHosts = options.allowedHosts || [];
  const isDevInsecure =
    options.isDevInsecure !== undefined ? Boolean(options.isDevInsecure) : process.env.DATAAPI_DEV_INSECURE === "1";

  const pgPools = new Map();
  let ownedMysqlAdapter = null;
  function getAdapter(dialect) {
    if (datasourceAdapters[dialect]) return datasourceAdapters[dialect];
    if (dialect === "mysql") {
      if (!ownedMysqlAdapter) {
        // Lazy require avoids circular load with adapters/mysql importing validateHost.
        const { createMysqlAdapter } = require("./adapters/mysql");
        ownedMysqlAdapter = createMysqlAdapter({
          allowedHosts,
          isDevInsecure,
          ...(dnsResolver ? { resolver: dnsResolver } : {})
        });
      }
      return ownedMysqlAdapter;
    }
    return null;
  }
  const writeIdempotency = createWriteIdempotencyCache({ store });
  const pendingEnds = new Map();
  const poolClosed = new WeakSet();
  const tempPools = new Set();

  // Map<pool, reason>: the pool reference is retained so a later close can
  // actually retry it instead of only repeating a stale message.
  const closeFailures = new Map();
  let closed = false;
  let closePromise = null;

  function retirePool(pool) {
    if (poolClosed.has(pool)) return Promise.resolve(true);
    const inflight = pendingEnds.get(pool);
    if (inflight) return inflight;

    const attempt = (async () => {
      try {
        // A synchronous throw from end() must not lose the pool reference.
        await pool.end();
        poolClosed.add(pool); // completed pools are not retained
        closeFailures.delete(pool);
        return true;
      } catch (err) {
        closeFailures.set(pool, err && err.message ? err.message : "pool end failed");
        return false;
      } finally {
        pendingEnds.delete(pool);
      }
    })();
    pendingEnds.set(pool, attempt);
    return attempt;
  }

  function assertOpen() {
    if (closed) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Data source registry is closed", { retry: false });
    }
  }

  const dnsResolver = options.dnsResolver || null;

  // Internal budgets may be shortened by a controlled factory (tests only) and
  // are strictly validated: positive integers with an upper bound.
  function budgetOption(name, value, fallback, max) {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Invalid ${name}: must be a positive integer <= ${max}`
      );
    }
    return value;
  }
  const budgets = {
    resolve: budgetOption("resolveTimeoutMs", options.resolveTimeoutMs, 3000, 60000),
    connect: budgetOption("connectTimeoutMs", options.connectTimeoutMs, 5000, 60000),
    probe: budgetOption("probeTimeoutMs", options.probeTimeoutMs, 4000, 60000),
    querySlack: budgetOption("queryTimeoutSlackMs", options.queryTimeoutSlackMs, 2000, 60000),
    rollback: budgetOption("rollbackTimeoutMs", options.rollbackTimeoutMs, 3000, 60000),
    stage: budgetOption("stageTimeoutMs", options.stageTimeoutMs, 5000, 60000),
    close: budgetOption("closeTimeoutMs", options.closeTimeoutMs, 5000, 60000)
  };

  // Test-only injection point for pool lifecycle races. Defaults to the real
  // pg.Pool; this is a factory option, never a driver connection parameter.
  const PoolFactory = options.poolFactory || null;

  function createPool(config) {
    // The injected factory is a plain function returning a pool object; the
    // default path constructs the real pg.Pool.
    if (PoolFactory) return PoolFactory(config);
    let Pool;
    try {
      Pool = require("pg").Pool;
    } catch {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "pg driver is not installed");
    }
    return new Pool(config);
  }

  // Resolves and validates the host, returning a connection pinned to the
  // checked IP so the driver cannot re-resolve a different target later.
  async function resolvePinned(connConfig, options = {}) {
    const pinned = await pinConnection(connConfig, {
      allowedHosts,
      isDevInsecure,
      resolver: dnsResolver,
      // An internal caller (the scheduled health path) may shorten the DNS
      // budget; the default path is unchanged, and the safety rules (allow-list,
      // pinning, category-only errors) are untouched.
      resolveTimeoutMs: options.resolveTimeoutMs === undefined ? budgets.resolve : options.resolveTimeoutMs
    });
    if (pinned.error) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Data source host rejected: ${pinned.error}`);
    }
    return pinned;
  }

  function getPgPool(dsId, connConfig) {
    assertOpen();
    const fingerprint = JSON.stringify(connConfig);
    const existing = pgPools.get(dsId);
    if (existing && existing.fingerprint === fingerprint) return existing.pool;
    if (existing) retirePool(existing.pool);
    const pool = createPool({
      ...connConfig,
      connectionTimeoutMillis: budgets.connect,
      idleTimeoutMillis: 30000,
      max: 10
    });
    // One controlled listener per pool, never per request.
    pool.on("error", () => {});
    pgPools.set(dsId, { pool, fingerprint });
    return pool;
  }

  async function checkoutPgClientForDs(dsId, ds) {
    if (!ds) {
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        `Data source '${dsId}' is not registered or unavailable`,
        { retry: true }
      );
    }
    if (ds.status === "unavailable") {
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        `Data source '${dsId}' is currently unavailable`,
        { retry: true }
      );
    }
    const hasRealPgConn = Boolean(ds?.connection && (ds.connection.connectionString || ds.connection.host));
    if (!hasRealPgConn) {
      throw new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        `Data source '${dsId}' has no active connection configured`,
        { retry: true }
      );
    }
    const connConfig = (await resolvePinned(ds.connection)).config;
    assertOpen();
    const pool = getPgPool(dsId, connConfig);
    let client;
    let pendingCheckout = null;
    try {
      pendingCheckout = pool.connect();
      client = await withTimeout(pendingCheckout, budgets.connect, "checkout");
      return client;
    } catch {
      if (pendingCheckout) {
        pendingCheckout.then((late) => late.release(true)).catch(() => {});
      }
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Cannot connect to data source '${dsId}'`, {
        retry: true
      });
    }
  }

  return {
    /**
     * Probe one data source (by id) or one raw connection.
     *
     * The optional second argument is an internal round budget for callers such
     * as the scheduled health job: `deadline` is a monotonic deadline object
     * (`remaining()`/`expired()`/`assertAlive()`), `deadlineAt` an absolute
     * timestamp, and `signal` an AbortSignal. The budget is re-checked before
     * every new side effect and a zero remainder is never replaced by a default;
     * nothing else changes - TLS policy, the host allow-list, DNS pinning,
     * secret redaction and pool ownership are exactly the same, and a call
     * without options behaves as before.
     */
    async testConnection(dsIdOrConn, roundOptions = {}) {
      const roundSignal = roundOptions && roundOptions.signal ? roundOptions.signal : null;
      const roundDeadline =
        roundOptions && roundOptions.deadline && typeof roundOptions.deadline.remaining === "function"
          ? roundOptions.deadline
          : null;
      const roundDeadlineAt =
        roundOptions && roundOptions.deadlineAt !== undefined && roundOptions.deadlineAt !== null
          ? roundOptions.deadlineAt
          : null;
      const roundBudget = (configured) => {
        if (roundDeadline) {
          const left = roundDeadline.remaining();
          return left > 0 ? Math.min(configured, left) : 0;
        }
        if (roundDeadlineAt === null) return configured;
        const left = roundDeadlineAt - Date.now();
        return left > 0 ? Math.min(configured, left) : 0;
      };
      // The round is over when it was cancelled or its budget is gone. Neither
      // case may start a new side effect, and neither may report success.
      const roundOver = () => {
        if (roundSignal && roundSignal.aborted) return "cancelled";
        if (roundDeadline) return roundDeadline.remaining() <= 0 ? "deadline" : null;
        if (roundDeadlineAt !== null) return roundDeadlineAt - Date.now() <= 0 ? "deadline" : null;
        return null;
      };
      if (roundSignal && roundSignal.aborted) return { ok: false, error: "cancelled" };
      if (roundDeadline && roundDeadline.expired && roundDeadline.expired()) return { ok: false, error: "deadline" };
      if (roundDeadlineAt !== null && roundDeadlineAt - Date.now() <= 0) return { ok: false, error: "deadline" };
      assertOpen();
      let connConfig;
      if (typeof dsIdOrConn === "string") {
        // A caller with a round budget reads the row (and decrypts it) inside
        // that budget when the store offers the bounded read; the default path
        // keeps the ordinary store call.
        const ds =
          roundDeadline && typeof store.datasources.getWithin === "function"
            ? await store.datasources.getWithin(dsIdOrConn, roundDeadline)
            : await store.datasources.get(dsIdOrConn);
        if (!ds) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${dsIdOrConn}' not found`);
        }
        const dialect = ds.dialect || "postgresql";
        const adapter = getAdapter(dialect);
        if (adapter) {
          assertOpen();
          return adapter.testConnection(ds, roundOptions);
        }
        const overBeforeResolve = roundOver();
        if (overBeforeResolve) return { ok: false, error: overBeforeResolve };
        try {
          connConfig = (
            await resolvePinned(ds.connection, {
              resolveTimeoutMs: roundBudget(budgets.resolve)
            })
          ).config;
        } catch {
          const over = roundOver();
          if (over) return { ok: false, error: over };
          return { ok: false, error: "unreachable" };
        }
      } else {
        if (dsIdOrConn && typeof dsIdOrConn === "object" && dsIdOrConn.dialect === "mysql") {
          const adapter = getAdapter("mysql");
          assertOpen();
          return adapter.testConnection({ connection: dsIdOrConn }, roundOptions);
        }
        const overBeforeResolve = roundOver();
        if (overBeforeResolve) return { ok: false, error: overBeforeResolve };
        try {
          const normalized = normalizeAndValidateConnection(dsIdOrConn, allowedHosts, isDevInsecure);
          connConfig = (
            await resolvePinned(normalized, {
              resolveTimeoutMs: roundBudget(budgets.resolve)
            })
          ).config;
        } catch {
          const over = roundOver();
          if (over) return { ok: false, error: over };
          return { ok: false, error: "unreachable" };
        }
      }

      if (!connConfig || (!connConfig.connectionString && !connConfig.host)) {
        return { ok: false, error: "unreachable" };
      }

      // connConfig is already normalised and pinned to a validated address; a
      // second whitelist comparison here would re-check the bare IP against a
      // domain-only whitelist and wrongly fail.
      const validatedConn = connConfig;

      const overBeforePool = roundOver();
      if (overBeforePool) return { ok: false, error: overBeforePool };
      const connectBudget = roundBudget(budgets.connect);
      const probeBudget = roundBudget(budgets.probe);
      // No `|| default` fallback: an exhausted round must not be turned back
      // into a full probe budget.
      if (connectBudget <= 0 || probeBudget <= 0) return { ok: false, error: "deadline" };

      let tempPool;
      try {
        tempPool = createPool({ ...validatedConn, connectionTimeoutMillis: Math.max(1, Math.min(3000, connectBudget)) });
      } catch {
        return { ok: false, error: "unreachable" };
      }
      tempPool.on("error", () => {});
      tempPools.add(tempPool);
      let client;
      let pendingConnect = null;
      try {
        // The pool factory itself can consume the whole budget.
        const overAfterPool = roundOver();
        if (overAfterPool) return { ok: false, error: overAfterPool };
        pendingConnect = tempPool.connect();
        const connectWaitMs = roundBudget(budgets.probe);
        if (connectWaitMs <= 0) return { ok: false, error: "deadline" };
        client = await withTimeout(pendingConnect, connectWaitMs, "connect");
        // Re-check after the borrow: a connection that arrives after the round
        // ended is released (the finally below) instead of being used.
        const overAfterCheckout = roundOver();
        if (overAfterCheckout) return { ok: false, error: overAfterCheckout };
        const queryWaitMs = roundBudget(budgets.probe);
        if (queryWaitMs <= 0) return { ok: false, error: "deadline" };
        await withTimeout(client.query("SELECT 1"), queryWaitMs, "probe");
        // And once more before reporting success: a probe that finished after
        // the round ended is not a healthy round.
        const overAfterProbe = roundOver();
        if (overAfterProbe) return { ok: false, error: overAfterProbe };
        return { ok: true };
      } catch (err) {
        // A late checkout must still be released into the pool/closed.
        if (!client && pendingConnect) {
          pendingConnect.then((late) => late.release(true)).catch(() => {});
        }
        let category = "unreachable";
        const msg = String(err.message || "").toLowerCase();
        if (msg.includes("password") || msg.includes("auth") || msg.includes("credentials")) {
          category = "auth_failed";
        } else if (msg.includes("timeout") || msg.includes("timed out")) {
          category = "timeout";
        }
        // Stable category only: never log the driver message or the target.
        console.error("[Datasource] testConnection failed", { phase: "probe", category });
        return { ok: false, error: category };
      } finally {
        if (client) client.release(true);
        // Ownership moves to closeFailures when the bounded close fails, so
        // close() can retry the retained reference instead of double-ending.
        const tempEnded = await withTimeout(retirePool(tempPool), budgets.close, "temp pool close").catch(
          () => false
        );
        if (tempEnded) tempPools.delete(tempPool);
      }
    },

    async register({ id, name, dialect = "postgresql", connection = {}, environment = "prod", actor = null }) {
      assertOpen();
      if (!id) throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Data source id is required");
      if (!SUPPORTED_DIALECTS.has(dialect)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Dialect '${dialect}' is currently unsupported`);
      }
      // A data source belongs to exactly one environment (review-06 §1).
      const normalizedEnvironment = requireEnvironment(environment);

      const hasInjectedAdapter = Boolean(datasourceAdapters[dialect]);
      let validatedConnection;
      if (dialect === "mysql" && !hasInjectedAdapter) {
        const { normalizeMysqlConnection } = require("./adapters/mysql");
        validatedConnection = normalizeMysqlConnection(connection, {
          allowedHosts,
          isDevInsecure
        });
      } else {
        validatedConnection = normalizeAndValidateConnection(connection, allowedHosts, isDevInsecure, hasInjectedAdapter);
      }
      // The original hostname is persisted so every later use re-resolves it;
      // IP pinning happens only at connect time.
      const resolvedConnection = validatedConnection;
      if (dialect === "postgresql" && !hasInjectedAdapter) {
        // Reject a bad target up front even though the original name is stored.
        await resolvePinned(validatedConnection);
      }
      assertOpen(); // the registry may have closed while DNS/probe ran

      let status = "unavailable";
      const adapter = getAdapter(dialect);
      if (adapter) {
        try {
          const testRes = await adapter.testConnection({ connection: validatedConnection });
          if (testRes?.ok) status = "connected";
        } catch {}
      } else if (resolvedConnection && (resolvedConnection.host || resolvedConnection.database)) {
        const testRes = await this.testConnection(resolvedConnection);
        status = testRes.ok ? "connected" : "unavailable";
      }

      const record = {
        id,
        name: name || id,
        dialect,
        environment: normalizedEnvironment,
        connection: resolvedConnection,
        status,
        createdAt: new Date().toISOString()
      };
      return withTransaction(store, async () => {
        const existing = await store.datasources.get(id);
        if (existing) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Data source '${id}' already exists`);
        }
        const created = await store.datasources.create(record);
        await recordAudit(store, auditActor(actor, { id: "system" }), "datasource.create", "datasource", created.id, `Created data source ${created.id}`);
        return created;
      });
    },

    async update(id, patch = {}, actor = null) {
      assertOpen();
      const existing = await store.datasources.get(id);
      if (!existing) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${id}' not found`);
      }

      const allowedPatch = {};
      if (patch.name !== undefined) allowedPatch.name = patch.name;
      if (patch.environment !== undefined) {
        // R207-04: a data source's environment is part of its identity. Moving
        // an existing data source between environments would let a release
        // proposed against one environment silently read another's data, so a
        // change is refused outright; register a separate data source instead.
        const requestedEnvironment = requireEnvironment(patch.environment);
        const currentEnvironment = existing.environment || "prod";
        if (requestedEnvironment !== currentEnvironment) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `Data source '${id}' belongs to environment '${currentEnvironment}' and cannot be moved to '${requestedEnvironment}'; register a separate data source`
          );
        }
        allowedPatch.environment = requestedEnvironment;
      }
      if (patch.connection !== undefined) {
        const hasInjectedAdapter = Boolean(datasourceAdapters[existing.dialect]);
        let normalized;
        if (existing.dialect === "mysql" && !hasInjectedAdapter) {
          const { normalizeMysqlConnection } = require("./adapters/mysql");
          normalized = normalizeMysqlConnection(patch.connection, { allowedHosts, isDevInsecure });
        } else {
          normalized = normalizeAndValidateConnection(patch.connection, allowedHosts, isDevInsecure, hasInjectedAdapter);
        }
        if (existing.dialect === "postgresql" && !hasInjectedAdapter) {
          await resolvePinned(normalized);
        }
        assertOpen(); // the registry may have closed while DNS/probe ran
        allowedPatch.connection = normalized;
      }

      let status = existing.status;
      if (allowedPatch.connection) {
        const adapter = getAdapter(existing.dialect);
        if (adapter) {
          try {
            const testRes = await adapter.testConnection({ connection: allowedPatch.connection });
            status = testRes?.ok ? "connected" : "unavailable";
          } catch {
            status = "unavailable";
          }
        } else {
          const testRes = await this.testConnection(allowedPatch.connection);
          status = testRes.ok ? "connected" : "unavailable";
        }
      }

      return withTransaction(store, async () => {
        const updated = await store.datasources.update(id, { ...allowedPatch, status });
        await recordAudit(store, auditActor(actor, { id: "system" }), "datasource.update", "datasource", id, `Updated data source ${id}`, {
          modifiedFields: Object.keys(allowedPatch)
        });
        return updated;
      });
    },

    async get(id) {
      const ds = await store.datasources.get(id);
      if (!ds) return null;
      const { connection, ...safe } = ds;
      return safe;
    },

    async list() {
      const all = await store.datasources.list();
      return all.map(({ connection, ...safe }) => safe);
    },

    /**
     * Read-only connection statistics for the pools this registry owns
     * (review-191). Only the data source id and pool counts leave the module:
     * never a URL, host, user, credential or SQL. A data source whose pool has
     * not been created yet is simply absent, because pools are built lazily on
     * first use — the caller must not read a missing entry as "0 connections".
     */
    poolStats() {
      const pools = [];
      for (const [id, entry] of pgPools) {
        pools.push({
          id,
          max: entry.pool.options && Number.isInteger(entry.pool.options.max) ? entry.pool.options.max : null,
          total: entry.pool.totalCount,
          idle: entry.pool.idleCount,
          waiting: entry.pool.waitingCount
        });
      }
      pools.sort((left, right) => left.id.localeCompare(right.id));
      return {
        closed,
        // Pools are created on first use, so an empty list is not a claim that
        // this registry will never open a connection.
        lazy: true,
        pools,
        // Pools whose bounded close did not confirm: never reported as gone.
        unconfirmed: closeFailures.size + pendingEnds.size
      };
    },

    async delete(id, actor = null) {
      const existing = await store.datasources.get(id);
      if (!existing) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${id}' not found`);
      }
      assertOpen();

      const apis = await store.apis.list();
      for (const api of apis) {
        const rel = await store.releases.getActive(api.id);
        if (rel?.definition?.api?.dataSource === id) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `Cannot delete data source '${id}' referenced by active release of API '${api.id}'`
          );
        }
      }
      const candidates = await store.candidates.list();
      for (const cand of candidates) {
        if (["Proposed", "Ready", "AwaitingApproval"].includes(cand.state) && cand.definition?.api?.dataSource === id) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `Cannot delete data source '${id}' referenced by open candidate '${cand.id}'`
          );
        }
      }

      return withTransaction(store, async () => {
        const deleted = await store.datasources.delete(id);
        const entry = pgPools.get(id);
        if (entry) {
          pgPools.delete(id);
          retirePool(entry.pool);
        }
        await recordAudit(store, auditActor(actor, { id: "system" }), "datasource.delete", "datasource", id, `Deleted data source ${id}`);
        return deleted;
      });
    },


    async close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        const entries = Array.from(pgPools.values());
        pgPools.clear();
        const temps = Array.from(tempPools);
        tempPools.clear();
        // Every attempt — first tries and retries — shares one bounded deadline.
        const pools = Array.from(
          new Set([
            ...entries.map((entry) => entry.pool),
            ...temps,
            // Pools still retiring (even if end() never resolves) and previously
            // failed pools are all part of the bounded close.
            ...pendingEnds.keys(),
            ...closeFailures.keys()
          ])
        );
        const attempts = pools.map((pool) => retirePool(pool));
        if (ownedMysqlAdapter) {
          const mysqlRef = ownedMysqlAdapter;
          attempts.push(
            mysqlRef.close().then(() => {
              if (ownedMysqlAdapter === mysqlRef) ownedMysqlAdapter = null;
              return true;
            })
          );
        }
        const settled = await withTimeout(Promise.all(attempts), budgets.close, "registry close")
          .then(() => true)
          .catch(() => false);
        // Re-check after the wait: new tasks must not have created pools while
        // closing, and every retired pool must actually be gone.
        if (
          !settled ||
          pgPools.size > 0 ||
          tempPools.size > 0 ||
          pendingEnds.size > 0 ||
          closeFailures.size > 0 ||
          ownedMysqlAdapter !== null
        ) {
          closePromise = null; // allow a retry
          throw new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            "Data source registry could not close all pools within the deadline",
            { retry: true }
          );
        }
        return undefined;
      })();
      return closePromise;
    },

    async executeQuery(dsId, { sql, params = {}, timeoutMs = 3000, maxRows = 1000 }) {
      if (!Number.isInteger(maxRows) || maxRows <= 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "maxRows must be a positive integer");
      }
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "timeoutMs must be a positive integer");
      }
      const ds = await store.datasources.get(dsId);
      const dialect = ds?.dialect || "postgresql";
      if (!SUPPORTED_DIALECTS.has(dialect)) {
        throw new KernelError(CODES.SQLAPI_SQL_REJECTED, `Unsupported dialect '${dialect}'`);
      }

      if (!ds) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          `Data source '${dsId}' is not registered or unavailable`,
          { retry: true }
        );
      }

      if (ds.status === "unavailable") {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          `Data source '${dsId}' is currently unavailable`,
          { retry: true }
        );
      }

      const adapter = getAdapter(dialect);
      if (adapter) {
        assertOpen();
        return adapter.executeQuery(ds, { sql, params, timeoutMs, maxRows });
      }

      if (/^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(sql.trim())) {
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only session");
      }

      const hasRealPgConn = Boolean(ds?.connection && (ds.connection.connectionString || ds.connection.host));
      if (!hasRealPgConn) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          `Data source '${dsId}' has no active connection configured`,
          { retry: true }
        );
      }

      const connConfig = (await resolvePinned(ds.connection)).config;
      assertOpen();
      const pool = getPgPool(dsId, connConfig);
      let client;
      let pendingCheckout = null;
      try {
        pendingCheckout = pool.connect();
        client = await withTimeout(pendingCheckout, budgets.connect, "checkout");
      } catch {
        // A late checkout must be destroyed rather than leak into the pool.
        if (pendingCheckout) {
          pendingCheckout.then((late) => late.release(true)).catch(() => {});
        }
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Cannot connect to data source '${dsId}'`, {
          retry: true
        });
      }

      let destroyClient = false;
      try {
        await withTimeout(
          client.query("BEGIN READ ONLY; SET LOCAL default_transaction_read_only = on;"),
          budgets.stage,
          "begin"
        );
        const safeTimeout = Math.max(1, timeoutMs);
        await withTimeout(client.query(`SET LOCAL statement_timeout = ${safeTimeout};`), budgets.stage, "set timeout");

        const { sql: driverSql, paramMap } = rewritePlaceholders(sql, "postgresql");
        const single = toSingleStatement(driverSql);
        if (single.error) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `Bounded result requires a single statement: ${single.error}`
          );
        }
        // Read at most maxRows + 1 rows server-side: the outer LIMIT bounds the
        // rows transferred, while the inner query keeps its own semantics.
        // The newlines keep a trailing line comment inside the inner query from
        // commenting out the wrapping parenthesis.
        const boundedSql = `SELECT * FROM (\n${single.sql}\n) AS dataapi_bounded LIMIT $${paramMap.length + 1}`;
        const values = [...paramMap.map((p) => params[p.name]), maxRows + 1];

        const pgRes = await withTimeout(client.query(boundedSql, values), timeoutMs + budgets.querySlack, "query");
        await withTimeout(client.query("COMMIT;"), budgets.stage, "commit");

        const truncated = pgRes.rows.length > maxRows;
        const rows = truncated ? pgRes.rows.slice(0, maxRows) : pgRes.rows;

        return {
          rows,
          rowCount: rows.length,
          truncated,
          driverSql: boundedSql,
          boundedLimit: maxRows + 1
        };
      } catch (pgErr) {
        if (pgErr instanceof StageTimeoutError || pgErr?.code === "DATAAPI_STAGE_TIMEOUT") {
          destroyClient = true;
        }
        if (destroyClient) {
          // The connection is unusable: skip rollback entirely and let the
          // finally block destroy it (release(true)).
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, {
            retry: true
          });
        }
        try {
          await withTimeout(client.query("ROLLBACK;"), budgets.rollback, "rollback");
        } catch {
          // A failed rollback leaves an indeterminate transaction: destroy it.
          destroyClient = true;
        }

        // Application-level validation errors keep their own identity; only
        // real driver failures are mapped.
        if (pgErr instanceof KernelError) throw pgErr;

        if (pgErr.code === "57014" || /timeout|canceling statement/i.test(pgErr.message)) {
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, {
            retry: true
          });
        }
        if (pgErr.code === "25006" || /read-only/i.test(pgErr.message)) {
          throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only transaction", {
            sqlState: pgErr.code || null
          });
        }
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database query execution failed");
      } finally {
        client.release(destroyClient);
      }
    },

    async estimateWriteRows(dsId, { sql, params = {}, timeoutMs = 3000 } = {}) {
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "timeoutMs must be a positive integer");
      }
      const ds = await store.datasources.get(dsId);
      const dialect = ds?.dialect || "postgresql";
      if (!SUPPORTED_DIALECTS.has(dialect)) {
        throw new KernelError(CODES.SQLAPI_SQL_REJECTED, `Unsupported dialect '${dialect}'`);
      }
      const adapter = getAdapter(dialect);
      if (adapter && ds && typeof adapter.estimateWriteRows === "function") {
        if (ds.status === "unavailable") {
          throw new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            `Data source '${dsId}' is currently unavailable`,
            { retry: true }
          );
        }
        assertOpen();
        return adapter.estimateWriteRows(ds, { sql, params, timeoutMs });
      }

      const validated = validateSingleWriteSql(sql, "postgresql");
      const { sql: driverSql, paramMap } = rewritePlaceholders(validated.sql, "postgresql");
      const values = bindWriteParams(paramMap, params);
      const client = await checkoutPgClientForDs(dsId, ds);

      let destroyClient = false;
      try {
        await withTimeout(
          client.query("BEGIN READ ONLY; SET LOCAL default_transaction_read_only = on;"),
          budgets.stage,
          "begin"
        );
        const safeTimeout = Math.max(1, timeoutMs);
        await withTimeout(client.query(`SET LOCAL statement_timeout = ${safeTimeout};`), budgets.stage, "set timeout");
        const explainSql = `EXPLAIN (FORMAT JSON) ${driverSql}`;
        const pgRes = await withTimeout(client.query(explainSql, values), timeoutMs + budgets.querySlack, "explain");
        await withTimeout(client.query("COMMIT;"), budgets.stage, "commit");
        return extractPgExplainRows(pgRes.rows);
      } catch (pgErr) {
        if (pgErr instanceof StageTimeoutError || pgErr?.code === "DATAAPI_STAGE_TIMEOUT") {
          destroyClient = true;
        }
        if (destroyClient) {
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, {
            retry: true
          });
        }
        try {
          await withTimeout(client.query("ROLLBACK;"), budgets.rollback, "rollback");
        } catch {
          destroyClient = true;
        }
        if (pgErr instanceof KernelError) throw pgErr;
        if (pgErr.code === "57014" || /timeout|canceling statement/i.test(pgErr.message)) {
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, {
            retry: true
          });
        }
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database write estimation failed");
      } finally {
        client.release(destroyClient);
      }
    },

    async executeWrite(dsId, { sql, params = {}, timeoutMs = 3000, maxRows = 1000, idempotencyKey = "", approvalTicketId = "" } = {}) {
      if (!Number.isInteger(maxRows) || maxRows <= 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "maxRows must be a positive integer");
      }
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "timeoutMs must be a positive integer");
      }
      const ds = await store.datasources.get(dsId);
      const dialect = ds?.dialect || "postgresql";
      if (!SUPPORTED_DIALECTS.has(dialect)) {
        throw new KernelError(CODES.SQLAPI_SQL_REJECTED, `Unsupported dialect '${dialect}'`);
      }
      const normalizedIdem = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
      const adapter = getAdapter(dialect);
      if (adapter && ds && typeof adapter.executeWrite === "function") {
        if (ds.status === "unavailable") {
          throw new KernelError(
            CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
            `Data source '${dsId}' is currently unavailable`,
            { retry: true }
          );
        }
        assertOpen();
        const adapterFingerprint = normalizedIdem ? `${dsId}\u0000${sql}\u0000${JSON.stringify(params)}` : undefined;
        if (normalizedIdem) {
          const cached = await writeIdempotency.getAsync(dsId, normalizedIdem, adapterFingerprint);
          if (cached) return cached;
        }
        const adapterOutcome = await adapter.executeWrite(ds, { sql, params, timeoutMs, maxRows, idempotencyKey, approvalTicketId });
        if (normalizedIdem && adapterOutcome) {
          await writeIdempotency.setAsync(dsId, normalizedIdem, adapterOutcome, adapterFingerprint);
        }
        return adapterOutcome;
      }

      const validated = validateSingleWriteSql(sql, "postgresql");
      const { sql: driverSql, paramMap } = rewritePlaceholders(validated.sql, "postgresql");
      const values = bindWriteParams(paramMap, params);

      const idemFingerprint = normalizedIdem ? `${driverSql}\u0000${JSON.stringify(values)}` : undefined;
      if (normalizedIdem) {
        const cached = await writeIdempotency.getAsync(dsId, normalizedIdem, idemFingerprint);
        if (cached) return cached;
      }

      const client = await checkoutPgClientForDs(dsId, ds);

      let destroyClient = false;
      try {
        await withTimeout(client.query("BEGIN;"), budgets.stage, "begin");
        const safeTimeout = Math.max(1, timeoutMs);
        await withTimeout(client.query(`SET LOCAL statement_timeout = ${safeTimeout};`), budgets.stage, "set timeout");
        const pgRes = await withTimeout(client.query(driverSql, values), timeoutMs + budgets.querySlack, "write");
        await withTimeout(client.query("COMMIT;"), budgets.stage, "commit");

        const allRows = Array.isArray(pgRes.rows) ? pgRes.rows : [];
        const truncated = allRows.length > maxRows;
        const rows = truncated ? allRows.slice(0, maxRows) : allRows;
        const rowCount = typeof pgRes.rowCount === "number" ? pgRes.rowCount : rows.length;
        const outcome = {
          rows,
          rowCount,
          truncated,
          driverSql,
          metadata: {
            idempotencyKey: normalizedIdem || null,
            approvalTicketId: typeof approvalTicketId === "string" && approvalTicketId.trim() ? approvalTicketId.trim() : null,
            replayed: false
          }
        };
        if (normalizedIdem) {
          await writeIdempotency.setAsync(dsId, normalizedIdem, outcome, idemFingerprint);
        }
        return outcome;
      } catch (pgErr) {
        if (pgErr instanceof StageTimeoutError || pgErr?.code === "DATAAPI_STAGE_TIMEOUT") {
          destroyClient = true;
        }
        if (destroyClient) {
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Write execution exceeded timeout limit of ${timeoutMs} ms`, {
            retry: true
          });
        }
        try {
          await withTimeout(client.query("ROLLBACK;"), budgets.rollback, "rollback");
        } catch {
          destroyClient = true;
        }
        if (pgErr instanceof KernelError) throw pgErr;
        if (pgErr.code === "57014" || /timeout|canceling statement/i.test(pgErr.message)) {
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Write execution exceeded timeout limit of ${timeoutMs} ms`, {
            retry: true
          });
        }
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database write execution failed", {
          sqlState: pgErr.code || null
        });
      } finally {
        client.release(destroyClient);
      }
    }
  };
}

module.exports = {
  ENVIRONMENTS,
  createDataSourceRegistry,
  normalizeAndValidateConnection,
  requireEnvironment,
  toSingleStatement,
  validateHost
};
