"use strict";

const { CATALOG_CODES, CatalogError } = require("./errors");

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_REGEX = /[\u0000-\u001f\u007f]/;

function fail(code, message) {
  throw new CatalogError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainObject(value, code, message) {
  if (!isPlainObject(value)) fail(code, message);
}

// Reads only own data properties. A caller-provided accessor is rejected
// instead of being executed, so config validation can never run caller code.
function checkNoAccessorsOrDangerousKeys(value, code, message) {
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) fail(code, message);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set) fail(code, message);
  }
}

function safeString(value, { code, message, max, pattern }) {
  if (typeof value !== "string" || value.length === 0 || value.length > max) fail(code, message);
  if (CONTROL_REGEX.test(value)) fail(code, message);
  if (pattern && !pattern.test(value)) fail(code, message);
  return value;
}

function boundedInteger(value, { code, message, min, max }) {
  if (!Number.isInteger(value) || value < min || value > max) fail(code, message);
  return value;
}

function optionalText(value, { max }) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  if (CONTROL_REGEX.test(value)) return null;
  return value.length > max ? value.slice(0, max) : value;
}

// Validates a server URL without contacting it: absolute http/https, no
// userinfo, no query, no fragment, and no redirect following.
function validateServerUrl(raw) {
  const code = CATALOG_CODES.CATALOG_CONFIG_INVALID;
  const message = "Catalog configuration is invalid";
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048 || CONTROL_REGEX.test(raw)) {
    fail(code, message);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (err) {
    fail(code, message);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail(code, message);
  if (parsed.username || parsed.password) fail(code, message);
  if (parsed.search || parsed.hash) fail(code, message);
  return raw;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

module.exports = {
  fail,
  isPlainObject,
  assertPlainObject,
  checkNoAccessorsOrDangerousKeys,
  safeString,
  boundedInteger,
  optionalText,
  validateServerUrl,
  numberOrNull,
  DANGEROUS_KEYS,
  CONTROL_REGEX
};
