"use strict";

/**
 * PKCE sealer boundary tests (review-65 item 3).
 *
 * The sealer must be reversible for the controlled exchange caller, but every
 * malformed envelope, oversized input or authentication failure is a stable
 * AUTH_SESSION_SEAL_INVALID error that never echoes the value or the underlying
 * node:crypto error.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { AuthSessionError, SESSION_ERROR_CODES, createAesGcmSealer } = require("../../src/server/auth/session");

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthSessionError, `expected AuthSessionError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

const KEY = Buffer.alloc(32, 9);

describe("session sealer", () => {
  test("seal and open round-trip within the documented bounds", () => {
    const sealer = createAesGcmSealer(KEY);
    const envelope = sealer.seal("verifier-value");
    assert.equal(envelope.split(".").length, 4);
    assert.equal(envelope.startsWith("v1."), true);
    assert.equal(envelope.length <= 8192, true);
    assert.equal(sealer.open(envelope), "verifier-value");

    const large = "x".repeat(4096);
    assert.equal(sealer.open(sealer.seal(large)), large);
    assert.equal(sealer.seal("y".repeat(4096)).length <= 8192, true);
  });

  test("key material is validated", () => {
    assert.throws(() => createAesGcmSealer(Buffer.alloc(16, 1)), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createAesGcmSealer("short"), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createAesGcmSealer(42), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.doesNotThrow(() => createAesGcmSealer("k".repeat(32)));
  });

  test("malformed envelopes fail stably without echoing the value", () => {
    const sealer = createAesGcmSealer(KEY);
    const valid = sealer.seal("verifier-value");
    const parts = valid.split(".");
    const flip = (index) => {
      const characters = parts[index].split("");
      characters[0] = characters[0] === "A" ? "B" : "A";
      return characters.join("");
    };
    const malformed = [
      "not-an-envelope",
      "v1." + parts[1] + "." + parts[2],
      "v2." + parts[1] + "." + parts[2] + "." + parts[3],
      "v1." + "!".repeat(16) + "." + parts[2] + "." + parts[3],
      "v1." + parts[1] + "." + parts[2] + ".",
      "v1." + flip(1) + "." + parts[2] + "." + parts[3],
      "v1." + parts[1] + "." + flip(2) + "." + parts[3],
      "v1." + parts[1] + "." + parts[2] + "." + flip(3),
      "v1." + parts[1] + "." + parts[2] + "." + parts[3] + "=",
      "v1." + parts[1] + "." + parts[2] + "." + parts[3] + "z".repeat(9000)
    ];
    for (const value of malformed) {
      try {
        sealer.open(value);
        assert.fail("expected a rejection for " + value.slice(0, 24));
      } catch (error) {
        assert.equal(error.code, SESSION_ERROR_CODES.SEAL_INVALID);
        assert.equal(error instanceof AuthSessionError, true);
        const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
        assert.equal(serialized.includes(parts[3]), false);
        assert.equal(serialized.includes("Invalid"), false);
      }
    }
  });

  test("seal refuses empty, non-string and oversized plaintext", () => {
    const sealer = createAesGcmSealer(KEY);
    for (const value of ["", null, undefined, 42, "x".repeat(4097)]) {
      assert.throws(() => sealer.seal(value), assertCode(SESSION_ERROR_CODES.SEAL_INVALID));
    }
  });

  test("different keys and instances cannot open each other's envelopes", () => {
    const first = createAesGcmSealer(KEY);
    const second = createAesGcmSealer(Buffer.alloc(32, 11));
    const envelope = first.seal("verifier-value");
    assert.throws(() => second.open(envelope), assertCode(SESSION_ERROR_CODES.SEAL_INVALID));
  });
});
