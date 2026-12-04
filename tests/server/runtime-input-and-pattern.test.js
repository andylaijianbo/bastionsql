const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { validateParamValue } = require("../../src/server/execution");
const { createStudioServer } = require("../../src/server");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "test_param_hash_key_strictly_32_bytes";

describe("review-56 runtime input validation", () => {
  test("INTEGER rejects unsafe magnitudes and non-integers", () => {
    const p = { name: "id", type: "INTEGER" };
    assert.equal(validateParamValue(p, "9007199254740993"), "Parameter 'id' must be an integer.");
    assert.equal(validateParamValue(p, "1e309"), "Parameter 'id' must be an integer.");
    assert.equal(validateParamValue(p, "1.5"), "Parameter 'id' must be an integer.");
    assert.equal(validateParamValue(p, "42"), null);
  });

  test("NUMERIC/FLOAT reject Infinity and NaN", () => {
    for (const type of ["NUMERIC", "FLOAT"]) {
      const p = { name: "n", type };
      assert.equal(validateParamValue(p, "Infinity"), "Parameter 'n' must be numeric.");
      assert.equal(validateParamValue(p, "-Infinity"), "Parameter 'n' must be numeric.");
      assert.equal(validateParamValue(p, "NaN"), "Parameter 'n' must be numeric.");
      assert.equal(validateParamValue(p, "1.25"), null);
    }
  });

  test("BOOLEAN rejects arbitrary text", () => {
    const p = { name: "b", type: "BOOLEAN" };
    for (const bad of ["yes", "1", "maybe", "TRUE1"]) {
      assert.equal(validateParamValue(p, bad), "Parameter 'b' must be a boolean.");
    }
    assert.equal(validateParamValue(p, true), null);
    assert.equal(validateParamValue(p, "true"), null);
    assert.equal(validateParamValue(p, "false"), null);
  });

  test("HTTP dev bypass uses the instance env, not the global process env", async () => {
    const globalBackup = process.env.DATAAPI_DEV_INSECURE;
    delete process.env.DATAAPI_DEV_INSECURE;
    const bypass = createStudioServer({
      env: { NODE_ENV: "test", DATAAPI_DEV_INSECURE: "1" },
      config: { store: { type: "memory" }, allowedHosts: ["127.0.0.1", "localhost"] }
    });
    const noBypass = createStudioServer({
      env: { NODE_ENV: "test" },
      config: { store: { type: "memory" }, allowedHosts: ["127.0.0.1", "localhost"] }
    });
    try {
      const a = await bypass.listen(0, "127.0.0.1");
      const b = await noBypass.listen(0, "127.0.0.1");
      const ok = await fetch(a.url + "/manage/apis");
      assert.equal(ok.status, 200, "instance dev-insecure enables the loopback bypass");
      const denied = await fetch(b.url + "/manage/apis");
      assert.equal(denied.status, 401, "a global var must not enable another instance");
    } finally {
      await bypass.close();
      await noBypass.close();
      if (globalBackup !== undefined) process.env.DATAAPI_DEV_INSECURE = globalBackup;
    }
  });
});

describe("review-57 parameter pattern budget", () => {
  test("catastrophic patterns are rejected as unsafe and never executed", () => {
    const p = { name: "v", type: "STRING", pattern: "^(a+)+$" };
    const started = Date.now();
    const result = validateParamValue(p, "a".repeat(64) + "!");
    const elapsed = Date.now() - started;
    assert.match(result, /unsafe pattern constraint/);
    assert.ok(elapsed < 100, `unsafe pattern must be rejected immediately (took ${elapsed}ms)`);
  });

  test("bounded patterns still validate", () => {
    const p = { name: "v", type: "STRING", pattern: "^[a-z]{1,10}$" };
    assert.equal(validateParamValue(p, "abcdef"), null);
    assert.match(validateParamValue(p, "ABCDEF"), /does not match pattern/);
    assert.match(validateParamValue({ ...p, pattern: "(?=x)" }, "x"), /unsafe pattern constraint/);
    assert.match(validateParamValue({ ...p, pattern: "a{1,1000}" }, "a"), /unsafe pattern constraint/);
  });
});
