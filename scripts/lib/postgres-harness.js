"use strict";

/**
 * Shared harness for running real PostgreSQL integration tests.
 *
 * Modes:
 *  - "external": the caller provides DATAAPI_TEST_PG_URL (CI service container, local install).
 *  - "embedded": this module starts a real PostgreSQL cluster from the
 *    `embedded-postgres` devDependency on a free loopback port and a temporary
 *    data directory, then tears everything down afterwards.
 *
 * Reused by `scripts/run-pg-tests.js`, by tests/integration, and by future
 * store-contract suites. No mocks and no in-memory substitutes: every helper
 * talks to real PostgreSQL binaries.
 *
 * Ownership and exit rules:
 *  - The unique temporary data directory identifies the instance. Owned child
 *    processes are the ones this process spawned whose arguments reference that
 *    directory, so two instances in one process never affect each other.
 *  - Every helper (taskkill, process enumeration) is bounded and fully reaped: no
 *    helper is left running with open pipes, and stdio handles are closed before
 *    teardown reports success.
 *  - Teardown waits for the owned ChildProcess `close` event (exit plus closed
 *    stdio), not merely for the PID to disappear, so the event loop can drain.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const TEST_PG_URL_ENV = "DATAAPI_TEST_PG_URL";
const TEST_PG_VERSION_ENV = "DATAAPI_TEST_PG_VERSION";
const EMBEDDED_DEFAULT_USER = "postgres";
const EMBEDDED_DEFAULT_DATABASE = "dataapi_test";
const EMBEDDED_TEMP_PREFIX = "dataapi-pg-test-";
const DEFAULT_CLEANUP_TIMEOUT_MS = 15000;
const DEFAULT_STARTUP_TIMEOUT_MS = 120000;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const HELPER_TIMEOUT_MS = 15000;
const EMBEDDED_PROCESS_NAMES = ["postgres", "initdb", "pg_ctl"];

/** Directories created by this process and therefore safe to delete. */
const ownedTempDirs = new Set();

/**
 * Children this process spawned from the embedded PostgreSQL binaries, together
 * with their arguments. Ownership is decided per instance by matching the unique
 * data directory inside those arguments.
 */
const trackedChildren = [];

/**
 * Children whose `close` event we observed. Node 22 has no public/internal
 * `_closed` flag, so the close state is recorded here when we subscribe in time.
 * When we attach too late (the process already exited), `isChildClosed` falls back
 * to "exit recorded AND every stdio stream finished or destroyed" — never to the
 * exit code alone.
 */
const closedChildren = new WeakSet();

let windowsHidePatched = false;

/**
 * embedded-postgres spawns initdb / postgres / taskkill without windowsHide, which
 * can flash console windows on Windows. Patch the first-import bindings so every
 * child process is created hidden, and remember PG children for owned teardown.
 */
function applyWindowsHidePatch() {
  if (windowsHidePatched) return;
  windowsHidePatched = true;

  const childProcess = require("node:child_process");

  const patchSpawnLike = (name) => {
    const original = childProcess[name];
    if (typeof original !== "function") return;
    childProcess[name] = function patchedSpawnLike(...args) {
      const options = args[2];
      if (options === undefined) args[2] = { windowsHide: true };
      else if (options && typeof options === "object") args[2] = { ...options, windowsHide: true };
      const child = original.apply(this, args);
      if (child && typeof child.once === "function" && isEmbeddedPostgresBinary(args[0])) {
        trackedChildren.push({ child, spawnargs: Array.isArray(args[1]) ? args[1] : [] });
        markChildClose(child);
      }
      return child;
    };
  };

  const patchExecLike = (name) => {
    const original = childProcess[name];
    if (typeof original !== "function") return;
    childProcess[name] = function patchedExecLike(...args) {
      const options = args[1];
      if (options === undefined) args[1] = { windowsHide: true };
      else if (options && typeof options === "object") args[1] = { ...options, windowsHide: true };
      return original.apply(this, args);
    };
  };

  patchSpawnLike("spawn");
  patchSpawnLike("spawnSync");
  patchExecLike("exec");
  patchExecLike("execSync");
}

function isEmbeddedPostgresBinary(spawnFile) {
  if (typeof spawnFile !== "string") return false;
  const normalized = spawnFile.replace(/\\/g, "/").toLowerCase();
  return normalized.includes("@embedded-postgres") && normalized.includes("/bin/");
}

