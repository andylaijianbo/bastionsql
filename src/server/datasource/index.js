const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { rewritePlaceholders } = require("../../kernel/sql");

function validateHost(connection, allowedHosts) {
  if (!connection) return;
  let host = connection.host;
  if (!host && connection.connectionString) {
    try {
      const u = new URL(connection.connectionString);
      host = u.hostname;
    } catch {}
  }
  if (!host) return;

  // Block cloud metadata service IP (SSRF prevention)
  if (host === "169.254.169.254" || host.startsWith("169.254.")) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Connection to metadata service address '${host}' is forbidden`
    );
  }

  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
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
  const mockDatabases = options.mockDatabases || null;

  function ensureMockAdapter() {
    if (!datasourceAdapters.postgresql) {
      try {
        const { createMockPgAdapter } = require("../../../tests/helpers/mock-datasource");
        datasourceAdapters.postgresql = createMockPgAdapter({ seedDefault: false });
      } catch {}
    }
    return datasourceAdapters.postgresql;
  }

  if (mockDatabases) {
    const adapter = ensureMockAdapter();
    if (adapter && mockDatabases instanceof Map) {
      for (const [k, v] of mockDatabases.entries()) {
        adapter.mockDatabases.set(k, v);
      }
    }
  }

  // Map of pg.Pool instances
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
        connConfig = ds.connection?.connectionString
          ? { connectionString: ds.connection.connectionString }
          : ds.connection;
      } else {
        connConfig = dsIdOrConn?.connectionString ? { connectionString: dsIdOrConn.connectionString } : dsIdOrConn;
      }

      if (!connConfig || (!connConfig.connectionString && !connConfig.host)) {
        return { ok: false, error: "No connection configuration provided" };
      }

      validateHost(connConfig, options.allowedHosts);

      let Pool;
      try {
        Pool = require("pg").Pool;
      } catch {
        return { ok: false, error: "pg driver is not installed" };
      }

      const tempPool = new Pool({ ...connConfig, connectionTimeoutMillis: 3000 });
      let client;
      try {
        client = await tempPool.connect();
        await client.query("SELECT 1");
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message };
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
      validateHost(connection, options.allowedHosts);

      let status = "unavailable";
      if (datasourceAdapters[dialect]) {
        try {
          const testRes = await datasourceAdapters[dialect].testConnection({ connection });
          if (testRes?.ok) status = "connected";
        } catch {}
      } else if (connection && (connection.connectionString || connection.host)) {
        const testRes = await this.testConnection(connection);
        status = testRes.ok ? "connected" : "unavailable";
      }

      const record = {
        id,
        name: name || id,
        dialect,
        connection: { ...connection }, // credentials write-only, encrypted at rest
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
      if (patch.connection) {
        validateHost(patch.connection, options.allowedHosts);
      }
      let status = patch.status !== undefined ? patch.status : existing.status;
      if (patch.connection) {
        const testRes = await this.testConnection(patch.connection);
        status = testRes.ok ? "connected" : "unavailable";
      }
      return store.datasources.update(id, { ...patch, status });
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

      // Reference check: cannot delete if active release or open candidate depends on it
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

    async close() {
      for (const pool of pgPools.values()) {
        try {
          await pool.end();
        } catch {}
      }
      pgPools.clear();
    },

    // Seed mock/fixture data for a data source (used in unit tests)
    seedMockTable(dsId, tableName, rows) {
      const adapter = ensureMockAdapter();
      if (adapter?.seedMockTable) {
        adapter.seedMockTable(dsId, tableName, rows);
      }
    },

    getMockTable(dsId, tableName) {
      const adapter = datasourceAdapters.postgresql;
      return adapter?.getMockTable?.(dsId, tableName) || null;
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

      // Check read-only safety: even if analysis was bypassed, never execute write operations!
      if (/^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(sql.trim())) {
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only session");
      }

      // Real PG execution
      const hasRealPgConn = Boolean(ds?.connection && (ds.connection.connectionString || ds.connection.host));
      if (!hasRealPgConn) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          `Data source '${dsId}' has no active connection configured`,
          { retry: true }
        );
      }

      const connConfig = ds.connection?.connectionString
        ? { connectionString: ds.connection.connectionString }
        : ds.connection;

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
        // Transaction isolation & statement timeout in read-only transaction (P0-5)
        await client.query("BEGIN READ ONLY");
        const safeTimeout = Math.max(1, timeoutMs);
        await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);

        // Rewrite placeholders to $1, $2...
        const { sql: driverSql, paramMap } = rewritePlaceholders(sql, "postgresql");
        const values = paramMap.map((p) => params[p.name]);

        const pgRes = await client.query(driverSql, values);
        await client.query("ROLLBACK");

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
          await client.query("ROLLBACK");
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

module.exports = { createDataSourceRegistry, validateHost };
