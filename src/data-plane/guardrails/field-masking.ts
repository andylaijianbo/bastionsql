import type { MaskingFieldDefinition, MaskStrategy } from "./types.ts";

const crypto = require("node:crypto") as typeof import("node:crypto");

function isMaskedField(field: MaskingFieldDefinition): boolean {
  const exposure = typeof field.exposure === "string" ? field.exposure.trim().toLowerCase() : "";
  if (exposure === "mask") return true;
  if (exposure === "allow" || exposure === "deny") return false;
  const permission = typeof field.permission === "string" ? field.permission.trim().toLowerCase() : "";
  return permission === "masked" || permission === "mask";
}

function resolveMaskStrategy(field: MaskingFieldDefinition): MaskStrategy {
  const raw =
    field.maskStrategy ??
    (typeof field.masking === "object" && field.masking !== null ? field.masking.strategy : field.masking) ??
    (typeof field.mask === "object" && field.mask !== null ? field.mask.strategy : field.mask);
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "partial" || normalized === "hash" || normalized === "redact") {
    return normalized;
  }
  return "redact";
}

function maskPartialValue(raw: unknown): string {
  const str = String(raw);
  if (str.length <= 2) {
    return "***";
  }
  if (str.length <= 6) {
    return `${str.slice(0, 1)}***${str.slice(-1)}`;
  }
  return `${str.slice(0, 2)}***${str.slice(-2)}`;
}

function maskHashValue(raw: unknown): string {
  const digest = crypto.createHash("sha256").update(String(raw)).digest("hex").slice(0, 12);
  return `sha256:${digest}`;
}

function maskSingleValue(value: unknown, strategy: MaskStrategy): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (strategy === "partial") {
    return maskPartialValue(value);
  }
  if (strategy === "hash") {
    return maskHashValue(value);
  }
  return "***";
}

/**
 * Apply field masking policies (`redact`, `partial`, `hash`) to rows whose
 * field metadata declares `exposure: "mask"` (or `permission: "Masked"`).
 * Fields with `exposure: "allow"` (or non-masked permissions) are left untouched.
 */
function applyFieldMasking<TRow extends Record<string, unknown>>(
  rows: TRow[],
  fields: MaskingFieldDefinition[] = []
): TRow[] {
  if (!Array.isArray(rows) || rows.length === 0) {
    return Array.isArray(rows) ? [] : [];
  }

  const maskedColumns = new Map<string, MaskStrategy>();
  for (const field of fields || []) {
    if (field && typeof field.name === "string" && isMaskedField(field)) {
      maskedColumns.set(field.name, resolveMaskStrategy(field));
    }
  }

  if (maskedColumns.size === 0) {
    return rows.map((row) => ({ ...row }));
  }

  return rows.map((row) => {
    const out: Record<string, unknown> = { ...row };
    for (const [colName, strategy] of maskedColumns.entries()) {
      if (colName in out) {
        out[colName] = maskSingleValue(out[colName], strategy);
      }
    }
    return out as TRow;
  });
}

module.exports = { applyFieldMasking };
