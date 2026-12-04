"use strict";

// Where the key ring's material comes from (roadmap Phase 5, ADR-0034).
//
// The key ring has always refused to read the environment itself, and that
// stays true: this module is the single place that turns configuration into
// material, behind an interface a KMS/Vault adapter can implement. The tests
// below are about the two things that make that interface more than a
// declaration — the built-in sources fail closed and name what is missing, and
// a source's *facts* never carry material.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const {
  createEnvKeySource,
  createExternalKeySource,
  createFileKeySource,
  createMasterKeySource,
  configuredVersions,
  resolveMasterKeyMaterial,
  resolveMasterKeyMaterialSync
} = require("../../src/server/operations/master-key-source");
const { normalizeServerConfig } = require("../../src/server/config");
const { createStoreFromConfig } = require("../../src/server");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-master-key-"));
process.on("exit", () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

function writeKeys(name, document) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, typeof document === "string" ? document : JSON.stringify(document), "utf8");
  return file;
}

function keyConfig(overrides = {}) {
  return { activeVersion: "v2", legacyVersion: "v1", keys: { v1: "DRILL_KEY_V1", v2: "DRILL_KEY_V2" }, ...overrides };
}

function storeConfig(keyRing) {
  return {
    store: { type: "sqlite" },
    secrets: {
      secretKeyEnv: "DATAAPI_SECRET_KEY",
      paramHashKeyEnv: "DATAAPI_PARAM_HASH_KEY",
      keyRing
    }
  };
}

const STORE_ENV = {
  DATAAPI_SECRET_KEY: "instance_secret_key_strictly_32_bytes",
  DATAAPI_PARAM_HASH_KEY: "instance_param_hash_key_32_bytes_ok"
};

test("the env source reads one variable per version and names a missing one without echoing a value", async () => {
  const source = createEnvKeySource({
    env: { DRILL_KEY_V1: "first-material", DRILL_KEY_V2: "second-material" },
    keys: { v1: "DRILL_KEY_V1", v2: "DRILL_KEY_V2" }
  });
  assert.deepEqual(source.describe(), { name: "env", remote: false });
  assert.deepEqual(await source.load({ versions: ["v2", "v1"] }), {
    v2: "second-material",
    v1: "first-material"
  });

  // The absence of a variable is the failure, and its message must stay safe to
  // paste into a ticket: it names the variable, never a value.
  const incomplete = createEnvKeySource({ env: { DRILL_KEY_V1: "only-one" }, keys: { v1: "DRILL_KEY_V1", v2: "DRILL_KEY_V2" } });
  assert.throws(
    () => incomplete.loadSync({ versions: ["v2"] }),
    (error) => {
      assert.equal(error.code, "KEY_CONFIG_INVALID");
      assert.match(error.message, /DRILL_KEY_V2/);
      assert.equal(error.message.includes("only-one"), false, "a value must never appear in the failure");
      return true;
    }
  );

  // An empty variable is a missing key, not an empty key.
  const empty = createEnvKeySource({ env: { DRILL_KEY_V1: "" }, keys: { v1: "DRILL_KEY_V1" } });
  assert.throws(() => empty.loadSync({ versions: ["v1"] }), /no material/);
  assert.throws(() => createEnvKeySource({ env: {}, keys: {} }), /at least one key version/);
  assert.throws(() => createEnvKeySource({ env: {}, keys: { v1: "DRILL_KEY_V1" }, extra: 1 }), /Unknown key/);
});

