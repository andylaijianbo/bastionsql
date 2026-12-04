"use strict";

// R207-15: SQLite schema changes are ordered, versioned and transactional.
// A version-1 database migrates forward with its data intact; a database whose
// recorded version is higher than this build refuses to open; and a failed step
// rolls back instead of leaving a half-migrated file.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { DatabaseSync } = require("node:sqlite");
const { createSqliteStore } = require("../../src/server/store/sqlite");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-sqlite-mig-"));
process.on("exit", () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

function filePath(name) {
  return path.join(tmpDir, name);
}

test("a version-1 SQLite database migrates to the current version with data intact", () => {
  const target = filePath("v1.sqlite");
  // Build the released version-1 shape directly.
  const legacy = new DatabaseSync(target);
  legacy.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY, name TEXT, roles TEXT, team TEXT, status TEXT DEFAULT 'active', created_at TEXT
    );
    CREATE TABLE author_tokens (
      id TEXT, token_hash TEXT PRIMARY KEY, account_id TEXT, roles TEXT, team TEXT, scope TEXT, name TEXT,
      token_prefix TEXT, last_used_at TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT
    );
    PRAGMA user_version = 1;
  `);
  legacy
    .prepare("INSERT INTO accounts (id, name, roles, team, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("legacy-user", "Legacy", JSON.stringify(["reviewer"]), "legacy-team", "active", new Date().toISOString());
  legacy.close();

  const store = createSqliteStore(target, { secretKey: "migration_test_secret_key_32_bytes" });
  try {
    assert.equal(store.schemaVersion, 2);
    assert.equal(store.isMigrated(), true);
    // The old row survives and is read with the documented default kind.
    return store.accounts.get("legacy-user").then((account) => {
      assert.equal(account.team, "legacy-team");
      assert.deepEqual(account.roles, ["reviewer"]);
      assert.equal(account.kind, "person", "legacy accounts migrate as people");
    });
  } finally {
    store.close();
  }
});

test("a database newer than this build refuses to open", () => {
  const target = filePath("future.sqlite");
  const future = new DatabaseSync(target);
  future.exec("PRAGMA user_version = 99;");
  future.close();
  assert.throws(
    () => createSqliteStore(target, { secretKey: "migration_test_secret_key_32_bytes" }),
    /higher than supported code version/
  );
});
