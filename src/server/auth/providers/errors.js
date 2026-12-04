"use strict";

// Stable identity-provider error model (review-05 §2, review-12 B, review-27).
//
// Every provider failure is one of these codes. Messages and details are
// redacted before they leave the module, so a driver or platform that echoes a
// password, code or token cannot leak it through an error object or a log line.

const ERROR_CODES = {
  CONFIG_INVALID: "AUTH_PROVIDER_CONFIG_INVALID",
  TLS_REQUIRED: "AUTH_PROVIDER_TLS_REQUIRED",
  TLS_ERROR: "AUTH_PROVIDER_TLS_ERROR",
  CREDENTIALS_INVALID: "AUTH_PROVIDER_CREDENTIALS_INVALID",
  USER_NOT_FOUND: "AUTH_PROVIDER_USER_NOT_FOUND",
  AMBIGUOUS_USER: "AUTH_PROVIDER_AMBIGUOUS_USER",
  IDENTITY_DISABLED: "AUTH_PROVIDER_IDENTITY_DISABLED",
  IDENTITY_UNKNOWN: "AUTH_PROVIDER_IDENTITY_UNKNOWN",
  IDENTITY_ATTRIBUTE_MISSING: "AUTH_PROVIDER_IDENTITY_ATTRIBUTE_MISSING",
  IDENTITY_ATTRIBUTE_AMBIGUOUS: "AUTH_PROVIDER_IDENTITY_ATTRIBUTE_AMBIGUOUS",
  IDENTITY_ATTRIBUTE_INVALID: "AUTH_PROVIDER_IDENTITY_ATTRIBUTE_INVALID",
  IDENTITY_TYPE_MISMATCH: "AUTH_PROVIDER_IDENTITY_TYPE_MISMATCH",
  IDENTITY_MISMATCH: "AUTH_PROVIDER_IDENTITY_MISMATCH",
  TENANT_MISMATCH: "AUTH_PROVIDER_TENANT_MISMATCH",
  CODE_REJECTED: "AUTH_PROVIDER_CODE_REJECTED",
  CODE_EXPIRED: "AUTH_PROVIDER_CODE_EXPIRED",
  NOT_INTERNAL_MEMBER: "AUTH_PROVIDER_NOT_INTERNAL_MEMBER",
  PERMISSION_DENIED: "AUTH_PROVIDER_PERMISSION_DENIED",
  CAPABILITY_UNAVAILABLE: "AUTH_PROVIDER_CAPABILITY_UNAVAILABLE",
  GROUP_LIMIT_EXCEEDED: "AUTH_PROVIDER_GROUP_LIMIT_EXCEEDED",
  UNAVAILABLE: "AUTH_PROVIDER_UNAVAILABLE",
  TIMEOUT: "AUTH_PROVIDER_TIMEOUT",
  PROTOCOL_ERROR: "AUTH_PROVIDER_PROTOCOL_ERROR",
  ROLE_MAP_INVALID_CONFIG: "AUTH_ROLEMAP_INVALID_CONFIG",
  ROLE_MAP_INVALID_RULE: "AUTH_ROLEMAP_INVALID_RULE",
  ROLE_MAP_UNKNOWN_ROLE: "AUTH_ROLEMAP_UNKNOWN_ROLE",
  ROLE_MAP_DUPLICATE_RULE: "AUTH_ROLEMAP_DUPLICATE_RULE",
  ROLE_MAP_MISSING_TEAM: "AUTH_ROLEMAP_MISSING_TEAM",
  ROLE_MAP_UNKNOWN_FIELD: "AUTH_ROLEMAP_UNKNOWN_FIELD",
  ROLE_MAP_PLATFORM_ADMIN_FORBIDDEN: "AUTH_ROLEMAP_PLATFORM_ADMIN_FORBIDDEN",
  ROLE_MAP_TEAM_CONFLICT: "AUTH_ROLEMAP_TEAM_CONFLICT"
};

