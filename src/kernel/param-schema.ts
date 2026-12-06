import type { CompiledSafePattern } from "./safe-pattern.ts";

const { compileSafePattern } = require("./safe-pattern") as {
  compileSafePattern: (pattern: unknown) => CompiledSafePattern | null;
};

export interface ParamDefinitionInput {
  name?: unknown;
  type?: unknown;
  source?: unknown;
  required?: unknown;
  min?: unknown;
  max?: unknown;
  maxLength?: unknown;
  pattern?: unknown;
  enum?: unknown;
  [key: string]: unknown;
}

const KNOWN_TYPES = ["STRING", "TEXT", "INTEGER", "NUMERIC", "FLOAT", "BOOLEAN", "UUID", "DATE"];
const PARAM_SOURCES = new Set(["path", "query", "body"]);
const RESERVED_SYSTEM_PARAMS = new Set(["__actor_id", "__actor_team", "__actor_department", "__actor_region"]);

// Pure definition validator shared by definition checks (propose) and runtime.
// Returns a list of stable error strings; never echoes user values.
function validateParamDefinitions(params: unknown): string[] {
  const errors: string[] = [];
  if (params === undefined) return errors;
  if (!Array.isArray(params)) return ["params must be an array"];
  const seen = new Set<string>();
  for (const param of params as ParamDefinitionInput[]) {
    if (!param || typeof param !== "object") {
      errors.push("each param must be an object");
      continue;
    }
    const name = param.name;
    if (typeof name !== "string" || name.trim() === "") {
      errors.push("param name must be a non-empty string");
      continue;
    }
    if (seen.has(name)) errors.push(`duplicate param '${name}'`);
    seen.add(name);
    const type = String(param.type || "STRING").toUpperCase();
    if (!KNOWN_TYPES.includes(type)) errors.push(`param '${name}' has an unsupported type`);
    if (param.source !== undefined) {
      const normalizedSource = String(param.source).toLowerCase();
      const allowedSystem = normalizedSource === "system" && RESERVED_SYSTEM_PARAMS.has(name);
      if (!PARAM_SOURCES.has(normalizedSource) && !allowedSystem) {
        errors.push(`param '${name}' has an unsupported source`);
      }
    }
    if (param.required !== undefined && typeof param.required !== "boolean") {
      errors.push(`param '${name}' has an invalid required flag`);
    }
    for (const [key, label] of [["min", "min"], ["max", "max"]] as const) {
      const bound = param[key];
      if (bound !== undefined && (typeof bound !== "number" || !Number.isFinite(bound))) {
        errors.push(`param '${name}' has an invalid ${label} constraint`);
      }
    }
    if (param.min !== undefined && param.max !== undefined && typeof param.min === "number" && typeof param.max === "number" && param.min > param.max) {
      errors.push(`param '${name}' has an inverted range`);
    }
    if (param.maxLength !== undefined && (typeof param.maxLength !== "number" || !Number.isInteger(param.maxLength) || param.maxLength < 0)) {
      errors.push(`param '${name}' has an invalid maxLength constraint`);
    }
    if (param.pattern !== undefined && !compileSafePattern(param.pattern)) {
      errors.push(`param '${name}' has an unsafe pattern constraint`);
    }
    if (param.enum !== undefined) {
      if (!Array.isArray(param.enum) || param.enum.length === 0) {
        errors.push(`param '${name}' has an invalid enum`);
      } else {
        const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
        const isRealDate = (value: unknown): boolean => {
          if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
          const [y, m, d] = value.split("-").map(Number);
          if (m < 1 || m > 12 || d < 1) return false;
          const date = new Date(Date.UTC(y, m - 1, d));
          return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
        };
        for (const item of param.enum as unknown[]) {
          const bad =
            (type === "INTEGER" && (typeof item !== "number" || !Number.isInteger(item) || Math.abs(item) > Number.MAX_SAFE_INTEGER)) ||
            ((type === "NUMERIC" || type === "FLOAT") && (typeof item !== "number" || !Number.isFinite(item))) ||
            (type === "BOOLEAN" && typeof item !== "boolean") ||
            (type === "UUID" && !(typeof item === "string" && UUID_RE.test(item))) ||
            (type === "DATE" && !isRealDate(item)) ||
            ((type === "STRING" || type === "TEXT") && typeof item !== "string");
          if (bad) {
            errors.push(`param '${name}' has an enum value incompatible with its type`);
            break;
          }
        }
      }
    }
  }
  return errors;
}

module.exports = { validateParamDefinitions, KNOWN_TYPES, PARAM_SOURCES };
