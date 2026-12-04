"use strict";

/**
 * Shared helpers for the store-tools test suites.
 *
 * These are new files inside the review-137 file boundary; the frozen shared
 * harness (`tests/integration/helpers`, `scripts/lib`) is only reused, never
 * modified.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const CLI = path.join(ROOT, "scripts", "store-tools", "store-tools.js");
const { createSqliteStore } = require(path.join(ROOT, "src", "server", "store", "sqlite"));
const { seed } = require(path.join(ROOT, "tests", "store-snapshot", "snapshot-contract"));

const DEFAULT_RUN_TIMEOUT_MS = 120000;

/**
 * Spawns the real CLI. `close` is observed from the moment of spawn, so the
 * caller always receives the real settlement (exit plus drained stdio) even
 * when the child exits immediately.
 */
async function runStoreTools(args, options = {}) {
  const preload = options.preload ? ["-r", options.preload] : [];
  const child = spawn(process.execPath, [...preload, CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...(options.env || {}) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  // `error` and the REAL `close` are observed separately, from spawn time
  // (review-139/156). The real close is cached, so a wait that starts late never
  // misses it.
  let closeInfo = null;
  let spawnError = null;
  let resolveClose;
  const closePromise = new Promise((resolve) => {
    resolveClose = resolve;
  });
  closePromise.catch(() => {});
  child.once("close", (code, signal) => {
    closeInfo = { code, signal };
    resolveClose(closeInfo);
  });
  const errorPromise = new Promise((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
      resolve(error);
    });
  });
  errorPromise.catch(() => {});

  const started = Date.now();
  const timeoutMs = options.timeoutMs || DEFAULT_RUN_TIMEOUT_MS;
  const closeGraceMs = options.closeGraceMs || 10000;
  let timedOut = false;
  let timer = null;
  try {
    const outcome = await Promise.race([
      closePromise.then(() => ({ kind: "close" })),
      errorPromise.then(() => ({ kind: "error" })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
      })
    ]);
    if (outcome.kind !== "close") {
      // ONE absolute close grace for the whole wind-down: the bounded
      // termination (including the auxiliary killer's real close) and the real
      // close wait each receive only what is left of it (review-156).
      if (outcome.kind === "timeout") timedOut = true;
      const closeDeadline = performance.now() + closeGraceMs;
      const graceLeft = () => Math.max(1, Math.ceil(closeDeadline - performance.now()));
      await terminateStoreToolsChild(child, graceLeft);
      if (!(await waitForRealClose(child, closeInfo, graceLeft))) {
        throw new Error(
          `runStoreTools: the CLI child did not report a real close (spawnFailed=${Boolean(spawnError)})`
        );
      }
    }
  } finally {
    clearTimeout(timer);
  }
  if (spawnError) {
    // A CLI that never started must never look like an ordinary negative.
    throw new Error(`runStoreTools: the CLI child could not be started (${spawnError.code || spawnError.message})`);
  }
  if (timedOut) {
    // A test-budget timeout must fail loudly: an ordinary negative assertion
    // (`code !== 0`) could otherwise swallow it as a legitimate refusal.
    const error = new Error(`runStoreTools: the CLI exceeded its ${timeoutMs} ms test budget`);
    error.timedOut = true;
    error.closeConfirmed = true;
    throw error;
  }
  try {
    child.stdout.destroy();
    child.stderr.destroy();
  } catch {
    /* ignore */
  }

  const json = parseSummary(stdout);
  return {
    outcome: closeInfo ? { kind: "close", ...closeInfo } : { kind: "timeout" },
    code: closeInfo ? closeInfo.code : null,
    signal: closeInfo ? closeInfo.signal : null,
    stdout,
    stderr,
    json,
    timedOut,
    closeConfirmed: true,
    elapsedMs: Date.now() - started
  };
}

/**
 * Bounded, no-tree termination of the one CLI child this helper owns. The
 * auxiliary killer is observed for its REAL close; an `error` event is not a
 * close and never resolves the wait as one. `graceLeft` is the caller's
 * remaining share of ONE absolute close grace.
 */
async function terminateStoreToolsChild(child, graceLeft) {
  const { spawn: spawnKiller } = require("node:child_process");
  if (process.platform !== "win32") {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const killer = spawnKiller("taskkill", ["/pid", String(child.pid), "/f"], { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve();
    }, Math.max(200, Math.min(graceLeft(), 10000)));
    killer.once("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
    // An async spawn error always has a listener (never an uncaught event) and
    // resolves as an unconfirmed kill, not as a close.
    killer.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Waits for the already-observed real close, bounded by the close grace. */
async function waitForRealClose(child, closeInfo, graceLeft) {
  if (closeInfo) return true;
  let timer = null;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      timer = setTimeout(() => finish(false), Math.max(1, graceLeft()));
      child.once("close", () => finish(true));
    });
  } finally {
    clearTimeout(timer);
  }
}

function parseSummary(stdout) {
  const lines = String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith("{")) continue;
    try {
      return JSON.parse(lines[index]);
    } catch {
      /* keep looking */
    }
  }
  return null;
}

const tempDirs = [];

function makeTempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dataapi-store-tools-${label}-`));
  tempDirs.push(dir);
  return dir;
}

/**
 * Removes every directory this run created. A failure is NOT swallowed: it is
 * printed and returned so a suite can fail on it (review-156).
 */
function cleanupTempDirs() {
  const failures = [];
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) {
      failures.push({ dir, error });
      console.error(`[store-tools] failed to remove its own temporary directory: ${error && error.message}`);
    }
  }
  return failures;
}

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

function durableUnchanged(before, after) {
  return before.db === after.db && before.wal === after.wal && before.journal === after.journal;
}

/** Settles a WAL database to DELETE journalling so a lock test is deterministic. */
function settleToDeleteJournal(file) {
  const quiesce = new DatabaseSync(file);
  try {
    quiesce.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    quiesce.exec("PRAGMA journal_mode = DELETE");
  } finally {
    quiesce.close();
  }
}

/**
 * Real on-disk SQLite source with the official 13 collections and >100 history
 * rows, written under an explicit instance key.
 */
async function makeSqliteSource(label, sourceKey, { settled = true } = {}) {
  const dir = makeTempDir(label);
  const file = path.join(dir, "source.sqlite");
  const store = createSqliteStore(file, { secretKey: sourceKey });
  try {
    await seed(store);
  } finally {
    await store.close();
  }
  if (settled) settleToDeleteJournal(file);
  return { dir, file, hashes: sourceHashes(file) };
}

async function tableNames(connection, schema) {
  const { Pool } = require("pg");
  const { pgClientConfig } = require("../../integration/helpers/postgres");
  const pool = new Pool(pgClientConfig(connection, { max: 2 }));
  try {
    const result = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
      [schema]
    );
    return result.rows.map((row) => row.table_name);
  } finally {
    await pool.end();
  }
}

module.exports = {
  CLI,
  ROOT,
  cleanupTempDirs,
  durableUnchanged,
  hashOf,
  makeSqliteSource,
  makeTempDir,
  parseSummary,
  runStoreTools,
  settleToDeleteJournal,
  sourceHashes,
  tableNames
};
