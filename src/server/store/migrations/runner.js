"use strict";

// Versioned PostgreSQL migration runner.
//
// Guarantees:
//   - The registry is validated: unique, contiguous versions starting at 1,
//     valid descriptors and a code version that matches the registry maximum.
//   - Recorded history must be exactly a contiguous prefix of the registry.
//     Missing versions, unknown old versions, rewritten names and changed
//     descriptor checksums all refuse startup. A database newer than this build
//     refuses startup.
//   - Concurrent startups against the same server/schema serialize on a
//     PostgreSQL advisory lock, so exactly one set of migrations runs.
//   - The whole run is one transaction, so a failure rolls back both the
//     recorded version and every DDL/DML statement of the failed migration.

const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../../kernel/errors");

const MIGRATION_LOCK_NAMESPACE = 0x44617461;

// Stable positive int32 key derived from the schema name. The advisory lock is
// taken as (namespace, schema key) so different schemas on one server never
// block each other while a single schema is serialized.
function schemaLockKey(schema) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < schema.length; i++) {
    hash ^= schema.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash & 0x7fffffff;
}

function migrationLockKeys(schema) {
  return [MIGRATION_LOCK_NAMESPACE, schemaLockKey(schema)];
}

function describeVersion(version) {
  return version === null || version === undefined ? "none" : String(version);
}

// The checksum covers the migration descriptor's implementation text. It
// detects an accidental edit or a renumbering of an applied migration; it is
// not a cryptographic guarantee about the DDL that actually ran. See ADR-0026.
function checksumOf(migration) {
  return crypto
    .createHash("sha256")
    .update(`${migration.version}\u0000${migration.name}\u0000${migration.up.toString()}`)
    .digest("hex")
    .slice(0, 32);
}

function fail(code, message) {
  throw new KernelError(code, message);
}

/**
 * Validates an ordered migration registry and returns a frozen descriptor list
 * with checksums. Injected registries (tests, future tooling) go through the
 * same validation as the built-in one.
 */
function normalizeMigrations(input, codeVersion) {
  if (!Array.isArray(input) || input.length === 0) {
    fail(CODES.SQLAPI_STATE_CORRUPT, "Migration registry is empty");
  }
  const seen = new Set();
  const list = input
    .map((migration) => {
      if (!migration || typeof migration !== "object") {
        fail(CODES.SQLAPI_STATE_CORRUPT, "Migration descriptor must be an object");
      }
      if (!Number.isInteger(migration.version) || migration.version < 1) {
        fail(CODES.SQLAPI_STATE_CORRUPT, `Migration version must be a positive integer, got ${JSON.stringify(migration.version)}`);
      }
      if (typeof migration.name !== "string" || migration.name.trim() === "") {
        fail(CODES.SQLAPI_STATE_CORRUPT, `Migration ${migration.version} must have a non-empty name`);
      }
      if (typeof migration.up !== "function") {
        fail(CODES.SQLAPI_STATE_CORRUPT, `Migration ${migration.version} must define an up(client, context) function`);
      }
      if (seen.has(migration.version)) {
        fail(CODES.SQLAPI_STATE_CORRUPT, `Duplicate migration version ${migration.version}`);
      }
      seen.add(migration.version);
      return {
        version: migration.version,
        name: migration.name,
        up: migration.up,
        checksum: typeof migration.checksum === "string" && migration.checksum ? migration.checksum : checksumOf(migration)
      };
    })
    .sort((a, b) => a.version - b.version);

  list.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      fail(
        CODES.SQLAPI_STATE_CORRUPT,
        `Migration versions must be contiguous from 1; found ${migration.version} at position ${index + 1}`
      );
    }
  });

  const maxVersion = list[list.length - 1].version;
  if (!Number.isInteger(codeVersion) || codeVersion !== maxVersion) {
    fail(
      CODES.SQLAPI_STATE_CORRUPT,
      `Code schema version (${JSON.stringify(codeVersion)}) does not match the migration registry maximum (${maxVersion})`
    );
  }
  return list;
}