const DEFAULT_CATEGORIES = {
  [ERROR_CODES.CONFIG_INVALID]: "config",
  [ERROR_CODES.TLS_REQUIRED]: "config",
  [ERROR_CODES.TLS_ERROR]: "network",
  [ERROR_CODES.CREDENTIALS_INVALID]: "credentials",
  [ERROR_CODES.USER_NOT_FOUND]: "identity",
  [ERROR_CODES.AMBIGUOUS_USER]: "identity",
  [ERROR_CODES.IDENTITY_DISABLED]: "identity",
  [ERROR_CODES.IDENTITY_UNKNOWN]: "identity",
  [ERROR_CODES.IDENTITY_ATTRIBUTE_MISSING]: "identity",
  [ERROR_CODES.IDENTITY_ATTRIBUTE_AMBIGUOUS]: "identity",
  [ERROR_CODES.IDENTITY_ATTRIBUTE_INVALID]: "identity",
  [ERROR_CODES.IDENTITY_TYPE_MISMATCH]: "identity",
  [ERROR_CODES.IDENTITY_MISMATCH]: "identity",
  [ERROR_CODES.TENANT_MISMATCH]: "identity",
  [ERROR_CODES.CODE_REJECTED]: "credentials",
  [ERROR_CODES.CODE_EXPIRED]: "credentials",
  [ERROR_CODES.NOT_INTERNAL_MEMBER]: "identity",
  [ERROR_CODES.PERMISSION_DENIED]: "permission",
  [ERROR_CODES.CAPABILITY_UNAVAILABLE]: "capability",
  [ERROR_CODES.GROUP_LIMIT_EXCEEDED]: "identity",
  [ERROR_CODES.UNAVAILABLE]: "network",
  [ERROR_CODES.TIMEOUT]: "network",
  [ERROR_CODES.PROTOCOL_ERROR]: "protocol",
  [ERROR_CODES.ROLE_MAP_INVALID_CONFIG]: "role-mapping",
  [ERROR_CODES.ROLE_MAP_INVALID_RULE]: "role-mapping",
  [ERROR_CODES.ROLE_MAP_UNKNOWN_ROLE]: "role-mapping",
  [ERROR_CODES.ROLE_MAP_DUPLICATE_RULE]: "role-mapping",
  [ERROR_CODES.ROLE_MAP_MISSING_TEAM]: "role-mapping",
  [ERROR_CODES.ROLE_MAP_UNKNOWN_FIELD]: "role-mapping",
  [ERROR_CODES.ROLE_MAP_PLATFORM_ADMIN_FORBIDDEN]: "role-mapping",
  [ERROR_CODES.ROLE_MAP_TEAM_CONFLICT]: "role-mapping"
};

const RETRYABLE_CODES = new Set([ERROR_CODES.UNAVAILABLE, ERROR_CODES.TIMEOUT, ERROR_CODES.TLS_ERROR]);

const SENSITIVE_KEY =
  "(?:password|passwd|pwd|secret|token|api_?key|access_key|access_token|corpsecret|corp_secret|client_secret|authorization|credential|code)";
// Matches `key=value`, `key: value` and JSON `"key": "value"` including quoted
// values, so redaction covers logs, query strings and JSON payloads.
const SENSITIVE_PAIR = new RegExp(
  `(["']?\\b${SENSITIVE_KEY}\\b["']?\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}&\\]]+)`,
  "gi"
);

function redactSecrets(value) {
  let text = String(value === undefined || value === null ? "" : value);
  text = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"']*/gi, "[redacted-url]");
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]");
  text = text.replace(SENSITIVE_PAIR, "$1[redacted]");
  return text.slice(0, 500);
}

// Error details are a closed whitelist of primitives the module itself derives
// (platform codes, HTTP status, phase). Free-form upstream text is never
// carried: a platform that echoes a password, code or token cannot be proven
// safe by pattern matching, so it is dropped entirely (review-36 item 4).
const DETAIL_WHITELIST = new Set(["upstreamCode", "httpStatus", "phase", "method", "retryable", "attempt"]);

function safeDetails(details) {
  if (details === undefined || details === null) return {};
  const out = {};
  for (const [key, value] of Object.entries(details)) {
    if (!DETAIL_WHITELIST.has(key)) continue;
    if (typeof value === "number" || typeof value === "boolean" || value === null) out[key] = value;
  }
  return out;
}

class AuthProviderError extends Error {
  constructor(code, message, options = {}) {
    super(redactSecrets(message));
    this.name = "AuthProviderError";
    this.code = code;
    this.category = options.category || DEFAULT_CATEGORIES[code] || "unknown";
    this.retryable = options.retryable !== undefined ? Boolean(options.retryable) : RETRYABLE_CODES.has(code);
    if (options.providerId !== undefined) this.providerId = options.providerId;
    if (options.providerType !== undefined) this.providerType = options.providerType;
    this.details = safeDetails(options.details);
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      category: this.category,
      retryable: this.retryable,
      providerId: this.providerId,
      providerType: this.providerType,
      message: this.message,
      details: this.details
    };
  }
}

function providerError(code, message, options = {}) {
  return new AuthProviderError(code, message, options);
}

// Wrap an arbitrary driver/platform failure as a classified provider error.
// Neither the upstream message nor any caller-supplied free text is kept: the
// error carries only our own stable classification plus whitelisted primitive
// codes.
function toProviderError(error, context = {}) {
  if (error instanceof AuthProviderError) return error;
  return new AuthProviderError(context.code || ERROR_CODES.PROTOCOL_ERROR, context.message || "identity provider call failed", {
    providerId: context.providerId,
    providerType: context.providerType,
    category: context.category,
    retryable: context.retryable,
    details: context.details
  });
}

module.exports = {
  AuthProviderError,
  DEFAULT_CATEGORIES,
  ERROR_CODES,
  RETRYABLE_CODES,
  providerError,
  safeDetails,
  redactSecrets,
  toProviderError
};