test("the file source reads one JSON document and fails closed on every shape it cannot use", async () => {
  const file = writeKeys("keys.json", { v1: "file-material-one", v2: "file-material-two" });
  const source = createFileKeySource({ path: file });
  assert.deepEqual(source.describe(), { name: "file", remote: false });
  assert.deepEqual(await source.load({ versions: ["v1", "v2"] }), {
    v1: "file-material-one",
    v2: "file-material-two"
  });

  // Rewriting the file is picked up by the next load: a rotation that rewrites
  // the document does not need a restart of anything else to be visible.
  fs.writeFileSync(file, JSON.stringify({ v1: "file-material-one", v2: "rotated-material" }), "utf8");
  assert.equal((await source.load({ versions: ["v2"] })).v2, "rotated-material");

  const missingVersion = createFileKeySource({ path: writeKeys("partial.json", { v1: "only" }) });
  assert.throws(
    () => missingVersion.loadSync({ versions: ["v2"] }),
    (error) => {
      assert.equal(error.code, "KEY_CONFIG_INVALID");
      assert.match(error.message, /partial\.json/);
      assert.match(error.message, /'v2'/);
      return true;
    }
  );

  const notJson = createFileKeySource({ path: writeKeys("broken.json", "{ not json") });
  assert.throws(() => notJson.loadSync({ versions: ["v1"] }), /not valid JSON/);
  const notAnObject = createFileKeySource({ path: writeKeys("array.json", '["v1"]') });
  assert.throws(() => notAnObject.loadSync({ versions: ["v1"] }), /must map a key version/);
  const absent = createFileKeySource({ path: path.join(tmpDir, "does-not-exist.json") });
  assert.throws(() => absent.loadSync({ versions: ["v1"] }), /could not be read/);
  assert.throws(() => createFileKeySource({ path: "" }), /non-empty string/);
});

test("a remote source is an interface: it cannot exist without a load, and its facts carry no material", async () => {
  // The extension point refuses a source that could never produce anything: a
  // "configured" remote key manager that silently yields nothing is the failure
  // this interface exists to prevent.
  assert.throws(() => createExternalKeySource({ name: "vault" }), /no load function/);
  assert.throws(() => createExternalKeySource({ name: "env", load: async () => ({}) }), /built-in key source name/);

  const asked = [];
  const source = createExternalKeySource({
    name: "vault",
    describe: () => ({ endpoint: "https://vault.internal.example" }),
    load: async ({ versions }) => {
      asked.push(versions);
      return { v2: "vault-material-two", v1: "vault-material-one" };
    }
  });
  assert.deepEqual(source.describe(), {
    endpoint: "https://vault.internal.example",
    name: "vault",
    remote: true
  });
  assert.deepEqual(await source.load({ versions: ["v1", "v2"] }), {
    v1: "vault-material-one",
    v2: "vault-material-two"
  });
  assert.deepEqual(asked, [["v1", "v2"]]);
  // A remote source is asynchronous only: startup cannot ask it on the sync path.
  assert.equal(typeof source.loadSync, "undefined");

  const incomplete = createExternalKeySource({ name: "vault", load: async () => ({ v1: "x" }) });
  await assert.rejects(() => incomplete.load({ versions: ["v2"] }), /no material from key source 'vault'/);
});

test("the source is selected by configuration, and an unknown or unshipped one is refused with the known names", () => {
  const envSource = createMasterKeySource(keyConfig(), { env: { DRILL_KEY_V1: "a", DRILL_KEY_V2: "b" } });
  assert.equal(envSource.name, "env");
  // Omitting the source keeps the pre-existing behaviour, so an existing
  // deployment is unchanged by the introduction of this setting.
  assert.equal(createMasterKeySource({ activeVersion: "v1", keys: { v1: "K" } }).name, "env");

  const file = writeKeys("select.json", { v1: "a" });
  assert.equal(createMasterKeySource({ source: "file", file, activeVersion: "v1" }).name, "file");

  assert.throws(
    () => createMasterKeySource({ source: "file", activeVersion: "v1" }),
    /requires a 'file' path/
  );
  assert.throws(
    () => createMasterKeySource({ source: "file", file, activeVersion: "v1", keys: { v1: "K" } }),
    /must not also declare 'keys'/
  );
  assert.throws(
    () => createMasterKeySource({ source: "vault", activeVersion: "v1" }),
    (error) => {
      assert.match(error.message, /unknown key ring source 'vault'/);
      assert.match(error.message, /env, file/, "the known sources must be listed");
      return true;
    }
  );
  // `external` is the documented name of the not-shipped extension point, so it
  // gets the extension-point message rather than "unknown".
  assert.throws(
    () => createMasterKeySource({ source: "external", activeVersion: "v1" }),
    /KMS\/Vault extension point, which this build does not ship/
  );
  // A registered adapter factory is how a deployment plugs its own source in.
  const injected = createMasterKeySource(
    { source: "company-kms", activeVersion: "v1" },
    {
      factories: {
        "company-kms": () => createExternalKeySource({ name: "company-kms", load: async () => ({ v1: "m" }) })
      }
    }
  );
  assert.equal(injected.name, "company-kms");
  assert.equal(injected.describe().remote, true);
});

