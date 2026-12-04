"use strict";

const { CODES, KernelError } = require("../../kernel/errors");

const ENVIRONMENTS = Object.freeze(["dev", "test", "prod"]);

function fail(message, code = CODES.SQLAPI_VALIDATION_FAILED) {
  throw new KernelError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertPlainObject(value, name) {
  if (!isPlainObject(value)) {
    fail(`'${name}' must be an object`);
  }
  return value;
}

function assertEnvironment(value, name = "environment") {
  if (typeof value !== "string" || !ENVIRONMENTS.includes(value)) {
    fail(`Invalid ${name} '${value}'; expected one of: ${ENVIRONMENTS.join(", ")}`);
  }
  return value;
}

// Deep-freeze a plain result graph so callers cannot mutate what the module
// returns. The output graphs built here are acyclic; the WeakSet guard only
// protects against accidental cycles.
function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

module.exports = {
  ENVIRONMENTS,
  fail,
  isPlainObject,
  assertPlainObject,
  assertEnvironment,
  deepFreeze
};
