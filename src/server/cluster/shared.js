"use strict";

// Shared helpers for the cluster coordination modules (ADR-0027).
//
// The cluster modules never fall back to process-local state: every decision
// that has to be shared between server instances is taken by PostgreSQL. They
// therefore also never call the local clock; time comes from the database so
// two instances with drifting clocks still agree on a window.

const { CODES, KernelError } = require("../../kernel/errors");

const IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]*$/;
const MAX_IDENTIFIER_LENGTH = 63;
const MAX_TIMEOUT_MS = 600_000;
const MAX_SANITIZED_ERROR_LENGTH = 500;
const DEADLINE_CODE = "CLUSTER_DEADLINE_EXCEEDED";
const REDACTED = "[redacted]";
const MAX_SANITIZE_INPUT = 4000;
const MAX_JSON_DEPTH = 12;

// Keys whose value is a credential, matched after NFKC normalisation so
// full-width and case variants ("ＰＡＳＳＷＯＲＤ", "Password", "client-secret")
// are the same key.
const SENSITIVE_KEYS = new Set(
  [
    "password",
    "passwd",
    "pwd",
    "passphrase",
    "secret",
    "secrets",
    "clientsecret",
    "token",
    "tokens",
    "accesstoken",
    "refreshtoken",
    "sessiontoken",
    "apikey",
    "accesskey",
    "secretkey",
    "authorization",
    "auth",
    "credential",
    "credentials",
    "cookie",
    "setcookie",
    "signature",
    "code"
  ].map((key) => key)
);
const SENSITIVE_KEY_PATTERN =
  "(?:pass|password|passwd|pwd|passphrase|secret|secrets|client[-_]?secret|token|tokens|access[-_]?token|refresh[-_]?token|session[-_]?token|api[-_]?key|access[-_]?key|secret[-_]?key|authorization|auth|credential|credentials|cookie|set[-_]?cookie|signature|code)";
// The value half also matches quoted strings (including escaped quotes), so
// quoted assignments with spaces are covered as well as bare `key=value` text.
const SENSITIVE_PAIR = new RegExp(
  `(["']?\\b${SENSITIVE_KEY_PATTERN}\\b["']?\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}&\\]]+)`,
  "giu"
);

function assertSchemaName(name) {
  if (typeof name !== "string" || !IDENTIFIER_REGEX.test(name) || name.length > MAX_IDENTIFIER_LENGTH) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Unsafe PostgreSQL schema identifier: ${JSON.stringify(name)}`
    );
  }
  return name;
}

function qualify(schema, table) {
  return `"${schema}"."${table}"`;
}

function requirePool(pool, role) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `The ${role} requires a pg Pool (or a compatible object with connect()/query())`
    );
  }
  return pool;
}

/**
 * Reduce an arbitrary error message to something safe to keep as operational
 * state (review-16 K01). URLs, `key=value` credentials and bearer tokens are
 * removed rather than merely trimmed, and the result is length-capped. The
 * sanitized text is never the only diagnostic: callers get a stable category
 * plus the KernelError trace id.
 */
function sanitizeErrorText(value) {
  let text = String(value === undefined || value === null ? "" : value);
  if (!text) return "";
  text = text.normalize("NFKC").slice(0, MAX_SANITIZE_INPUT);
  // Structure first: a JSON payload is redacted by key at every nesting level,
  // which no plain-text pattern could do reliably (review-25 K07).
  text = redactEmbeddedJson(text);
  text = redactCredentialText(text);
  const decoded = safeDecode(text);
  if (decoded !== text) text = redactCredentialText(decoded);
  // Strict tail: any long unbroken blob is treated as a possible secret.
  text = text.replace(/[A-Za-z0-9+/=_-]{40,}/g, REDACTED);
  return text.slice(0, MAX_SANITIZED_ERROR_LENGTH);
}

function normalizeKey(key) {
  return String(key)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s"'`_\-.]/g, "");
}

function isSensitiveKey(key) {
  return SENSITIVE_KEYS.has(normalizeKey(key));
}

