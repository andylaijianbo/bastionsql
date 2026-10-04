const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { rewritePlaceholders } = require("../../kernel/sql");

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

    if (parsedUrl.search && parsedUrl.search.length > 1) {
      const searchParams = parsedUrl.searchParams;
      for (const [key] of searchParams) {
        if (key !== "ssl" && key !== "sslmode") {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `Unsupported or dangerous query parameter '${key}' in connectionString`
          );
        }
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
    if (!isDevInsecure && process.env.DATAAPI_DEV_INSECURE !== "1") {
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
  const isDevInsecure = Boolean(options.isDevInsecure || process.env.DATAAPI_DEV_INSECURE === "1");

  const pgPools = new Map();

  function getPgPool(dsId, connConfig) {
    if (pgPools.has(dsId)) return pgPools.get(dsId);
    let Pool;
    try {
      Pool = require("pg").Pool;
    } catch {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "pg driver is not installed");
    }
    const pool = new Pool(connConfig);
    pgPools.set(dsId, pool);
    return pool;
  }

  return {
    async testConnection(dsIdOrConn) {
      let connConfig;
      if (typeof dsIdOrConn === "string") {
        const ds = await store.datasources.get(dsIdOrConn);
        if (!ds) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${dsIdOrConn}' not found`);
        }
        const dialect = ds.dialect || "postgresql";
        if (datasourceAdapters[dialect]) {
          return datasourceAdapters[dialect].testConnection(ds);
        }
        connConfig = ds.connection;
      } else {
        connConfig = dsIdOrConn;
      }

      if (!connConfig || (!connConfig.connectionString && !connConfig.host)) {
        return { ok: false, error: "unreachable" };
      }

      let validatedConn;
      try {
        validatedConn = normalizeAndValidateConnection(connConfig, allowedHosts, isDevInsecure);
      } catch (valErr) {
        return { ok: false, error: "unreachable" };
      }

      let Pool;
      try {
        Pool = require("pg").Pool;
      } catch {
        return { ok: false, error: "unreachable" };
      }

      const tempPool = new Pool({ ...validatedConn, connectionTimeoutMillis: 3000 });
      let client;
      try {
        client = await tempPool.connect();
        await client.query("SELECT 1");
        return { ok: true };
      } catch (err) {
        let category = "unreachable";
        const msg = String(err.message || "").toLowerCase();
        if (msg.includes("password") || msg.includes("auth") || msg.includes("credentials")) {
          category = "auth_failed";
        } else if (msg.includes("timeout") || msg.includes("timed out")) {
          category = "timeout";
        }
        console.error(`[Datasource] testConnection failed for host '${validatedConn.host}':`, err.message);
        return { ok: false, error: category };
      } finally {
        if (client) client.release();
        await tempPool.end().catch(() => {});
      }
    },

    async register({ id, name, dialect = "postgresql", connection = {} }) {
      if (!id) throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Data source id is required");
      if (dialect !== "postgresql") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Dialect '${dialect}' is currently unsupported`);
      }

      const hasAdapter = Boolean(datasourceAdapters[dialect]);
      const validatedConnection = normalizeAndValidateConnection(connection, allowedHosts, isDevInsecure, hasAdapter);

      let status = "unavailable";
      if (datasourceAdapters[dialect]) {
        try {
          const testRes = await datasourceAdapters[dialect].testConnection({ connection: validatedConnection });
          if (testRes?.ok) status = "connected";
        } catch {}
      } else if (validatedConnection && (validatedConnection.host || validatedConnection.database)) {
        const testRes = await this.testConnection(validatedConnection);
        status = testRes.ok ? "connected" : "unavailable";
      }

      const record = {
        id,
        name: name || id,
        dialect,
        connection: validatedConnection,
        status,
        createdAt: new Date().toISOString()
      };
      await store.datasources.create(record);
      return { id: record.id, name: record.name, dialect: record.dialect, status: record.status };
    },

    async update(id, patch = {}) {
      const existing = await store.datasources.get(id);
      if (!existing) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${id}' not found`);
      }

      const allowedPatch = {};
      if (patch.name !== undefined) allowedPatch.name = patch.name;
      if (patch.connection !== undefined) {
        const hasAdapter = Boolean(datasourceAdapters[existing.dialect]);
        allowedPatch.connection = normalizeAndValidateConnection(patch.connection, allowedHosts, isDevInsecure, hasAdapter);
      }

      let status = existing.status;
      if (allowedPatch.connection) {
        if (datasourceAdapters[existing.dialect]) {
          try {
            const testRes = await datasourceAdapters[existing.dialect].testConnection({ connection: allowedPatch.connection });
            status = testRes?.ok ? "connected" : "unavailable";
          } catch {
            status = "unavailable";
          }
        } else {
          const testRes = await this.testConnection(allowedPatch.connection);
          status = testRes.ok ? "connected" : "unavailable";
        }
      }

      return store.datasources.update(id, { ...allowedPatch, status });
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

    async delete(id) {
      const existing = await store.datasources.get(id);
      if (!existing) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${id}' not found`);
      }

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

      return store.datasources.delete(id);
    },

    seedMockTable(dsId, tableName, rows) {
      if (datasourceAdapters.postgresql?.seedMockTable) {
        datasourceAdapters.postgresql.seedMockTable(dsId, tableName, rows);
      }
    },

    getMockTable(dsId, tableName) {
      return datasourceAdapters.postgresql?.getMockTable?.(dsId, tableName) || null;
    },

    async close() {
      for (const pool of pgPools.values()) {
        try {
          await pool.end();
        } catch {}
      }
      pgPools.clear();
    },

    async executeQuery(dsId, { sql, params = {}, timeoutMs = 3000, maxRows = 1000 }) {
      const ds = await store.datasources.get(dsId);
      const dialect = ds?.dialect || "postgresql";
      if (dialect !== "postgresql") {
        throw new KernelError(CODES.SQLAPI_SQL_REJECTED, `Unsupported dialect '${dialect}'`);
      }

      const adapter = datasourceAdapters[dialect];
      if (adapter && (ds || adapter.mockDatabases?.has(dsId))) {
        return adapter.executeQuery(ds || { id: dsId, dialect }, { sql, params, timeoutMs, maxRows });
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

      const connConfig = ds.connection;
      const pool = getPgPool(dsId, connConfig);
      let client;
      try {
        client = await pool.connect();
      } catch {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Cannot connect to data source '${dsId}'`, {
          retry: true
        });
      }

      try {
        await client.query("BEGIN READ ONLY; SET LOCAL default_transaction_read_only = on;");
        const safeTimeout = Math.max(1, timeoutMs);
        await client.query(`SET LOCAL statement_timeout = ${safeTimeout};`);

        const { sql: driverSql, paramMap } = rewritePlaceholders(sql, "postgresql");
        const values = paramMap.map((p) => params[p.name]);

        const pgRes = await client.query(driverSql, values);
        await client.query("COMMIT;");

        const truncated = pgRes.rows.length > maxRows;
        const rows = truncated ? pgRes.rows.slice(0, maxRows) : pgRes.rows;

        return {
          rows,
          rowCount: rows.length,
          truncated,
          driverSql
        };
      } catch (pgErr) {
        try {
          await client.query("ROLLBACK;");
        } catch {}

        if (pgErr.code === "57014" || /timeout|canceling statement/i.test(pgErr.message)) {
          throw new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, {
            retry: true
          });
        }
        if (pgErr.code === "25006" || /read-only/i.test(pgErr.message)) {
          throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only transaction");
        }
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database query execution failed");
      } finally {
        client.release();
      }
    }
  };
}

module.exports = { createDataSourceRegistry, validateHost, normalizeAndValidateConnection };
