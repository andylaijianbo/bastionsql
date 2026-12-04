import type {
  CapabilityExecutor,
  DataSourceExecutorPort,
  ExecutionContext,
  ExecutionOutcome
} from "./types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};

/**
 * Create the default read-only SQL capability executor backed by a DataSourceRegistry.
 */
function createSqlReadExecutor({ datasources }: { datasources: DataSourceExecutorPort }): CapabilityExecutor {
  return {
    kind: "sql-read",

    async execute(context: ExecutionContext): Promise<ExecutionOutcome> {
      if (!datasources || typeof datasources.executeQuery !== "function") {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Data source executor is unavailable", {
          retry: false
        });
      }

      const dsId = context.dataSourceId || "default";
      const environment = context.environment || "prod";
      if (typeof context.sql !== "string") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "SQL query text is required for sql-read execution", {
          retry: false
        });
      }

      try {
        // R207-04: the data source's OWN environment must match the execution
        // environment. Propose-time checks are not enough: a data source whose
        // environment was changed after the proposal must not silently serve
        // the wrong environment's data.
        if (typeof datasources.get === "function") {
          const dsRecord = await datasources.get(dsId);
          const dsEnvironment = dsRecord && dsRecord.environment ? dsRecord.environment : "prod";
          if (dsEnvironment !== environment) {
            throw new KernelError(
              CODES.SQLAPI_FORBIDDEN,
              `Data source '${dsId}' is scoped to environment '${dsEnvironment}' and cannot serve '${environment}'`,
              { retry: false }
            );
          }
        }

        const result = await datasources.executeQuery(dsId, {
          sql: context.sql,
          params: context.params || {},
          timeoutMs: context.timeoutMs,
          maxRows: context.maxRows
        });

        const rows = Array.isArray(result?.rows) ? result.rows : [];
        return {
          rows,
          rowCount: typeof result?.rowCount === "number" ? result.rowCount : rows.length,
          truncated: Boolean(result?.truncated),
          ...(result?.driverSql !== undefined ? { driverSql: result.driverSql } : {}),
          ...(result?.boundedLimit !== undefined ? { boundedLimit: result.boundedLimit } : {})
        };
      } catch (dsErr: unknown) {
        if (dsErr instanceof KernelError) throw dsErr;
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database query execution failed");
      }
    }
  };
}

module.exports = { createSqlReadExecutor };
