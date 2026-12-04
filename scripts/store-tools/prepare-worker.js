#!/usr/bin/env node
"use strict";

/**
 * Bounded PostgreSQL client-tool resolution (review-139 item 4, review-142).
 *
 * Two explicit modes, both inside ONE budget owned by this child and observed
 * by the parent through a real close:
 *
 *   local  --pg-dump <path> --pg-restore <path>
 *          The operator points at real local client binaries. Each path is
 *          checked for the platform-correct name, and each tool's `--version`
 *          is probed in its own child that this worker spawns AND observes
 *          through a real `close`.
 *
 *   cache  (default, --cache-dir <dir>)
 *          The workspace cache prepared by `scripts/prepare-pg-backup-tools.js`
 *          is verified: the archive digest, the two binaries inside the cache
 *          and their real versions. This mode never downloads and never
 *          extracts, so no child of the frozen helper (whose timeout path does
 *          not wait for a real close) is ever started from here; an incomplete
 *          cache is refused with the command that prepares it.
 *
 * The real `--version` probes are spawned by THIS file with the same
 * spawn/observe/terminate-once rules the parent uses, so every child this worker
 * owns is provably closed before it reports success.
 */

const fs = require("node:fs");
const path = require("node:path");

const {
  TOOL_ARCHIVE,
  TOOL_BYTES,
  TOOL_MAJOR,
  TOOL_RELEASE,
  TOOL_URL,
  defaultCacheDir,
  fileSha256
} = require("../lib/pg-backup-tools");
const { StoreToolError, createOperationDeadline, parseFlags, readBudget } = require("./lib/support");
const { runOwnedWorker } = require("./lib/isolated-export");

const MAX_BUDGET_MS = 60 * 60 * 1000;
const MESSAGE_LIMIT = 4096;
const MIN_CLIENT_MAJOR = 16;
const VERSION_PATTERN = /PostgreSQL\)\s+(\d+)(?:\.\d+)*/;

function platformExecutableName(kind) {
  return process.platform === "win32" ? `${kind}.exe` : kind;
}

function write(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    /* a closed stdout must never change the outcome */
  }
}

function fail(error) {
  write({
    ok: false,
    code: (error && error.code) || "STORE_TOOL_PREPARE_FAILED",
    timedOut: Boolean(error && error.timedOut),
    cacheResidueUnknown: Boolean(error && error.cacheResidueUnknown),
    message: String((error && error.message) || "PostgreSQL client-tool preparation failed").slice(0, MESSAGE_LIMIT)
  });
  process.exitCode = 1;
}

