import type { PayloadBudgetOptions, PayloadBudgetResult } from "./types.ts";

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

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | null | undefined): number {
  if (cursor === undefined || cursor === null || cursor === "") {
    return 0;
  }
  if (typeof cursor !== "string") {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid pagination cursor", { retry: false });
  }
  let decoded: string;
  try {
    decoded = Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid pagination cursor", { retry: false });
  }
  if (!/^\d+$/.test(decoded)) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid pagination cursor", { retry: false });
  }
  const offset = Number(decoded);
  if (!Number.isSafeInteger(offset) || offset < 0 || encodeCursor(offset) !== cursor) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Invalid pagination cursor", { retry: false });
  }
  return offset;
}

/**
 * Enforce an optional response payload byte budget with base64url numeric offset
 * cursor pagination. Throws `SQLAPI_PAYLOAD_TOO_LARGE` when a single row exceeds
 * a positive `maxResponseBytes` budget.
 */
function enforcePayloadBudget<TRow = Record<string, unknown>>(
  rows: TRow[],
  options: PayloadBudgetOptions = {}
): PayloadBudgetResult<TRow> {
  const sourceRows = Array.isArray(rows) ? rows : [];
  const offset = decodeCursor(options.cursor);
  const remaining = offset >= sourceRows.length ? [] : sourceRows.slice(offset);

  const rawMaxBytes = options.maxResponseBytes;
  const hasPositiveBudget =
    typeof rawMaxBytes === "number" && Number.isFinite(rawMaxBytes) && rawMaxBytes > 0;

  if (!hasPositiveBudget) {
    const serialized = JSON.stringify(remaining);
    return {
      rows: remaining,
      truncated: false,
      byteLength: Buffer.byteLength(serialized, "utf8"),
      nextCursor: null
    };
  }

  const maxResponseBytes = Math.floor(rawMaxBytes);
  if (remaining.length === 0) {
    return {
      rows: [],
      truncated: false,
      byteLength: 2,
      nextCursor: null
    };
  }

  const firstRowBytes = Buffer.byteLength(JSON.stringify([remaining[0]]), "utf8");
  if (firstRowBytes > maxResponseBytes) {
    throw new KernelError(
      CODES.SQLAPI_PAYLOAD_TOO_LARGE,
      `Single row payload (${firstRowBytes} bytes) exceeds maxResponseBytes budget (${maxResponseBytes} bytes)`,
      { maxResponseBytes, rowBytes: firstRowBytes, retry: false }
    );
  }

  const sliced: TRow[] = [];
  let runningBytes = 2; // "[]"

  for (const row of remaining) {
    const rowJson = JSON.stringify(row);
    const rowBytes = Buffer.byteLength(rowJson, "utf8");
    const nextBytes = runningBytes + rowBytes + (sliced.length > 0 ? 1 : 0);
    if (nextBytes > maxResponseBytes) {
      break;
    }
    sliced.push(row);
    runningBytes = nextBytes;
  }

  const truncated = sliced.length < remaining.length;
  const byteLength = Buffer.byteLength(JSON.stringify(sliced), "utf8");
  const nextCursor = truncated ? encodeCursor(offset + sliced.length) : null;

  return {
    rows: sliced,
    truncated,
    byteLength,
    nextCursor
  };
}

module.exports = { enforcePayloadBudget, encodeCursor, decodeCursor };