function redactJsonValue(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, depth + 1));
  if (value && typeof value === "object") {
    const redacted = {};
    for (const [key, item] of Object.entries(value)) {
      redacted[key] = isSensitiveKey(key) ? REDACTED : redactJsonValue(item, depth + 1);
    }
    return redacted;
  }
  return value;
}

/** Index of the closing bracket that ends the JSON value starting at `start`. */
function findJsonEnd(text, start) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{" || character === "[") stack.push(character);
    else if (character === "}" || character === "]") {
      stack.pop();
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

/** Replace every embedded JSON value with a key-redacted equivalent. */
function redactEmbeddedJson(text) {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (character !== "{" && character !== "[") {
      result += character;
      index += 1;
      continue;
    }
    const end = findJsonEnd(text, index);
    if (end === -1) {
      result += character;
      index += 1;
      continue;
    }
    const candidate = text.slice(index, end + 1);
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined) {
      result += character;
      index += 1;
      continue;
    }
    result += JSON.stringify(redactJsonValue(parsed));
    index = end + 1;
  }
  return result;
}

function redactCredentialText(text) {
  let result = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"']*/giu, REDACTED);
  result = result.replace(/\bbearer\s+[a-z0-9._~+/-]+=*/giu, `Bearer ${REDACTED}`);
  result = result.replace(SENSITIVE_PAIR, `$1${REDACTED}`);
  return result;
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function positiveInt(value, name, max) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `${name} must be a positive integer no greater than ${max}`
    );
  }
  return value;
}

function nonNegativeInt(value, name, max) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} must be an integer between 0 and ${max}`);
  }
  return value;
}

function timeoutMs(value, name, fallback) {
  if (value === undefined) return fallback;
  return positiveInt(value, name, MAX_TIMEOUT_MS);
}

/**
 * Acquire a pooled connection within a bounded wait. A connection that arrives
 * after the deadline is destroyed instead of being leaked (review-16 K04).
 */
function connectBounded(pool, timeoutMs_) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const pending = Promise.resolve().then(() => pool.connect());
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timed out waiting for a pooled connection"));
      pending.then(
        (client) => {
          try {
            client.release(true);
          } catch {
            // The pool already discarded the late connection.
          }
        },
        () => {}
      );
    }, timeoutMs_);
    pending.then(
      (client) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(client);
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

/**
 * Run one statement with a client-side deadline.
 *
 * A server-side `statement_timeout` cannot end a query whose *network* never
 * answers, so every statement also has a Node-side deadline. When it fires the
 * caller must destroy the connection: the request may still be executing on the
 * server, and that connection must never be handed back to the pool as healthy
 * (review-19 K06). The late result is ignored.
 */
function queryBounded(client, text, params, deadlineMs_) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = new Error("cluster statement deadline exceeded");
      error.code = DEADLINE_CODE;
      error.connectionUntrusted = true;
      reject(error);
    }, deadlineMs_);
    Promise.resolve()
      .then(() => client.query(text, params))
      .then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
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

/** True when a failure left the connection in an unknown/in-flight state. */
function isUntrusted(error) {
  return Boolean(error && error.connectionUntrusted === true);
}

function destroyQuietly(client) {
  try {
    client.release(true);
  } catch {
    // The pool already discarded the connection.
  }
}

function releaseQuietly(client) {
  try {
    client.release();
  } catch {
    // The pool already discarded the connection.
  }
}

// Only a stable classification and the request id leave the module; the
// driver's own message (URLs, topology, credentials) never does (review-16 K01).
function failClosed(message, options = {}) {
  return new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, message, {
    failClosed: true,
    category: options.category || "cluster-unavailable",
    phase: options.phase || "unknown"
  });
}

module.exports = {
  DEADLINE_CODE,
  IDENTIFIER_REGEX,
  MAX_IDENTIFIER_LENGTH,
  MAX_TIMEOUT_MS,
  assertSchemaName,
  connectBounded,
  destroyQuietly,
  failClosed,
  isUntrusted,
  nonNegativeInt,
  positiveInt,
  qualify,
  queryBounded,
  releaseQuietly,
  requirePool,
  sanitizeErrorText,
  timeoutMs,
  toIso,
  toNumberOrNull
};
