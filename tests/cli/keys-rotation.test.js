"use strict";

// Real key rotation drill (review-07 §3, ADR-0034): data sources written under
// key version 1 are re-encrypted to version 2 through the CLI, the store keeps
// reading them after a restart, and a failed row is reported instead of being
// dropped or silently rewritten.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { makeWorkspace } = require("../helpers/workspace");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const CLI = path.resolve(__dirname, "../../src/cli/bin.js");
const KEY_V1 = "key-version-one-material-32-bytes-ok";
const KEY_V2 = "key-version-two-material-32-bytes-ok";

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        DATAAPI_SECRET_KEY: "test_secret_key_strictly_32_bytes_value",
        DATAAPI_KEY_V1: KEY_V1,
        DATAAPI_KEY_V2: KEY_V2,
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function serverConfig({ activeVersion }) {
  return {
    store: { type: "sqlite" },
    secrets: {
      secretKeyEnv: "DATAAPI_SECRET_KEY",
      paramHashKeyEnv: "DATAAPI_PARAM_HASH_KEY",
      keyRing: {
        activeVersion,
        keys: { "1": "DATAAPI_KEY_V1", "2": "DATAAPI_KEY_V2" }
      }
    }
  };
}

test("key rotation re-encrypts data source secrets, survives a restart, and reports failures", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-keys-"));
  const dbPath = path.join(dir, "keys.sqlite");
  const workspace = makeWorkspace();
  const tokenFile = path.join(dir, "token");
  const env = { DATAAPI_KEY_V1: KEY_V1, DATAAPI_KEY_V2: KEY_V2 };
  const connectionA = { host: "127.0.0.1", port: 5432, database: "a", user: "u", password: "p" };
  const connectionB = { host: "127.0.0.1", port: 5432, database: "b", user: "u", password: "p" };

  // Phase 1: the store runs with version 1 active, so the rows are written with it.
  const v1Server = createStudioServer({
    config: serverConfig({ activeVersion: "1" }),
    sqlitePath: dbPath,
    allowedHosts: ["127.0.0.1", "localhost"],
    env: { ...process.env, ...env }
  });
  await v1Server.listen(0, "127.0.0.1");
  try {
    await v1Server.identity.createAccount({ id: "k-admin", name: "K Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const author = await v1Server.identity.issueAuthorToken({ accountId: "k-admin" });
    fs.writeFileSync(tokenFile, author.rawToken, { mode: 0o600 });
    await v1Server.datasources.register({ id: "ds-a", name: "DS A", connection: connectionA });
    await v1Server.datasources.register({ id: "ds-b", name: "DS B", connection: connectionB });
    assert.deepEqual(v1Server.keys.describe().versions, ["1", "2"]);
    const storedV1 = await v1Server.store.datasourceKeyVersions.list();
    assert.deepEqual(storedV1.map((entry) => entry.keyVersion).sort(), ["1", "1"]);
  } finally {
    await v1Server.close();
  }

  // Phase 2: the same database, version 2 active, version 1 still readable.
  const v2Server = createStudioServer({
    config: serverConfig({ activeVersion: "2" }),
    sqlitePath: dbPath,
    allowedHosts: ["127.0.0.1", "localhost"],
    env: { ...process.env, ...env }
  });
  const v2Running = await v2Server.listen(0, "127.0.0.1");
  try {
    const before = await v2Server.store.datasources.get("ds-a");
    assert.equal(before.connection.database, "a", "the old key version still decrypts the roll-over row");

    const base = ["--server", v2Running.url, "--token-file", tokenFile, "--workspace", workspace];
    const status = await runCli(["keys", "status", ...base], env);
    assert.equal(status.code, 0, status.stderr + status.stdout);
    assert.match(status.stdout, /active=2/);
    assert.match(status.stdout, /residual=2/);

    // A row whose ciphertext cannot be authenticated is reported as failed and kept.
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE datasources SET connection_enc = ? WHERE id = ?").run(
      "kv1:1:00112233445566778899aabb:00112233445566778899aabbccddeeff:abcd",
      "ds-b"
    );
    db.close();

    const rotated = await runCli(["keys", "rotate", ...base], env);
    assert.equal(rotated.code, 1, "a failed row makes the command fail: " + rotated.stdout);
    assert.match(rotated.stdout, /rotated=1/);
    assert.match(rotated.stdout, /failed=1/);

    const after = await v2Server.store.datasourceKeyVersions.list();
    const versions = Object.fromEntries(after.map((entry) => [entry.id, entry.keyVersion]));
    assert.equal(versions["ds-a"], "2", "the healthy row is re-encrypted to the active version");
    assert.notEqual(versions["ds-b"], "2", "the tampered row is not silently rewritten");
    const rotatedRow = await v2Server.store.datasources.get("ds-a");
    assert.equal(rotatedRow.connection.database, "a");
    assert.equal(rotatedRow.connection.password, "p", "the re-encrypted row keeps the original value");

    // A second run is idempotent for the already-rotated row.
    const again = await runCli(["keys", "rotate", ...base], env);
    assert.match(again.stdout, /alreadyActive=1/);

    // Rotation must not disturb the audit chain: its key is derived from the
    // instance secret, never from the rotating data-source key ring.
    const chain = await v2Server.store.auditEvents.chain({ limit: 5000 });
    const verified = v2Server.store.auditChain.verify(chain);
    assert.equal(verified.valid, true, `audit chain must still verify after rotation: ${verified.reason}`);
    assert.ok(
      chain.some((row) => row.action === "key.rotate"),
      "the rotation itself is recorded in the audit chain"
    );
  } finally {
    await v2Server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
