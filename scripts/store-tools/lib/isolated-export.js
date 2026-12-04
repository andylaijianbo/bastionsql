"use strict";

/**
 * Bounded, isolated child processes and the read-only SQLite export built on
 * them (review-134, review-139).
 *
 * Guarantees this module is responsible for:
 *   - `error` and the REAL `close` of a spawned child are recorded separately,
 *     from the moment of spawn;
 *   - every wait has a referenced bound: the operation budget for the work and a
 *     single, explicitly documented close grace for the wind-down, so no await
 *     can hang on a child that never settles;
 *   - a child is terminated at most once, only that child's own pid is killed,
 *     the helper process must confirm its real close, and the child's real
 *     `close` event — never `exitCode`/stdio state — decides whether the process
 *     ended;
 *   - a private directory created by `mkdtemp` in the OS temp directory is
 *     removed in a `finally` even when the export fails, unless the child's
 *     close could not be confirmed (then it is kept and reported).
 *
 * The read-only export itself cannot be interrupted inside the child: `node:sqlite`
 * is synchronous, so the parent never wraps a synchronous call in
 * `Promise.race`; it kills the owned child and observes the real close instead.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StoreToolError, terminateOwnedChild } = require("./support");

const EXPORT_WORKER = path.resolve(__dirname, "..", "export-worker.js");
const TEMP_PREFIX = "dataapi-store-tools-export-";
const STDOUT_LIMIT_BYTES = 64 * 1024;
const STDERR_LIMIT_BYTES = 16 * 1024;
const CANCEL_POLL_MS = 100;

/** Directories this process created and may therefore delete. */
const ownedTempDirs = new Set();

function createOwnedTempDir() {
  const dir = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX)));
  ownedTempDirs.add(dir);
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  return dir;
}

/**
 * Deletes only a directory this process created with `mkdtemp` directly inside
 * the OS temp directory. Anything else (a replaced path, a link, a directory
 * this run did not create) is refused and left untouched.
 */
function removeOwnedTempDir(dir) {
  const resolved = path.resolve(dir);
  const tempRoot = path.resolve(os.tmpdir());
  if (path.dirname(resolved) !== tempRoot || !path.basename(resolved).startsWith(TEMP_PREFIX)) {
    throw new StoreToolError("refusing to delete a directory this run did not create directly in the OS temp directory", {
      code: "STORE_TOOL_CLEANUP_REFUSED"
    });
  }
  if (!ownedTempDirs.has(resolved)) {
    throw new StoreToolError("refusing to delete a directory that was not created by this run", {
      code: "STORE_TOOL_CLEANUP_REFUSED"
    });
  }
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (stat && stat.isSymbolicLink()) {
    throw new StoreToolError("refusing to delete a directory that was replaced by a link", {
      code: "STORE_TOOL_CLEANUP_REFUSED"
    });
  }
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  ownedTempDirs.delete(resolved);
}

/** Never throws: reports whether the directory is gone and why it is not. */
function tryRemoveOwnedTempDir(dir) {
  try {
    removeOwnedTempDir(dir);
    return { removed: true, tempDir: null, error: null };
  } catch (error) {
    return { removed: false, tempDir: dir, error };
  }
}

/**
 * Spawns a fixed product entry and observes it from spawn time. `error` and the
 * real `close` are stored separately and never conflated.
 */
function spawnObserved(executable, args) {
  const child = spawn(executable, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let closeInfo = null;
  let errorInfo = null;
  let resolveClose;
  let resolveError;
  const closePromise = new Promise((resolve) => {
    resolveClose = resolve;
  });
  const errorPromise = new Promise((resolve) => {
    resolveError = resolve;
  });
  closePromise.catch(() => {});
  errorPromise.catch(() => {});
  child.once("close", (code, signal) => {
    closeInfo = { code, signal };
    resolveClose(closeInfo);
  });
  child.once("error", (error) => {
    errorInfo = error;
    resolveError(error);
  });
  return {
    child,
    closePromise,
    errorPromise,
    get closed() {
      return closeInfo !== null;
    },
    get closeInfo() {
      return closeInfo;
    },
    get errorInfo() {
      return errorInfo;
    }
  };
}

/**
 * Waits for the first of: real close, spawn error, operation deadline, cancel.
 * The timer is always referenced and always fires, so this promise can never
 * outlive its bound — even when the child never emits anything.
 */
async function waitForOutcome(observation, budgetMs, shouldCancel) {
  let timer = null;
  let poll = null;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (kind, detail) => {
        if (settled) return;
        settled = true;
        resolve({ kind, detail });
      };
      timer = setTimeout(() => finish("timeout"), Math.max(1, budgetMs));
      poll = setInterval(() => {
        if (shouldCancel && shouldCancel()) finish("cancel");
      }, CANCEL_POLL_MS);
      observation.closePromise.then(() => finish("closed"));
      observation.errorPromise.then((error) => finish("error", error));
    });
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
  }
}