test("resolving material asks only for the configured versions and reports the source facts", async () => {
  const config = { source: "file", file: writeKeys("resolve.json", { v1: "one", v2: "two", v3: "unused" }), activeVersion: "v2", legacyVersion: "v1" };
  assert.deepEqual(configuredVersions(config), ["v2", "v1"]);
  const resolved = await resolveMasterKeyMaterial(config);
  assert.deepEqual(resolved.source, { name: "file", remote: false });
  assert.deepEqual(resolved.material, { v2: "two", v1: "one" }, "a version the configuration never names is not read");

  const sync = resolveMasterKeyMaterialSync(keyConfig(), { env: { DRILL_KEY_V1: "one", DRILL_KEY_V2: "two" } });
  assert.deepEqual(sync.material, { v2: "two", v1: "one" });

  // A source that only loads asynchronously cannot be used on the sync startup
  // path, and saying so is the only correct answer.
  assert.throws(
    () =>
      resolveMasterKeyMaterialSync(
        { source: "company-kms", activeVersion: "v1" },
        { factories: { "company-kms": () => createExternalKeySource({ name: "company-kms", load: async () => ({ v1: "m" }) }) } }
      ),
    /can only be read asynchronously/
  );
});

test("configuration refuses a mixed or incomplete key-ring origin", () => {
  const file = writeKeys("config.json", { v1: "a" });
  // A file-sourced ring states where the material is; the active version stays
  // configuration, so it is still required.
  assert.equal(normalizeServerConfig(storeConfig({ source: "file", file, activeVersion: "v1" })).secrets.keyRing.source, "file");
  assert.throws(
    () => normalizeServerConfig(storeConfig({ source: "file", activeVersion: "v1" })),
    /'secrets\.keyRing\.file' must be a non-empty string/
  );
  assert.throws(
    () => normalizeServerConfig(storeConfig({ source: "file", file: "relative/keys.json", activeVersion: "v1" })),
    /must be an absolute path/
  );
  assert.throws(
    () => normalizeServerConfig(storeConfig({ source: "file", file, activeVersion: "v1", keys: { v1: "K" } })),
    /must not accompany source 'file'/
  );
  assert.throws(
    () => normalizeServerConfig(storeConfig({ file, activeVersion: "v1", keys: { v1: "K" } })),
    /only read by source 'file'/
  );
  assert.throws(
    () => normalizeServerConfig(storeConfig({ source: "Not A Source", activeVersion: "v1" })),
    /invalid name/
  );
  assert.throws(
    () => normalizeServerConfig(storeConfig({ source: "env", activeVersion: "v1", unknown: true })),
    /Unknown key in configuration 'secrets\.keyRing'/
  );
});

