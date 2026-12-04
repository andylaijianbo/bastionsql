"use strict";

// Secret generation and domain-separated digests (review-50 item 1/4).
//
// The key is provided by the caller once, at construction. Nothing here reads
// process.env, so an instance cannot be affected by later environment changes.

const crypto = require("node:crypto");
const { SESSION_ERROR_CODES, sessionError } = require("./errors");

const MIN_KEY_BYTES = 32;
const SECRET_BYTES = 32;

const DIGEST_DOMAINS = {
  SESSION_TOKEN: "dataapi/session/token",
  SESSION_CSRF: "dataapi/session/csrf",
  LOGIN_STATE: "dataapi/login/state",
  LOGIN_CODE: "dataapi/login/code",
  LOGIN_REQUEST: "dataapi/login/request",
  LOGIN_USER_CODE: "dataapi/login/user-code",
  APPROVE_ATTEMPTS: "dataapi/login/approve-attempts"
};

function toKeyBuffer(key) {
  if (Buffer.isBuffer(key)) {
    if (key.length < MIN_KEY_BYTES) {
      throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, "the digest key must be at least 32 bytes");
    }
    return Buffer.from(key);
  }
  if (typeof key === "string" && Buffer.byteLength(key, "utf8") >= MIN_KEY_BYTES) {
    return Buffer.from(key, "utf8");
  }
  throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, "the digest key must be at least 32 bytes");
}

function randomSecret(bytes = SECRET_BYTES) {
  if (!Number.isSafeInteger(bytes) || bytes < 32) {
    throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, "a secret must be at least 32 bytes");
  }
  return crypto.randomBytes(bytes).toString("base64url");
}

// Non-secret identifiers (session or request ids) only need to be unique.
function randomId(bytes = 16) {
  if (!Number.isSafeInteger(bytes) || bytes < 8 || bytes > 64) {
    throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, "an id must be between 8 and 64 bytes");
  }
  return crypto.randomBytes(bytes).toString("base64url");
}

function domainDigest(keyBuffer, domain, value) {
  return crypto
    .createHmac("sha256", keyBuffer)
    .update(String(domain))
    .update("\u0000")
    .update(typeof value === "string" ? value : String(value))
    .digest("hex");
}

function constantTimeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false;
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

module.exports = {
  DIGEST_DOMAINS,
  MIN_KEY_BYTES,
  SECRET_BYTES,
  constantTimeEqualHex,
  domainDigest,
  randomId,
  randomSecret,
  toKeyBuffer
};
