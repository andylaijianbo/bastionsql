"use strict";

// Real OpenAPI document validation (R207-08).
//
// The validator is the pinned `@seriousme/openapi-schema-validator` installed
// in the isolated tool directory `tools/openapi-validator/` (see
// docs/issues/2026-10-04-productization-openapi-validator-install.md). There is
// deliberately no hand-written substitute: if the validator is missing, the
// check fails loudly so a document can never be reported as validated without a
// real validator having run.

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_VALIDATOR_DIR = path.resolve(__dirname, "..", "..", "..", "tools", "openapi-validator");
const VALIDATOR_PACKAGE = "@seriousme/openapi-schema-validator";
const EXPECTED_MAJOR = "2";

function createOpenApiValidator({ validatorDir = DEFAULT_VALIDATOR_DIR } = {}) {
  const moduleDir = path.join(validatorDir, "node_modules", "@seriousme", "openapi-schema-validator");
  let Validator = null;
  let version = null;

  function load() {
    if (Validator) return;
    if (!fs.existsSync(path.join(moduleDir, "package.json"))) {
      const error = new Error(
        `the real OpenAPI validator is not installed; run: cd ${path.relative(process.cwd(), validatorDir)} && npm install (${VALIDATOR_PACKAGE})`
      );
      error.code = "OPENAPI_VALIDATOR_MISSING";
      throw error;
    }
    version = JSON.parse(fs.readFileSync(path.join(moduleDir, "package.json"), "utf8")).version;
    if (!String(version).startsWith(EXPECTED_MAJOR + ".")) {
      const error = new Error(`unsupported OpenAPI validator version ${version}`);
      error.code = "OPENAPI_VALIDATOR_VERSION";
      throw error;
    }
    Validator = require(moduleDir).Validator;
  }

  return {
    version() {
      load();
      return version;
    },
    async validate(document) {
      load();
      const validator = new Validator({ version: 3.1 });
      const result = await validator.validate(document);
      return {
        valid: result.valid === true,
        errors: Array.isArray(result.errors)
          ? result.errors.map((error) => ({
              instancePath: error.instancePath || error.path || null,
              keyword: error.keyword || null
            }))
          : []
      };
    }
  };
}

module.exports = { createOpenApiValidator, DEFAULT_VALIDATOR_DIR, VALIDATOR_PACKAGE };
