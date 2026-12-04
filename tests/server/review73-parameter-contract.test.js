const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const yaml = require("yaml");
const { validateParamValue } = require("../../src/server/execution");
const { validateParamDefinitions } = require("../../src/kernel/param-schema");
const { checkSafePattern } = require("../../src/kernel/safe-pattern");
const { CODES } = require("../../src/kernel/errors");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "test_param_hash_key_strictly_32_bytes";

describe("review-73 parameter contract", () => {
  test("unsupported escapes are refused instead of being mis-assigned", () => {
    assert.equal(checkSafePattern("^\\b$", "\b"), "unsafe", "\\b is a word boundary, not backspace");
    assert.equal(checkSafePattern("^\\B$", "x"), "unsafe");
    assert.equal(checkSafePattern("^\\0$", "\0"), "unsafe", "\\0 is not part of the supported grammar");
    assert.equal(checkSafePattern("^[\\n]$", "\n"), null, "class escapes follow the same syntax");
    assert.equal(checkSafePattern("^[\\d]$", "5"), null);
  });

  test("DATE values are validated against the real calendar", () => {
    const p = { name: "d", type: "DATE" };
    for (const bad of ["garbage", "2026-13-42", "2026-02-31", true, {}, [], 20260101]) {
      assert.match(validateParamValue(p, bad), /must be a valid date/, `${String(bad)} must be rejected`);
    }
    assert.equal(validateParamValue(p, "2026-02-28"), null);
    assert.equal(validateParamValue(p, "2024-02-29"), null, "leap day is valid");
    assert.match(validateParamValue(p, "2026-02-29"), /must be a valid date/, "non-leap Feb 29 is invalid");
  });

  test("enum values are checked against the parameter type", () => {
    assert.ok(validateParamDefinitions([{ name: "i", type: "INTEGER", enum: [1.5] }]).length > 0);
    assert.ok(validateParamDefinitions([{ name: "d", type: "DATE", enum: ["2026-02-30"] }]).length > 0);
    assert.ok(validateParamDefinitions([{ name: "u", type: "UUID", enum: ["not-a-uuid"] }]).length > 0);
    assert.ok(validateParamDefinitions([{ name: "b", type: "BOOLEAN", enum: [true, false] }]).length === 0);
    assert.ok(validateParamDefinitions([{ name: "d", type: "DATE", enum: ["2026-02-28"] }]).length === 0);
  });

});

describe("review-73 anchor semantics matrix", () => {
  test("anchors behave like standard regex or are rejected", () => {
    assert.equal(checkSafePattern("^a$", "a"), null);
    assert.equal(checkSafePattern("^a$", "ab"), "mismatch");
    assert.equal(checkSafePattern("a^b", "a^b"), "unsafe", "a mid-pattern ^ is not a literal");
    assert.equal(checkSafePattern("^a$b$", "a$b"), "unsafe");
    assert.equal(checkSafePattern("\\^a", "^a"), null, "escaped \\^ is a literal");
    assert.equal(checkSafePattern("[\\^]", "^"), null, "class ^ is a literal");
    assert.equal(checkSafePattern("[\\$]", "$"), null, "class $ is a literal");
    assert.equal(checkSafePattern("^\\$a", "$a"), null, "escaped \\$ at the start is a literal");
    assert.equal(checkSafePattern("a$", "a"), null);
    assert.equal(checkSafePattern("a$", "ab"), "mismatch");
  });
});
