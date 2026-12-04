const { compileSafePattern } = require("./safe-pattern");

const KNOWN_TYPES = ["STRING", "TEXT", "INTEGER", "NUMERIC", "FLOAT", "BOOLEAN", "UUID", "DATE"];
const PARAM_SOURCES = new Set(["path", "query", "body"]);

// Pure definition validator shared by definition checks (propose) and runtime.
// Returns a list of stable error strings; never echoes user values.
function validateParamDefinitions(params) {
  const errors = [];
  if (params === undefined) return errors;
  if (!Array.isArray(params)) return ["params must be an array"];
  const seen = new Set();
  for (const param of params) {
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
    if (param.source !== undefined && !PARAM_SOURCES.has(String(param.source).toLowerCase())) {
      errors.push(`param '${name}' has an unsupported source`);
    }
    if (param.required !== undefined && typeof param.required !== "boolean") {
      errors.push(`param '${name}' has an invalid required flag`);
    }
    for (const [key, label] of [["min", "min"], ["max", "max"]]) {
      if (param[key] !== undefined && (typeof param[key] !== "number" || !Number.isFinite(param[key]))) {
        errors.push(`param '${name}' has an invalid ${label} constraint`);
      }
    }
    if (param.min !== undefined && param.max !== undefined && typeof param.min === "number" && typeof param.max === "number" && param.min > param.max) {
      errors.push(`param '${name}' has an inverted range`);
    }
    if (param.maxLength !== undefined && (!Number.isInteger(param.maxLength) || param.maxLength < 0)) {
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
        const isRealDate = (value) => {
          if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
          const [y, m, d] = value.split("-").map(Number);
          if (m < 1 || m > 12 || d < 1) return false;
          const date = new Date(Date.UTC(y, m - 1, d));
          return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
        };
        for (const item of param.enum) {
          const bad =
            (type === "INTEGER" && (!Number.isInteger(item) || Math.abs(item) > Number.MAX_SAFE_INTEGER)) ||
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
