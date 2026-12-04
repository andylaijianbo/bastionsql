const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { validateParamValue } = require("../../src/server/execution");
const { createStudioServer } = require("../../src/server");
const { KernelError, CODES } = require("../../src/kernel/errors");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "test_param_hash_key_strictly_32_bytes";

describe("review-61 runtime input strictness", () => {
  test("numeric types reject booleans, arrays and objects", () => {
    assert.match(validateParamValue({ name: "n", type: "NUMERIC" }, [1]), /must be numeric/);
    assert.match(validateParamValue({ name: "i", type: "INTEGER" }, true), /must be an integer/);
    assert.match(validateParamValue({ name: "n", type: "FLOAT" }, {}), /must be numeric/);
    assert.match(validateParamValue({ name: "i", type: "INTEGER" }, "1e2"), /must be an integer/);
  });

  test("invalid constraints and unknown types are rejected, not ignored", () => {
    assert.match(validateParamValue({ name: "i", type: "INTEGER", min: "garbage" }, "5"), /invalid constraint/);
    assert.match(validateParamValue({ name: "v", type: "WEIRD" }, "x"), /unsupported type/i);
  });

  test("enum uses the same normalisation as boolean", () => {
    const p = { name: "b", type: "BOOLEAN", enum: [true, false] };
    assert.equal(validateParamValue(p, "TRUE"), null);
  });
});

describe("review-61 pattern grammar (finite, no RegExp)", () => {
  test("alternation patterns are rejected without executing a RegExp", () => {
    for (const pattern of ["^(a|aa)+$", "^(a+)+$", "(a|b)*", "a(?=b)"]) {
      const started = Date.now();
      const result = validateParamValue({ name: "v", type: "STRING", pattern }, "a".repeat(64) + "!");
      assert.match(result, /unsafe pattern constraint/);
      assert.ok(Date.now() - started < 100, pattern + " must be rejected immediately");
    }
  });

  test("safe finite patterns still match", () => {
    const ok = { name: "v", type: "STRING", pattern: "^ab*c$" };
    assert.equal(validateParamValue(ok, "abbbc"), null);
    assert.match(validateParamValue(ok, "acx"), /does not match pattern/);
    const digits = { name: "d", type: "STRING", pattern: "^\\d{2,4}$" };
    assert.equal(validateParamValue(digits, "123"), null);
    assert.match(validateParamValue(digits, "1"), /does not match pattern/);
  });
});

describe("review-61 server close ownership", () => {
  test("a failing store close is reported and retryable, not silently successful", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const originalClose = srv.datasources.close.bind(srv.datasources);
    let calls = 0;
    srv.datasources.close = async () => {
      calls += 1;
      if (calls === 1) throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "pools stuck", { retry: true });
    };
    await assert.rejects(() => srv.close(), (err) => err instanceof KernelError);
    srv.datasources.close = originalClose;
    await srv.close();
    assert.equal(calls, 1);
  });

  test("a never-resolving resource close is bounded and reports failure", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"], closeTimeoutMs: 150 });
    srv.datasources.close = () => new Promise(() => {});
    const started = Date.now();
    await assert.rejects(() => srv.close(), (err) => err instanceof KernelError);
    assert.ok(Date.now() - started < 3000, "the overall close must be bounded");
  });
});

describe("review-61 O13 bindings query whitelist", () => {
  test("only whitelisted binding filters reach the store", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    const { url } = await srv.listen(0, "127.0.0.1");
    const boot = await srv.identity.bootstrapAdmin({ id: "o13-admin" });
    const captured = [];
    const original = srv.store.bindings.list.bind(srv.store.bindings);
    srv.store.bindings.list = async (filter) => {
      captured.push(filter);
      return original(filter);
    };
    try {
      const res = await fetch(url + "/manage/bindings?consumerId=c1&apiId=a1&environment=dev&evil=1", {
        headers: { Authorization: "Bearer " + boot.rawToken }
      });
      assert.equal(res.status, 200);
      const filter = captured.at(-1);
      assert.deepEqual(Object.keys(filter).sort(), ["apiId", "consumerId", "environment"]);
      assert.equal(filter.evil, undefined, "unknown filters must not reach the store");
    } finally {
      srv.store.bindings.list = original;
      await srv.close();
    }
  });
});

describe("review-66 pattern semantics and definition-stage validation", () => {
  test("character-class escapes follow standard semantics and dot is unsupported", () => {
    assert.match(validateParamValue({ name: "d", type: "STRING", pattern: "^[\\d]$" }, "d"), /does not match pattern/);
    assert.equal(validateParamValue({ name: "d", type: "STRING", pattern: "^[\\d]$" }, "5"), null);
    assert.match(validateParamValue({ name: "a", type: "STRING", pattern: "^.$" }, "a"), /unsafe pattern constraint/);
  });

  test("propose rejects an unsafe pattern at definition time", async () => {
    const srv = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
    try {
      await srv.store.datasources.create({ id: "p66-ds", name: "ds", dialect: "postgresql", status: "connected" });
      await assert.rejects(
        () =>
          srv.publication.propose({
            apiId: "p66-api",
            definition: {
              api: {
                id: "p66-api",
                name: "P66",
                description: "d",
                path: "/p66",
                method: "GET",
                dataSource: "p66-ds",
                limits: { maxRows: 10, timeoutMs: 1000 }
              },
              sql: "SELECT :v AS v",
              params: [{ name: "v", type: "STRING", pattern: "^(a|aa)+$" }],
              fields: [{ name: "v", type: "STRING", permission: "Allowed" }]
            },
            proposedBy: { id: "root", roles: ["platform-admin"] }
          }),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_DEFINITION_INVALID
      );
      assert.equal(await srv.store.apis.get("p66-api"), null);
    } finally {
      await srv.close();
    }
  });
});
