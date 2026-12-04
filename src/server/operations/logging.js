"use strict";

const crypto = require("node:crypto");
const { OPERATIONS_CODES, OperationsError } = require("./errors");

const LEVELS = Object.freeze(["debug", "info", "warn", "error"]);
const CODE_REGEX = /^[a-z][a-z0-9._-]{0,63}$/;
const SERVICE_REGEX = /^[a-z][a-z0-9._-]{0,31}$/;
const TRACE_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const SECRET_KEY_REGEX = /(token|secret|password|passwd|credential|connection|dsn|sql|params|authorization|cookie|private)/i;
const CONTROL_REGEX = /[\u0000-\u001f\u007f]/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_STRING = 256;
const MAX_KEYS = 64;
const MAX_DEPTH = 4;

// Only a routed path template is accepted. A full URL, userinfo, query string,
// or fragment is rejected instead of being written to the sink.
const ROUTE_REGEX = /^\/[A-Za-z0-9._~/{}-]{0,127}$/;
const TOKEN_REGEX = /^[A-Za-z0-9._-]{0,64}$/;

// The log field set is fixed by this module. A caller selects a subset, but
// cannot add `message`, `hint`, `sql`, `params`, or any other free-form field;
// each selected field also has a type and range.
const FIELD_SPECS = Object.freeze({
  code: { type: "code" },
  phase: {
    type: "enum",
    values: ["startup", "http", "mcp", "publish", "execution", "identity", "store", "retention", "audit", "metrics", "shutdown"]
  },
  traceId: { type: "traceId" },
  route: { type: "route" },
  method: { type: "enum", values: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"] },
  status: { type: "integer", min: 100, max: 599 },
  durationMs: { type: "number", min: 0, max: 600000 },
  environment: { type: "enum", values: ["dev", "test", "prod"] },
  outcome: { type: "enum", values: ["success", "failure", "abort", "denied", "error"] },
  team: { type: "string", pattern: TOKEN_REGEX },
  kind: { type: "enum", values: ["system", "agent", "person"] },
  count: { type: "integer", min: 0, max: 1000000000 },
  keyVersion: { type: "integer", min: 1, max: 1000000 },
  policyVersion: { type: "string", pattern: TOKEN_REGEX }
});
const CONTROLLED_FIELDS = Object.keys(FIELD_SPECS);

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

// Internal rules are deeply frozen so a caller cannot mutate a shared array
// such as phase.values and change every instance's validation.
deepFreeze(FIELD_SPECS);

const REDACT_SECRETS_NOTE =
  "redactSecrets marks secret-shaped keys as 0 and bounds the structure; it does not guarantee that values under other keys are safe. Use the controlled structured logger for emitted records.";

function fieldError(message) {
  return new OperationsError(OPERATIONS_CODES.LOG_FIELD_INVALID, message);
}

function generateTraceId() {
  return crypto.randomBytes(16).toString("hex");
}

function isTraceId(value) {
  return typeof value === "string" && TRACE_REGEX.test(value);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Bounded, accessor-safe secret marking. Secret-shaped keys are set to 0; the
// result is a null-prototype object so a `__proto__` key cannot pollute it.
function redactSecrets(value, depth = 0) {
  if (depth > MAX_DEPTH) return 0;
  if (Array.isArray(value)) return value.slice(0, MAX_KEYS).map((item) => redactSecrets(item, depth + 1));
  if (value === null) return null;
  const type = typeof value;
  if (type === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...` : value;
  if (type === "number") return Number.isFinite(value) ? value : 0;
  if (type === "boolean") return value;
  if (type !== "object") return 0;
  if (!isPlainObject(value)) return 0;

  const out = Object.create(null);
  const keys = Object.keys(value);
  for (const key of keys.slice(0, MAX_KEYS)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (SECRET_KEY_REGEX.test(key)) {
      out[key] = 0;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set) {
      out[key] = 0;
      continue;
    }
    out[key] = redactSecrets(descriptor.value, depth + 1);
  }
  return out;
}

function validateField(field, value) {
  const spec = FIELD_SPECS[field];
  if (!spec) return undefined;
  switch (spec.type) {
    case "code":
      return typeof value === "string" && CODE_REGEX.test(value) ? value : undefined;
    case "traceId":
      return isTraceId(value) ? value : undefined;
    case "route": {
      if (typeof value !== "string" || value.length === 0 || value.length > MAX_STRING) return undefined;
      if (CONTROL_REGEX.test(value) || !ROUTE_REGEX.test(value)) return undefined;
      if (value.includes("//") || value.includes("/../") || value.includes("/./")) return undefined;
      if (value.endsWith("/..") || value.endsWith("/.")) return undefined;
      return value;
    }
    case "string":
      if (typeof value !== "string" || value.length === 0 || value.length > MAX_STRING) return undefined;
      if (CONTROL_REGEX.test(value)) return undefined;
      return spec.pattern.test(value) ? value : undefined;
    case "enum":
      return spec.values.includes(value) ? value : undefined;
    case "integer":
      if (!Number.isInteger(value)) return undefined;
      if (value < spec.min || value > spec.max) return undefined;
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      if (value < spec.min || value > spec.max) return undefined;
      return value;
    default:
      return undefined;
  }
}

function readDataProperty(target, key) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor) return { present: false };
  if (descriptor.get || descriptor.set) {
    throw fieldError("log entry must not use accessor properties");
  }
  return { present: true, value: descriptor.value };
}

function publicFieldSpecs() {
  const copy = {};
  for (const [field, spec] of Object.entries(FIELD_SPECS)) {
    copy[field] = spec.values ? { ...spec, values: [...spec.values] } : { ...spec };
  }
  return deepFreeze(copy);
}

const PUBLIC_FIELD_SPECS = publicFieldSpecs();

function createStructuredLogger(options = {}) {
  const service = options.service;
  if (typeof service !== "string" || !SERVICE_REGEX.test(service)) {
    throw new OperationsError(OPERATIONS_CODES.LOG_CONFIG_INVALID, "Invalid service name");
  }
  if (typeof options.sink !== "function") {
    throw new OperationsError(OPERATIONS_CODES.LOG_CONFIG_INVALID, "A sink function is required");
  }
  if (!Array.isArray(options.allowFields)) {
    throw new OperationsError(OPERATIONS_CODES.LOG_CONFIG_INVALID, "allowFields must be an array");
  }
  const allowFields = [];
  for (const field of options.allowFields) {
    if (typeof field !== "string" || !FIELD_SPECS[field]) {
      throw fieldError("Log fields must come from the controlled field set");
    }
    allowFields.push(field);
  }
  if (!allowFields.includes("code")) {
    throw new OperationsError(OPERATIONS_CODES.LOG_CONFIG_INVALID, "allowFields must include 'code'");
  }
  const sink = options.sink;
  const now = typeof options.now === "function" ? options.now : () => new Date();

  function log(entry = {}) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || !isPlainObject(entry)) {
      throw fieldError("log entry must be an object");
    }
    const level = readDataProperty(entry, "level");
    if (!level.present || !LEVELS.includes(level.value)) {
      throw fieldError("Invalid log level");
    }
    const code = readDataProperty(entry, "code");
    if (!code.present || typeof code.value !== "string" || !CODE_REGEX.test(code.value)) {
      throw fieldError("Invalid log code");
    }
    const traceId = readDataProperty(entry, "traceId");
    if (traceId.present && traceId.value !== undefined && traceId.value !== null && !isTraceId(traceId.value)) {
      throw fieldError("traceId must be 8..64 characters of [A-Za-z0-9_-]");
    }

    const record = { ts: now().toISOString(), level: level.value, service, code: code.value };
    for (const field of allowFields) {
      if (field === "code") continue;
      const property = readDataProperty(entry, field);
      if (!property.present || property.value === undefined) continue;
      const validated = validateField(field, property.value);
      if (validated !== undefined) record[field] = validated;
    }

    const safe = redactSecrets(record);
    sink(JSON.stringify(safe));
    return { ...safe };
  }

  return Object.freeze({
    service,
    allowFields: [...allowFields],
    fieldSpecs: PUBLIC_FIELD_SPECS,
    log
  });
}

module.exports = {
  createStructuredLogger,
  generateTraceId,
  isTraceId,
  redactSecrets,
  REDACT_SECRETS_NOTE,
  CONTROLLED_LOG_FIELDS: Object.freeze([...CONTROLLED_FIELDS]),
  LEVELS
};
