"use strict";

/**
 * migrate / backup / restore for the DataAPI Studio store.
 *
 * Frozen inputs (never modified here):
 *   - `exportSqliteSnapshotReadOnly`  (src/server/store/sqlite.js, review-126/133)
 *   - `createPostgresStore`           (src/server/store/postgres.js, review-106)
 *   - pg_dump / pg_restore helpers    (scripts/lib/pg-backup-tools.js, review-58/64/70)
 *
 * This module only composes them under one operation deadline and one strict
 * argument contract. Every step that can block is either clamped to the
 * remaining budget or runs in a child this process owns and can kill.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const {
  BUDGET_LIMITS,
  COLLECTIONS,
  SNAPSHOT_VERSION,
  assertSnapshotCiphertexts,
  countSnapshotRecords,
  raceDeadline,
  reencryptConnections
} = require("../../../src/server/store/snapshot");
const { createSecretBox } = require("../../../src/server/store/crypto");
const { createPostgresStore } = require("../../../src/server/store/postgres");
const { parseTargetUrl } = require("./pg-url");
const {
  StoreToolError,
  assertEnvRefName,
  readBudget,
  parseFlags,
  resolveEnvValue,
  redactText
} = require("./support");
const { parseWorkerSummary, runIsolatedExport, runOwnedWorker } = require("./isolated-export");

const PREPARE_WORKER = path.resolve(__dirname, "..", "prepare-worker.js");

const DEFAULT_TOTAL_TIMEOUT_MS = 120000;
const MAX_TOTAL_TIMEOUT_MS = BUDGET_LIMITS.totalTimeoutMs;
const DEFAULT_MAX_RECORDS = 200000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_CLOSE_GRACE_MS = 5000;
const MAX_CLOSE_GRACE_MS = 60000;
/** Reserved for the JSON envelope around the collections (never for data). */
const ENVELOPE_SLACK_BYTES = 4 * 1024 * 1024;
const SCHEMA_PATTERN = /^[a-z_][a-z0-9_]*$/;
const MAX_SCHEMA_BYTES = 63;

const MIGRATE_SPEC = {
  value: [
    "sqlite",
    "target-env",
    "schema",
    "target-key-env",
    "source-key-env",
    "snapshot-out",
    "total-timeout-ms",
    "max-records",
    "max-bytes",
    "close-grace-ms"
  ],
  bool: ["json"],
  required: ["sqlite", "target-env", "target-key-env"]
};

const BACKUP_SPEC = {
  value: ["database-env", "out", "cache-dir", "pg-dump", "pg-restore", "total-timeout-ms", "close-grace-ms"],
  bool: ["json"],
  required: ["database-env", "out"]
};

const RESTORE_SPEC = {
  value: ["database-env", "in", "cache-dir", "pg-dump", "pg-restore", "total-timeout-ms", "close-grace-ms"],
  bool: ["json"],
  required: ["database-env", "in"]
};

function assertSchemaName(value) {
  if (
    typeof value !== "string" ||
    !SCHEMA_PATTERN.test(value) ||
    Buffer.byteLength(value, "utf8") > MAX_SCHEMA_BYTES
  ) {
    throw new StoreToolError(
      "Option '--schema' must be a PostgreSQL identifier (lowercase letters, digits, underscore; max 63 bytes)",
      { code: "STORE_TOOL_USAGE", usage: true }
    );
  }
  return value;
}

function connectionFromEnv(env, field, url) {
  return parseTargetUrl(url, field);
}

/**
 * A frozen helper's error text may carry a user-supplied path (a file name in a
 * reservation message, an OS error). Those values are never reflected, so an
 * error whose text contains one is re-reported as a safe category.
 */
function withoutReflectedValues(error, label, values) {
  const message = error && error.message ? String(error.message) : "";
  const reflected = values.some((value) => value && typeof value === "string" && message.includes(value));
  if (!reflected) return error;
  return new StoreToolError(`${label} failed`, { code: (error && error.code) || "STORE_TOOL_REFUSED" });
}

/** sha256 of one file, or null when it does not exist. */
function hashOf(file) {
  return fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
}

