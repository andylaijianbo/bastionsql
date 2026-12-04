"use strict";

// Stable error codes for the independent operations module. They are separate
// from the kernel error catalog because this module is not wired into the
// server yet and must not edit shared files.
const OPERATIONS_CODES = Object.freeze({
  KEY_CONFIG_INVALID: "KEY_CONFIG_INVALID",
  KEY_UNKNOWN_VERSION: "KEY_UNKNOWN_VERSION",
  KEY_FORMAT_INVALID: "KEY_FORMAT_INVALID",
  KEY_DECRYPT_FAILED: "KEY_DECRYPT_FAILED",
  KEY_PLAINTEXT_REJECTED: "KEY_PLAINTEXT_REJECTED",
  KEY_LEGACY_UNCONFIGURED: "KEY_LEGACY_UNCONFIGURED",
  AUDIT_CANONICAL_INVALID: "AUDIT_CANONICAL_INVALID",
  AUDIT_EVENT_INVALID: "AUDIT_EVENT_INVALID",
  AUDIT_CHECKPOINT_INVALID: "AUDIT_CHECKPOINT_INVALID",
  METRICS_NAME_INVALID: "METRICS_NAME_INVALID",
  METRICS_LABEL_INVALID: "METRICS_LABEL_INVALID",
  METRICS_LIMIT_EXCEEDED: "METRICS_LIMIT_EXCEEDED",
  LOG_CONFIG_INVALID: "LOG_CONFIG_INVALID",
  LOG_FIELD_INVALID: "LOG_FIELD_INVALID",
  TRACE_CONFIG_INVALID: "TRACE_CONFIG_INVALID",
  TRACE_ADAPTER_INVALID: "TRACE_ADAPTER_INVALID"
});

class OperationsError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "OperationsError";
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

module.exports = { OPERATIONS_CODES, OperationsError };
