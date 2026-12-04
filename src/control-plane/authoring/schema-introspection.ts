"use strict";

import type {
  DatasourceRegistryPort,
  IntrospectDatasourceSchemaInput,
  SchemaColumnInfo,
  SchemaIntrospectionResult,
  SchemaTableInfo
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

const INTROSPECTION_TIMEOUT_MS = 3000;
const INTROSPECTION_MAX_ROWS = 200;
const MAX_IDENTIFIER_FILTER_LENGTH = 128;

const EXCLUDED_SCHEMAS_BY_DIALECT: Readonly<Record<string, readonly string[]>> = Object.freeze({
  postgresql: ["pg_catalog", "information_schema"],
  mysql: ["mysql", "information_schema", "performance_schema", "sys"]
});

function normalizeIdentifierFilter(value: string | null | undefined, label: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > MAX_IDENTIFIER_FILTER_LENGTH || /[\u0000-\u001f]/.test(value)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${label} filter must be a valid non-control string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeDatasourceMeta(ds: Record<string, unknown>): {
  id: string;
  name: string;
  dialect: string;
  environment: string;
  status: string;
} {
  return {
    id: String(ds.id || ""),
    name: String(ds.name || ds.id || ""),
    dialect: typeof ds.dialect === "string" && ds.dialect ? ds.dialect.toLowerCase() : "postgresql",
    environment: typeof ds.environment === "string" && ds.environment ? ds.environment : "prod",
    status: typeof ds.status === "string" && ds.status ? ds.status : "unknown"
  };
}

function readRowField(row: Record<string, unknown>, lowerKey: string): unknown {
  if (lowerKey in row) return row[lowerKey];
  const upperKey = lowerKey.toUpperCase();
  if (upperKey in row) return row[upperKey];
  return undefined;
}

function parseNullable(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  const text = String(value ?? "").trim().toUpperCase();
  return text === "YES" || text === "TRUE" || text === "1";
}

function normalizeColumnRow(row: Record<string, unknown>): {
  schema: string;
  table: string;
  tableType: string | null;
  column: SchemaColumnInfo;
} | null {
  const rawColumn = readRowField(row, "column_name") ?? readRowField(row, "name");
  const rawTable = readRowField(row, "table_name") ?? readRowField(row, "table");
  if (typeof rawColumn !== "string" || !rawColumn || typeof rawTable !== "string" || !rawTable) {
    return null;
  }
  const rawSchema = readRowField(row, "table_schema") ?? readRowField(row, "schema");
  const rawType = readRowField(row, "data_type") ?? readRowField(row, "type") ?? "unknown";
  const rawNullable = readRowField(row, "is_nullable") ?? readRowField(row, "nullable");
  const rawDefault = readRowField(row, "column_default") ?? readRowField(row, "default_value");
  const rawOrdinal = readRowField(row, "ordinal_position") ?? readRowField(row, "ordinal");
  const rawTableType = readRowField(row, "table_type");

  const ordinalNum = rawOrdinal !== undefined && rawOrdinal !== null ? Number(rawOrdinal) : null;
  return {
    schema: typeof rawSchema === "string" && rawSchema ? rawSchema : "public",
    table: rawTable,
    tableType: typeof rawTableType === "string" && rawTableType ? rawTableType : null,
    column: {
      name: rawColumn,
      dataType: String(rawType),
      nullable: parseNullable(rawNullable),
      defaultValue: rawDefault === undefined || rawDefault === null ? null : String(rawDefault),
      ordinalPosition: ordinalNum !== null && Number.isFinite(ordinalNum) ? ordinalNum : null
    }
  };
}

function groupSchemaRows(rows: Array<Record<string, unknown>>): SchemaTableInfo[] {
  const tableMap = new Map<string, SchemaTableInfo>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const parsed = normalizeColumnRow(row);
    if (!parsed) continue;
    const key = `${parsed.schema}\u0000${parsed.table}`;
    let entry = tableMap.get(key);
    if (!entry) {
      entry = {
        schema: parsed.schema,
        name: parsed.table,
        type: parsed.tableType,
        columns: []
      };
      tableMap.set(key, entry);
    }
    entry.columns.push(parsed.column);
  }
  const tables = Array.from(tableMap.values());
  tables.sort((a, b) => a.schema.localeCompare(b.schema) || a.name.localeCompare(b.name));
  for (const tbl of tables) {
    tbl.columns.sort((a, b) => {
      if (a.ordinalPosition !== null && b.ordinalPosition !== null) {
        return a.ordinalPosition - b.ordinalPosition;
      }
      return a.name.localeCompare(b.name);
    });
  }
  return tables;
}

function buildInformationSchemaQuery(
  dialect: string,
  schema: string | null,
  table: string | null
): { sql: string; params: Record<string, unknown> } {
  const excluded = EXCLUDED_SCHEMAS_BY_DIALECT[dialect] || EXCLUDED_SCHEMAS_BY_DIALECT.postgresql;
  const excludedList = excluded.map((item) => `'${item}'`).join(", ");
  const conditions: string[] = [`table_schema NOT IN (${excludedList})`];
  const params: Record<string, unknown> = {};

  if (schema !== null) {
    conditions.push("table_schema = :schema");
    params.schema = schema;
  }
  if (table !== null) {
    conditions.push("table_name = :table");
    params.table = table;
  }

  const sql =
    "SELECT table_schema AS table_schema, table_name AS table_name, column_name AS column_name, " +
    "data_type AS data_type, is_nullable AS is_nullable, column_default AS column_default, " +
    "ordinal_position AS ordinal_position " +
    `FROM information_schema.columns WHERE ${conditions.join(" AND ")} ` +
    "ORDER BY table_schema, table_name, ordinal_position";

  return { sql, params };
}

function sanitizeAdapterTables(rawTables: unknown): SchemaTableInfo[] {
  if (!Array.isArray(rawTables)) return [];
  return rawTables
    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
    .map((t) => ({
      schema: typeof t.schema === "string" && t.schema ? t.schema : "public",
      name: typeof t.name === "string" ? t.name : String(t.table || ""),
      type: typeof t.type === "string" ? t.type : null,
      columns: Array.isArray(t.columns)
        ? t.columns
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
            .map((c) => ({
              name: String(c.name || ""),
              dataType: String(c.dataType ?? c.type ?? "unknown"),
              nullable: Boolean(c.nullable),
              defaultValue: c.defaultValue === undefined || c.defaultValue === null ? null : String(c.defaultValue),
              ordinalPosition:
                typeof c.ordinalPosition === "number" && Number.isFinite(c.ordinalPosition) ? c.ordinalPosition : null
            }))
        : []
    }))
    .filter((t) => t.name.length > 0);
}

function findAdapterIntrospector(
  datasources: DatasourceRegistryPort,
  dialect: string
): ((ds: Record<string, unknown>, opts: { schema: string | null; table: string | null }) => Promise<unknown>) | null {
  if (typeof datasources.getAdapter === "function") {
    const adapter = datasources.getAdapter(dialect);
    if (adapter && typeof adapter.introspectSchema === "function") {
      return adapter.introspectSchema.bind(adapter);
    }
  }
  const map = datasources.datasourceAdapters || datasources.adapters;
  if (map && map[dialect] && typeof map[dialect].introspectSchema === "function") {
    return map[dialect].introspectSchema.bind(map[dialect]);
  }
  return null;
}

/**
 * Introspect tables and columns of a registered datasource in read-only mode.
 * Never returns connection credentials or passwords.
 */
async function introspectDatasourceSchema({
  datasources,
  dataSourceId,
  schema = null,
  table = null
}: IntrospectDatasourceSchemaInput): Promise<SchemaIntrospectionResult> {
  if (!dataSourceId || typeof dataSourceId !== "string" || !dataSourceId.trim()) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "dataSourceId is required");
  }
  if (!datasources || typeof datasources.get !== "function") {
    throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Datasource registry is not available");
  }

  const normalizedSchema = normalizeIdentifierFilter(schema, "schema");
  const normalizedTable = normalizeIdentifierFilter(table, "table");

  const rawDs = await datasources.get(dataSourceId);
  if (!rawDs) {
    throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Data source '${dataSourceId}' not found`);
  }
  const safeMeta = sanitizeDatasourceMeta(rawDs);

  if (typeof datasources.introspectSchema === "function") {
    const customResult = await datasources.introspectSchema(dataSourceId, {
      schema: normalizedSchema,
      table: normalizedTable
    });
    return {
      dataSourceId: safeMeta.id,
      dialect: safeMeta.dialect,
      environment: safeMeta.environment,
      schema: normalizedSchema,
      table: normalizedTable,
      tables: sanitizeAdapterTables(customResult && customResult.tables),
      truncated: Boolean(customResult && customResult.truncated),
      source: "adapter"
    };
  }

  const adapterIntrospect = findAdapterIntrospector(datasources, safeMeta.dialect);
  if (adapterIntrospect) {
    const adapterResult = (await adapterIntrospect(safeMeta, {
      schema: normalizedSchema,
      table: normalizedTable
    })) as { tables?: unknown; truncated?: unknown } | null;
    return {
      dataSourceId: safeMeta.id,
      dialect: safeMeta.dialect,
      environment: safeMeta.environment,
      schema: normalizedSchema,
      table: normalizedTable,
      tables: sanitizeAdapterTables(adapterResult && adapterResult.tables),
      truncated: Boolean(adapterResult && adapterResult.truncated),
      source: "adapter"
    };
  }

  const { sql, params } = buildInformationSchemaQuery(safeMeta.dialect, normalizedSchema, normalizedTable);
  const queryResult = await datasources.executeQuery(dataSourceId, {
    sql,
    params,
    timeoutMs: INTROSPECTION_TIMEOUT_MS,
    maxRows: INTROSPECTION_MAX_ROWS
  });

  const rows = queryResult && Array.isArray(queryResult.rows) ? queryResult.rows : [];
  return {
    dataSourceId: safeMeta.id,
    dialect: safeMeta.dialect,
    environment: safeMeta.environment,
    schema: normalizedSchema,
    table: normalizedTable,
    tables: groupSchemaRows(rows),
    truncated: Boolean(queryResult && queryResult.truncated),
    source: "information_schema"
  };
}

module.exports = {
  INTROSPECTION_MAX_ROWS,
  INTROSPECTION_TIMEOUT_MS,
  buildInformationSchemaQuery,
  groupSchemaRows,
  introspectDatasourceSchema
};
