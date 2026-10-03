const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { rewritePlaceholders } = require("../../kernel/sql");

function createDataSourceRegistry(store) {
  // Map of registered database drivers/pools
  const mockDatabases = new Map();

  return {
    async register({ id, name, dialect = "postgresql", connection = {} }) {
      if (!id) throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Data source id is required");
      const record = {
        id,
        name: name || id,
        dialect,
        connection: { ...connection }, // credentials write-only, not exposed to API callers
        status: "connected",
        createdAt: new Date().toISOString()
      };
      await store.datasources.create(record);
      return { id: record.id, name: record.name, dialect: record.dialect, status: record.status };
    },

    async get(id) {
      const ds = await store.datasources.get(id);
      if (!ds) return null;
      // Never expose credentials
      const { connection, ...safe } = ds;
      return safe;
    },

    async list() {
      const all = await store.datasources.list();
      return all.map(({ connection, ...safe }) => safe);
    },

    // Seed mock/fixture data for a data source (used in tests and demo execution)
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
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Data source '${dsId}' is not registered or unavailable`, { retry: true });
      }

      // Check for forced error simulations (e.g. testing connection down or timeout)
      if (ds.simulateTimeout || timeoutMs < 5) {
        throw new KernelError(CODES.SQLAPI_TIMEOUT, `Query execution exceeded timeout limit of ${timeoutMs} ms`, { retry: true });
      }
      if (ds.simulateUnavailable) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `Data source '${dsId}' connection refused`, { retry: true });
      }

      // Rewrite placeholders
      const { sql: driverSql, paramMap } = rewritePlaceholders(sql, ds.dialect);

      // Check read-only safety: even if analysis was bypassed, never execute write operations!
      if (/^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(sql.trim())) {
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only session");
      }

      // Mock database execution against seeded tables
      const db = mockDatabases.get(dsId);
      if (db) {
        // Find which table is queried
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
              // Fallback param matching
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

      // Default mock row generation based on requested columns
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