/** Waits for the already-registered REAL close event, bounded by `timeoutMs`. */
async function waitForRealClose(observation, timeoutMs) {
  if (observation.closed) return true;
  let timer = null;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
      observation.closePromise.then(() => finish(true));
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one owned worker under a bounded budget.
 *
 * `budgetMs` bounds the work; `closeGraceMs` is ONE absolute close grace for the
 * whole wind-down (termination + reaping), never a per-step value that resets
 * between calls. The caller keeps `budgetMs + closeGraceMs` inside the operation
 * deadline.
 */
async function runOwnedWorker({ entry, executable, args, budgetMs, closeGraceMs, shouldCancel, label }) {
  // `entry` is the fixed product entry run by this Node binary; `executable`
  // exists so a real client tool can be probed with the same observation rules.
  const observation = spawnObserved(executable || process.execPath, entry ? [entry, ...args] : args);
  const child = observation.child;
  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  child.stdout.on("data", (chunk) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes <= STDOUT_LIMIT_BYTES) stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
    if (stderrBytes <= STDERR_LIMIT_BYTES) stderr += chunk.toString("utf8");
  });

  let closeConfirmed = false;
  let termination = null;
  const outcome = await waitForOutcome(observation, budgetMs, shouldCancel);
  if (outcome.kind === "closed") {
    closeConfirmed = true;
  } else {
    // One absolute close deadline for the whole wind-down: the helper
    // termination and the real-close wait each receive only what is left, so the
    // grace can never be spent twice. A child that does not close inside that
    // one window is NOT reported as terminated.
    const closeDeadline = performance.now() + closeGraceMs;
    const graceLeft = () => Math.max(1, Math.ceil(closeDeadline - performance.now()));
    termination = await terminateOwnedChild(child, graceLeft());
    closeConfirmed = await waitForRealClose(observation, graceLeft());
  }
  try {
    child.stdout.destroy();
    child.stderr.destroy();
  } catch {
    /* ignore */
  }
  const closeInfo = observation.closeInfo;
  return {
    label,
    outcome: outcome.kind,
    spawnError: observation.errorInfo,
    closeConfirmed,
    termination,
    code: closeInfo ? closeInfo.code : null,
    signal: closeInfo ? closeInfo.signal : null,
    stdout,
    stderr,
    stdoutOverflow: stdoutBytes > STDOUT_LIMIT_BYTES,
    pid: child.pid
  };
}

function parseWorkerSummary(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith("{")) continue;
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* keep looking for the last JSON line */
    }
  }
  return null;
}

/**
 * Runs the read-only SQLite export in its own child.
 *
 * On success the caller receives the private directory, the snapshot file and a
 * `cleanup()` that reports whether the directory is really gone. On any failure
 * the directory is already cleaned up in this function's `finally` (unless the
 * child's close could not be confirmed, in which case it is kept on purpose) and
 * the thrown error carries `cleanup`.
 */
async function runIsolatedExport({ filePath, budgets, deadline, closeGraceMs, shouldCancel, log = () => {} }) {
  const reserve = closeGraceMs;
  const budgetMs = Math.floor(deadline.remaining() - reserve - 100);
  if (budgetMs < 1) throw deadline.expiredError("export");

  const tempDir = createOwnedTempDir();
  const snapshotFile = path.join(tempDir, "snapshot.json");
  let failure = null;
  let closeConfirmed = false;
  let summary = null;

  try {
    const run = await runOwnedWorker({
      entry: EXPORT_WORKER,
      args: [
        "--file",
        filePath,
        "--out",
        snapshotFile,
        "--budget-ms",
        String(budgetMs),
        "--max-records",
        String(budgets.maxTotalRecords),
        "--max-bytes",
        String(budgets.maxBytes)
      ],
      budgetMs: Math.max(1, Math.min(budgetMs + 50, Math.floor(deadline.remaining() - reserve))),
      closeGraceMs: reserve,
      shouldCancel,
      label: "sqlite export"
    });
    closeConfirmed = run.closeConfirmed;
    log(`export: child pid=${run.pid} budget=${budgetMs}ms outcome=${run.outcome} closed=${run.closeConfirmed}`);

    if (!run.closeConfirmed) {
      throw new StoreToolError(
        "the isolated SQLite export child did not report a real close; its private directory was kept",
        {
          code: "STORE_TOOL_CHILD_UNCONFIRMED",
          closeUnconfirmed: true,
          timedOut: run.outcome === "timeout",
          cancelled: run.outcome === "cancel"
        }
      );
    }
    if (run.outcome === "timeout") throw deadline.expiredError("export");
    if (run.outcome === "cancel") {
      throw new StoreToolError("the SQLite export was cancelled by a termination signal", {
        code: "STORE_TOOL_CANCELLED",
        cancelled: true
      });
    }
    if (run.outcome === "error" || run.spawnError) {
      throw new StoreToolError("the isolated SQLite export child could not be started", {
        code: "STORE_TOOL_EXPORT_FAILED",
        cause: run.spawnError
      });
    }
    const parsed = parseWorkerSummary(run.stdout);
    if (!parsed || parsed.ok !== true) {
      const reported = parsed && typeof parsed.message === "string" ? parsed.message : null;
      throw new StoreToolError(reported || "the isolated SQLite export failed", {
        code: (parsed && parsed.code) || "STORE_TOOL_EXPORT_FAILED",
        timedOut: Boolean(parsed && parsed.timedOut)
      });
    }
    if (run.code !== 0) {
      throw new StoreToolError(`the isolated SQLite export exited with code ${run.code}`, {
        code: "STORE_TOOL_EXPORT_FAILED"
      });
    }
    summary = parsed;
  } catch (error) {
    failure = error;
  }

  if (failure) {
    // The child is either confirmed closed (safe to delete) or was never
    // confirmed (keep the directory and say so).
    const cleanup = closeConfirmed
      ? tryRemoveOwnedTempDir(tempDir)
      : { removed: false, tempDir, error: null, closeUnconfirmed: true };
    failure.cleanup = cleanup;
    throw failure;
  }

  return {
    tempDir,
    snapshotFile,
    summary,
    /** Reports the truth: `removed: false` is surfaced, never swallowed. */
    cleanup: () => tryRemoveOwnedTempDir(tempDir)
  };
}

module.exports = {
  EXPORT_WORKER,
  TEMP_PREFIX,
  createOwnedTempDir,
  parseWorkerSummary,
  removeOwnedTempDir,
  runIsolatedExport,
  runOwnedWorker,
  tryRemoveOwnedTempDir
};
