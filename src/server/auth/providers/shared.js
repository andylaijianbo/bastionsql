"use strict";

// Shared helpers for the independent identity providers (review-12 B,
// review-27). They hold no per-provider policy: configuration validation,
// HTTPS enforcement, bounded HTTP calls, attribute access and group
// normalisation only. A provider module decides what an error means.

const { ERROR_CODES, providerError, toProviderError } = require("./errors");

const MAX_TIMEOUT_MS = 120_000;

function configError(message, options = {}) {
  return providerError(ERROR_CODES.CONFIG_INVALID, message, options);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value, name) {
  if (!isPlainObject(value)) throw configError(name + " must be an object");
  return value;
}

function requireString(value, name, options = {}) {
  if (typeof value !== "string" || value.trim() === "") {
    throw configError(name + " must be a non-empty string", options);
  }
  return value.trim();
}

function optionalString(value, name) {
  if (value === undefined || value === null) return null;
  return requireString(value, name);
}

function requireStringArray(value, name, options = {}) {
  if (!Array.isArray(value) || value.length === 0) {
    throw configError(name + " must be a non-empty array of strings", options);
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      throw configError(name + " must contain only non-empty strings", options);
    }
    out.push(item.trim());
  }
  return out;
}

// Configuration is closed: an unknown field is a mistake (often a typo or a
// leftover from another provider), so it is rejected instead of ignored.
function assertKnownKeys(object, allowed, name) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      throw configError(name + " has unknown field '" + key + "'");
    }
  }
  return object;
}

function requireBoolean(value, name) {
  if (typeof value !== "boolean") throw configError(name + " must be a boolean");
  return value;
}

function optionalBoolean(value, name) {
  if (value === undefined || value === null) return false;
  return requireBoolean(value, name);
}

// RFC 4512 attribute description: a leading letter, then letters, digits and
// hyphens. Administrator-provided names are never concatenated into a filter
// unchecked, so this is deliberately narrow.
const ATTRIBUTE_DESCRIPTION = /^[A-Za-z][A-Za-z0-9-]{0,62}$/;

function requireAttributeName(value, name) {
  const raw = requireString(value, name);
  if (!ATTRIBUTE_DESCRIPTION.test(raw)) {
    throw configError(name + " must be a valid LDAP attribute description");
  }
  return raw;
}

function optionalAttributeName(value, name) {
  if (value === undefined || value === null) return null;
  return requireAttributeName(value, name);
}

function positiveInt(value, name, options = {}) {
  const fallback = options.fallback;
  const max = options.max === undefined ? MAX_TIMEOUT_MS : options.max;
  if (value === undefined || value === null) {
    if (fallback === undefined) throw configError(name + " is required");
    return fallback;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw configError(name + " must be a positive integer no greater than " + max);
  }
  return value;
}

// Identity provider endpoints are HTTPS only. A configured base URL with
// embedded credentials or a non-HTTPS scheme is refused rather than silently
// downgraded (review-05 §5: no SSRF-friendly or plaintext endpoints).
function assertHttpsUrl(value, name) {
  const raw = requireString(value, name);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw configError(name + " must be a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw configError(name + " must use https:// (got " + parsed.protocol + ")");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw configError(name + " must not embed credentials");
  }
  return parsed;
}

class TimeoutError extends Error {
  constructor(message) {
    super(message || "identity provider call timed out");
    this.name = "TimeoutError";
    this.timeout = true;
  }
}

function withTimeout(promise, timeoutMs, onTimeout) {
  if (!timeoutMs) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (typeof onTimeout === "function") {
        try {
          onTimeout();
        } catch {
          // Aborting is best-effort; the timeout error is what matters.
        }
      }
      reject(new TimeoutError());
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

// Read at most maxBytes from a response. Works with the WHATWG stream returned
// by undici fetch and with the minimal `text()` stub used by scripted tests.
async function readBoundedBody(response, maxBytes) {
  if (!response) return "";
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value === undefined || value === null) continue;
      total += value.byteLength === undefined ? value.length : value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The caller is about to fail; cancelling is best-effort.
        }
        throw providerError(ERROR_CODES.PROTOCOL_ERROR, "identity provider response exceeded the size limit", {
          category: "protocol",
          details: { phase: "read" }
        });
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = typeof response.text === "function" ? await response.text() : "";
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw providerError(ERROR_CODES.PROTOCOL_ERROR, "identity provider response exceeded the size limit", {
      category: "protocol",
      details: { phase: "read" }
    });
  }
  return text;
}

