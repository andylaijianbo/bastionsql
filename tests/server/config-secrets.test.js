const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStudioServer, validateServerSecrets } = require("../../src/server");
const { normalizeServerConfig, loadServerConfig } = require("../../src/server/config");
const { createSecretBox } = require("../../src/server/store/crypto");
const { CODES } = require("../../src/kernel/errors");
const { ROLES } = require("../../src/kernel/roles");

function assertInvalid(fn, label) {
  assert.throws(fn, (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED, label);
}

describe("R02 strict configuration validation", () => {
  test("boolean values must be real booleans, not strings", () => {
    assertInvalid(() => normalizeServerConfig({ behindTls: "false" }), "behindTls string");
    assertInvalid(() => normalizeServerConfig({ trustProxy: "true" }), "trustProxy string");
    assertInvalid(() => normalizeServerConfig({ cors: { enabled: "false" } }), "cors.enabled string");
    assertInvalid(() => normalizeServerConfig({ listen: { allowInsecureHttp: "1" } }), "allowInsecureHttp string");

    const ok = normalizeServerConfig({ behindTls: false, cors: { enabled: true } });
    assert.equal(ok.behindTls, false);
    assert.equal(ok.cors.enabled, true);

    // A trusted proxy is an explicit address/CIDR list, never a free-text
    // header name or a wildcard.
    assertInvalid(() => normalizeServerConfig({ trustedProxies: "127.0.0.1" }), "trustedProxies string");
    assertInvalid(() => normalizeServerConfig({ trustedProxies: ["not-an-ip"] }), "trustedProxies invalid address");
    assertInvalid(() => normalizeServerConfig({ trustedProxies: ["10.0.0.0/33"] }), "trustedProxies prefix too large");
    assertInvalid(() => normalizeServerConfig({ trustedProxies: ["10.0.0.0/8/8"] }), "trustedProxies malformed CIDR");
    assertInvalid(
      () => normalizeServerConfig({ trustedProxies: ["::ffff:10.0.0.1"] }),
      "trustedProxies mapped IPv4 must use the IPv4 form"
    );
    assert.deepEqual(
      normalizeServerConfig({ trustedProxies: ["10.0.0.0/8", "127.0.0.1", "::1/128"] }).trustedProxies,
      ["10.0.0.0/8", "127.0.0.1", "::1/128"]
    );
  });

  test("numeric limits reject NaN, non-integers, negatives and defaults above caps", () => {
    assertInvalid(() => normalizeServerConfig({ limits: { defaultMaxRows: NaN } }), "NaN");
    assertInvalid(() => normalizeServerConfig({ limits: { defaultMaxRows: 10.5 } }), "non-integer");
    assertInvalid(() => normalizeServerConfig({ limits: { maxMaxRows: -5 } }), "negative cap");
    assertInvalid(() => normalizeServerConfig({ limits: { defaultMaxRows: "100" } }), "string number");
    assertInvalid(
      () => normalizeServerConfig({ limits: { defaultMaxRows: 200, maxMaxRows: 100 } }),
      "default above cap"
    );
    assertInvalid(
      () => normalizeServerConfig({ limits: { defaultTimeoutMs: 9000, maxTimeoutMs: 5000 } }),
      "timeout default above cap"
    );
  });

  test("listen port and store type are validated item by item", () => {
    assertInvalid(() => normalizeServerConfig({ listen: { port: 0 } }), "port zero");
    assertInvalid(() => normalizeServerConfig({ listen: { port: 70000 } }), "port too high");
    assertInvalid(() => normalizeServerConfig({ listen: { port: "4174" } }), "port string");
    assertInvalid(() => normalizeServerConfig({ store: { type: "mysql" } }), "unknown store type");
    assertInvalid(() => normalizeServerConfig({ store: "sqlite" }), "store not an object");
    assertInvalid(() => normalizeServerConfig({ store: { type: "sqlite", extra: 1 } }), "unknown store key");
    assertInvalid(() => normalizeServerConfig({ listen: { tls: { cert: "/tmp/c.pem" } } }), "tls missing key");
    assertInvalid(
      () => normalizeServerConfig({ listen: { tls: { cert: "/tmp/c.pem", key: "/tmp/k.pem", bogus: 1 } } }),
      "unknown tls key"
    );
  });

  test("unknown top-level keys and invalid arrays are rejected", () => {
    assertInvalid(() => normalizeServerConfig({ nope: 1 }), "unknown top key");
    assertInvalid(() => normalizeServerConfig({ allowedHosts: "example.com" }), "hosts not array");
    assertInvalid(() => normalizeServerConfig({ allowedHosts: [1] }), "host item not string");
    assertInvalid(() => normalizeServerConfig({ cors: { allowedOrigins: [null] } }), "origin item not string");
  });

  test("retention 0 means disabled and is never replaced by a default", () => {
    const config = normalizeServerConfig({ retention: { invocationsDays: 0, auditEventsDays: 0 } });
    assert.equal(config.retention.invocationsDays, 0);
    assert.equal(config.retention.auditEventsDays, 0);

    assertInvalid(() => normalizeServerConfig({ retention: { invocationsDays: -1 } }), "negative retention");
    assertInvalid(() => normalizeServerConfig({ retention: { invocationsDays: "30" } }), "retention string");
  });

  test("file and options config share the same validation", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-config-"));
    const file = path.join(tmp, "server.yaml");
    try {
      fs.writeFileSync(file, "behindTls: \"false\"\n");
      assertInvalid(() => loadServerConfig(file), "file boolean string");

      const okFile = path.join(tmp, "ok.yaml");
      fs.writeFileSync(okFile, "environment: \"staging\"\nlimits:\n  defaultMaxRows: 88\n  maxMaxRows: 888\n");
      const loaded = loadServerConfig(okFile);
      assert.equal(loaded.config.environment, "staging");
      assert.equal(loaded.config.limits.defaultMaxRows, 88);
      assert.equal(loaded.source, "file");

      // createStudioServer must apply the same strict validation to options.config.
      assert.throws(
        () => createStudioServer({ config: { limits: { maxMaxRows: -1 } }, env: { NODE_ENV: "test" } }),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("R02 secret env wiring", () => {
  test("custom key env vars drive encryption; the default var is not used", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-secrets-"));
    const dbPath = path.join(tmp, "secrets.sqlite");
    const env = {
      NODE_ENV: "test",
      DATAAPI_SECRET_KEY: "default-key-must-not-be-used",
      DATAAPI_PARAM_HASH_KEY: "default-param-key-must-not-be-used",
      CUSTOM_SECRET_KEY: "custom-secret-key-value",
      CUSTOM_PARAM_HASH_KEY: "custom-param-hash-value"
    };
    const server = createStudioServer({
      env,
      config: {
        store: { type: "sqlite", path: dbPath },
        secrets: { secretKeyEnv: "CUSTOM_SECRET_KEY", paramHashKeyEnv: "CUSTOM_PARAM_HASH_KEY" },
        allowedHosts: ["127.0.0.1", "localhost"]
      }
    });

    try {
      await server.store.datasources.create({
        id: "ds-secret",
        name: "Secret DS",
        dialect: "postgresql",
        connection: { host: "127.0.0.1", port: 5432, user: "u", password: "p@ssw0rd" }
      });
      const roundTrip = await server.store.datasources.get("ds-secret");
      assert.equal(roundTrip.connection.password, "p@ssw0rd", "custom key must encrypt and decrypt correctly");

      const row = server.store.db.prepare("SELECT connection_enc FROM datasources WHERE id = ?").get("ds-secret");
      const custom = createSecretBox({ secretKey: env.CUSTOM_SECRET_KEY, nodeEnv: "test" });
      assert.ok(custom.decryptSecret(row.connection_enc).includes("p@ssw0rd"), "ciphertext must use the custom key");

      const fallback = createSecretBox({ secretKey: env.DATAAPI_SECRET_KEY, nodeEnv: "test" });
      assert.throws(
        () => fallback.decryptSecret(row.connection_enc),
        "ciphertext must NOT be readable with the default key"
      );

      const settingsOnlyCustom = { secrets: { secretKeyEnv: "CUSTOM_SECRET_KEY", paramHashKeyEnv: "CUSTOM_PARAM_HASH_KEY" } };
      // Startup requires at least 32 characters for both (see the dedicated
      // test below); these values satisfy that so the assertion is about the
      // variable *names*.
      validateServerSecrets(settingsOnlyCustom, {
        NODE_ENV: "production",
        CUSTOM_SECRET_KEY: "a".repeat(32),
        CUSTOM_PARAM_HASH_KEY: "b".repeat(32)
      });
      assert.throws(
        () =>
          validateServerSecrets(settingsOnlyCustom, {
            NODE_ENV: "production",
            DATAAPI_SECRET_KEY: "a".repeat(32),
            DATAAPI_PARAM_HASH_KEY: "b".repeat(32)
          }),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED,
        "custom env names must be required even when the default vars exist"
      );
    } finally {
      // The server owns the store it created (no `options.store` was passed),
      // so this closes it; closing it again would assert a contract the server
      // does not promise.
      await server.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });

  test("a short secret is refused at startup instead of silently disabling sessions", () => {
    // The session runtime refuses a signing key below 32 characters and reports
    // `enabled: false`; production startup must be an error the operator sees,
    // not a server that starts with its login path quietly unavailable.
    const config = { secrets: { secretKeyEnv: "DATAAPI_SECRET_KEY", paramHashKeyEnv: "DATAAPI_PARAM_HASH_KEY" } };
    assert.throws(
      () => validateServerSecrets(config, { NODE_ENV: "production", DATAAPI_SECRET_KEY: "short", DATAAPI_PARAM_HASH_KEY: "p".repeat(32) }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED && /must be at least 32 characters/.test(err.message)
    );
    assert.throws(
      () => validateServerSecrets(config, { NODE_ENV: "production", DATAAPI_SECRET_KEY: "s".repeat(32), DATAAPI_PARAM_HASH_KEY: "short" }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED && /must be at least 32 characters/.test(err.message)
    );
    // Exactly the documented minimum is accepted.
    validateServerSecrets(config, { NODE_ENV: "production", DATAAPI_SECRET_KEY: "s".repeat(32), DATAAPI_PARAM_HASH_KEY: "p".repeat(32) });
  });

  test("settings endpoint reports only effective values and masks secrets", async () => {
    const server = createStudioServer({
      env: { NODE_ENV: "test" },
      config: {
        environment: "staging",
        store: { type: "memory" },
        retention: { invocationsDays: 7, auditEventsDays: 30 },
        limits: { defaultMaxRows: 42, maxMaxRows: 84 },
        secrets: { secretKeyEnv: "CUSTOM_SECRET_KEY", paramHashKeyEnv: "CUSTOM_PARAM_HASH_KEY" },
        allowedHosts: ["127.0.0.1", "localhost"]
      }
    });
    const { url } = await server.listen(0, "127.0.0.1");
    const boot = await server.identity.bootstrapAdmin({ id: "cfg-admin" });
    try {
      const res = await fetch(`${url}/manage/settings`, {
        headers: { Authorization: `Bearer ${boot.rawToken}` }
      });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.environment, "staging");
      assert.equal(body.limits.defaultMaxRows, 42);
      assert.equal(body.limits.maxMaxRows, 84);
      assert.equal(body.retention.invocationsDays, 7);
      assert.equal(body.retention.auditEventsDays, 30, "must report the real config field name");
      assert.equal(body.limits.tokenTtlDays, undefined, "must not report values with no enforcement");
      assert.equal(body.secrets.secretKeyEnv, "CUSTOM_SECRET_KEY");
      assert.equal(JSON.stringify(body).includes("custom-secret"), false);
    } finally {
      await server.close();
    }
  });
});
