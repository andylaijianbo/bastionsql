"use strict";

// Independent MySQL adapter for the consumer execution path. It is injectable
// through the existing `datasourceAdapters` option and uses only the exported
// kernel, net, and registry validation helpers. It does not register itself in
// the server; the formal G4 integration is a separate work package.

const net = require("node:net");
const tls = require("node:tls");
const crypto = require("node:crypto");

const { CODES, KernelError } = require("../../../kernel/errors");
const { pinConnection, withTimeout, StageTimeoutError } = require("../net");
const { validateHost } = require("../index");
const { prepareMysqlReadOnlyQuery, prepareMysqlWriteQuery, buildBoundedMysqlQuery } = require("./mysql-sql");
const { extractMysqlExplainRows, createWriteIdempotencyCache } = require("../write.ts");

const ALLOWED_CONNECTION_KEYS = new Set(["host", "port", "database", "user", "password", "ssl", "connectionString"]);
const ALLOWED_SSL_KEYS = new Set(["ca", "cert", "key", "rejectUnauthorized"]);
const ALLOWED_OPTION_KEYS = new Set([
  "allowedHosts",
  "isDevInsecure",
  "connectionLimit",
  "queueLimit",
  "maxIdle",
  "idleTimeoutMs",
  "connectTimeoutMs",
  "closeTimeoutMs",
  "maxPools",
  "resolver",
  "mysql",
  "pool",
  "now"
]);
const MYSQL_PROTOCOLS = new Set(["mysql:", "mysql2:"]);
const CONTROL_REGEX = /[\u0000-\u001f\u007f]/;
const PEM_MARKER = /-----BEGIN [A-Z ]+-----/;

const DEFAULTS = Object.freeze({
  connectionLimit: 4,
  queueLimit: 20,
  maxIdle: 2,
  idleTimeoutMs: 30000,
  connectTimeoutMs: 5000,
  closeTimeoutMs: 5000,
  maxPools: 8
});

// Monotonic milliseconds: the operation deadline must not move backwards when
// the wall clock is adjusted.
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function validationFailed(message) {
  return new KernelError(CODES.SQLAPI_VALIDATION_FAILED, message);
}

function timeoutError(timeoutMs) {
  return new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, {
    retry: true
  });
}

function unavailableError(message) {
  return new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, message, { retry: true });
}

function boundedInteger(value, fallback, { min, max, name }) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw validationFailed(`Adapter option '${name}' is invalid`);
  }
  return value;
}

// CA/cert/key accept PEM text or a Buffer. A filesystem path is rejected
// explicitly instead of being handed to the TLS layer as if it were a
// certificate.
function asPem(value, name) {
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (typeof value === "string" && value.length > 0) {
    if (!PEM_MARKER.test(value)) {
      throw validationFailed(`ssl.${name} must be PEM content; read the file before configuring it`);
    }
    return value;
  }
  throw validationFailed(`ssl.${name} must be PEM content or a Buffer`);
}

function normalizeSsl(ssl) {
  if (ssl === undefined) return undefined;
  // mysql2 3.24.5 refuses a boolean profile ("SSL profile must be an object"),
  // so the declared `ssl: true` (and every connection-string ssl mode) becomes
  // the strict object profile: chain plus original-host identity verification.
  if (ssl === true) return { verifyIdentity: true, rejectUnauthorized: true };
  if (typeof ssl !== "object" || ssl === null || Array.isArray(ssl)) {
    throw validationFailed("Connection 'ssl' must be true or a supported object");
  }
  for (const key of Object.keys(ssl)) {
    if (key === "servername" || key === "verifyIdentity") {
      throw validationFailed("ssl.servername is not honoured by mysql2; identity is verified against the original host");
    }
    if (!ALLOWED_SSL_KEYS.has(key)) throw validationFailed("Unknown ssl option is not permitted");
  }
  const clean = { verifyIdentity: true };
  for (const key of ["ca", "cert", "key"]) {
    if (ssl[key] !== undefined) clean[key] = asPem(ssl[key], key);
  }
  if (ssl.rejectUnauthorized === false) throw validationFailed("TLS certificate verification cannot be disabled");
  clean.rejectUnauthorized = true;
  return clean;
}