function sourceHashes(file) {
  return {
    db: hashOf(file),
    wal: hashOf(`${file}-wal`),
    shm: hashOf(`${file}-shm`),
    journal: hashOf(`${file}-journal`)
  };
}

/** Only the durable source content counts: `-shm` is live shared memory. */
function durableUnchanged(before, after) {
  return before.db === after.db && before.wal === after.wal && before.journal === after.journal;
}

function reserveSnapshotCopy(source, destination) {
  const data = fs.readFileSync(source);
  let handle;
  try {
    handle = fs.openSync(destination, "wx", 0o600);
  } catch (error) {
    if (error && error.code === "EEXIST") {
      throw new StoreToolError("refusing to overwrite the existing file given by --snapshot-out", {
        code: "STORE_TOOL_REFUSED"
      });
    }
    // The OS error text carries the user-supplied path; it is never reflected.
    throw new StoreToolError("the file given by --snapshot-out could not be created exclusively", {
      code: "STORE_TOOL_REFUSED"
    });
  }
  try {
    fs.writeFileSync(handle, data);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  let mode = null;
  try {
    fs.chmodSync(destination, 0o600);
    mode = fs.statSync(destination).mode & 0o777;
  } catch {
    /* report only the mode that could be verified */
  }
  return { bytes: data.length, mode };
}

function readSnapshotFile(snapshotFile, summary, budgets, deadline) {
  deadline.assertAlive("validate");
  const stat = fs.statSync(snapshotFile);
  const limit = budgets.maxBytes + ENVELOPE_SLACK_BYTES;
  if (stat.size > limit) {
    throw new StoreToolError(`the exported snapshot is ${stat.size} bytes, above the declared byte budget`, {
      code: "STORE_TOOL_VALIDATION_FAILED"
    });
  }
  const data = fs.readFileSync(snapshotFile);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  if (summary && typeof summary.sha256 === "string" && summary.sha256 !== sha256) {
    throw new StoreToolError("the exported snapshot does not match the digest reported by the worker", {
      code: "STORE_TOOL_VALIDATION_FAILED"
    });
  }
  let snapshot;
  try {
    snapshot = JSON.parse(data.toString("utf8"));
  } catch {
    throw new StoreToolError("the exported snapshot is not valid JSON", { code: "STORE_TOOL_VALIDATION_FAILED" });
  }
  if (!snapshot || typeof snapshot !== "object" || snapshot.snapshotVersion !== SNAPSHOT_VERSION) {
    throw new StoreToolError(`unsupported snapshot version; this build supports ${SNAPSHOT_VERSION}`, {
      code: "STORE_TOOL_VALIDATION_FAILED"
    });
  }
  for (const name of COLLECTIONS) {
    if (!Array.isArray(snapshot.collections && snapshot.collections[name])) {
      throw new StoreToolError(`the exported snapshot is missing collection '${name}'`, {
        code: "STORE_TOOL_VALIDATION_FAILED"
      });
    }
  }
  const records = countSnapshotRecords(snapshot);
  if (records > budgets.maxTotalRecords) {
    throw new StoreToolError(`the exported snapshot has ${records} records, above the declared record budget`, {
      code: "STORE_TOOL_VALIDATION_FAILED"
    });
  }
  return { snapshot, bytes: data.length, sha256, records };
}

/* --------------------------------------------------------------- migrate ---- */

async function migrateParsed(values, ctx) {
  const deadline = ctx.deadline;
  const budgets = {
    totalTimeoutMs: readBudget(values, "total-timeout-ms", DEFAULT_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS),
    maxTotalRecords: readBudget(values, "max-records", DEFAULT_MAX_RECORDS, BUDGET_LIMITS.maxTotalRecords),
    maxBytes: readBudget(values, "max-bytes", DEFAULT_MAX_BYTES, BUDGET_LIMITS.maxBytes)
  };
  const closeGraceMs = readBudget(values, "close-grace-ms", DEFAULT_CLOSE_GRACE_MS, MAX_CLOSE_GRACE_MS);
  const sourcePath = values.sqlite;
  if (!fs.existsSync(sourcePath)) {
    // The path itself is never echoed: an arbitrary value must not be reflected.
    throw new StoreToolError("the SQLite source file given by --sqlite does not exist", {
      code: "STORE_TOOL_NOT_FOUND"
    });
  }
  const targetEnvField = assertEnvRefName(values["target-env"], "target-env");
  const targetKeyEnvField = assertEnvRefName(values["target-key-env"], "target-key-env");
  const sourceKeyEnvField = "source-key-env" in values ? assertEnvRefName(values["source-key-env"], "source-key-env") : null;
  if ("schema" in values) assertSchemaName(values.schema);
  const schema = values.schema || "public";
  const snapshotOut = "snapshot-out" in values ? values["snapshot-out"] : null;
  if (snapshotOut && fs.existsSync(snapshotOut)) {
    throw new StoreToolError("refusing to overwrite the existing file given by --snapshot-out", {
      code: "STORE_TOOL_REFUSED"
    });
  }

  ctx.assertAlive("options");
  const env = ctx.env;
  const targetUrl = resolveEnvValue(env, targetEnvField, "target-env");
  const connection = connectionFromEnv(env, "target-env", targetUrl);
  const targetKey = resolveEnvValue(env, targetKeyEnvField, "target-key-env");
  const sourceKey = sourceKeyEnvField ? resolveEnvValue(env, sourceKeyEnvField, "source-key-env") : null;
  ctx.secrets.push(targetUrl, connection.password, targetKey);
  if (sourceKey) ctx.secrets.push(sourceKey);

  ctx.assertAlive("export");
  const exported = await runIsolatedExport({
    filePath: sourcePath,
    budgets,
    deadline,
    closeGraceMs,
    shouldCancel: ctx.shouldCancel,
    log: ctx.log
  });

  let store = null;
  let closeFailure = null;
  let result = null;
  let bodyError = null;
  let cleanup = null;
  try {
    ctx.assertAlive("validate");
    const verified = readSnapshotFile(exported.snapshotFile, exported.summary, budgets, deadline);
    const snapshot = verified.snapshot;
    // The source hashes before the export are computed inside the isolated child
    // (a large synchronous read that the parent can still bound by killing it).
    const before = exported.summary.sourceHashesBefore;
    if (!before || typeof before.db !== "string") {
      throw new StoreToolError("the export worker did not report the source hashes", {
        code: "STORE_TOOL_VALIDATION_FAILED"
      });
    }

    // Key handling happens BEFORE the target pool exists: a wrong key or a
    // ciphertext the target cannot read must not create a schema as a side
    // effect. Re-encryption is explicit (both keys) or the ciphertext must
    // already be readable by the target instance key.
    ctx.assertAlive("keys");
    const targetBox = createSecretBox({ secretKey: targetKey, nodeEnv: "production" });
    if (sourceKey) {
      reencryptConnections(snapshot.collections, createSecretBox({ secretKey: sourceKey, nodeEnv: "production" }), targetBox);
    } else {
      assertSnapshotCiphertexts(snapshot.collections, targetBox);
    }

    let snapshotCopy = null;
    if (snapshotOut) {
      ctx.assertAlive("snapshot-out");
      snapshotCopy = reserveSnapshotCopy(exported.snapshotFile, snapshotOut);
    }

    // A new side effect is about to start: the target pool. A cancellation that
    // arrived while the export/validation ran must stop here, before any target
    // object exists.
    ctx.assertAlive("connect");
    store = createPostgresStore({
      // The connection string carries no SSL policy (it is applied explicitly),
      // so node-pg's own parsing can neither drop nor weaken it.
      connectionString: connection.connectionString,
      ssl: clientSslOptions(connection),
      schema,
      crypto: targetBox,
      max: 2,
      connectTimeoutMs: stepBudget(deadline, 10000),
      queryTimeoutMs: stepBudget(deadline, 30000),
      idleInTransactionTimeoutMs: stepBudget(deadline, 60000),
      closeTimeoutMs: closeGraceMs
    });
    await raceDeadline(store.ready, deadline, "migrate");
    // The final check before the import begins: after this point the import is a
    // single bounded transaction whose commit cannot be recalled.
    ctx.assertAlive("import");
    const imported = await store.importSnapshot(snapshot, {
      totalTimeoutMs: Math.max(1, Math.floor(deadline.remaining())),
      maxTotalRecords: budgets.maxTotalRecords,
      maxBytes: Math.min(BUDGET_LIMITS.maxBytes, budgets.maxBytes + ENVELOPE_SLACK_BYTES)
    });

    // Local, synchronous hashing of this run's own source file; it is not
    // interruptible and is reported as a post-import verification, not as part
    // of the bounded child work.
    const after = sourceHashes(sourcePath);
    result = {
      command: "migrate",
      ok: true,
      sourceSqlite: sourcePath,
      sourceHashes: { before, after, durableUnchanged: durableUnchanged(before, after) },
      collections: COLLECTIONS.length,
      records: verified.records,
      snapshotBytes: verified.bytes,
      imported: imported.imported,
      targetEnv: targetEnvField,
      schema,
      sourceKeyEnv: sourceKeyEnvField,
      targetKeyEnv: targetKeyEnvField,
      reencrypted: Boolean(sourceKey),
      snapshotSourceBytes: exported.summary.bytes,
      snapshotFileMode: exported.summary.fileMode,
      snapshotOut,
      snapshotOutBytes: snapshotCopy ? snapshotCopy.bytes : null,
      snapshotOutMode: snapshotCopy ? snapshotCopy.mode : null,
      closeGraceMs,
      elapsedMs: Math.round(deadline.budget - deadline.remaining())
    };
  } catch (error) {
    bodyError = error;
  } finally {
    if (store) {
      try {
        await store.close();
      } catch (error) {
        closeFailure = error;
      }
    }
    // The private directory must be gone for every outcome, and a cleanup that
    // did not succeed is reported instead of being swallowed.
    cleanup = exported.cleanup();
  }
  if (bodyError) {
    if (closeFailure) bodyError.closeFailure = closeFailure;
    if (cleanup && !cleanup.removed) bodyError.cleanup = cleanup;
    throw bodyError;
  }
  if (closeFailure) {
    throw new StoreToolError(
      "the target store did not confirm its shutdown; the migration may already be applied and must be re-checked",
      { code: "STORE_TOOL_CLOSE_UNCONFIRMED", closeUnconfirmed: true }
    );
  }
  if (cleanup && !cleanup.removed) {
    throw new StoreToolError(
      "the migration finished but the private export directory could not be removed; it was left in place",
      { code: "STORE_TOOL_CLEANUP_FAILED", cleanupFailed: true, openTempDir: cleanup.tempDir }
    );
  }
  return result;
}

function stepBudget(deadline, preferred) {
  return Math.max(1, Math.min(3600000, Math.floor(deadline.step(preferred))));
}

/* ---------------------------------------------------------------- backup ---- */

function loadBackupTools() {
  return require("../../lib/pg-backup-tools");
}

/** The internal client policy is the helper's own mapping (review-152). */
function clientSslOptions(connection) {
  return loadBackupTools().sslOptionsForClient(connection);
}

/**
 * Whether the workspace cache already holds both client binaries. This is read
 * BEFORE any worker starts, so a terminated preparation can be reported
 * truthfully: with a complete cache nothing has to be downloaded or extracted,
 * otherwise the residue is unknown and the failure says so.
 */
function inspectCacheCompleteness(cacheDir) {
  const { defaultCacheDir, TOOL_RELEASE } = loadBackupTools();
  const dir = path.resolve(cacheDir || defaultCacheDir());
  const suffix = process.platform === "win32" ? ".exe" : "";
  const binDir = path.join(dir, `pgsql-${TOOL_RELEASE}`, "pgsql", "bin");
  const pgDump = path.join(binDir, `pg_dump${suffix}`);
  const pgRestore = path.join(binDir, `pg_restore${suffix}`);
  return { cacheDir: dir, pgDump, pgRestore, complete: fs.existsSync(pgDump) && fs.existsSync(pgRestore) };
}

/**
 * Runs the accepted tool preparation in a fixed, owned child entry and returns
 * the prepared tool paths plus the real `--version` output.
 *
 * The helper's vendor-checksum lookup cannot be cancelled in-process; running
 * the whole preparation in a child this process owns means an over-budget
 * preparation is terminated for real and its close is confirmed, instead of the
 * CLI exiting while the request still holds resources. Preparation is
 * idempotent: the cache is reused and nothing is re-downloaded when the archive
 * and tools are already present.
 */
async function prepareTools({ cacheDir, pgDump, pgRestore, deadline, closeGraceMs, shouldCancel, label }) {
  const budgetMs = Math.floor(deadline.remaining() - closeGraceMs - 100);
  if (budgetMs < 1) throw deadline.expiredError("tools");
  const args = ["--budget-ms", String(budgetMs)];
  if (cacheDir) args.push("--cache-dir", cacheDir);
  if (pgDump) args.push("--pg-dump", pgDump);
  if (pgRestore) args.push("--pg-restore", pgRestore);
  // Honesty about cache residue: a terminated preparation can only be reported
  // as "no download/extract was needed" when the required artifacts were
  // already present before it started. Nothing in the cache is ever deleted
  // from here.
  const cacheStateBefore = pgDump ? { complete: true } : inspectCacheCompleteness(cacheDir);
  const run = await runOwnedWorker({
    entry: PREPARE_WORKER,
    args,
    budgetMs: Math.max(1, Math.min(budgetMs + 50, Math.floor(deadline.remaining() - closeGraceMs))),
    closeGraceMs,
    shouldCancel,
    label
  });
  if (!run.closeConfirmed) {
    throw new StoreToolError(
      "the PostgreSQL client-tool preparation child did not report a real close; its cache state cannot be confirmed",
      {
        code: "STORE_TOOL_CHILD_UNCONFIRMED",
        closeUnconfirmed: true,
        cacheResidueUnknown: !cacheStateBefore.complete,
        timedOut: run.outcome === "timeout",
        cancelled: run.outcome === "cancel"
      }
    );
  }
  if (run.outcome === "timeout") {
    const error = deadline.expiredError("tools");
    if (!cacheStateBefore.complete) error.cacheResidueUnknown = true;
    throw error;
  }
  if (run.outcome === "cancel") {
    throw new StoreToolError(
      "the PostgreSQL client-tool preparation was cancelled by a termination signal" +
        (cacheStateBefore.complete ? "" : "; the tool cache state cannot be confirmed"),
      { code: "STORE_TOOL_CANCELLED", cancelled: true, cacheResidueUnknown: !cacheStateBefore.complete }
    );
  }
  const summary = parseWorkerSummary(run.stdout);
  if (!summary || summary.ok !== true) {
    throw new StoreToolError(
      (summary && typeof summary.message === "string" && summary.message) ||
        "PostgreSQL client-tool preparation failed",
      {
        code: (summary && summary.code) || "STORE_TOOL_PREPARE_FAILED",
        usage: Boolean(summary && summary.code === "STORE_TOOL_USAGE"),
        timedOut: Boolean(summary && summary.timedOut)
      }
    );
  }
  if (run.code !== 0) {
    throw new StoreToolError(`PostgreSQL client-tool preparation exited with code ${run.code}`, {
      code: "STORE_TOOL_PREPARE_FAILED"
    });
  }
  return {
    mode: summary.mode,
    cacheResidueUnknown: false,
    archiveDigestVerified: Boolean(summary.archiveDigestVerified),
    tools: {
      cacheDir: summary.cacheDir,
      binDir: summary.binDir,
      pgDump: summary.pgDump,
      pgRestore: summary.pgRestore,
      expectedMajor: summary.expectedMajor,
      toolRelease: summary.toolRelease,
      sourceUrl: summary.sourceUrl,
      bytes: summary.archiveBytes,
      sha256: summary.archiveSha256
    },
    versions: summary.versions,
    elapsedMs: summary.elapsedMs
  };
}

async function backupParsed(values, ctx) {
  const deadline = ctx.deadline;
  readBudget(values, "total-timeout-ms", DEFAULT_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS);
  const closeGraceMs = readBudget(values, "close-grace-ms", DEFAULT_CLOSE_GRACE_MS, MAX_CLOSE_GRACE_MS);
  const outFile = values.out;
  const envField = assertEnvRefName(values["database-env"], "database-env");
  const targetUrl = resolveEnvValue(ctx.env, envField, "database-env");
  const connection = connectionFromEnv(ctx.env, "database-env", targetUrl);
  ctx.secrets.push(targetUrl, connection.password);
  if (fs.existsSync(outFile)) {
    throw new StoreToolError("refusing to overwrite the existing file given by --out", {
      code: "STORE_TOOL_REFUSED"
    });
  }

  ctx.assertAlive("tools");
  const prepared = await prepareTools({
    cacheDir: values["cache-dir"],
    pgDump: values["pg-dump"],
    pgRestore: values["pg-restore"],
    deadline,
    closeGraceMs,
    shouldCancel: ctx.shouldCancel,
    label: "store-tools backup preparation"
  });
  const { dumpDatabase } = loadBackupTools();
  ctx.assertAlive("dump");
  let result;
  try {
    result = await dumpDatabase({
      tools: prepared.tools,
      connection,
      outFile,
      timeoutMs: stepBudget(deadline, 300000),
      totalBudgetMs: Math.max(1, Math.floor(deadline.remaining())),
      closeGraceMs,
      shouldCancel: ctx.shouldCancel
    });
  } catch (error) {
    // The helper's reservation error carries the destination's basename; a
    // user-supplied path is never reflected, so it is re-reported safely.
    if (/refusing to overwrite/i.test(String(error && error.message))) {
      throw new StoreToolError("refusing to overwrite the existing file given by --out", {
        code: "STORE_TOOL_REFUSED"
      });
    }
    throw withoutReflectedValues(error, "backup", [outFile, path.basename(outFile)]);
  }
  if (result.cleanupUnconfirmed) {
    // The dump itself is real and is NOT deleted, but the private working
    // directory could not be confirmed cleaned up (review-176): that is
    // reported as a failure instead of a silent, fully clean success.
    throw new StoreToolError(
      "the dump was written but its private working directory could not be confirmed cleaned up",
      {
        code: "STORE_TOOL_CLEANUP_FAILED",
        cleanupFailed: true,
        published: true,
        bytes: result.bytes
      }
    );
  }
  return {
    command: "backup",
    ok: true,
    out: result.outFile,
    bytes: result.bytes,
    fileMode: result.mode,
    databaseEnv: envField,
    pgDumpVersion: prepared.versions.pgDump,
    toolMode: prepared.mode,
    archiveDigestVerified: prepared.archiveDigestVerified,
    cacheResidueUnknown: prepared.cacheResidueUnknown,
    closeGraceMs,
    elapsedMs: Math.round(deadline.budget - deadline.remaining())
  };
}

/* --------------------------------------------------------------- restore ---- */

async function restoreParsed(values, ctx) {
  const deadline = ctx.deadline;
  readBudget(values, "total-timeout-ms", DEFAULT_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS);
  const closeGraceMs = readBudget(values, "close-grace-ms", DEFAULT_CLOSE_GRACE_MS, MAX_CLOSE_GRACE_MS);
  const inFile = values.in;
  if (!fs.existsSync(inFile)) {
    throw new StoreToolError("the backup file given by --in does not exist", { code: "STORE_TOOL_NOT_FOUND" });
  }
  const envField = assertEnvRefName(values["database-env"], "database-env");
  const targetUrl = resolveEnvValue(ctx.env, envField, "database-env");
  const connection = connectionFromEnv(ctx.env, "database-env", targetUrl);
  ctx.secrets.push(targetUrl, connection.password);

  ctx.assertAlive("tools");
  const prepared = await prepareTools({
    cacheDir: values["cache-dir"],
    pgDump: values["pg-dump"],
    pgRestore: values["pg-restore"],
    deadline,
    closeGraceMs,
    shouldCancel: ctx.shouldCancel,
    label: "store-tools restore preparation"
  });
  const { restoreDatabase } = loadBackupTools();
  // The empty-target check and the restore both happen before any store for the
  // restored database exists, so a refused restore cannot fill the target with
  // migrations.
  ctx.assertAlive("restore");
  let result;
  try {
    result = await restoreDatabase({
      tools: prepared.tools,
      connection,
      inFile,
      timeoutMs: stepBudget(deadline, 300000),
      totalBudgetMs: Math.max(1, Math.floor(deadline.remaining())),
      closeGraceMs,
      shouldCancel: ctx.shouldCancel
    });
  } catch (error) {
    throw withoutReflectedValues(error, "restore", [inFile, path.basename(inFile)]);
  }
  return {
    command: "restore",
    ok: true,
    in: result.inFile,
    databaseEnv: envField,
    pgRestoreVersion: prepared.versions.pgRestore,
    toolMode: prepared.mode,
    archiveDigestVerified: prepared.archiveDigestVerified,
    cacheResidueUnknown: prepared.cacheResidueUnknown,
    closeGraceMs,
    elapsedMs: Math.round(deadline.budget - deadline.remaining())
  };
}

function formatSummary(result) {
  const lines = [`store-tools ${result.command}: ok`];
  if (result.command === "migrate") {
    lines.push(`  source: ${result.sourceSqlite}`);
    lines.push(
      `  sourceSha256: db=${result.sourceHashes.before.db} wal=${result.sourceHashes.before.wal || "none"} ` +
        `journal=${result.sourceHashes.before.journal || "none"}; durableUnchanged=${result.sourceHashes.durableUnchanged}`
    );
    lines.push(`  collections: ${result.collections}, records: ${result.records}, snapshotBytes: ${result.snapshotBytes}`);
    lines.push(`  target: schema=${result.schema} (connection from $${result.targetEnv})`);
    lines.push(
      `  keys: target=$${result.targetKeyEnv} source=${result.sourceKeyEnv ? `$${result.sourceKeyEnv}` : "none"} ` +
        `reencrypted=${result.reencrypted}`
    );
    if (result.snapshotOut) lines.push(`  snapshotOut: ${result.snapshotOut} (${result.snapshotOutBytes} bytes)`);
  } else if (result.command === "backup") {
    lines.push(`  out: ${result.out} (${result.bytes} bytes)`);
    lines.push(`  source: connection from $${result.databaseEnv}`);
    lines.push(`  pg_dump: ${result.pgDumpVersion} (${result.toolMode})`);
  } else {
    lines.push(`  in: ${result.in}`);
    lines.push(`  target: connection from $${result.databaseEnv} (must be empty)`);
    lines.push(`  pg_restore: ${result.pgRestoreVersion} (${result.toolMode})`);
  }
  lines.push(`  closeGraceMs: ${result.closeGraceMs}, elapsedMs: ${result.elapsedMs}`);
  return lines.join("\n");
}

async function runCommand(command, argv, ctx) {
  const spec = command === "migrate" ? MIGRATE_SPEC : command === "backup" ? BACKUP_SPEC : command === "restore" ? RESTORE_SPEC : null;
  if (!spec) {
    // The argument is arbitrary user input and is never reflected.
    throw new StoreToolError("Unknown command. Supported commands are: migrate, backup, restore", {
      code: "STORE_TOOL_USAGE",
      usage: true
    });
  }
  const { values } = parseFlags(argv, spec);
  const totalTimeoutMs = readBudget(values, "total-timeout-ms", DEFAULT_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS);
  ctx.deadline = ctx.createDeadline(totalTimeoutMs);
  if (command === "migrate") return migrateParsed(values, ctx);
  if (command === "backup") return backupParsed(values, ctx);
  return restoreParsed(values, ctx);
}

module.exports = {
  BACKUP_SPEC,
  DEFAULT_CLOSE_GRACE_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_RECORDS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  ENVELOPE_SLACK_BYTES,
  MIGRATE_SPEC,
  MAX_CLOSE_GRACE_MS,
  MAX_TOTAL_TIMEOUT_MS,
  RESTORE_SPEC,
  connectionFromEnv,
  formatSummary,
  runCommand,
  sourceHashes,
  durableUnchanged
};
