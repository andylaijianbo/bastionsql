const { CODES, KernelError } = require("../../src/kernel/errors");
const { rewritePlaceholders } = require("../../src/kernel/sql");

function createMockPgAdapter(options = {}) {
  const mockDatabases = new Map();

  function seedMockTable(dsId, tableName, rows) {
    if (!mockDatabases.has(dsId)) {
      mockDatabases.set(dsId, new Map());
    }
    const db = mockDatabases.get(dsId);
    db.set(tableName.toLowerCase(), rows.map((r) => ({ ...r })));
  }

  function getMockTable(dsId, tableName) {
    const db = mockDatabases.get(dsId);
    return db ? db.get(tableName.toLowerCase()) : null;
  }

  if (options.seedDefault !== false) {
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
    seedMockTable("PostgreSQL Payments", "accounts", defaultAccounts);
    seedMockTable("pg-billing-production", "accounts", defaultAccounts);
    seedMockTable("default-mock", "accounts", defaultAccounts);
  }

  return {
    mockDatabases,
    seedMockTable,
    getMockTable,
    async testConnection(dsOrConn) {
      if (options.simulateUnavailable) {
        return { ok: false, error: "Simulated connection error" };
      }
      return { ok: true, message: "Mock adapter connected" };
    },
    async executeQuery(ds, { sql, params = {}, timeoutMs = 3000, maxRows = 1000 }) {
      const dsId = typeof ds === "string" ? ds : ds?.id;

      if (options.simulateUnavailable) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          `Data source '${dsId}' is unavailable (simulated)`,
          { retry: true }
        );
      }

      if (options.simulateTimeout || timeoutMs < 5) {
        throw new KernelError(
          CODES.SQLAPI_TIMEOUT,
          `Query execution exceeded timeout limit of ${timeoutMs} ms`,
          { retry: true }
        );
      }

      if (
        /^\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(sql.trim()) ||
        /\bWITH\s+.*\b(INSERT|UPDATE|DELETE)\s+/i.test(sql)
      ) {
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Write statement rejected by read-only session");
      }

      const dialect = ds?.dialect || "postgresql";
      const { sql: driverSql, paramMap } = rewritePlaceholders(sql, dialect);
      const db = mockDatabases.get(dsId);

      if (db) {
        for (const [table, rows] of db.entries()) {
          if (new RegExp(`\\b${table}\\b`, "i").test(sql)) {
            let filtered = rows;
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

function createMockDataSource(options = {}) {
  const adapter = createMockPgAdapter(options);
  return adapter.mockDatabases;
}

module.exports = { createMockDataSource, createMockPgAdapter };
