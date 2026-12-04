"use strict";

// Stable error model for the session and login-flow foundations (review-50).
// Messages and details never carry a session secret, CSRF value, OAuth state,
// authorization code or CLI request secret.

const SESSION_ERROR_CODES = {
  CONFIG_INVALID: "AUTH_SESSION_CONFIG_INVALID",
  TIMEOUT: "AUTH_SESSION_TIMEOUT",
  STORE_FAILURE: "AUTH_SESSION_STORE_FAILURE",
  AUDIT_FAILURE: "AUTH_SESSION_AUDIT_FAILURE",
  ACCOUNT_UNKNOWN: "AUTH_SESSION_ACCOUNT_UNKNOWN",
  ACCOUNT_DISABLED: "AUTH_SESSION_ACCOUNT_DISABLED",
  WRONG_CREDENTIAL_KIND: "AUTH_SESSION_WRONG_CREDENTIAL_KIND",
  EXPIRED: "AUTH_SESSION_EXPIRED",
  REVOKED: "AUTH_SESSION_REVOKED",
  CONSUMED: "AUTH_SESSION_CONSUMED",
  RECORD_INVALID: "AUTH_SESSION_RECORD_INVALID",
  SEAL_INVALID: "AUTH_SESSION_SEAL_INVALID",
  RENEW_CONFLICT: "AUTH_SESSION_RENEW_CONFLICT",
  COOKIE_INVALID: "AUTH_SESSION_COOKIE_INVALID",
  ORIGIN_REJECTED: "AUTH_SESSION_ORIGIN_REJECTED",
  STATE_INVALID: "AUTH_LOGIN_STATE_INVALID",
  STATE_MISMATCH: "AUTH_LOGIN_STATE_MISMATCH",
  STATE_LIMIT: "AUTH_LOGIN_STATE_LIMIT_EXCEEDED",
  CODE_REPLAYED: "AUTH_LOGIN_CODE_REPLAYED",
  CODE_LIMIT: "AUTH_LOGIN_CODE_LIMIT_EXCEEDED",
  POLL_TOO_FAST: "AUTH_LOGIN_POLL_TOO_FAST",
  POLL_LIMIT: "AUTH_LOGIN_POLL_LIMIT_EXCEEDED",
  REQUEST_INVALID: "AUTH_LOGIN_REQUEST_INVALID",
  REQUEST_NOT_APPROVED: "AUTH_LOGIN_REQUEST_NOT_APPROVED",
  REQUEST_ALREADY_CLAIMED: "AUTH_LOGIN_REQUEST_ALREADY_CLAIMED",
  REQUEST_LIMIT: "AUTH_LOGIN_REQUEST_LIMIT_EXCEEDED",
  APPROVER_INVALID: "AUTH_LOGIN_APPROVER_INVALID",
  ATTEMPTS_EXCEEDED: "AUTH_LOGIN_ATTEMPTS_EXCEEDED",
  USER_CODE_COLLISION: "AUTH_LOGIN_USER_CODE_COLLISION",
  CANCELLED: "AUTH_LOGIN_CANCELLED"
};

// Details are a closed whitelist of primitives derived by this module.
const DETAIL_WHITELIST = new Set(["phase", "kind", "reason", "count", "retryable", "attempts"]);

function safeDetails(details) {
  const out = {};
  if (!details) return out;
  for (const [key, value] of Object.entries(details)) {
    if (!DETAIL_WHITELIST.has(key)) continue;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
      if (typeof value === "string" && value.length > 64) continue;
      out[key] = value;
    }
  }
  return out;
}

class AuthSessionError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "AuthSessionError";
    this.code = code;
    this.category = options.category || "session";
    this.retryable = options.retryable === true;
    this.details = safeDetails(options.details);
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      category: this.category,
      retryable: this.retryable,
      message: this.message,
      details: this.details
    };
  }
}

function sessionError(code, message, options = {}) {
  return new AuthSessionError(code, message, options);
}

module.exports = { AuthSessionError, LOGIN_FLOW_CODES: SESSION_ERROR_CODES, SESSION_ERROR_CODES, safeDetails, sessionError };