function normalizeMysqlConnection(connInput, options = {}) {
  const allowedHosts = Array.isArray(options.allowedHosts) ? options.allowedHosts : [];
  const isDevInsecure = Boolean(options.isDevInsecure);
  let input = connInput;
  if (typeof input === "string") input = { connectionString: input };
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw validationFailed("Missing connection configuration");
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_CONNECTION_KEYS.has(key)) throw validationFailed("Unknown connection field is not permitted");
  }

  let host = "";
  let port = 3306;
  let database = "";
  let user = "";
  let password = "";
  let ssl;

  if (input.connectionString !== undefined) {
    if (typeof input.connectionString !== "string" || input.connectionString.length > 2048) {
      throw validationFailed("Invalid connectionString format");
    }
    let parsed;
    try {
      parsed = new URL(input.connectionString);
    } catch (err) {
      throw validationFailed("Invalid connectionString format");
    }
    if (!MYSQL_PROTOCOLS.has(parsed.protocol)) throw validationFailed("Unsupported connection protocol");
    let sslParams = 0;
    for (const [key, value] of parsed.searchParams) {
      if (key !== "ssl" && key !== "sslmode") throw validationFailed("Unsupported connection string option");
      if (!["true", "require", "verify_identity", "verify_ca"].includes(value)) {
        throw validationFailed("Unsupported ssl mode in connection string");
      }
      sslParams += 1;
    }
    if (sslParams > 0) ssl = true;
    host = parsed.hostname ? decodeURIComponent(parsed.hostname) : "";
    port = parsed.port ? Number.parseInt(parsed.port, 10) : 3306;
    database = parsed.pathname ? decodeURIComponent(parsed.pathname.replace(/^\//, "")) : "";
    user = parsed.username ? decodeURIComponent(parsed.username) : "";
    password = parsed.password ? decodeURIComponent(parsed.password) : "";
  } else {
    host = typeof input.host === "string" ? input.host : "";
    port = input.port === undefined ? 3306 : input.port;
    database = typeof input.database === "string" ? input.database : "";
    user = typeof input.user === "string" ? input.user : "";
    password = typeof input.password === "string" ? input.password : "";
    ssl = input.ssl;
  }

  if (typeof host !== "string" || host.length === 0 || host.length > 255 || CONTROL_REGEX.test(host)) {
    throw validationFailed("Connection host is invalid");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw validationFailed("Connection port is invalid");
  if (typeof database !== "string" || database.length > 64 || CONTROL_REGEX.test(database)) {
    throw validationFailed("Connection database is invalid");
  }
  if (typeof user !== "string" || user.length > 128 || CONTROL_REGEX.test(user)) {
    throw validationFailed("Connection user is invalid");
  }
  if (typeof password !== "string" || password.length > 1024) throw validationFailed("Connection password is invalid");
  const normalizedSsl = normalizeSsl(ssl);

  // mysql2 derives the TLS server name from the host and skips the identity
  // check for IP literals. A literal-IP TLS connection therefore cannot be
  // verified before authentication and is refused outright.
  if (normalizedSsl !== undefined && net.isIP(host)) {
    throw validationFailed("TLS requires a verifiable host name; IP-literal hosts are not supported with ssl");
  }

  validateHost(host, allowedHosts, isDevInsecure);

  const clean = { host, port, database, user, password };
  if (normalizedSsl !== undefined) clean.ssl = normalizedSsl;
  return clean;
}

function mapDriverError(err, timeoutMs) {
  const code = err && err.code;
  if (
    code === "ER_QUERY_TIMEOUT" ||
    code === "PROTOCOL_SEQUENCE_TIMEOUT" ||
    code === "ETIMEDOUT" ||
    code === "ER_CLIENT_INTERACTION_TIMEOUT"
  ) {
    return timeoutError(timeoutMs);
  }
  if (code === "ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION" || code === "ER_TABLEACCESS_DENIED_ERROR") {
    return new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by the read-only session");
  }
  if (
    code === "ER_ACCESS_DENIED_ERROR" ||
    code === "ER_BAD_DB_ERROR" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EHOSTUNREACH" ||
    code === "PROTOCOL_CONNECTION_LOST" ||
    code === "POOL_CLOSED" ||
    code === "POOL_ENQUEUELIMIT" ||
    code === "ER_SECURE_TRANSPORT_REQUIRED" ||
    code === "HANDSHAKE_SSL_ERROR"
  ) {
    return unavailableError("Cannot connect to the data source");
  }
  return new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database query execution failed");
}

function createMysqlAdapter(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw validationFailed("Adapter options must be an object");
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTION_KEYS.has(key)) throw validationFailed("Unknown adapter option is not permitted");
  }
  const config = {
    allowedHosts: Array.isArray(options.allowedHosts) ? [...options.allowedHosts] : [],
    isDevInsecure: Boolean(options.isDevInsecure),
    connectionLimit: boundedInteger(options.connectionLimit, DEFAULTS.connectionLimit, {
      min: 1,
      max: 64,
      name: "connectionLimit"
    }),
    // mysql2 treats queueLimit 0 as an unlimited queue, so 0 is refused.
    queueLimit: boundedInteger(options.queueLimit, DEFAULTS.queueLimit, { min: 1, max: 10000, name: "queueLimit" }),
    maxIdle: boundedInteger(options.maxIdle, DEFAULTS.maxIdle, { min: 0, max: 64, name: "maxIdle" }),
    idleTimeoutMs: boundedInteger(options.idleTimeoutMs, DEFAULTS.idleTimeoutMs, {
      min: 1000,
      max: 600000,
      name: "idleTimeoutMs"
    }),
    connectTimeoutMs: boundedInteger(options.connectTimeoutMs, DEFAULTS.connectTimeoutMs, {
      min: 100,
      max: 60000,
      name: "connectTimeoutMs"
    }),
    closeTimeoutMs: boundedInteger(options.closeTimeoutMs, DEFAULTS.closeTimeoutMs, {
      min: 100,
      max: 60000,
      name: "closeTimeoutMs"
    }),
    maxPools: boundedInteger(options.maxPools, DEFAULTS.maxPools, { min: 1, max: 64, name: "maxPools" }),
    now: typeof options.now === "function" ? options.now : monotonicMs,
    resolver: options.resolver,
    pool: options.pool || null
  };
  const mysql = options.mysql || require("mysql2/promise");
  if (!mysql || typeof mysql.createPool !== "function") throw validationFailed("A MySQL driver is required");

  const pools = new Map();
  const pendingEnds = new Set();
  const closeFailures = new Map();
  const writeIdempotency = createWriteIdempotencyCache();
  let closed = false;
  let closePromise = null;

  function closedError() {
    return new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "MySQL adapter is closed", { retry: false });
  }

  function assertOpen() {
    if (closed) throw closedError();
  }

  // Private, irreversible pool identity: every connection-relevant input feeds
  // it, so a password, TLS policy, original host, or pinned address change can
  // never reuse an old pool. The digest is never logged or returned.
  function poolIdentity(pinned) {
    const sslPolicy = pinned.ssl
      ? JSON.stringify({
          ca: pinned.ssl.ca || null,
          cert: pinned.ssl.cert || null,
          key: pinned.ssl.key || null,
          rejectUnauthorized: pinned.ssl.rejectUnauthorized === true,
          verifyIdentity: pinned.ssl.verifyIdentity === true
        })
      : "none";
    return crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          host: pinned.originalHost,
          address: pinned.host,
          port: pinned.port,
          database: pinned.database,
          user: pinned.user,
          password: crypto.createHash("sha256").update(pinned.password).digest("hex"),
          ssl: crypto.createHash("sha256").update(sslPolicy).digest("hex")
        })
      )
      .digest("hex")
      .slice(0, 32);
  }

  function buildPoolConfig(pinned) {
    const poolConfig = {
      host: pinned.originalHost,
      port: pinned.port,
      user: pinned.user,
      password: pinned.password,
      waitForConnections: true,
      connectionLimit: config.connectionLimit,
      queueLimit: config.queueLimit,
      maxIdle: config.maxIdle,
      idleTimeout: config.idleTimeoutMs,
      connectTimeout: config.connectTimeoutMs,
      enableKeepAlive: false,
      multipleStatements: false,
      flags: "-LOCAL_FILES",
      // The socket always goes to the already-validated address, while the
      // original host stays in `host` so mysql2 derives SNI and the identity
      // check from it instead of re-resolving DNS.
      stream: () => net.connect({ host: pinned.host, port: pinned.port })
    };
    if (pinned.database) poolConfig.database = pinned.database;
    if (pinned.ssl !== undefined) poolConfig.ssl = pinned.ssl;
    return poolConfig;
  }

  // One end attempt per pool: a pool that already closed successfully is never
  // ended twice, and concurrent closers await the same attempt instead of
  // racing the driver.
  const endingPools = new Map();
  const endedPools = new WeakSet();

  function endPool(pool) {
    if (endedPools.has(pool)) return Promise.resolve(true);
    const inFlight = endingPools.get(pool);
    if (inFlight) return inFlight;
    const attempt = (async () => {
      try {
        await withTimeout(Promise.resolve().then(() => pool.end()), config.closeTimeoutMs, "pool close");
        endedPools.add(pool);
        closeFailures.delete(pool);
        return true;
      } catch (err) {
        closeFailures.set(pool, true);
        return false;
      } finally {
        endingPools.delete(pool);
      }
    })();
    endingPools.set(pool, attempt);
    return attempt;
  }

  function retirePool(key) {
    const entry = pools.get(key);
    if (!entry) return;
    pools.delete(key);
    pendingEnds.add(entry.pool);
    endPool(entry.pool).finally(() => pendingEnds.delete(entry.pool));
  }

  // Creation, probe acquisition, and close all share this lock, so a close can
  // never snapshot the owned pools while a creator is between check and create.
  let poolLock = Promise.resolve();

  async function acquireLock() {
    const previous = poolLock;
    let release;
    poolLock = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  // Live pools, pools still closing, and pools whose close failed all count
  // against the same bound.
  function poolTotal() {
    return pools.size + pendingEnds.size + closeFailures.size;
  }

  async function poolFor(pinned) {
    if (config.pool) return config.pool;
    const key = poolIdentity(pinned);
    const existing = pools.get(key);
    if (existing) {
      existing.lastUsedAt = config.now();
      return existing.pool;
    }
    // Serialized so concurrent callers cannot both cross the total bound of
    // live pools plus pools that are still closing.
    const release = await acquireLock();
    try {
      // A close may have started while this caller was queued: creating a pool
      // now would leave it untracked by that close.
      assertOpen();
      const raced = pools.get(key);
      if (raced) return raced.pool;
      if (poolTotal() >= config.maxPools) {
        const oldest = [...pools.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
        if (oldest) retirePool(oldest[0]);
      }
      if (poolTotal() >= config.maxPools) {
        throw unavailableError("Too many MySQL connection pools are open");
      }
      const pool = mysql.createPool(buildPoolConfig(pinned));
      pools.set(key, { pool, lastUsedAt: config.now() });
      return pool;
    } finally {
      release();
    }
  }

  // A probe pool is short-lived but still counts against the same total bound,
  // so its check-and-create is serialized with poolFor instead of racing it.
  async function acquireProbePool(pinned) {
    const release = await acquireLock();
    try {
      // Same boundary as poolFor: a probe that queued behind close() must not
      // create a pool the close snapshot already passed.
      if (closed) return null;
      if (poolTotal() >= config.maxPools) return null;
      const pool = mysql.createPool({ ...buildPoolConfig(pinned), connectionLimit: 1, queueLimit: 1 });
      pendingEnds.add(pool);
      return pool;
    } finally {
      release();
    }
  }

  async function resolvePinned(connection, deadlineAt) {
    const remaining = deadlineAt - config.now();
    if (remaining <= 0) return { error: "deadline" };
    try {
      const result = await withTimeout(
        pinConnection(connection, {
          allowedHosts: config.allowedHosts,
          isDevInsecure: config.isDevInsecure,
          resolver: config.resolver,
          resolveTimeoutMs: Math.max(1, remaining)
        }),
        remaining,
        "dns"
      );
      if (result.error) return result;
      return { config: { ...result.config, originalHost: connection.host } };
    } catch (err) {
      return { error: "dns" };
    }
  }

  // Stage I/O is created lazily so an expired budget never starts the next
  // statement, and every stage shares the one monotonic deadline.
  async function stage(factory, deadlineAt, timeoutMs) {
    const remaining = deadlineAt - config.now();
    if (remaining <= 0) throw timeoutError(timeoutMs);
    return withTimeout(
      Promise.resolve().then(() => {
        // A close that started while this operation waited must refuse the new
        // I/O instead of running one more statement on a closing pool.
        assertOpen();
        return factory();
      }),
      remaining,
      "stage"
    );
  }

  // The real driver path is checked here: the socket must be an authorized TLS
  // socket whose certificate matches the original host (name or IP).
  function assertTlsIdentity(connection, pinned) {
    const socket = connection && connection.connection && connection.connection.stream;
    if (!socket || socket.encrypted !== true) throw unavailableError("The data source connection is not TLS");
    if (socket.authorized !== true) {
      throw unavailableError("The data source certificate could not be verified");
    }
    const certificate = socket.getPeerCertificate(true);
    if (!certificate || Object.keys(certificate).length === 0) {
      throw unavailableError("The data source did not present a certificate");
    }
    if (tls.checkServerIdentity(pinned.originalHost, certificate)) {
      throw unavailableError("The data source certificate does not match the configured host");
    }
  }

  async function testConnection(ds) {
    assertOpen();
    const connection = normalizeMysqlConnection(ds && ds.connection !== undefined ? ds.connection : ds, config);
    const deadlineAt = config.now() + config.connectTimeoutMs;
    const pinned = await resolvePinned(connection, deadlineAt);
    if (pinned.error) return { ok: false, error: "unavailable" };

    const pool = await acquireProbePool(pinned.config);
    if (!pool) return { ok: false, error: "unavailable" };
    let conn = null;
    let checkout = null;
    let destroy = false;
    try {
      conn = await stage(
        () => {
          checkout = pool.getConnection();
          return checkout;
        },
        deadlineAt,
        config.connectTimeoutMs
      );
      if (pinned.config.ssl !== undefined) assertTlsIdentity(conn, pinned.config);
      await stage(() => conn.query("SELECT 1 AS ok"), deadlineAt, config.connectTimeoutMs);
      return { ok: true };
    } catch (err) {
      destroy = true;
      return { ok: false, error: "unavailable" };
    } finally {
      if (checkout) checkout.then((late) => late.destroy()).catch(() => {});
      if (conn) {
        if (destroy) conn.destroy();
        else conn.release();
      }
      pendingEnds.delete(pool);
      await endPool(pool);
    }
  }

  async function executeQuery(ds, queryOptions = {}) {
    assertOpen();
    const { sql, params = {}, timeoutMs = 3000, maxRows = 1000 } = queryOptions;
    if (!Number.isInteger(maxRows) || maxRows <= 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "maxRows must be a positive integer");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "timeoutMs must be a positive integer");
    }
    const prepared = prepareMysqlReadOnlyQuery(sql, params);
    const connection = normalizeMysqlConnection(ds && ds.connection !== undefined ? ds.connection : ds, config);

    const deadlineAt = config.now() + timeoutMs;
    const pinned = await resolvePinned(connection, deadlineAt);
    if (pinned.error) throw timeoutError(timeoutMs);
    assertOpen();
    const pool = await poolFor(pinned.config);
    const bounded = buildBoundedMysqlQuery(prepared.driverSql, prepared.values, maxRows);

    let conn = null;
    let destroy = false;
    let checkout = null;
    try {
      conn = await stage(
        () => {
          checkout = pool.getConnection();
          return checkout;
        },
        deadlineAt,
        timeoutMs
      );
      if (pinned.config.ssl !== undefined) assertTlsIdentity(conn, pinned.config);
    } catch (err) {
      if (checkout) checkout.then((late) => late.destroy()).catch(() => {});
      if (err instanceof StageTimeoutError || err.code === "DATAAPI_STAGE_TIMEOUT") throw timeoutError(timeoutMs);
      throw err instanceof KernelError ? err : unavailableError("Cannot connect to the data source");
    }

    try {
      await stage(
        () => conn.query(`SET SESSION max_execution_time = ${Math.max(1, Math.floor(timeoutMs))}`),
        deadlineAt,
        timeoutMs
      );
      await stage(() => conn.query("START TRANSACTION READ ONLY"), deadlineAt, timeoutMs);
      const [rows] = await stage(() => conn.query(bounded.boundedSql, bounded.boundedValues), deadlineAt, timeoutMs);
      await stage(() => conn.query("COMMIT"), deadlineAt, timeoutMs);

      const truncated = rows.length > maxRows;
      const effectiveRows = truncated ? rows.slice(0, maxRows) : rows;
      return {
        rows: effectiveRows,
        rowCount: effectiveRows.length,
        truncated,
        driverSql: bounded.boundedSql,
        boundedLimit: maxRows + 1
      };
    } catch (err) {
      const timedOut = err instanceof StageTimeoutError || err.code === "DATAAPI_STAGE_TIMEOUT";
      if (timedOut) {
        destroy = true;
        throw timeoutError(timeoutMs);
      }
      if (err instanceof KernelError) {
        destroy = true;
        throw err;
      }
      // The transaction may be open: roll back inside the same budget, and if
      // that cannot be confirmed the connection is destroyed instead of being
      // returned to the pool.
      destroy = true;
      try {
        await stage(() => conn.query("ROLLBACK"), deadlineAt, timeoutMs);
        destroy = false;
      } catch (rollbackErr) {
        destroy = true;
      }
      throw mapDriverError(err, timeoutMs);
    } finally {
      if (conn) {
        if (destroy) conn.destroy();
        else conn.release();
      }
    }
  }

  async function checkoutMysqlConn(ds, timeoutMs, deadlineAt) {
    const connection = normalizeMysqlConnection(ds && ds.connection !== undefined ? ds.connection : ds, config);
    const pinned = await resolvePinned(connection, deadlineAt);
    if (pinned.error) throw timeoutError(timeoutMs);
    assertOpen();
    const pool = await poolFor(pinned.config);

    let conn = null;
    let checkout = null;
    try {
      conn = await stage(
        () => {
          checkout = pool.getConnection();
          return checkout;
        },
        deadlineAt,
        timeoutMs
      );
      if (pinned.config.ssl !== undefined) assertTlsIdentity(conn, pinned.config);
      return conn;
    } catch (err) {
      if (checkout) checkout.then((late) => late.destroy()).catch(() => {});
      if (err instanceof StageTimeoutError || err.code === "DATAAPI_STAGE_TIMEOUT") throw timeoutError(timeoutMs);
      throw err instanceof KernelError ? err : unavailableError("Cannot connect to the data source");
    }
  }

  async function estimateWriteRows(ds, queryOptions = {}) {
    assertOpen();
    const { sql, params = {}, timeoutMs = 3000 } = queryOptions;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "timeoutMs must be a positive integer");
    }
    const prepared = prepareMysqlWriteQuery(sql, params);
    const deadlineAt = config.now() + timeoutMs;
    const conn = await checkoutMysqlConn(ds, timeoutMs, deadlineAt);
    let destroy = false;
    try {
      await stage(
        () => conn.query(`SET SESSION max_execution_time = ${Math.max(1, Math.floor(timeoutMs))}`),
        deadlineAt,
        timeoutMs
      );
      // MySQL rejects `EXPLAIN FORMAT=JSON <DML>` inside `START TRANSACTION READ ONLY`,
      // so run EXPLAIN inside a rollback-only transaction boundary.
      await stage(() => conn.query("START TRANSACTION"), deadlineAt, timeoutMs);
      const [rows] = await stage(
        () => conn.query(`EXPLAIN FORMAT=JSON ${prepared.driverSql}`, prepared.values),
        deadlineAt,
        timeoutMs
      );
      await stage(() => conn.query("ROLLBACK"), deadlineAt, timeoutMs);
      return extractMysqlExplainRows(rows);
    } catch (err) {
      const timedOut = err instanceof StageTimeoutError || err.code === "DATAAPI_STAGE_TIMEOUT";
      if (timedOut) {
        destroy = true;
        throw timeoutError(timeoutMs);
      }
      if (err instanceof KernelError) {
        destroy = true;
        throw err;
      }
      destroy = true;
      try {
        await stage(() => conn.query("ROLLBACK"), deadlineAt, timeoutMs);
        destroy = false;
      } catch {
        destroy = true;
      }
      throw mapDriverError(err, timeoutMs);
    } finally {
      if (conn) {
        if (destroy) conn.destroy();
        else conn.release();
      }
    }
  }

  async function executeWrite(ds, queryOptions = {}) {
    assertOpen();
    const {
      sql,
      params = {},
      timeoutMs = 3000,
      maxRows = 1000,
      idempotencyKey = "",
      approvalTicketId = ""
    } = queryOptions;
    if (!Number.isInteger(maxRows) || maxRows <= 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "maxRows must be a positive integer");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "timeoutMs must be a positive integer");
    }
    const prepared = prepareMysqlWriteQuery(sql, params);
    const dsCacheKey = (ds && ds.id) || "mysql";
    const normalizedIdem = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
    const idemFingerprint = normalizedIdem ? `${prepared.driverSql}\u0000${JSON.stringify(prepared.values)}` : undefined;
    if (normalizedIdem) {
      const cached = writeIdempotency.get(dsCacheKey, normalizedIdem, idemFingerprint);
      if (cached) return cached;
    }

    const deadlineAt = config.now() + timeoutMs;
    const conn = await checkoutMysqlConn(ds, timeoutMs, deadlineAt);
    let destroy = false;
    try {
      await stage(
        () => conn.query(`SET SESSION max_execution_time = ${Math.max(1, Math.floor(timeoutMs))}`),
        deadlineAt,
        timeoutMs
      );
      await stage(() => conn.query("START TRANSACTION"), deadlineAt, timeoutMs);
      const [driverResult] = await stage(() => conn.query(prepared.driverSql, prepared.values), deadlineAt, timeoutMs);
      await stage(() => conn.query("COMMIT"), deadlineAt, timeoutMs);

      const allRows = Array.isArray(driverResult) ? driverResult : [];
      const truncated = allRows.length > maxRows;
      const rows = truncated ? allRows.slice(0, maxRows) : allRows;
      const affected =
        driverResult && typeof driverResult === "object" && !Array.isArray(driverResult) && typeof driverResult.affectedRows === "number"
          ? driverResult.affectedRows
          : rows.length;
      const outcome = {
        rows,
        rowCount: affected,
        truncated,
        driverSql: prepared.driverSql,
        metadata: {
          idempotencyKey: normalizedIdem || null,
          approvalTicketId: typeof approvalTicketId === "string" && approvalTicketId.trim() ? approvalTicketId.trim() : null,
          insertId:
            driverResult && typeof driverResult === "object" && !Array.isArray(driverResult) && driverResult.insertId !== undefined
              ? driverResult.insertId
              : null,
          replayed: false
        }
      };
      if (normalizedIdem) {
        writeIdempotency.set(dsCacheKey, normalizedIdem, outcome, idemFingerprint);
      }
      return outcome;
    } catch (err) {
      const timedOut = err instanceof StageTimeoutError || err.code === "DATAAPI_STAGE_TIMEOUT";
      if (timedOut) {
        destroy = true;
        throw timeoutError(timeoutMs);
      }
      if (err instanceof KernelError) {
        destroy = true;
        throw err;
      }
      destroy = true;
      try {
        await stage(() => conn.query("ROLLBACK"), deadlineAt, timeoutMs);
        destroy = false;
      } catch {
        destroy = true;
      }
      throw mapDriverError(err, timeoutMs);
    } finally {
      if (conn) {
        if (destroy) conn.destroy();
        else conn.release();
      }
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      // Owned pools are always drained. A borrowed pool (`config.pool`) is
      // never registered in `pools`/`pendingEnds`/`closeFailures`, so it stays
      // untouched, while a probe pool that `testConnection` created for itself
      // is still ours and must really end before close can report success.
      // Serialize with creation and probing: any creator that queued behind
      // this close resumes with `closed` set and refuses, so no owned pool can
      // appear after the snapshot below.
      const release = await acquireLock();
      try {
        for (;;) {
          const targets = new Set([...pools.values()].map((entry) => entry.pool));
          for (const pool of closeFailures.keys()) targets.add(pool);
          for (const pool of pendingEnds) targets.add(pool);
          if (targets.size === 0) return;
          const results = await Promise.all([...targets].map((pool) => endPool(pool)));
          if (!results.every(Boolean)) {
            closePromise = null; // allow a retry instead of reporting a false success
            throw unavailableError("MySQL adapter could not close all pools within the deadline");
          }
          // Only pools whose end() was observed are dropped, so the containers
          // always match the pools that really closed.
          for (const pool of targets) {
            pendingEnds.delete(pool);
            closeFailures.delete(pool);
          }
          for (const [key, entry] of pools) {
            if (targets.has(entry.pool)) pools.delete(key);
          }
        }
      } finally {
        release();
      }
    })();
    return closePromise;
  }

  return {
    dialect: "mysql",
    testConnection,
    executeQuery,
    estimateWriteRows,
    executeWrite,
    close,
    stats() {
      return { pools: pools.size, pendingEnds: pendingEnds.size, closeFailures: closeFailures.size, closed };
    }
  };
}

module.exports = { createMysqlAdapter, normalizeMysqlConnection, mapDriverError };
