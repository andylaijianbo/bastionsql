#!/usr/bin/env node
"use strict";

/**
 * Isolated read-only SQLite export worker (review-134).
 *
 * This is the ONLY entry the store tools spawn. It runs the accepted
 * `exportSqliteSnapshotReadOnly` function, writes the snapshot to a private file
 * and reports counts only. It never prints snapshot content, never decrypts a
 * connection and never touches the target store: a native SQLite statement that
 * blocks cannot be interrupted in-process, so the caller kills this child and
 * observes the real close instead of pretending a synchronous call was bounded.
 *
 * Arguments (all required except the budgets):
 *   --file <sqlite path>   read-only source, never upgraded
 *   --out <snapshot path>  exclusive create inside a caller-owned 0700 directory
 *   --budget-ms <n>        this child's own read-only export budget
 *   --max-records <n>      optional shared record budget
 *   --max-bytes <n>        optional shared byte budget
 */

const fs = require("node:fs");
const crypto = require("node:crypto");
const { exportSqliteSnapshotReadOnly } = require("../../src/server/store/sqlite");
const { COLLECTIONS } = require("../../src/server/store/snapshot");
const { parseFlags, readBudget, StoreToolError } = require("./lib/support");

const MAX_BUDGET_MS = 60 * 60 * 1000;
const MAX_RECORDS = 10000000;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const STDERR_LIMIT = 4096;

function writeSummary(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    /* a closed stdout must never change the outcome */
  }
}

/**
 * sha256 of one file, or null when it does not exist. This runs INSIDE the
 * isolated child, so a large synchronous read is still bounded from the
 * caller's point of view: the parent can terminate this child and observe the
 * real close.
 */
function fileSha256(file) {
  return fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
}

function sourceHashes(file) {
  return {
    db: fileSha256(file),
    wal: fileSha256(`${file}-wal`),
    shm: fileSha256(`${file}-shm`),
    journal: fileSha256(`${file}-journal`)
  };
}

function fail(error) {
  const timedOut = Boolean(error && error.timedOut);
  const cancelled = Boolean(error && error.cancelled);
  const message = error && error.message ? String(error.message) : "read-only SQLite export failed";
  writeSummary({
    ok: false,
    code: (error && error.code) || (timedOut ? "STORE_TOOL_TIMEOUT" : "STORE_TOOL_EXPORT_FAILED"),
    timedOut,
    cancelled,
    message: message.length > STDERR_LIMIT ? `${message.slice(0, STDERR_LIMIT)}...` : message
  });
  process.exitCode = 1;
}

function main(argv) {
  const { values } = parseFlags(argv, {
    value: ["file", "out", "budget-ms", "max-records", "max-bytes"],
    required: ["file", "out", "budget-ms"]
  });
  const filePath = values.file;
  const outFile = values.out;
  const budgetMs = readBudget(values, "budget-ms", undefined, MAX_BUDGET_MS);
  const options = { totalTimeoutMs: budgetMs };
  if ("max-records" in values) options.maxTotalRecords = readBudget(values, "max-records", undefined, MAX_RECORDS);
  if ("max-bytes" in values) options.maxBytes = readBudget(values, "max-bytes", undefined, MAX_BYTES);

  // Refused before the source is opened: an existing destination must never be
  // overwritten, and a destination outside the caller's private directory is a
  // programming error, not a retry.
  const handle = fs.openSync(outFile, "wx", 0o600);
  let wrote = false;
  try {
    const before = sourceHashes(filePath);
    const snapshot = exportSqliteSnapshotReadOnly(filePath, options);
    const body = Buffer.from(JSON.stringify(snapshot), "utf8");
    // Write through the already-reserved descriptor: `writeFileSync` loops over
    // partial writes and does not close a caller-owned descriptor.
    fs.writeFileSync(handle, body);
    wrote = true;
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    let mode = 0o600;
    try {
      fs.chmodSync(outFile, 0o600);
      mode = fs.statSync(outFile).mode & 0o777;
    } catch {
      /* best effort on platforms without POSIX modes */
    }
    const collectionRecords = {};
    for (const name of COLLECTIONS) collectionRecords[name] = snapshot.collections[name].length;
    let records = 0;
    for (const name of COLLECTIONS) records += collectionRecords[name];
    writeSummary({
      ok: true,
      snapshotVersion: snapshot.snapshotVersion,
      exportedAt: snapshot.exportedAt,
      records,
      bytes: body.length,
      sha256: crypto.createHash("sha256").update(body).digest("hex"),
      collectionRecords,
      sourceHashesBefore: before,
      fileMode: mode
    });
    return;
  } catch (error) {
    try {
      fs.closeSync(handle);
    } catch {
      /* already closed */
    }
    if (!wrote) {
      // Only a file this run created with `wx` and never finished writing.
      try {
        fs.rmSync(outFile, { force: true });
      } catch {
        /* the caller still owns the private directory */
      }
    }
    throw error;
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    const wrapped = error instanceof Error ? error : new StoreToolError(String(error));
    fail(wrapped);
  }
}

module.exports = { main };
