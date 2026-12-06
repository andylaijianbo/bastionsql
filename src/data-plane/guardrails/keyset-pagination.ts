import type {
  KeysetCursorPayload,
  KeysetOrderByColumn,
  KeysetPaginationConfig
} from "./types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};

const SAFE_SQL_COLUMN_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CURSOR_PREFIX = "ks1";

function signPayload(encodedPayload: string, hmacKey: string): string {
  return crypto.createHmac("sha256", hmacKey).update(encodedPayload).digest("base64url");
}

function normalizeDirection(raw: unknown): "ASC" | "DESC" {
  const dir = typeof raw === "string" ? raw.trim().toUpperCase() : "ASC";
  return dir === "DESC" ? "DESC" : "ASC";
}

function normalizeKeysetConfig(
  rawPagination: unknown,
  effectiveMaxRows: number
): KeysetPaginationConfig | null {
  if (rawPagination === undefined || rawPagination === null) {
    return null;
  }
  if (typeof rawPagination !== "object" || Array.isArray(rawPagination)) {
    throw new KernelError(CODES.SQLAPI_DEFINITION_INVALID, "api.pagination must be an object", {
      field: "api.pagination"
    });
  }
  const obj = rawPagination as Record<string, unknown>;
  if (obj.mode !== "keyset") {
    throw new KernelError(CODES.SQLAPI_DEFINITION_INVALID, "api.pagination.mode must be 'keyset'", {
      field: "api.pagination.mode"
    });
  }
  if (!Array.isArray(obj.orderBy) || obj.orderBy.length === 0) {
    throw new KernelError(
      CODES.SQLAPI_DEFINITION_INVALID,
      "api.pagination.orderBy must contain at least one ordering column",
      { field: "api.pagination.orderBy" }
    );
  }
  const orderBy: KeysetOrderByColumn[] = obj.orderBy.map((item) => {
    const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const column = typeof entry.column === "string" ? entry.column.trim() : "";
    if (!SAFE_SQL_COLUMN_REGEX.test(column)) {
      throw new KernelError(
        CODES.SQLAPI_DEFINITION_INVALID,
        `Invalid keyset orderBy column '${String(entry.column)}'`,
        { field: "api.pagination.orderBy" }
      );
    }
    return {
      column,
      direction: normalizeDirection(entry.direction)
    };
  });

  const maxBound = Math.max(1, Math.floor(effectiveMaxRows));
  const rawMaxPageSize =
    typeof obj.maxPageSize === "number" && Number.isFinite(obj.maxPageSize) && obj.maxPageSize >= 1
      ? Math.floor(obj.maxPageSize)
      : maxBound;
  const maxPageSize = Math.min(maxBound, rawMaxPageSize);

  const rawDefaultPageSize =
    typeof obj.defaultPageSize === "number" && Number.isFinite(obj.defaultPageSize) && obj.defaultPageSize >= 1
      ? Math.floor(obj.defaultPageSize)
      : Math.min(20, maxPageSize);
  const defaultPageSize = Math.min(maxPageSize, Math.max(1, rawDefaultPageSize));

  return {
    mode: "keyset",
    orderBy,
    defaultPageSize,
    maxPageSize
  };
}

function serializeCursorValue(value: unknown, column: string): string | number | boolean {
  if (value === null || value === undefined) {
    throw new KernelError(
      CODES.SQLAPI_CONTRACT_MISMATCH,
      `Keyset pagination column '${column}' cannot be null or missing in result row`,
      { column, retry: false }
    );
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new KernelError(
        CODES.SQLAPI_CONTRACT_MISMATCH,
        `Keyset pagination column '${column}' must be finite`,
        { column, retry: false }
      );
    }
    return value;
  }
  throw new KernelError(
    CODES.SQLAPI_CONTRACT_MISMATCH,
    `Keyset pagination column '${column}' returned unsupported cursor value type '${typeof value}'`,
    { column, retry: false }
  );
}

function encodeKeysetCursor(
  input: {
    apiId: string;
    environment: string;
    releaseNo: number;
    definitionHash?: string | null;
    orderBy: KeysetOrderByColumn[];
    values: unknown[];
  },
  hmacKey: string
): string {
  const normalizedValues = input.orderBy.map((col, idx) =>
    serializeCursorValue(input.values[idx], col.column)
  );
  const payload: KeysetCursorPayload = {
    v: 1,
    apiId: input.apiId,
    environment: input.environment,
    releaseNo: input.releaseNo,
    definitionHash: input.definitionHash || null,
    orderBy: input.orderBy.map((c) => ({ column: c.column, direction: normalizeDirection(c.direction) })),
    values: normalizedValues
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(encodedPayload, hmacKey);
  return `${CURSOR_PREFIX}.${encodedPayload}.${sig}`;
}

function orderByMatches(a: KeysetOrderByColumn[], b: KeysetOrderByColumn[]): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every(
    (item, idx) =>
      item &&
      b[idx] &&
      item.column === b[idx].column &&
      normalizeDirection(item.direction) === normalizeDirection(b[idx].direction)
  );
}

