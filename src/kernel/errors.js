const CODES = {
  SQLAPI_VALIDATION_FAILED: "SQLAPI_VALIDATION_FAILED",
  SQLAPI_LOCK_HELD: "SQLAPI_LOCK_HELD",
  SQLAPI_LOCK_REQUIRED: "SQLAPI_LOCK_REQUIRED",
  SQLAPI_LOCK_STALE: "SQLAPI_LOCK_STALE",
  SQLAPI_FIELD_DENIED: "SQLAPI_FIELD_DENIED",
  SQLAPI_PUBLISH_NEEDS_APPROVAL: "SQLAPI_PUBLISH_NEEDS_APPROVAL",
  SQLAPI_NOT_FOUND: "SQLAPI_NOT_FOUND",
  SQLAPI_STATE_CORRUPT: "SQLAPI_STATE_CORRUPT",
  SQLAPI_NO_SNAPSHOT: "SQLAPI_NO_SNAPSHOT"
};

class KernelError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.traceId = require("node:crypto").randomBytes(4).toString("hex");
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, traceId: this.traceId, details: this.details };
  }
}

module.exports = { CODES, KernelError };