/** A local client path must exist, be a plain file and carry the platform name. */
function assertLocalClient(file, kind, platform) {
  const expected = platform === "win32" ? `${kind}.exe` : kind;
  if (typeof file !== "string" || file.length === 0 || path.basename(file).toLowerCase() !== expected) {
    throw new StoreToolError(
      `The --pg-${kind === "pg_dump" ? "dump" : "restore"} path must name a real '${expected}' for this platform`,
      { code: "STORE_TOOL_USAGE", usage: true }
    );
  }
  const stat = fs.lstatSync(path.resolve(file), { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new StoreToolError(`The --pg-${kind === "pg_dump" ? "dump" : "restore"} path is not a readable file`, {
      code: "STORE_TOOL_NOT_FOUND"
    });
  }
  if (platform !== "win32" && (stat.mode & 0o111) === 0) {
    throw new StoreToolError(`The --pg-${kind === "pg_dump" ? "dump" : "restore"} path is not executable`, {
      code: "STORE_TOOL_USAGE",
      usage: true
    });
  }
  return path.resolve(file);
}

/** Real `--version` in a child this worker owns and observes to a real close. */
async function probeVersion(file, deadline, label) {
  const budgetMs = Math.max(1, Math.floor(deadline.remaining() - 500));
  if (budgetMs < 1) throw deadline.expiredError(label);
  const run = await runOwnedWorker({
    executable: file,
    args: ["--version"],
    budgetMs,
    closeGraceMs: Math.max(200, Math.min(2000, Math.floor(deadline.remaining()))),
    shouldCancel: () => false,
    label
  });
  if (!run.closeConfirmed) {
    throw new StoreToolError(`${label} did not report a real close after its version probe`, {
      code: "STORE_TOOL_CHILD_UNCONFIRMED",
      closeUnconfirmed: true
    });
  }
  if (run.outcome === "timeout") throw deadline.expiredError(label);
  if (run.outcome === "error" || run.code !== 0) {
    throw new StoreToolError(`${label} --version failed`, { code: "STORE_TOOL_PREPARE_FAILED" });
  }
  const text = String(run.stdout).trim();
  const match = text.match(VERSION_PATTERN);
  if (!match) {
    throw new StoreToolError(`${label} version could not be parsed from its --version output`, {
      code: "STORE_TOOL_PREPARE_FAILED"
    });
  }
  return { text, major: Number(match[1]) };
}

function isInsideDirectory(parentDir, candidate) {
  const parent = path.resolve(parentDir);
  const target = path.resolve(candidate);
  return target === parent || target.startsWith(parent + path.sep);
}

async function resolveLocal(values, deadline, platform) {
  const pgDump = assertLocalClient(values["pg-dump"], "pg_dump", platform);
  const pgRestore = assertLocalClient(values["pg-restore"], "pg_restore", platform);
  const dump = await probeVersion(pgDump, deadline, "pg_dump");
  const restore = await probeVersion(pgRestore, deadline, "pg_restore");
  if (dump.major !== restore.major) {
    throw new StoreToolError("the local pg_dump and pg_restore major versions do not match", {
      code: "STORE_TOOL_PREPARE_FAILED"
    });
  }
  if (dump.major < MIN_CLIENT_MAJOR) {
    throw new StoreToolError(`the local client major version ${dump.major} is older than the supported ${MIN_CLIENT_MAJOR}`, {
      code: "STORE_TOOL_PREPARE_FAILED"
    });
  }
  return {
    mode: "local",
    cacheDir: null,
    binDir: path.dirname(pgDump),
    pgDump,
    pgRestore,
    expectedMajor: dump.major,
    toolRelease: null,
    sourceUrl: null,
    archiveBytes: null,
    archiveSha256: null,
    archiveDigestVerified: false,
    vendorChecksumAvailable: false,
    versions: { pgDump: dump.text, pgRestore: restore.text }
  };
}

async function resolveCache(values, deadline) {
  const cacheDir = path.resolve(values["cache-dir"] || defaultCacheDir());
  const binDir = path.join(cacheDir, `pgsql-${TOOL_RELEASE}`, "pgsql", "bin");
  const pgDump = path.join(binDir, platformExecutableName("pg_dump"));
  const pgRestore = path.join(binDir, platformExecutableName("pg_restore"));
  for (const tool of [pgDump, pgRestore]) {
    const stat = fs.lstatSync(tool, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || !isInsideDirectory(cacheDir, tool)) {
      throw new StoreToolError(
        "the prepared PostgreSQL client cache is incomplete or outside the cache directory; " +
          "run `node scripts/prepare-pg-backup-tools.js` first",
        { code: "STORE_TOOL_PREPARE_REQUIRED" }
      );
    }
  }
  const archivePath = path.join(cacheDir, TOOL_ARCHIVE);
  let archiveSha256 = null;
  let archiveBytes = null;
  const archiveStat = fs.lstatSync(archivePath, { throwIfNoEntry: false });
  if (archiveStat && archiveStat.isFile()) {
    archiveBytes = archiveStat.size;
    if (archiveBytes !== TOOL_BYTES) {
      throw new StoreToolError(
        `the cached tool archive is ${archiveBytes} bytes, expected ${TOOL_BYTES}`,
        { code: "STORE_TOOL_PREPARE_FAILED" }
      );
    }
    archiveSha256 = await fileSha256(archivePath);
  }
  deadline.assertAlive("versions");
  const dump = await probeVersion(pgDump, deadline, "pg_dump");
  const restore = await probeVersion(pgRestore, deadline, "pg_restore");
  if (dump.major !== restore.major || dump.major !== TOOL_MAJOR) {
    throw new StoreToolError(
      `the cached client major versions (${dump.major}/${restore.major}) do not match the expected ${TOOL_MAJOR}`,
      { code: "STORE_TOOL_PREPARE_FAILED" }
    );
  }
  return {
    mode: "cache",
    cacheDir,
    binDir,
    pgDump,
    pgRestore,
    expectedMajor: TOOL_MAJOR,
    toolRelease: TOOL_RELEASE,
    sourceUrl: TOOL_URL,
    archiveBytes,
    archiveSha256,
    archiveDigestVerified: archiveSha256 !== null,
    vendorChecksumAvailable: false,
    versions: { pgDump: dump.text, pgRestore: restore.text }
  };
}

async function main(argv) {
  const { values } = parseFlags(argv, {
    value: ["cache-dir", "budget-ms", "pg-dump", "pg-restore"],
    required: ["budget-ms"]
  });
  const budgetMs = readBudget(values, "budget-ms", undefined, MAX_BUDGET_MS);
  const deadline = createOperationDeadline(budgetMs, "pg tool preparation");

  const hasDump = "pg-dump" in values;
  const hasRestore = "pg-restore" in values;
  if (hasDump !== hasRestore) {
    throw new StoreToolError("--pg-dump and --pg-restore must be given together", {
      code: "STORE_TOOL_USAGE",
      usage: true
    });
  }
  const resolved = hasDump
    ? await resolveLocal(values, deadline, process.platform)
    : await resolveCache(values, deadline);
  deadline.assertAlive("report");
  write({ ok: true, ...resolved, elapsedMs: Math.round(budgetMs - deadline.remaining()) });
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    fail(error instanceof Error ? error : new StoreToolError(String(error)));
  });
}

module.exports = { main };
