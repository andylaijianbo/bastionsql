const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { checkSafePattern } = require("../../src/kernel/safe-pattern");

describe("review-77 class tokenisation boundaries", () => {
  test("hex escape ranges behave like standard character classes", () => {
    for (const ch of ["a", "b", "y", "z"]) {
      assert.equal(checkSafePattern("^[\\x61-z]$", ch), null, `${ch} must be inside the range`);
    }
    assert.equal(checkSafePattern("^[\\x61-z]$", "-"), "mismatch", "the dash is a range operator, not a member");
    assert.equal(checkSafePattern("^[\\x61-z]$", "A"), "mismatch");
  });

  test("escaped brackets inside a class are literals", () => {
    assert.equal(checkSafePattern("^[\\]]$", "]"), null, "\\] must match a literal bracket");
    assert.equal(checkSafePattern("^[\\]]$", "a"), "mismatch");
    assert.equal(checkSafePattern("^[^\\]]$", "]"), "mismatch", "negated literal bracket");
    assert.equal(checkSafePattern("^[^\\]]$", "a"), null);
    assert.equal(checkSafePattern("^[a\\-z]$", "-"), null, "escaped dash is a literal");
  });

  test("malformed classes are refused rather than accepted", () => {
    assert.equal(checkSafePattern("^[z-a]$", "z"), "unsafe", "inverted range");
    assert.equal(checkSafePattern("^[]$", "x"), "unsafe", "empty class");
    assert.equal(checkSafePattern("^[a$", "x"), "unsafe", "unterminated class");
    assert.equal(checkSafePattern("^[\\d-x]$", "5"), null, "class shorthand stays a member alongside literal dash/x");
    assert.equal(checkSafePattern("^[\\d-x]$", "x"), null);
    assert.equal(checkSafePattern("^[\\d-x]$", "-"), null);
    assert.equal(checkSafePattern("^[\\q]$", "q"), "unsafe", "unknown class escape");
  });
});