test("the two key-ring shapes the reference configuration documents are exactly what it accepts", () => {
  // The reference file (deploy/studio-server.example.yaml) shows one shape per
  // source. Documenting a shape the parser rejects is how an example becomes a
  // trap, so both are parsed here.
  const fromEnv = normalizeServerConfig(storeConfig({ source: "env", activeVersion: "v2", legacyVersion: "v1", keys: { v1: "DATAAPI_MASTER_KEY_V1", v2: "DATAAPI_MASTER_KEY_V2" } }));
  assert.deepEqual(fromEnv.secrets.keyRing, {
    source: "env",
    activeVersion: "v2",
    legacyVersion: "v1",
    keys: { v1: "DATAAPI_MASTER_KEY_V1", v2: "DATAAPI_MASTER_KEY_V2" },
    file: null
  });
  const fromFile = normalizeServerConfig(storeConfig({ source: "file", file: "/etc/dataapi/master-keys.json", activeVersion: "v2", legacyVersion: "v1" }));
  assert.deepEqual(fromFile.secrets.keyRing, {
    source: "file",
    activeVersion: "v2",
    legacyVersion: "v1",
    keys: null,
    file: "/etc/dataapi/master-keys.json"
  });
});

test("a store built on a file-sourced ring encrypts with the active version and reports where its keys came from", async () => {
  const file = writeKeys("store.json", { v1: "store-material-one", v2: "store-material-two" });
  const dbPath = path.join(tmpDir, "file-ring.sqlite");
  const store = createStoreFromConfig(
    storeConfig({ source: "file", file, activeVersion: "v2", legacyVersion: "v1" }),
    STORE_ENV,
    { path: dbPath }
  );
  try {
    assert.deepEqual(store.describeKeys().source, { name: "file", remote: false });
    assert.equal(store.describeKeys().activeVersion, "v2");
    assert.deepEqual(store.describeKeys().versions, ["v1", "v2"]);
    await store.datasources.create({
      id: "ds-file",
      name: "File ring",
      dialect: "postgresql",
      connection: { host: "db.internal", database: "app", user: "u", password: "file-ring-password" }
    });
    const read = await store.datasources.get("ds-file");
    assert.equal(read.connection.password, "file-ring-password");
    // The ciphertext is a versioned envelope for the active version, so the
    // material really came from the file rather than from a fallback key.
    const [version] = await store.datasourceKeyVersions.list();
    assert.equal(version.keyVersion, "v2");
  } finally {
    store.close();
  }
});

test("material resolved by a remote source is what the store uses, and the status says the source was remote", async () => {
  // This is the KMS/Vault path: the material is fetched by the caller (an
  // operator step or a bootstrap command) and handed in, because startup is
  // synchronous and a remote fetch is not.
  const resolved = await resolveMasterKeyMaterial(
    { source: "company-kms", activeVersion: "kms-2", legacyVersion: "kms-1" },
    {
      factories: {
        "company-kms": () =>
          createExternalKeySource({
            name: "company-kms",
            describe: () => ({ endpoint: "https://kms.internal.example" }),
            load: async () => ({ "kms-1": "kms-material-one", "kms-2": "kms-material-two" })
          })
      }
    }
  );
  const dbPath = path.join(tmpDir, "kms-ring.sqlite");
  const store = createStoreFromConfig(
    storeConfig({ source: "company-kms", activeVersion: "kms-2", legacyVersion: "kms-1" }),
    STORE_ENV,
    { path: dbPath, masterKeyMaterial: resolved.material, masterKeySource: resolved.source }
  );
  try {
    assert.deepEqual(store.describeKeys().source, {
      endpoint: "https://kms.internal.example",
      name: "company-kms",
      remote: true
    });
    await store.datasources.create({
      id: "ds-kms",
      name: "KMS ring",
      dialect: "postgresql",
      connection: { host: "db.internal", database: "app", user: "u", password: "kms-password" }
    });
    assert.equal((await store.datasources.get("ds-kms")).connection.password, "kms-password");
    const [version] = await store.datasourceKeyVersions.list();
    assert.equal(version.keyVersion, "kms-2");
  } finally {
    store.close();
  }
});
