import type {
  CapabilityExecutor,
  ExecutionContext,
  ExecutionOutcome,
  SqlWriteExecutorOptions
} from "./types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

interface SqlAnalysisResult {
  isValid: boolean;
  isMultiple?: boolean;
  statementType?: string;
  tables?: string[];
  hasWhere?: boolean;
  error?: string;
}

const ALLOWED_WRITE_STATEMENTS = new Set(["INSERT", "UPDATE", "DELETE"]);

const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { analyzeSql } = require("../../kernel/sql") as {
  analyzeSql: (sql: string, options?: { dialect?: string; operation?: string }) => SqlAnalysisResult;
};

function resolvePositiveNumber(raw: unknown, fallback: number): number {
  const num = Number(raw);
  if (typeof raw !== "boolean" && raw !== null && raw !== undefined && raw !== "" && Number.isFinite(num) && num >= 0) {
    return Math.floor(num);
  }
  return fallback;
}

/**
 * Create a governed SQL write capability executor supporting `dry-run` impact
 * previews and `consume` execution with mandatory idempotency keys and batch
 * threshold approval gating.
 */
function createSqlWriteExecutor({
  datasources,
  defaultBatchThreshold = 100,
  verifyApprovalTicket = null
}: SqlWriteExecutorOptions): CapabilityExecutor {
  return {
    kind: "sql-write",

    async execute(context: ExecutionContext): Promise<ExecutionOutcome> {
      if (
        !datasources ||
        (typeof datasources.executeWrite !== "function" && typeof datasources.executeQuery !== "function")
      ) {
        throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Data source executor is unavailable", {
          retry: false
        });
      }

      if (context.mode === "debug") {
        throw new KernelError(
          CODES.SQLAPI_SQL_REJECTED,
          "sql-write capabilities do not allow debug mode; use mode 'dry-run'",
          { retry: false }
        );
      }

      const dsId = context.dataSourceId || "default";
      const environment = context.environment || "prod";
      if (typeof context.sql !== "string" || context.sql.trim() === "") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "SQL statement text is required for sql-write execution", {
          retry: false
        });
      }

      const dialect = context.dialect || "postgresql";
      const analysis = analyzeSql(context.sql, { dialect });
      if (!analysis.isValid || analysis.isMultiple) {
        throw new KernelError(
          CODES.SQLAPI_SQL_REJECTED,
          analysis.error || "Write SQL must be a single valid DML statement",
          { retry: false }
        );
      }
      const statementType = String(analysis.statementType || "").toUpperCase();
      if (!ALLOWED_WRITE_STATEMENTS.has(statementType)) {
        throw new KernelError(
          CODES.SQLAPI_SQL_REJECTED,
          `Statement type '${statementType || "UNKNOWN"}' is not permitted for sql-write execution`,
          { retry: false }
        );
      }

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

      const def = (context.definition || {}) as Record<string, unknown>;
      const api = (def.api && typeof def.api === "object" ? def.api : {}) as Record<string, unknown>;
      const apiLimits = (api.limits && typeof api.limits === "object" ? api.limits : {}) as Record<string, unknown>;

      const batchThreshold = resolvePositiveNumber(
        context.metadata?.batchThreshold ?? api.batchThreshold ?? apiLimits.batchThreshold,
        defaultBatchThreshold
      );

      let estimatedRows: number;
      if (
        context.metadata?.estimatedRows !== undefined &&
        context.metadata?.estimatedRows !== null &&
        Number.isFinite(Number(context.metadata.estimatedRows))
      ) {
        estimatedRows = Math.max(0, Math.floor(Number(context.metadata.estimatedRows)));
      } else if (typeof datasources.estimateWriteRows === "function") {
        estimatedRows = await datasources.estimateWriteRows(dsId, {
          sql: context.sql,
          params: context.params || {}
        });
      } else {
        estimatedRows = 1;
      }

      if (context.mode === "dry-run") {
        return {
          rows: [],
          rowCount: 0,
          truncated: false,
          metadata: {
            dryRun: true,
            impactSummary: {
              operation: statementType,
              tables: Array.isArray(analysis.tables) ? analysis.tables : [],
              hasWhere: Boolean(analysis.hasWhere),
              estimatedRows,
              batchThreshold,
              requiresApproval: estimatedRows > batchThreshold
            }
          }
        };
      }

      const rawIdempotencyKey = context.metadata?.idempotencyKey ?? context.params?.idempotencyKey;
      const idempotencyKey = typeof rawIdempotencyKey === "string" ? rawIdempotencyKey.trim() : "";
      if (!idempotencyKey) {
        throw new KernelError(
          CODES.SQLAPI_PARAM_INVALID,
          "idempotencyKey is required for sql-write execution",
          { field: "idempotencyKey", retry: false }
        );
      }

      const rawApprovalTicket = context.metadata?.approvalTicketId ?? context.params?.approvalTicketId;
      const approvalTicketId = typeof rawApprovalTicket === "string" ? rawApprovalTicket.trim() : "";

      if (estimatedRows > batchThreshold && !approvalTicketId) {
        throw new KernelError(
          CODES.SQLAPI_APPROVAL_REQUIRED,
          `Write affecting estimated ${estimatedRows} rows exceeds batch threshold (${batchThreshold}) and requires an approvalTicketId`,
          { estimatedRows, batchThreshold, retry: false }
        );
      }

      if (estimatedRows > batchThreshold && typeof verifyApprovalTicket === "function") {
        await verifyApprovalTicket({
          ticketId: approvalTicketId,
          apiId: context.apiId,
          environment,
          estimatedRows,
          idempotencyKey
        });
      }

      try {
        const queryRequest = {
          sql: context.sql,
          params: context.params || {},
          timeoutMs: context.timeoutMs,
          maxRows: context.maxRows,
          idempotencyKey,
          ...(approvalTicketId ? { approvalTicketId } : {})
        };
        const result =
          typeof datasources.executeWrite === "function"
            ? await datasources.executeWrite(dsId, queryRequest)
            : await datasources.executeQuery(dsId, queryRequest);

        const rows = Array.isArray(result?.rows) ? result.rows : [];
        return {
          rows,
          rowCount: typeof result?.rowCount === "number" ? result.rowCount : rows.length,
          truncated: Boolean(result?.truncated),
          ...(result?.driverSql !== undefined ? { driverSql: result.driverSql } : {}),
          ...(result?.boundedLimit !== undefined ? { boundedLimit: result.boundedLimit } : {}),
          ...(result?.metadata !== undefined ? { metadata: result.metadata } : {})
        };
      } catch (dsErr: unknown) {
        if (dsErr instanceof KernelError) throw dsErr;
        throw new KernelError(CODES.SQLAPI_EXECUTION_FAILED, "Database write execution failed");
      }
    }
  };
}

module.exports = { createSqlWriteExecutor };
