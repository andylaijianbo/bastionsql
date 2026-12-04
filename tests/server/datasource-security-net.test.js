const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryStore } = require("../../src/server/store");
const { createDataSourceRegistry, normalizeAndValidateConnection } = require("../../src/server/datasource");
const { pinConnection, classifyIp } = require("../../src/server/datasource/net");
const { CODES, KernelError } = require("../../src/kernel/errors");

process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test-secret-key";

const resolverReturning = (addresses, counter = { calls: 0 }) => ({
  calls: counter,
  async resolve() {
    counter.calls += 1;
    return Array.isArray(addresses) ? addresses : [addresses];
  }
});

function assertValidation(promiseOrFn) {
  return assert.rejects(
    promiseOrFn,
    (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
  );
}

describe("R05 address classification", () => {
  test("metadata, link-local, mapped IPv4 and unspecified addresses are blocked", async () => {
    for (const address of ["169.254.169.254", "::ffff:169.254.169.254", "fe80::1", "fd00:ec2::254", "0.0.0.0"]) {
      const result = await pinConnection(
        { host: "db.internal", port: 5432, database: "d", user: "u" },
        { allowedHosts: ["db.internal"], resolver: resolverReturning(address) }
      );
      assert.ok(result.error, `${address} must be rejected`);
    }
    assert.equal(classifyIp("::ffff:127.0.0.1").kind, "loopback");
    assert.equal(classifyIp("169.254.1.1").kind, "linklocal");
    assert.equal(classifyIp("10.1.2.3").kind, "private");
  });

  test("loopback and private require an exact whitelist entry (wildcards do not count)", async () => {
    const loopback = await pinConnection(
      { host: "db.internal", port: 5432, database: "d" },
      { allowedHosts: ["*.corp.example"], resolver: resolverReturning("127.0.0.1") }
    );
    assert.ok(loopback.error, "a wildcard must not authorise loopback");

    const exactLoopback = await pinConnection(
      { host: "db.internal", port: 5432, database: "d" },
      { allowedHosts: ["db.internal", "127.0.0.1"], resolver: resolverReturning("127.0.0.1") }
    );
    assert.ok(!exactLoopback.error);

    const privateOk = await pinConnection(
      { host: "db.internal", port: 5432, database: "d" },
      { allowedHosts: ["db.internal"], resolver: resolverReturning("10.0.0.5") }
    );
    assert.equal(privateOk.config.host, "10.0.0.5", "connection is pinned to the validated IP");
    assert.equal(privateOk.pinned, true);
  });
});

describe("R05 registry enforcement", () => {
  test("register refuses a host that resolves to metadata, before connecting", async () => {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, {
      allowedHosts: ["db.internal"],
      dnsResolver: resolverReturning("169.254.169.254")
    });
    await assertValidation(() =>
      registry.register({
        id: "evil",
        name: "Evil",
        dialect: "postgresql",
        connection: { host: "db.internal", port: 5432, database: "d", user: "u" }
      })
    );
    assert.equal(await store.datasources.get("evil"), null);
    await registry.close();
  });

  test("unknown connection fields and disabled certificate verification are refused", () => {
    for (const connection of [
      { host: "db.internal", database: "d", application_name: "x" },
      { host: "db.internal", database: "d", ssl: { rejectUnauthorized: false } },
      { host: "db.internal", database: "d", ssl: { unknownOption: 1 } },
      { host: "db.internal", database: "d", ssl: false }
    ]) {
      assert.throws(
        () => normalizeAndValidateConnection(connection, ["db.internal"], false),
        (err) => err instanceof KernelError && err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    }
  });

  test("registry close is bounded when no pools are open", async () => {
    const store = createMemoryStore();
    const registry = createDataSourceRegistry(store, { allowedHosts: ["127.0.0.1"] });
    const started = Date.now();
    await registry.close();
    assert.ok(Date.now() - started < 5000, "close must be bounded");
  });
});