// Runs pending migrations on a dedicated client. The caller owns the client and
// the outer transaction is opened and closed here.
async function runMigrations(client, options) {
  const schema = options.schema;
  const migrations = normalizeMigrations(options.migrations, options.codeVersion);
  const codeVersion = migrations[migrations.length - 1].version;
  const table = `"${schema}"."schema_migrations"`;
  const lockKeys = migrationLockKeys(schema);

  await client.query("BEGIN");
  try {
    // Take the lock before any DDL so concurrent startups queue here. The lock
    // is transaction-scoped and is released by COMMIT/ROLLBACK.
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", lockKeys);

    if (schema !== "public") {
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    }
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${table} (
        version integer PRIMARY KEY,
        name text NOT NULL,
        checksum text,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // The table is created by this runner, not by a versioned migration; a
    // schema produced by the pre-release baseline is upgraded in place.
    await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS checksum text`);

    const appliedRows = await client.query(`SELECT version, name, checksum FROM ${table} ORDER BY version ASC`);
    const applied = appliedRows.rows.map((row) => ({
      version: Number(row.version),
      name: row.name,
      checksum: row.checksum || null
    }));

    const maxApplied = applied.length > 0 ? applied[applied.length - 1].version : 0;
    if (maxApplied > codeVersion) {
      fail(
        CODES.SQLAPI_VALIDATION_FAILED,
        `Database schema version (${describeVersion(maxApplied)}) is newer than this build (${codeVersion}); refusing to start`
      );
    }

    // Recorded history must be exactly the first N registry entries: this
    // rejects gaps, unknown old versions and reordered entries.
    for (let index = 0; index < applied.length; index++) {
      const recorded = applied[index];
      const expected = migrations[index];
      if (!expected || expected.version !== recorded.version) {
        fail(
          CODES.SQLAPI_STATE_CORRUPT,
          `Recorded migration history is not a contiguous prefix of this build: found version ${recorded.version} at position ${index + 1}, expected ${expected ? expected.version : "nothing"}`
        );
      }
      if (expected.name !== recorded.name) {
        fail(
          CODES.SQLAPI_STATE_CORRUPT,
          `Recorded migration ${recorded.version} is '${recorded.name}' but this build defines '${expected.name}'; refusing to treat a rewritten migration as applied`
        );
      }
      if (recorded.checksum && recorded.checksum !== expected.checksum) {
        fail(
          CODES.SQLAPI_STATE_CORRUPT,
          `Recorded migration ${recorded.version} descriptor checksum does not match this build; refusing to continue`
        );
      }
    }

    const databaseVersion = maxApplied;
    const pending = migrations.filter((migration) => migration.version > databaseVersion);
    const appliedVersions = [];
    for (const migration of pending) {
      await migration.up(client, { schema });
      await client.query(`INSERT INTO ${table} (version, name, checksum) VALUES ($1, $2, $3)`, [
        migration.version,
        migration.name,
        migration.checksum
      ]);
      appliedVersions.push(migration.version);
    }

    await client.query("COMMIT");
    return {
      version: pending.length > 0 ? pending[pending.length - 1].version : databaseVersion,
      applied: appliedVersions
    };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // A failed ROLLBACK is reported by the original error; the caller
      // discards the connection.
    }
    throw error;
  }
}

// Current schema version recorded in the database, 0 when unmigrated.
async function readSchemaVersion(client, schema) {
  const table = `"${schema}"."schema_migrations"`;
  const result = await client.query(`SELECT COALESCE(MAX(version), 0)::int AS version FROM ${table}`);
  return Number(result.rows[0].version) || 0;
}

module.exports = {
  MIGRATION_LOCK_NAMESPACE,
  checksumOf,
  migrationLockKeys,
  normalizeMigrations,
  readSchemaVersion,
  runMigrations,
  schemaLockKey
};