/** Record the ChildProcess `close` event (exit plus closed stdio) reliably. */
function markChildClose(child) {
  if (!child || typeof child.once !== "function") return child;
  if (closedChildren.has(child)) return child;
  child.once("close", () => {
    closedChildren.add(child);
  });
  return child;
}

/** Children spawned for this instance: their arguments reference its data directory. */
function ownedChildrenFor(tempDir) {
  const marker = path.resolve(tempDir).toLowerCase();
  return trackedChildren.filter(
    (entry) => entry.spawnargs.some((arg) => typeof arg === "string" && arg.toLowerCase().includes(marker))
  );
}

function isChildClosed(child) {
  if (!child) return true;
  if (closedChildren.has(child)) return true;
  // Late subscription fallback: exit must be recorded AND the stdio pipes must
  // actually be finished or destroyed. The exit code alone is not enough.
  if (!isChildExited(child)) return false;
  return childStdioReleased(child);
}

function isChildExited(child) {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  );
}

function childStdioReleased(child) {
  const streams = [child.stdin, child.stdout, child.stderr].filter(Boolean);
  if (streams.length === 0) return true;
  return streams.every((stream) => stream.destroyed === true || stream.readableEnded === true || stream.writableEnded === true);
}

/**
 * Release the stdio handles of an owned child. Necessary because embedded-postgres
 * spawns postgres with default pipes: if a grandchild inherited one end, the read
 * end stays open and the event loop would never drain even after the process died.
 */
function releaseChildStreams(child) {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (stream && typeof stream.destroy === "function" && !stream.destroyed) {
      try {
        stream.destroy();
      } catch {
        /* already torn down */
      }
    }
  }
}

/** Wait for the ChildProcess `close` event (exit plus closed stdio), bounded. */
async function waitForChildClose(child, timeoutMs) {
  if (isChildClosed(child)) return Promise.resolve(true);
  markChildClose(child);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isChildClosed(child)) return true;
    await delay(50);
  }
  return isChildClosed(child);
}

/** Bounded, synchronous taskkill: no helper process is left behind and no pipes linger. */
function runTaskkillSync(pid, timeoutMs) {
  const { spawnSync } = require("node:child_process");
  return spawnSync("taskkill", ["/pid", String(pid), "/f", "/t"], {
    windowsHide: true,
    stdio: "ignore",
    timeout: Math.max(1000, Math.min(timeoutMs, HELPER_TIMEOUT_MS))
  });
}

function redactPostgresUrl(url) {
  if (!url) return "<empty>";
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return "<unparsable connection url>";
  }
}

function parsePostgresUrl(url) {
  const parsed = new URL(url);
  const sslParam = parsed.searchParams.get("ssl") || parsed.searchParams.get("sslmode");
  return {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 5432,
    database: parsed.pathname.replace(/^\//, ""),
    user: parsed.username ? decodeURIComponent(parsed.username) : "",
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
    ssl: sslParam === "true" || sslParam === "require" ? true : undefined
  };
}

function isInsideDirectory(parentDir, candidate) {
  const parent = path.resolve(parentDir);
  const candidatePath = path.resolve(candidate);
  return candidatePath === parent || candidatePath.startsWith(parent + path.sep);
}

/**
 * Deletion guard: the target must be a directory created by this process, must
 * not be the temp root itself, and must still resolve inside the temp root.
 */
function assertRemovableTempDir(targetDir) {
  const resolved = path.resolve(targetDir);
  const tempRoot = path.resolve(os.tmpdir());
  if (resolved === tempRoot || !isInsideDirectory(tempRoot, resolved)) {
    throw new Error(`Refusing to delete '${resolved}': it is not inside the OS temp directory '${tempRoot}'`);
  }
  if (!ownedTempDirs.has(resolved)) {
    throw new Error(`Refusing to delete '${resolved}': it was not created by this test run`);
  }
  return resolved;
}

function listOwnedTempDirs() {
  return [...ownedTempDirs];
}

function removeTempDir(tempDir) {
  const safeDir = assertRemovableTempDir(tempDir);
  if (fs.existsSync(safeDir)) {
    fs.rmSync(safeDir, { recursive: true, force: true });
  }
  // Only drop ownership once the directory is really gone, so a failed deletion
  // stays visible to callers and can be retried.
  ownedTempDirs.delete(safeDir);
  return true;
}

async function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => {
        if (!port) reject(new Error("Could not allocate a free loopback port"));
        else resolve(port);
      });
    });
  });
}