function decodeKeysetCursor(
  cursor: string,
  expected: {
    apiId: string;
    environment: string;
    releaseNo: number;
    definitionHash?: string | null;
    orderBy: KeysetOrderByColumn[];
  },
  hmacKey: string
): { values: Array<string | number | boolean> } {
  if (typeof cursor !== "string" || !cursor.trim()) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid keyset pagination cursor", { retry: false });
  }
  const parts = cursor.trim().split(".");
  if (parts.length !== 3 || parts[0] !== CURSOR_PREFIX || !parts[1] || !parts[2]) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid keyset pagination cursor format", { retry: false });
  }

  const [, encodedPayload, signature] = parts;
  const expectedSig = signPayload(encodedPayload, hmacKey);
  const actualBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid keyset pagination cursor signature", {
      retry: false
    });
  }

  let payload: KeysetCursorPayload;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as KeysetCursorPayload;
  } catch {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid keyset pagination cursor payload", { retry: false });
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    payload.v !== 1 ||
    payload.apiId !== expected.apiId ||
    payload.environment !== expected.environment
  ) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Keyset cursor does not match target API or environment", {
      retry: false
    });
  }

  const expectedHash = expected.definitionHash || null;
  const payloadHash = payload.definitionHash || null;
  if (
    payload.releaseNo !== expected.releaseNo ||
    payloadHash !== expectedHash ||
    !orderByMatches(payload.orderBy, expected.orderBy)
  ) {
    throw new KernelError(
      CODES.SQLAPI_CURSOR_STALE,
      `Pagination cursor belongs to release v${String(payload.releaseNo)} and is stale after switching to release v${expected.releaseNo}; restart pagination without cursor`,
      {
        cursorReleaseNo: payload.releaseNo,
        activeReleaseNo: expected.releaseNo,
        retry: false
      }
    );
  }

  if (!Array.isArray(payload.values) || payload.values.length !== expected.orderBy.length) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Keyset cursor tuple length mismatch", { retry: false });
  }
  for (const v of payload.values) {
    if (v === null || v === undefined) {
      throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Keyset cursor contains invalid null component", {
        retry: false
      });
    }
  }

  return { values: payload.values };
}

/**
 * Wrap a validated read-only SQL query with keyset ORDER BY, cursor continuation
 * predicate (mixed ASC/DESC safe across PostgreSQL and MySQL), and `pageSize + 1`
 * probe limit so PostgreSQL/MySQL stop scanning right after the requested page.
 */
function buildKeysetQuery(
  baseSql: string,
  pagination: KeysetPaginationConfig,
  cursorValues: Array<string | number | boolean> | null,
  cleanParams: Record<string, unknown>,
  pageSize: number
): string {
  const stripped = String(baseSql || "").trim().replace(/;\s*$/, "").trim();
  const orderByClause = pagination.orderBy
    .map((entry) => `${entry.column} ${normalizeDirection(entry.direction)}`)
    .join(", ");

  let whereClause = "";
  if (Array.isArray(cursorValues) && cursorValues.length > 0) {
    const paramNames: string[] = [];
    for (let i = 0; i < pagination.orderBy.length; i += 1) {
      const paramName = `__ks_${i}`;
      cleanParams[paramName] = cursorValues[i];
      paramNames.push(paramName);
    }

    const disjuncts: string[] = [];
    for (let i = 0; i < pagination.orderBy.length; i += 1) {
      const conjuncts: string[] = [];
      for (let j = 0; j < i; j += 1) {
        conjuncts.push(`${pagination.orderBy[j].column} = :${paramNames[j]}`);
      }
      const op = normalizeDirection(pagination.orderBy[i].direction) === "DESC" ? "<" : ">";
      conjuncts.push(`${pagination.orderBy[i].column} ${op} :${paramNames[i]}`);
      disjuncts.push(`(${conjuncts.join(" AND ")})`);
    }
    whereClause = ` WHERE (${disjuncts.join(" OR ")})`;
  }

  const fetchLimit = Math.max(2, Math.floor(pageSize) + 1);
  return `SELECT * FROM (\n${stripped}\n) AS __dataapi_ks${whereClause} ORDER BY ${orderByClause} LIMIT ${fetchLimit}`;
}

module.exports = {
  normalizeKeysetConfig,
  encodeKeysetCursor,
  decodeKeysetCursor,
  buildKeysetQuery
};
