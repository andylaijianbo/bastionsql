"use strict";

// Stable error codes for the independent OpenAPI catalog module. The module is
// not wired into HTTP yet, so it does not reuse the kernel error catalog.
const CATALOG_CODES = Object.freeze({
  CATALOG_CONFIG_INVALID: "CATALOG_CONFIG_INVALID",
  CATALOG_INVALID_INPUT: "CATALOG_INVALID_INPUT",
  CATALOG_UNAUTHORIZED: "CATALOG_UNAUTHORIZED",
  CATALOG_NOT_FOUND: "CATALOG_NOT_FOUND",
  CATALOG_DEFINITION_INVALID: "CATALOG_DEFINITION_INVALID",
  CATALOG_TIMEOUT: "CATALOG_TIMEOUT",
  CATALOG_LIMIT_EXCEEDED: "CATALOG_LIMIT_EXCEEDED",
  CATALOG_READ_FAILED: "CATALOG_READ_FAILED"
});

class CatalogError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "CatalogError";
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

module.exports = { CATALOG_CODES, CatalogError };