function buildConnectionUrl({ user, password, host, port, database }) {
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Bounded wait that always leaves the event loop clean once it settles. */
function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** embedded-postgres sometimes rejects without a value; never assume an Error. */
function describeError(error) {
  if (error instanceof Error) return error.message;
  if (error === undefined) return "unknown error (rejected without a reason)";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function validatePositiveInteger(value, name) {
  if (value === undefined || value === null) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive finite integer (received ${JSON.stringify(value)})`);
  }
  return parsed;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(100);
  }
  return !isPidAlive(pid);
}

/** Last-resort termination of one owned process tree. Fully bounded. */
async function forceKillProcessTree(pid, timeoutMs) {
  if (!pid || !isPidAlive(pid)) return true;
  if (process.platform === "win32") {
    runTaskkillSync(pid, timeoutMs);
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  return waitForPidExit(pid, timeoutMs);
}

function clusterPid(cluster) {
  return cluster && cluster.process && cluster.process.pid ? cluster.process.pid : null;
}

/**
 * Liveness for our own cluster. On Windows a child PID may still look alive after
 * the process exited because Node keeps a handle until it is reaped, so the
 * ChildProcess exit state is authoritative for our own child.
 */
function clusterProcessAlive(cluster, pid) {
  const proc = cluster && cluster.process;
  if (proc) {
    if (proc.exitCode !== null && proc.exitCode !== undefined) return false;
    if (proc.signalCode !== null && proc.signalCode !== undefined) return false;
  }
  return pid ? isPidAlive(pid) : false;
}

/**
 * Harness-owned stop for the server process. It does not use
 * embedded-postgres' own stop(): that implementation spawns an unmanaged taskkill
 * helper (reference dropped, default pipes unconsumed) and only waits for `exit`.
 * Here the helper is bounded, the `close` event is awaited, and stdio handles are
 * released so the event loop can drain.
 */
async function stopClusterProcess(cluster, timeoutMs) {
  const proc = cluster && cluster.process;
  const pid = clusterPid(cluster);
  if (!proc || !pid) return true;
  markChildClose(proc);

  if (!isChildClosed(proc)) {
    if (process.platform === "win32") {
      runTaskkillSync(pid, timeoutMs);
    } else {
      try {
        process.kill(pid, "SIGINT");
      } catch {
        /* already gone */
      }
    }
  }

  let closed = await waitForChildClose(proc, timeoutMs);
  if (!closed) {
    if (process.platform === "win32") {
      runTaskkillSync(pid, timeoutMs);
    } else {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    closed = await waitForChildClose(proc, Math.min(timeoutMs, 5000));
  }

  // Always release the read ends: a grandchild may still hold the write end.
  releaseChildStreams(proc);
  return closed || isChildClosed(proc);
}

/**
 * Teardown adapters are resolved lazily so injected test doubles can be changed
 * between stop() attempts (e.g. to simulate an unkillable process, then retry).
 */
function resolveAdapters(injected = {}, cleanupTimeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS) {
  return {
    isAlive: (pid, cluster) =>
      (injected.isAlive || ((targetPid, targetCluster) => clusterProcessAlive(targetCluster, targetPid)))(pid, cluster),
    killTree: (pid, timeoutMs) => (injected.killTree || forceKillProcessTree)(pid, timeoutMs),
    stopCluster: (cluster) => (injected.stopCluster || ((target) => stopClusterProcess(target, cleanupTimeoutMs)))(cluster),
    findOwnedProcessIds: (tempDir, timeoutMs) =>
      (injected.findOwnedProcessIds || findOwnedProcessIds)(tempDir, timeoutMs)
  };
}

function makeCancellationError(phase) {
  const error = new Error(`embedded PostgreSQL startup cancelled before ${phase}`);
  error.cancelled = true;
  return error;
}

/**
 * embedded-postgres registers `async-exit-hook` listeners that clash with a
 * deterministic test runner:
 *  - its `beforeExit` listener calls process.exit(0), masking any nonzero exit
 *    code (a failing suite would look successful);
 *  - its `exit` listener invokes the async graceful shutdown synchronously and
 *    throws "done is not a function";
 *  - its SIGINT/SIGTERM listeners call process.exit before our own cleanup runs.
 *
 * The caller owns teardown, so those listeners are removed as soon as the module
 * is loaded. This does not affect any other process.
 */
function releaseEmbeddedExitHooks() {
  try {
    const asyncExitHook = require("async-exit-hook");
    if (typeof asyncExitHook.unhookEvent !== "function") return;
    for (const event of ["exit", "beforeExit", "SIGHUP", "SIGINT", "SIGTERM", "SIGBREAK"]) {
      asyncExitHook.unhookEvent(event);
    }
  } catch {
    /* optional transitive dependency is absent: nothing to release */
  }
}

/**
 * Complete positive integer PID, or null. `parseInt` alone would accept partial
 * input such as "123junk", which must never be read as a real process id.
 */
function parseEnumerationPid(text) {
  const trimmed = String(text === undefined || text === null ? "" : text).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Only a clean, complete helper result proves that no owned process exists. A
 * spawn error (including ETIMEDOUT), a terminating signal or a nonzero status
 * means the process state is unknown, so callers must keep the directory and
 * ownership for a retry. Partial stdout is never used to infer completion.
 */
function assertEnumerationCompleted(result) {
  if (result.error) {
    throw new Error(`could not enumerate owned PostgreSQL processes: ${result.error.message}`);
  }
  if (result.signal) {
    throw new Error(`could not enumerate owned PostgreSQL processes: helper was terminated by ${result.signal}`);
  }
  if (result.status !== 0) {
    throw new Error(`could not enumerate owned PostgreSQL processes: helper exited with status ${result.status}`);
  }
}

/** Every non-empty Windows helper line must be a complete positive integer PID. */
function parseWindowsEnumeration(stdout) {
  const processIds = [];
  for (const rawLine of String(stdout === undefined || stdout === null ? "" : stdout).split(/\r?\n/)) {
    if (rawLine.trim() === "") continue;
    const value = parseEnumerationPid(rawLine);
    if (value === null) {
      throw new Error("could not enumerate owned PostgreSQL processes: unexpected helper output");
    }
    processIds.push(value);
  }
  return processIds;
}

/**
 * `ps -eo pid=,args=` rows are `<pid> <command...>`; every row carries a pid, so a
 * row without a complete integer pid invalidates the snapshot instead of being
 * silently dropped. Rows for other processes are filtered by path and name.
 */
function parsePosixEnumeration(stdout, marker) {
  const processIds = [];
  for (const rawLine of String(stdout === undefined || stdout === null ? "" : stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const [pidText, ...commandParts] = line.split(/\s+/);
    const value = parseEnumerationPid(pidText);
    if (value === null) {
      throw new Error("could not enumerate owned PostgreSQL processes: unparsable ps output");
    }
    // `ps -eo pid=,args=` always prints the command after the pid: a row with a
    // pid and no command is not the documented format, so the snapshot is
    // incomplete and must never be read as a clean machine.
    if (commandParts.length === 0) {
      throw new Error("could not enumerate owned PostgreSQL processes: ps row is missing the command");
    }
    const command = commandParts.join(" ");
    if (!command.toLowerCase().includes(marker)) continue;
    const name = path.basename(commandParts[0] || "").replace(/\.exe$/, "");
    if (!EMBEDDED_PROCESS_NAMES.includes(name.toLowerCase())) continue;
    processIds.push(value);
  }
  return processIds;
}

/**
 * Fallback enumeration for PostgreSQL processes that spawn tracking did not see
 * (for example when another loader had already bound child_process.spawn).
 * Implemented with spawnSync so the helper is fully bounded and cannot leave a
 * child process or open pipes behind. Helper processes are excluded by name, so a
 * marker that also appears in the helper's own command line can never match.
 */
function findOwnedProcessIds(tempDir, timeoutMs = HELPER_TIMEOUT_MS) {
  const marker = path.resolve(tempDir).toLowerCase();
  const { spawnSync } = require("node:child_process");
  const boundedTimeoutMs = Math.max(1000, Math.min(timeoutMs, HELPER_TIMEOUT_MS));

  if (process.platform === "win32") {
    const escaped = marker.replace(/'/g, "''");
    const script =
      "Get-CimInstance Win32_Process -Filter \"Name='postgres.exe' or Name='initdb.exe' or Name='pg_ctl.exe'\" " +
      `| Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains('${escaped}') } ` +
      "| Select-Object -ExpandProperty ProcessId";
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      encoding: "utf8",
      timeout: boundedTimeoutMs
    });
    assertEnumerationCompleted(result);
    return parseWindowsEnumeration(result.stdout);
  }

  const result = spawnSync("ps", ["-eo", "pid=,args="], {
    windowsHide: true,
    encoding: "utf8",
    timeout: boundedTimeoutMs
  });
  assertEnumerationCompleted(result);
  return parsePosixEnumeration(result.stdout, marker);
}

/**
 * Terminate the owned processes found by the fallback enumeration and wait until
 * none of them references the data directory any more. Enumeration failures are
 * propagated: an unknown process state must never look like a clean machine.
 */
async function terminateOwnedProcessesByMarker(tempDir, timeoutMs, adapters) {
  let remaining = adapters.findOwnedProcessIds(tempDir, timeoutMs);
  if (remaining.length === 0) return [];

  for (const processId of remaining) {
    try {
      await adapters.killTree(processId, timeoutMs);
    } catch {
      /* verified again below */
    }
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    remaining = adapters.findOwnedProcessIds(tempDir, timeoutMs);
    if (remaining.length === 0) return [];
    if (Date.now() >= deadline) return remaining;
    await delay(200);
  }
}

/**
 * Wait for every owned child of this instance to be fully closed (exit plus stdio
 * closed), bounded by timeoutMs. Returns the children that did not close in time.
 */
async function terminateAndCloseOwnedChildren(children, timeoutMs, adapters) {
  for (const { child } of children) {
    markChildClose(child);
    if (!isChildClosed(child) && child.pid) {
      try {
        await adapters.killTree(child.pid, timeoutMs);
      } catch {
        /* verified again by the close wait below */
      }
    }
    releaseChildStreams(child);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (children.every(({ child }) => isChildClosed(child))) return [];
    await delay(100);
  }
  return children.filter(({ child }) => !isChildClosed(child));
}

/** Bounded retry for the final directory removal (Windows releases handles late). */
async function removeTempDirWithRetry(tempDir, timeoutMs) {
  let lastError = null;
  const deadline = Date.now() + Math.min(timeoutMs, 5000);
  for (;;) {
    try {
      removeTempDir(tempDir);
      return true;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await delay(200);
  }
  throw lastError;
}

/**
 * Start a real PostgreSQL cluster from embedded-postgres.
 *
 * The returned handle owns the cluster and its temporary directory; callers must
 * await handle.stop(). Anything that fails before the handle is returned is
 * cleaned up here, so no data directory or server process is left behind.
 *
 * Test hooks (dev harness only):
 *  - options.onTempDirCreated(tempDir): called inside the protected startup block.
 *  - options.adapters: { isAlive, killTree, stopCluster } to inject teardown failures.
 *  - options.shouldCancel(): polled at startup phase boundaries so a caller can
 *    abort a startup in progress (used by the runner for SIGINT/SIGTERM).
 */
async function startEmbeddedPostgres(options = {}) {
  applyWindowsHidePatch();

  const user = options.user || EMBEDDED_DEFAULT_USER;
  const database = options.database || EMBEDDED_DEFAULT_DATABASE;
  const host = "127.0.0.1";
  const port = options.port || (await getFreeLoopbackPort());
  const password = crypto.randomBytes(24).toString("base64url");
  const cleanupTimeoutMs = validatePositiveInteger(options.cleanupTimeoutMs, "cleanupTimeoutMs") || DEFAULT_CLEANUP_TIMEOUT_MS;
  // Total startup budget (a generous backstop) and an independent short probe limit.
  const startupTimeoutMs = validatePositiveInteger(options.startupTimeoutMs, "startupTimeoutMs") || DEFAULT_STARTUP_TIMEOUT_MS;
  const probeTimeoutMs = validatePositiveInteger(options.probeTimeoutMs, "probeTimeoutMs") || DEFAULT_PROBE_TIMEOUT_MS;
  const adapters = resolveAdapters(options.adapters, cleanupTimeoutMs);
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;

  const logLines = [];
  const log = (message) => {
    logLines.push(String(message));
    if (logLines.length > 200) logLines.shift();
  };

  let tempDir = null;
  let cluster = null;
  let stopped = false;
  let inFlightStop = null;

  let deadlineTimer = null;
  let currentPhase = "prepare";
  const deadlinePromise = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => {
      const error = new Error(
        `embedded PostgreSQL startup exceeded its ${startupTimeoutMs} ms deadline during ${currentPhase}`
      );
      error.startupTimeout = true;
      reject(error);
    }, startupTimeoutMs);
  });
  deadlinePromise.catch(() => {});
  const clearDeadline = () => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };
  const runPhase = (phase, run) => {
    currentPhase = phase;
    return Promise.race([Promise.resolve().then(run), deadlinePromise]);
  };

  const checkCancel = (phase) => {
    if (shouldCancel()) throw makeCancellationError(phase);
  };

  async function performStop() {
    let failure = null;
    markChildClose(cluster && cluster.process);
    const pid = clusterPid(cluster);

    if (pid && adapters.isAlive(pid, cluster)) {
      try {
        await withTimeout(
          adapters.stopCluster(cluster),
          cleanupTimeoutMs,
          `embedded PostgreSQL stop did not settle within ${cleanupTimeoutMs} ms`
        );
      } catch (error) {
        failure = error;
      }
    }

    if (pid && adapters.isAlive(pid, cluster)) {
      // Keep the data directory and its ownership for a retry; never report success.
      throw failure || new Error(`refusing to delete data directory: process ${pid} is still running`);
    }

    // This instance's own children must be fully closed (exit plus stdio) before
    // the directory is removed. Ownership is by the unique data directory.
    const notClosed = await terminateAndCloseOwnedChildren(ownedChildrenFor(tempDir), cleanupTimeoutMs, adapters);
    if (notClosed.length > 0) {
      throw (
        failure ||
        new Error(`refusing to delete data directory: ${notClosed.length} owned child process(es) still open`)
      );
    }

    // Mandatory pre-delete ownership proof: before the FIRST removal attempt,
    // confirm that no PostgreSQL process still references this instance's unique
    // directory. A lookup failure means "unknown", which must keep the directory
    // and its ownership for a later retry - never "zero processes".
    let remaining = [];
    try {
      remaining = await terminateOwnedProcessesByMarker(tempDir, cleanupTimeoutMs, adapters);
    } catch (lookupError) {
      throw failure || lookupError;
    }
    if (remaining.length > 0) {
      throw (
        failure ||
        new Error(`refusing to delete data directory: ${remaining.length} owned process(es) still reference ${tempDir}`)
      );
    }

    let removed = false;
    try {
      removed = tempDir ? await removeTempDirWithRetry(tempDir, cleanupTimeoutMs) : false;
    } catch (error) {
      failure = failure || error;
    }

    if (failure) throw failure;
    stopped = true;
    cluster = null;
    return removed;
  }

  /**
   * Idempotent teardown. Concurrent callers share one in-flight attempt, so the
   * data directory can never be removed twice. A failed attempt is not cached:
   * a later call creates a fresh attempt and can retry.
   */
  const stop = () => {
    if (stopped) return Promise.resolve(true);
    if (inFlightStop) return inFlightStop;
    inFlightStop = performStop()
      .catch((error) => {
        // Report the real state on failure so callers never mistake a refused
        // deletion for a completed cleanup.
        if (error instanceof Error) {
          error.tempDir = tempDir;
          error.tempDirRemoved = Boolean(tempDir) && !fs.existsSync(tempDir);
        }
        throw error;
      })
      .finally(() => {
        inFlightStop = null;
      });
    return inFlightStop;
  };

  try {
    tempDir = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), EMBEDDED_TEMP_PREFIX)));
    ownedTempDirs.add(tempDir);
    if (typeof options.onTempDirCreated === "function") options.onTempDirCreated(tempDir);
    checkCancel("initdb");

    const databaseDir = path.join(tempDir, "pgdata");

    const { default: EmbeddedPostgres } = await runPhase("module import", () => import("embedded-postgres"));
    releaseEmbeddedExitHooks();
    cluster = new EmbeddedPostgres({
      databaseDir,
      port,
      user,
      password,
      authMethod: "password",
      persistent: false,
      initdbFlags: ["--encoding=UTF8", ...(options.initdbFlags || [])],
      // Bind to loopback only; never expose the test cluster on other interfaces.
      postgresFlags: ["-c", `listen_addresses=${host}`, ...(options.postgresFlags || [])],
      // Running as root (e.g. some CI containers) requires a dedicated OS user.
      createPostgresUser: options.createPostgresUser !== undefined ? options.createPostgresUser : isRootUser(),
      onLog: log,
      onError: log
    });

    await runPhase("initdb", () => cluster.initialise());
    checkCancel("server start");
    await runPhase("server start", () => cluster.start());
    // Subscribe as early as possible: close state must be recorded when we can
    // still observe the event, independent of spawn-tracking coverage.
    markChildClose(cluster.process);
    checkCancel("database creation");
    await runPhase("database creation", () => cluster.createDatabase(database));
    checkCancel("version probe");

    const url = buildConnectionUrl({ user, password, host, port, database });
    const probe =
      options.probe ||
      (async () => {
        const { Client } = require("pg");
        const client = new Client({
          host,
          port,
          user,
          password,
          database,
          connectionTimeoutMillis: probeTimeoutMs,
          query_timeout: probeTimeoutMs,
          statement_timeout: probeTimeoutMs
        });
        try {
          await withTimeout(client.connect(), probeTimeoutMs, `version probe connect exceeded ${probeTimeoutMs} ms`);
          const result = await withTimeout(
            client.query("SELECT version() AS version, current_setting('server_version') AS server_version"),
            probeTimeoutMs,
            `version probe query exceeded ${probeTimeoutMs} ms`
          );
          return { version: result.rows[0].version, versionNumber: result.rows[0].server_version };
        } finally {
          await client.end().catch(() => {});
        }
      });

    // The probe has its own short, independent limit; the total startup deadline
    // stays a generous backstop for initdb / start / database creation.
    const runProbe = async () => {
      let timer = null;
      const probeLimitError = new Error(`embedded PostgreSQL version probe exceeded its ${probeTimeoutMs} ms probe limit`);
      probeLimitError.probeTimeout = true;
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(probeLimitError), probeTimeoutMs);
      });
      try {
        return await Promise.race([
          Promise.resolve().then(() => probe({ url, host, port, user, password, database })),
          limit
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const { version, versionNumber } = await runPhase("version probe", runProbe);
    // Hand off only when no cancellation arrived while starting up.
    checkCancel("handoff");

    clearDeadline();

    return {
      kind: "embedded",
      url,
      redactedUrl: redactPostgresUrl(url),
      host,
      port,
      pid: clusterPid(cluster),
      user,
      database,
      version,
      versionNumber,
      tempDir,
      logLines,
      stop
    };
  } catch (error) {
    clearDeadline();
    let cleanupError = null;
    let tempDirRemoved = false;
    const serverPid = clusterPid(cluster);
    try {
      await stop();
      tempDirRemoved = Boolean(tempDir) && !fs.existsSync(tempDir);
    } catch (stopError) {
      cleanupError = stopError;
    }

    const tail = logLines.slice(-12).join("").trim();
    const details = [
      `embedded PostgreSQL startup failed: ${describeError(error)}`,
      cleanupError ? `cleanup also failed: ${describeError(cleanupError)}` : null,
      tail ? `--- server log tail ---\n${tail}` : null
    ]
      .filter(Boolean)
      .join("\n");

    const failure = new Error(details);
    failure.tempDir = tempDir;
    failure.tempDirRemoved = tempDirRemoved;
    failure.serverPid = serverPid;
    failure.cancelled = Boolean(error && error.cancelled);
    failure.startupTimeout = Boolean(error && error.startupTimeout);
    failure.probeTimeout = Boolean(error && error.probeTimeout);
    failure.cause = error;
    throw failure;
  }
}

function isRootUser() {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

module.exports = {
  TEST_PG_URL_ENV,
  TEST_PG_VERSION_ENV,
  EMBEDDED_DEFAULT_USER,
  EMBEDDED_DEFAULT_DATABASE,
  applyWindowsHidePatch,
  assertRemovableTempDir,
  buildConnectionUrl,
  clusterProcessAlive,
  describeError,
  findOwnedProcessIds,
  forceKillProcessTree,
  getFreeLoopbackPort,
  isChildClosed,
  isInsideDirectory,
  isPidAlive,
  listOwnedTempDirs,
  markChildClose,
  ownedChildrenFor,
  parsePostgresUrl,
  redactPostgresUrl,
  releaseChildStreams,
  releaseEmbeddedExitHooks,
  removeTempDir,
  startEmbeddedPostgres,
  stopClusterProcess,
  waitForChildClose
};
