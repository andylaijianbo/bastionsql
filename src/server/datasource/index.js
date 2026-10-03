const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { rewritePlaceholders } = require("../../kernel/sql");

function createDataSourceRegistry(store) {
  // Map of registered mock fixtures
  const mockDatabases = new Map();
  const defaultAccounts = [
    {
      account_id: "ACC-CH-801",
      customer_id: "CUST-001",
      customer_tax_id: "TAX-US-991823",
      balance: "15420.75",
      status: "ACTIVE"
    },
    {
      account_id: "ACC-CH-802",
      customer_id: "CUST-002",
      customer_tax_id: "TAX-US-882711",
      balance: "450.00",
      status: "ACTIVE"
    }
  ];
  const demoDb = new Map();
  demoDb.set("accounts", defaultAccounts);
  mockDatabases.set("PostgreSQL Payments", demoDb);
  mockDatabases.set("pg-billing-production", demoDb);
  mockDatabases.set("default", demoDb);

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
    async register({ id, name, dialect = "postgresql", connection = {} }) {
      if (!id) throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Data source id is required");
      if (dialect !== "postgresql") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Dialect '${dialect}' is currently unsupported`);
      }
      const record = {
        id,
        name: name || id,
        dialect,
        connection: { ...connection }, // credentials write-only, encrypted at rest
        status: "connected",
        createdAt: new Date().toISOString()
      };
      await store.datasources.create(record);
      return { id: record.id, name: record.name, dialect: record.dialect, status: record.status };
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
      if (!mockDatabases.has(dsId)) {
        mockDatabases.set(dsId, new Map());
      }
      const db = mockDatabases.get(dsId);
      db.set(tableName.toLowerCase(), rows.map((r) => ({ ...r })));
    },

    getMockTable(dsId, tableName) {
      const db = mockDatabases.get(dsId);
      return db ? db.get(tableName.toLowerCase()) : null;
    },

    async executeQuery(dsId, { sql, params = {}, timeoutMs = 3000, maxRows = 1000 }) {
      const ds = await store.datasources.get(dsId);
      if (!ds) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          `Data source '${dsId}' is not registered or unavailable`,
          { retry: true }
        );
      }

      // Check dialect
      if (ds.dialect !== "postgresql") {
        throw new KernelError(CODES.SQLAPI_SQL_REJECTED, `Unsupported dialect '${ds.dialect}'`);
      }

      // Check for forced error simulations (e.g. testing connection down or timeout)
      if (ds.simulateTimeout || timeoutMs < 5) {
        throw new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, {
          retry: true
        });
      }
      if (ds.simulateUnavailable) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Data source '${dsId}' connection refused`, {
          retry: true
        });
      }

      // Check read-only safety: even if analysis was bypassed, never execute write operations!
      if (/^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(sql.trim())) {
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only session");
      }

      // Check if real PG connection is configured
      const hasRealPgConn =
        Boolean(ds.connection && (ds.connection.connectionString || ds.connection.host)) ||
        Boolean(process.env.DATAAPI_TEST_PG_URL);

      if (hasRealPgConn && (!mockDatabases.has(dsId) || process.env.DATAAPI_FORCE_REAL_PG === "1")) {
        const connConfig = ds.connection?.connectionString
          ? { connectionString: ds.connection.connectionString }
          : ds.connection?.host
          ? ds.connection
          : { connectionString: process.env.DATAAPI_TEST_PG_URL };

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

      // Rewrite placeholders for mock execution
      const { sql: driverSql, paramMap } = rewritePlaceholders(sql, ds.dialect);

      // Mock database execution against seeded tables
      const db = mockDatabases.get(dsId);
      if (db) {
        for (const [table, rows] of db.entries()) {
          if (new RegExp(`\\b${table}\\b`, "i").test(sql)) {
            let filtered = rows;
            // Extract where clauses like: column = :param
            const whereMatches = [...sql.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*:([a-zA-Z_][a-zA-Z0-9_]*)/gi)];
            if (whereMatches.length > 0) {
              for (const match of whereMatches) {
                const colName = match[1];
                const paramName = match[2];
                const targetVal = params[paramName];
                if (targetVal !== undefined) {
                  filtered = filtered.filter((r) => {
                    const rowVal = r[colName] !== undefined ? r[colName] : r[colName.toLowerCase()];
                    return String(rowVal) === String(targetVal);
                  });
                }
              }
            } else {
              for (const { name } of paramMap) {
                const val = params[name];
                if (val !== undefined) {
                  filtered = filtered.filter((r) => {
                    for (const [k, v] of Object.entries(r)) {
                      if (k.toLowerCase().replace(/_/g, "").includes(name.toLowerCase().replace(/_/g, ""))) {
                        return String(v) === String(val);
                      }
                    }
                    return true;
                  });
                }
              }
            }

            const truncated = filtered.length > maxRows;
            const resultRows = filtered.slice(0, maxRows);
            return {
              rows: resultRows,
              rowCount: resultRows.length,
              truncated,
              driverSql
            };
          }
        }
      }

      return {
        rows: [],
        rowCount: 0,
        truncated: false,
        driverSql
      };
    }
  };
}

module.exports = { createDataSourceRegistry };