// Perform one JSON HTTP call. The deadline covers the request, reading the body
// and parsing it: a server that sends headers and then stalls the body cannot
// hold a caller open, and an oversized body is refused (review-36 item 3).
// Only the status, parsed body and raw text leave this helper; the caller
// decides how a status or body code maps to a provider error.
async function httpJson(fetchImpl, url, options = {}) {
  const method = options.method || "GET";
  const headers = options.headers || {};
  const body = options.body;
  const timeoutMs = options.timeoutMs;
  const maxBytes = options.maxBytes === undefined ? DEFAULT_MAX_BODY_BYTES : options.maxBytes;
  if (typeof fetchImpl !== "function") {
    throw configError("a fetch implementation is required for this provider");
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const perform = async () => {
    const response = await fetchImpl(url, {
      method,
      headers,
      body,
      ...(controller ? { signal: controller.signal } : {})
    });
    const text = await readBoundedBody(response, maxBytes);
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    const status = Number(response && response.status);
    const ok = response && response.ok !== undefined ? Boolean(response.ok) : status >= 200 && status < 300;
    return { status: Number.isFinite(status) ? status : 0, ok, json, text };
  };
  return withTimeout(perform(), timeoutMs, () => controller && controller.abort());
}

function classifyNetworkError(error, context = {}) {
  if (error && error.code && String(error.code).startsWith("AUTH_")) return error;
  if (error && error.timeout === true) {
    return toProviderError(error, {
      providerId: context.providerId,
      providerType: context.providerType,
      code: ERROR_CODES.TIMEOUT,
      message: "identity provider call timed out",
      category: "network",
      retryable: true
    });
  }
  return toProviderError(error, {
    providerId: context.providerId,
    providerType: context.providerType,
    code: ERROR_CODES.UNAVAILABLE,
    message: "identity provider is unavailable",
    category: "network",
    retryable: true
  });
}

// ldapts returns a scalar for a single value and an array for several; a
// missing attribute is either absent or an empty array. Normalising here keeps
// "absent" distinguishable from "empty" at the call site.
function attributeValues(entry, attribute) {
  if (!entry || typeof entry !== "object") return [];
  const key = Object.keys(entry).find((name) => name.toLowerCase() === String(attribute).toLowerCase());
  if (key === undefined) return [];
  const value = entry[key];
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

// Deduplicate case-insensitively but keep the directory's original casing, and
// sort deterministically so two syncs of the same directory agree.
function normalizeGroupList(values) {
  const seen = new Map();
  for (const value of values || []) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed === "") continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) seen.set(key, trimmed);
  }
  return [...seen.values()].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la < lb) return -1;
    if (la > lb) return 1;
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
}

// A caller must not hand one provider an identity object that belongs to
// another provider, tenant or identity attribute: a mistyped reuse would
// silently switch the account being synced. Only fields that are present are
// checked, so a bare { externalId } stays valid.
function assertIdentityBinding(input, expected) {
  if (!input || typeof input !== "object") return;
  if (input.providerId !== undefined && input.providerId !== expected.providerId) {
    throw providerError(ERROR_CODES.IDENTITY_MISMATCH, "identity belongs to provider '" + input.providerId + "', not '" + expected.providerId + "'", {
      providerId: expected.providerId,
      providerType: expected.providerType
    });
  }
  if (input.tenant !== undefined && input.tenant !== expected.tenant) {
    throw providerError(ERROR_CODES.IDENTITY_MISMATCH, "identity belongs to tenant '" + input.tenant + "', not '" + expected.tenant + "'", {
      providerId: expected.providerId,
      providerType: expected.providerType
    });
  }
  if (input.providerType !== undefined && input.providerType !== expected.providerType) {
    throw providerError(ERROR_CODES.IDENTITY_MISMATCH, "identity belongs to provider type '" + input.providerType + "'", {
      providerId: expected.providerId,
      providerType: expected.providerType
    });
  }
  if (input.externalIdType !== undefined && expected.externalIdType !== undefined && input.externalIdType !== expected.externalIdType) {
    throw providerError(
      ERROR_CODES.IDENTITY_TYPE_MISMATCH,
      "identity uses externalIdType '" + input.externalIdType + "', not '" + expected.externalIdType + "'",
      { providerId: expected.providerId, providerType: expected.providerType }
    );
  }
}

// One in-flight token request at a time, refreshed before expiry and
// invalidatable when the platform reports the token as expired. Every instance
// of a provider keeps its own cache; nothing is shared across processes.
function createCachedTokenLoader(options = {}) {
  const load = options.load;
  const skewMs = options.skewMs === undefined ? 60_000 : options.skewMs;
  const now = options.now || (() => Date.now());
  if (typeof load !== "function") throw configError("createCachedTokenLoader requires a load function");
  let current = null;
  let inflight = null;
  return {
    async get() {
      if (current && current.expiresAtMs - skewMs > now()) return current.token;
      if (!inflight) {
        inflight = Promise.resolve()
          .then(load)
          .then((result) => {
            current = { token: result.token, expiresAtMs: result.expiresAtMs };
            return current.token;
          })
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    },
    invalidate() {
      current = null;
    }
  };
}

module.exports = {
  ATTRIBUTE_DESCRIPTION,
  DEFAULT_MAX_BODY_BYTES,
  MAX_TIMEOUT_MS,
  TimeoutError,
  assertIdentityBinding,
  assertKnownKeys,
  assertHttpsUrl,
  attributeValues,
  classifyNetworkError,
  configError,
  createCachedTokenLoader,
  httpJson,
  isPlainObject,
  normalizeGroupList,
  optionalAttributeName,
  optionalBoolean,
  optionalString,
  positiveInt,
  readBoundedBody,
  requireAttributeName,
  requireBoolean,
  requireObject,
  requireString,
  requireStringArray,
  withTimeout
};
