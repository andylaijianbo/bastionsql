"use strict";

/**
 * Cookie and Origin/CSRF helper tests (review-50 item 3).
 *
 * These are pure helpers: no request object is trusted, the insecure local
 * exception comes from explicit configuration, and the write-origin check is an
 * exact allow-list match rather than a substring or header-derived downgrade.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const {
  AuthSessionError,
  SESSION_ERROR_CODES,
  createCookiePolicy,
  createOriginPolicy
} = require("../../src/server/auth/session");

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthSessionError, `expected AuthSessionError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

const TOKEN = "b".repeat(43);

describe("session cookie policy", () => {
  test("secure defaults carry HttpOnly, Secure, SameSite and Path", () => {
    const policy = createCookiePolicy({ name: "dataapi_session" });
    const cookie = policy.build({ value: TOKEN, maxAgeSeconds: 600 });
    assert.match(cookie, /^dataapi_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /Max-Age=600/);
  });

  test("the insecure local exception requires explicit loopback configuration", () => {
    assert.throws(
      () => createCookiePolicy({ name: "s", secure: false }).build({ value: TOKEN, host: "127.0.0.1" }),
      assertCode(SESSION_ERROR_CODES.CONFIG_INVALID)
    );
    const policy = createCookiePolicy({
      name: "s",
      secure: false,
      allowInsecureLoopback: true,
      devLoopbackHosts: ["127.0.0.1"]
    });
    const local = policy.build({ value: TOKEN, host: "127.0.0.1" });
    assert.equal(local.includes("Secure"), false);
    assert.throws(() => policy.build({ value: TOKEN, host: "studio.example" }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    // SameSite=None always requires Secure, so the insecure local exception
    // cannot be combined with it.
    assert.throws(
      () =>
        createCookiePolicy({
          name: "s",
          sameSite: "None",
          secure: false,
          allowInsecureLoopback: true,
          devLoopbackHosts: ["127.0.0.1"]
        }).build({ value: TOKEN, host: "127.0.0.1" }),
      assertCode(SESSION_ERROR_CODES.CONFIG_INVALID)
    );
  });

  test("cookie values reject control characters and separators", () => {
    const policy = createCookiePolicy({ name: "s" });
    for (const value of ["a;b", "a,b", "a b", "a\nb", "a\rb", "", "a".repeat(2000)]) {
      assert.throws(() => policy.build({ value }), assertCode(SESSION_ERROR_CODES.COOKIE_INVALID));
    }
  });

  test("parsing rejects duplicates, oversized headers, control characters and too many cookies", () => {
    const policy = createCookiePolicy({ name: "s" });
    assert.deepEqual(policy.parse("a=1; b=2"), { a: "1", b: "2" });
    assert.throws(() => policy.parse("a=1; a=2"), assertCode(SESSION_ERROR_CODES.COOKIE_INVALID));
    assert.throws(() => policy.parse("a=" + "x".repeat(9000)), assertCode(SESSION_ERROR_CODES.COOKIE_INVALID));
    assert.throws(() => policy.parse("a=1\u0000"), assertCode(SESSION_ERROR_CODES.COOKIE_INVALID));
    assert.throws(() => policy.parse(Array.from({ length: 30 }, (_v, i) => "c" + i + "=1").join("; ")), assertCode(SESSION_ERROR_CODES.COOKIE_INVALID));
  });

  test("errors never echo the raw cookie value", () => {
    const policy = createCookiePolicy({ name: "s" });
    try {
      policy.build({ value: "secret" + "\u0000" + "value" });
      assert.fail("expected a rejection");
    } catch (error) {
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes("secret"), false);
    }
  });
});

describe("write-origin policy", () => {
  const policy = createOriginPolicy({ allowedOrigins: ["https://studio.example", "https://studio.example:8443"] });

  test("write requests must match the allow-list exactly", () => {
    assert.equal(policy.assertAllowed({ origin: "https://studio.example", method: "POST" }), true);
    assert.equal(policy.assertAllowed({ origin: "https://studio.example:8443", method: "DELETE" }), true);
    for (const origin of [
      "https://studio.example.evil",
      "https://evilstudio.example",
      "https://studio.example/path",
      "http://studio.example",
      "null",
      "https://user:pass@studio.example",
      "https://studio.example:8443.evil"
    ]) {
      assert.throws(() => policy.assertAllowed({ origin, method: "POST" }), assertCode(SESSION_ERROR_CODES.ORIGIN_REJECTED));
    }
  });

  test("safe methods may omit the origin but write methods may not", () => {
    assert.equal(policy.assertAllowed({ origin: undefined, method: "GET" }), true);
    assert.equal(policy.assertAllowed({ origin: undefined, method: "HEAD" }), true);
    assert.throws(() => policy.assertAllowed({ origin: undefined, method: "POST" }), assertCode(SESSION_ERROR_CODES.ORIGIN_REJECTED));
    assert.throws(() => policy.assertAllowed({ origin: "x".repeat(5000), method: "POST" }), assertCode(SESSION_ERROR_CODES.ORIGIN_REJECTED));
    assert.throws(() => policy.assertAllowed({ origin: "https://studio.example\n", method: "POST" }), assertCode(SESSION_ERROR_CODES.ORIGIN_REJECTED));
  });

  test("no wildcard or substring rule can be configured", () => {
    assert.throws(() => createOriginPolicy({ allowedOrigins: ["*"] }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createOriginPolicy({ allowedOrigins: ["studio.example"] }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createOriginPolicy({ allowedOrigins: [] }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
  });
});

describe("cookie and origin input boundaries (review-53 item 7)", () => {
  test("unknown fields and accessors are refused without executing them", () => {
    assert.throws(() => createCookiePolicy({ name: "s", domain: "studio.example" }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    const policy = createCookiePolicy({ name: "s" });
    assert.throws(() => policy.build({ value: TOKEN, sameSite: "None" }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));

    let executed = 0;
    const input = { value: TOKEN };
    Object.defineProperty(input, "host", {
      enumerable: true,
      get() {
        executed += 1;
        return "127.0.0.1";
      }
    });
    assert.throws(() => policy.build(input), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.equal(executed, 0);

    assert.throws(() => createOriginPolicy({ allowedOrigins: ["https://studio.example"], extra: true }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    const origin = createOriginPolicy({ allowedOrigins: ["https://studio.example"] });
    assert.throws(
      () => origin.assertAllowed({ origin: "https://studio.example", method: "POST", accountId: "someone" }),
      assertCode(SESSION_ERROR_CODES.CONFIG_INVALID)
    );
  });

  test("the configured loopback list is copied, not re-read later", () => {
    const hosts = ["127.0.0.1"];
    const policy = createCookiePolicy({ name: "s", secure: false, allowInsecureLoopback: true, devLoopbackHosts: hosts });
    hosts.push("::1");
    assert.throws(() => policy.build({ value: TOKEN, host: "::1" }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.doesNotThrow(() => policy.build({ value: TOKEN, host: "127.0.0.1" }));
  });
});
