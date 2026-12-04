"use strict";

/**
 * PostgreSQL client backup tools (pg_dump / pg_restore) for the isolated backup
 * drill (review-58).
 *
 * The tools come from the official EDB PostgreSQL Windows binaries ZIP for the
 * same major version as the test server. Nothing is installed, nothing is added
 * to PATH, and no system service is touched: the archive is cached inside an
 * ignored workspace directory and executed from there.
 *
 * Honesty about verification: this module verifies the LOCAL SHA-256 of the
 * cached archive and records the official source URL and byte size. EDB does not
 * publish a checksum or signature file next to this artifact (the `.sha256`
 * endpoint answers 403), so no vendor signature check is claimed; the record
 * always carries an explicit vendorChecksum entry saying exactly that.
 *
 * Credentials never reach argv or logs: passwords travel only through the
 * PGPASSWORD environment variable of the spawned tool, and log lines go through
 * redactConnection().
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const TOOL_RELEASE = "16.11-1";
const TOOL_ARCHIVE = `postgresql-${TOOL_RELEASE}-windows-x64-binaries.zip`;
const TOOL_URL = `https://get.enterprisedb.com/postgresql/${TOOL_ARCHIVE}`;
const TOOL_CHECKSUM_URL = `${TOOL_URL}.sha256`;
const TOOL_BYTES = 324093756;
const TOOL_MAJOR = 16;
/** Only these official origins may appear, on the first request and every redirect hop. */
const OFFICIAL_ORIGINS = ["https://get.enterprisedb.com"];

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * One bounded wind-down window for a terminated child (review-145). It is
 * spent once per termination, from an absolute deadline, and its result is
 * reported as `closeConfirmed`.
 */
const DEFAULT_CLOSE_GRACE_MS = 10000;
const DEFAULT_CHECKSUM_TIMEOUT_MS = 30000;
const CHECKSUM_MAX_BYTES = 4096;
const CHECKSUM_MAX_REDIRECTS = 3;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeError(error) {
  if (error instanceof Error) return error.message;
  if (error === undefined) return "unknown error (rejected without a reason)";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isInsideDirectory(parentDir, candidate) {
  const parent = path.resolve(parentDir);
  const candidatePath = path.resolve(candidate);
  return candidatePath === parent || candidatePath.startsWith(parent + path.sep);
}

function realPathOf(target) {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Never let a connection string (or its password) reach a log line. */
function redactConnection(connection) {
  if (!connection) return "<none>";
  if (typeof connection === "string") {
    return connection.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://[redacted]");
  }
  const { password, ...rest } = connection;
  void password;
  return JSON.stringify(rest);
}

function defaultCacheDir() {
  return path.resolve(__dirname, "..", "..", ".cache", "pg-backup-tools");
}

const LISTING_MAX_BYTES = 2 * 1024 * 1024;
const LISTING_MAX_ENTRIES = 200000;

/**
 * Every recursive move/remove must first prove the target still is the directory
 * this run created: real path inside the expected parent and not a replaced
 * symlink/junction. Otherwise the operation is refused and the path is left
 * untouched.
 */
function assertOwnedDirWithin(parentDir, target) {
  const realParent = realPathOf(parentDir);
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    throw new Error(`refusing to touch '${path.basename(String(target))}': it no longer exists as created`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`refusing to touch '${path.basename(String(target))}': it was replaced by a link`);
  }
  const real = realPathOf(target);
  if (!isInsideDirectory(realParent, real)) {
    throw new Error(`refusing to touch '${path.basename(String(target))}': it resolves outside its own parent`);
  }
  const realImmediateParent = realPathOf(path.dirname(real));
  if (realImmediateParent !== realParent) {
    throw new Error(`refusing to touch '${path.basename(String(target))}': its parent was replaced`);
  }
  return real;
}

/**
 * Parses bsdtar/GNU `tar -tvf` output field-by-field (no date guessing): the
 * first field must be a 10-character mode, and the entry name is everything
 * after the fixed `mode links owner group size month day time` fields. Only
 * regular files and directories are allowed; links, devices, fifos and unknown
 * formats are refused, including entries in the later part of the listing.
 */
function parseTarListing(text, options = {}) {
  const maxEntries = options.maxEntries || LISTING_MAX_ENTRIES;
  const lines = String(text).split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    const fields = line.trim().split(/\s+/);
    const mode = fields[0] || "";
    if (!/^[-dlhbcsps][rwxSsTt-]{9}$/.test(mode)) {
      throw new Error("refusing to extract: unrecognised archive listing format");
    }
    const type = mode[0];
    if (type !== "-" && type !== "d") {
      throw new Error(`refusing to extract: link or special entry is not allowed ('${mode}')`);
    }
    if (fields.length < 8) throw new Error("refusing to extract: truncated archive listing entry");
    const name = fields.slice(8).join(" ");
    if (name.length === 0 || name.length > 4096) {
      throw new Error("refusing to extract: archive entry name is missing or unreasonably long");
    }
    if (
      name.startsWith("/") ||
      name.startsWith("\\") ||
      /^[A-Za-z]:/.test(name) ||
      name.split(/[\\/]/).some((part) => part === "..")
    ) {
      throw new Error(`refusing to extract: unsafe archive entry '${name}'`);
    }
    entries.push({ mode, name });
    if (entries.length > maxEntries) {
      throw new Error(`refusing to extract: archive listing exceeds ${maxEntries} entries`);
    }
  }
  if (entries.length === 0) throw new Error("refusing to extract: archive listing was empty");
  return entries;
}

/**
 * Reserves the dump destination exclusively, records its identity, and reports
 * the mode that actually applied (a failed chmod is never reported as 0600).
 */
function reserveOutput(outFile) {
  const parentReal = realPathOf(path.dirname(outFile));
  const fd = fs.openSync(outFile, "wx", 0o600);
  fs.closeSync(fd);
  const created = fs.statSync(outFile);
  let mode = created.mode & 0o777;
  try {
    fs.chmodSync(outFile, 0o600);
    mode = fs.statSync(outFile).mode & 0o777;
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  return {
    outFile,
    parentReal,
    identity: { dev: created.dev, ino: created.ino, birthtimeMs: created.birthtimeMs, size: created.size },
    mode
  };
}

/** True only while the destination is still the untouched file we reserved. */
function reservationHolds(reservation) {
  try {
    const stat = fs.statSync(reservation.outFile);
    return (
      stat.dev === reservation.identity.dev &&
      stat.ino === reservation.identity.ino &&
      stat.size === 0 &&
      realPathOf(path.dirname(reservation.outFile)) === reservation.parentReal
    );
  } catch {
    return false;
  }
}

/**
 * One total budget per public operation. Every step is clamped to the remaining
 * time, so several per-step timeouts can never add up to more than the declared
 * single-operation budget.
 */
function createOperationDeadline(totalBudgetMs, label) {
  if (totalBudgetMs === undefined || totalBudgetMs === null) {
    return { step: (value) => value, assertAlive() {} };
  }
  const budget = assertBudget(totalBudgetMs, `${label} total budget`, undefined);
  const deadline = Date.now() + budget;
  const expired = () => {
    const error = new Error(`${label} exceeded its total budget of ${budget} ms`);
    error.timedOut = true;
    return error;
  };
  return {
    remaining() {
      return Math.max(0, deadline - Date.now());
    },
    assertAlive() {
      if (Date.now() >= deadline) throw expired();
    },
    step(value) {
      const left = deadline - Date.now();
      if (left <= 0) throw expired();
      return Math.max(1, Math.min(value, left));
    }
  };
}

/** Removes our reservation; a destination someone else replaced is left alone. */
function releaseReservation(reservation) {
  if (!reservationHolds(reservation)) return false;
  try {
    fs.rmSync(reservation.outFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

function assertWorkspaceCache(cacheDir) {
  const workspace = realPathOf(path.resolve(__dirname, "..", ".."));
  const resolved = realPathOf(cacheDir);
  if (!isInsideDirectory(workspace, resolved)) {
    throw new Error(`Refusing to use cache directory '${resolved}': it is outside the workspace '${workspace}'`);
  }
  return resolved;
}

/** A budget must be a positive finite integer; 0/-1/Infinity never fall back. */
function assertBudget(value, name, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite integer (received ${JSON.stringify(value)})`);
  }
  return value;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

/**
 * Spawn-time observation of one child (review-145).
 *
 * The real `close` and the async `error` are cached here from the moment of
 * spawn, so a wait that starts late still sees a close that already happened
 * (never a missed event), and an async spawn error always has a listener and can
 * never become an uncaught exception.
 */
const childObservations = new WeakMap();

function observeChild(child) {
  const existing = childObservations.get(child);
  if (existing) return existing;
  let resolveClose;
  let resolveError;
  const state = {
    closed: false,
    closeInfo: null,
    error: null,
    closePromise: new Promise((resolve) => {
      resolveClose = resolve;
    }),
    errorPromise: new Promise((resolve) => {
      resolveError = resolve;
    })
  };
  state.closePromise.catch(() => {});
  state.errorPromise.catch(() => {});
  child.once("close", (code, signal) => {
    state.closed = true;
    state.closeInfo = { code, signal };
    resolveClose(state.closeInfo);
  });
  child.once("error", (error) => {
    state.error = state.error || error;
    resolveError(state.error);
  });
  childObservations.set(child, state);
  return state;
}

/**
 * Resolves `true` only on the child's REAL `close` event (exit plus drained
 * stdio) as observed from spawn time. `exitCode`/`signalCode` and PID liveness
 * are never treated as a close, and a referenced timer makes a missing event a
 * bounded failure instead of an infinite wait (review-145).
 */
async function waitForChildClose(child, timeoutMs) {
  const state = observeChild(child);
  if (state.closed) return true;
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
      state.closePromise.then(() => finish(true));
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One monotonic deadline for a whole preparation. `step()` only ever tightens a
 * step to what is left, so download + checksum + lock + listing + extract +
 * versions can never add up to more than the declared total (review-145).
 */
function createCommandDeadline(totalBudgetMs, label) {
  if (totalBudgetMs === undefined || totalBudgetMs === null) {
    return {
      label,
      unbounded: true,
      remaining: () => Number.POSITIVE_INFINITY,
      assertAlive() {},
      step: (value) => value
    };
  }
  const budget = assertBudget(totalBudgetMs, `${label} total budget`, undefined);
  const started = performance.now();
  const expired = (phase) => {
    const error = new Error(`${label} exceeded its total budget of ${budget} ms`);
    error.timedOut = true;
    error.deadlineLabel = label;
    if (phase) error.phase = phase;
    return error;
  };
  return {
    label,
    budget,
    unbounded: false,
    remaining() {
      return Math.max(0, budget - (performance.now() - started));
    },
    assertAlive(phase) {
      if (performance.now() - started >= budget) throw expired(phase);
    },
    step(value, phase) {
      const left = budget - (performance.now() - started);
      if (left <= 0) throw expired(phase);
      return Math.max(1, Math.floor(Math.min(value, left)));
    },
    expiredError: expired
  };
}

/**
 * Termination of ONE direct child this process spawned, at most once per call.
 *
 * - `/t` is deliberately NOT used: only this child's own pid is targeted, never
 *   a process tree.
 * - A helper killer (taskkill) must report its own real `close`; an `error`
 *   event is not a close, and an unconfirmed helper means the kill was NOT
 *   confirmed.
 * - `graceMs` is the caller's remaining share of ONE absolute close grace.
 *   `closed` is reported only from the child's real `close` event.
 */
async function terminateChild(child, graceMs) {
  if (!child || !child.pid) return { attempted: false, killerClosed: true, closed: true };
  const budget = Math.max(1, graceMs);
  if (process.platform !== "win32") {
    let delivered = true;
    try {
      child.kill("SIGKILL");
    } catch (error) {
      delivered = !error || error.code !== "ESRCH";
    }
    const closed = await waitForChildClose(child, budget);
    return { attempted: delivered, killerClosed: true, closed };
  }
  const killerTimeoutMs = Math.max(200, Math.min(budget, 10000));
  let killer;
  try {
    killer = spawn("taskkill", ["/pid", String(child.pid), "/f"], { windowsHide: true, stdio: "ignore" });
  } catch {
    return { attempted: false, killerClosed: false, closed: false };
  }
  // Observed at spawn time: the killer's async error always has a listener and
  // its real close is cached, so a later wait can never miss it.
  observeChild(killer);
  const killerClosed = await waitForChildClose(killer, killerTimeoutMs);
  return { attempted: killerClosed, killerClosed, closed: null };
}

/**
 * Bounded helper process (review-145).
 *
 * The promise settles exactly once. `error` and the REAL `close` are observed
 * separately from spawn: an async `error` is never reported as a close, and a
 * settlement always carries `closeConfirmed` so a caller can refuse to start the
 * next side effect (or clean staging/output) when the child's end is unknown.
 * A synchronous `spawn` throw means no child exists at all and reports
 * `closeConfirmed: true` with `kind: "spawn-throw"`.
 *
 * On timeout or cancellation the owned child is terminated exactly once and the
 * caller's remaining share of ONE absolute close grace is spent waiting for the
 * real close; the failure is still returned as a failure.
 */
function runCommand(file, args, options = {}) {
  const timeoutMs = assertBudget(options.timeoutMs, "timeoutMs", DEFAULT_COMMAND_TIMEOUT_MS);
  const closeGraceMs = assertBudget(options.closeGraceMs, "closeGraceMs", DEFAULT_CLOSE_GRACE_MS);
  const maxStdoutBytes = options.maxStdoutBytes === undefined ? 128 * 1024 : options.maxStdoutBytes;
  if (maxStdoutBytes === Infinity) {
    throw new Error("maxStdoutBytes must be a finite number: unbounded output buffers are not allowed");
  }
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      // Nothing was created: there is no process whose close could be pending.
      resolve({
        kind: "spawn-throw",
        code: null,
        stdout: "",
        stderr: "",
        spawnError: error,
        timedOut: false,
        cancelled: false,
        killed: false,
        termination: null,
        closeConfirmed: true,
        stdoutOverflow: false
      });
      return;
    }
    // Observed from spawn time: the real close is cached (a late wait can never
    // miss it) and the async error listener prevents an uncaught exception.
    const spawnObservation = observeChild(child);
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    let stderrBytes = 0;
    let closed = false;
    let closeCode = null;
    let closeSignal = null;
    let spawnError = null;
    let terminationRequested = null;
    let termination = null;
    let terminationInFlight = null;
    let settled = false;
    let timer = null;
    let cancelPoll = null;
    let errorGraceTimer = null;

    const settle = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(errorGraceTimer);
      if (cancelPoll) clearInterval(cancelPoll);
      try {
        child.stdout.destroy();
        child.stderr.destroy();
      } catch {
        /* ignore */
      }
      resolve({ stdoutOverflow, killed: Boolean(termination), termination, ...payload });
    };

    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) stdoutOverflow = true;
      else if (!stdoutOverflow) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 8192) stderr += chunk.toString("utf8");
    });

    // A real close may legitimately follow an async spawn error (review-140
    // proved that on Windows). The close is reported honestly, and the spawn
    // error stays visible in the settlement so every caller fails and starts no
    // further side effect.
    const buildClosePayload = () => ({
      kind: terminationRequested || "close",
      code: closeCode,
      signal: closeSignal,
      timedOut: terminationRequested === "timeout",
      cancelled: terminationRequested === "cancel",
      closeConfirmed: true,
      spawnError,
      stdout,
      stderr
    });
    const buildTerminationPayload = () => ({
      kind: terminationRequested,
      code: null,
      signal: null,
      timedOut: terminationRequested === "timeout",
      cancelled: terminationRequested === "cancel",
      closeConfirmed: false,
      spawnError,
      stdout,
      stderr
    });

    // The REAL close decides that the process ended. It is cached here
    // immediately, but when a termination flow is already in flight the
    // settlement waits for that ONE bounded flow — including the auxiliary
    // killer's real close — so a terminated run never reports a null
    // `termination` and a late close can never turn a timeout into a success
    // (review-151).
    child.once("close", (code, signal) => {
      closed = true;
      closeCode = code;
      closeSignal = signal;
      if (terminationInFlight) return;
      settle(buildClosePayload());
    });
    child.once("error", (error) => {
      spawnError = error;
      // An async 'error' is NOT a close. Node emits 'close' after a spawn
      // failure; give it a bounded chance, then report the unknown end.
      if (!closed && !errorGraceTimer) {
        errorGraceTimer = setTimeout(() => {
          if (closed) return;
          settle({
            kind: "spawn-error",
            code: null,
            signal: null,
            timedOut: false,
            cancelled: false,
            closeConfirmed: false,
            spawnError,
            stdout,
            stderr
          });
        }, Math.max(1, Math.min(closeGraceMs, 2000)));
      }
    });

    const terminateOnce = (reason) => {
      if (terminationInFlight) return terminationInFlight;
      terminationRequested = terminationRequested || reason;
      const closeDeadline = performance.now() + closeGraceMs;
      const graceLeft = () => Math.max(1, Math.ceil(closeDeadline - performance.now()));
      terminationInFlight = (async () => {
        let terminationFailure = null;
        try {
          // One absolute close grace: the auxiliary kill and the real-close wait
          // each receive only what is left of it.
          termination = await terminateChild(child, graceLeft());
          const closedNow = closed || (await waitForChildClose(child, graceLeft()));
          if (closedNow) {
            // A real close after a termination request keeps the timeout/cancel
            // identity AND the full termination record (a killer that did not
            // confirm its close stays visible as killerClosed === false).
            settle({ ...buildClosePayload(), terminationFailure: null });
          } else {
            // Unknown end: the caller must not clean anything the child may
            // still be using, and must not report success.
            settle({ ...buildTerminationPayload(), terminationFailure: null });
          }
          return closedNow;
        } catch (error) {
          terminationFailure = error;
          // Never let a rejected termination become an unhandled rejection: the
          // failure is recorded in the settlement together with the original
          // timeout/cancel.
          settle({
            ...buildTerminationPayload(),
            terminationFailure: error && error.message ? String(error.message) : String(error)
          });
          return false;
        }
      })();
      return terminationInFlight;
    };

    timer = setTimeout(() => {
      void terminateOnce("timeout");
    }, timeoutMs);
    // Cancellation is honoured while the child runs, not only before it starts.
    cancelPoll = setInterval(() => {
      if (!settled && shouldCancel()) void terminateOnce("cancel");
    }, 200);
    if (cancelPoll.unref) cancelPoll.unref();
  });
}

async function downloadToFile(url, destination, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options.maxBytes || null;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`download exceeded ${timeoutMs} ms`)), timeoutMs);
  const partial = `${destination}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.part`;
  let handle = null;
  try {
    // Redirects are followed manually so every hop can be pinned to the
    // official HTTPS origin; `redirect: "follow"` would trust any Location.
    let currentUrl = url;
    let response = null;
    for (let hop = 0; hop < 5; hop++) {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== "https:" || !OFFICIAL_ORIGINS.includes(parsed.origin)) {
        throw new Error(`refusing non-official download origin '${parsed.origin}'`);
      }
      response = await fetch(currentUrl, { signal: controller.signal, redirect: "manual" });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new Error(`redirect from ${currentUrl} carried no Location`);
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      break;
    }
    if (!response) throw new Error(`download of ${url} did not produce a response`);
    if (!response.ok) throw new Error(`GET ${url} failed with HTTP ${response.status}`);
    const declared = Number.parseInt(response.headers.get("content-length") || "", 10);
    const declaredBytes = response.headers.get("content-encoding") ? null : declared;
    if (Number.isInteger(declaredBytes) && maxBytes && declaredBytes > maxBytes) {
      throw new Error(`GET ${url} declared ${declaredBytes} bytes, above the ${maxBytes} byte limit`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    handle = fs.createWriteStream(partial);
    let written = 0;
    async function* counted(source) {
      for await (const chunk of source) {
        if (shouldCancel()) {
          const cancelled = new Error(`download of ${url} was cancelled`);
          cancelled.cancelled = true;
          throw cancelled;
        }
        written += chunk.length;
        if (maxBytes && written > maxBytes) {
          const exceeded = new Error(`download of ${url} exceeded the ${maxBytes} byte limit`);
          exceeded.limitExceeded = true;
          throw exceeded;
        }
        yield chunk;
      }
    }
    await pipeline(Readable.fromWeb(response.body), counted, handle);
    const writtenBytes = fs.statSync(partial).size;
    if (options.expectedBytes && writtenBytes !== options.expectedBytes) {
      throw new Error(`download of ${url} wrote ${writtenBytes} bytes, expected ${options.expectedBytes}`);
    }
    try {
      fs.renameSync(partial, destination);
      return { bytes: writtenBytes, reused: false };
    } catch (error) {
      if (fs.existsSync(destination)) return { bytes: fs.statSync(destination).size, reused: true };
      throw error;
    }
  } catch (error) {
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
    if (handle) {
      try {
        handle.destroy();
      } catch {
        /* ignore */
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (fs.existsSync(partial)) {
      try {
        fs.rmSync(partial, { force: true });
      } catch {
        /* our own partial only */
      }
    }
  }
}

function fileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** Reads a bounded lock record; null when the owner cannot be determined. */
function readLockRecord(lockPath) {
  try {
    const fd = fs.openSync(lockPath, "r");
    try {
      const buffer = Buffer.alloc(256);
      const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const text = buffer.subarray(0, read).toString("utf8").trim();
      try {
        const parsed = JSON.parse(text);
        if (parsed && Number.isInteger(parsed.pid) && typeof parsed.token === "string") return parsed;
      } catch {
        /* fall through to the legacy single-pid format */
      }
      const legacy = /^(\d+)\s*$/.exec(text);
      return legacy ? { pid: Number(legacy[1]), token: null } : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * A lock owned by another run is NEVER removed on age alone. Recovery is only
 * attempted when the recorded owner is provably not alive AND the same record
 * is still on disk with the same file identity immediately before the unlink;
 * an unreadable lock is left in place and the caller keeps waiting (bounded).
 */
async function tryRecoverDeadLock(lockPath) {
  const record = readLockRecord(lockPath);
  if (!record) return false;
  if (record.pid === process.pid) return false;
  if (isPidAlive(record.pid)) return false;
  let before;
  try {
    before = fs.statSync(lockPath);
  } catch {
    return true;
  }
  const repeated = readLockRecord(lockPath);
  if (!repeated || repeated.pid !== record.pid || repeated.token !== record.token) return false;
  let after;
  try {
    after = fs.statSync(lockPath);
  } catch {
    return true;
  }
  const sameIdentity = before.dev === after.dev && before.ino === after.ino && before.birthtimeMs === after.birthtimeMs;
  if (!sameIdentity) return false;
  try {
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Removes the lock only while this run still owns the same file and token. */
function releaseOwnLock(lockPath, held) {
  try {
    const record = readLockRecord(lockPath);
    if (!record || record.pid !== process.pid || record.token !== held.token) return false;
    const stat = fs.statSync(lockPath);
    if (
      stat.dev !== held.identity.dev ||
      stat.ino !== held.identity.ino ||
      stat.birthtimeMs !== held.identity.birthtimeMs
    ) {
      return false;
    }
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Cross-process preparation lock: only a lock this run created is removed. */
async function withPrepareLock(cacheDir, timeoutMs, fn, shouldCancel = () => false) {
  const lockPath = path.join(cacheDir, ".prepare.lock");
  const deadline = Date.now() + timeoutMs;
  let held = null;
  while (Date.now() < deadline) {
    if (shouldCancel()) {
      const error = new Error("tool preparation cancelled while waiting for the preparation lock");
      error.cancelled = true;
      throw error;
    }
    try {
      const token = crypto.randomBytes(8).toString("hex");
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const stat = fs.statSync(lockPath);
      held = { token, identity: { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs } };
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await tryRecoverDeadLock(lockPath);
      await delay(250);
    }
  }
  if (!held) throw new Error(`could not acquire the tool preparation lock within ${timeoutMs} ms`);
  try {
    return await fn();
  } finally {
    releaseOwnLock(lockPath, held);
  }
}

/** Reads at most `maxBytes` of a response body. */
async function readBoundedText(response, maxBytes) {
  const reader = response.body && typeof response.body.getReader === "function" ? response.body.getReader() : null;
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      throw new Error(`vendor checksum response exceeded ${maxBytes} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Vendor checksum lookup with a real deadline and cancellation (review-145).
 *
 * Redirect hops are pinned to the official HTTPS origin, the body read is
 * bounded, and an abort caused by the deadline or a cancellation is rethrown as
 * a failure — it is never turned into "no vendor checksum is published". A real
 * non-OK response (403 for this artifact) still reports `available: false`.
 */
async function fetchVendorChecksum(url, options = {}) {
  const timeoutMs = assertBudget(options.timeoutMs, "checksum timeoutMs", DEFAULT_CHECKSUM_TIMEOUT_MS);
  const maxBytes = options.maxBytes === undefined ? CHECKSUM_MAX_BYTES : options.maxBytes;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const controller = new AbortController();
  let abortedBy = null;
  if (shouldCancel()) {
    // Checked before the first request so a cancellation is never reported as
    // "no vendor checksum is published".
    abortedBy = "cancel";
    controller.abort(new Error("vendor checksum lookup was cancelled"));
  }
  const timer = setTimeout(() => {
    abortedBy = abortedBy || "timeout";
    controller.abort(new Error(`vendor checksum lookup exceeded ${timeoutMs} ms`));
  }, timeoutMs);
  const poll = setInterval(() => {
    if (!abortedBy && shouldCancel()) {
      abortedBy = "cancel";
      controller.abort(new Error("vendor checksum lookup was cancelled"));
    }
  }, 100);
  if (poll.unref) poll.unref();
  try {
    let currentUrl = url;
    let response = null;
    for (let hop = 0; hop <= CHECKSUM_MAX_REDIRECTS; hop += 1) {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== "https:" || !OFFICIAL_ORIGINS.includes(parsed.origin)) {
        return { url, status: null, available: false, note: "no vendor checksum file is published at an official origin" };
      }
      response = await fetch(currentUrl, { method: "HEAD", signal: controller.signal, redirect: "manual" });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) break;
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      break;
    }
    if (!response) return { url, status: null, available: false, note: "vendor checksum lookup produced no response" };
    if (!response.ok) {
      return { url, status: response.status, available: false, note: "no vendor checksum file is published here" };
    }
    const body = await fetch(url, { signal: controller.signal, redirect: "manual" });
    if (!body.ok) {
      return { url, status: body.status, available: false, note: "no vendor checksum file is published here" };
    }
    const text = await readBoundedText(body, maxBytes);
    return { url, status: response.status, available: true, value: text.trim() };
  } catch (error) {
    if (abortedBy === "timeout") {
      const failure = new Error(`vendor checksum lookup exceeded its ${timeoutMs} ms budget`);
      failure.timedOut = true;
      throw failure;
    }
    if (abortedBy === "cancel") {
      const failure = new Error("vendor checksum lookup was cancelled");
      failure.cancelled = true;
      throw failure;
    }
    return { url, status: null, available: false, note: describeError(error) };
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
  }
}

/**
 * Ensures the official tools are cached, extracted and locally verified.
 * Concurrent callers serialize on a lock and commit through a private staging
 * directory, so one run never deletes another's tree.
 */
async function preparePgBackupTools(options = {}) {
  if (process.platform !== "win32") {
    throw new Error(`The EDB tool archive is the Windows build; win32 is required (detected ${process.platform})`);
  }
  const cacheDir = assertWorkspaceCache(options.cacheDir || defaultCacheDir());
  const log = typeof options.log === "function" ? options.log : () => {};
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  // One monotonic total budget across download, digest, checksum, lock,
  // listing, extraction and version checks (review-145). Without an explicit
  // total the per-step options behave exactly as before.
  const deadline = options.deadline || createCommandDeadline(options.totalBudgetMs, "pg tool preparation");
  const closeGraceMs = assertBudget(options.closeGraceMs, "closeGraceMs", DEFAULT_CLOSE_GRACE_MS);
  const archivePath = path.join(cacheDir, TOOL_ARCHIVE);
  const extractedDir = path.join(cacheDir, `pgsql-${TOOL_RELEASE}`);
  const binDir = path.join(extractedDir, "pgsql", "bin");
  const pgDump = path.join(binDir, "pg_dump.exe");
  const pgRestore = path.join(binDir, "pg_restore.exe");
  const downloadTimeoutMs = options.downloadTimeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const extractTimeoutMs = options.extractTimeoutMs || DEFAULT_EXTRACT_TIMEOUT_MS;
  const lockTimeoutMs = options.lockTimeoutMs || DEFAULT_LOCK_TIMEOUT_MS;

  fs.mkdirSync(cacheDir, { recursive: true });
  deadline.assertAlive("start");
  if (shouldCancel()) {
    const error = new Error("tool preparation cancelled before download");
    error.cancelled = true;
    throw error;
  }
  if (!fs.existsSync(archivePath)) {
    log(`downloading ${TOOL_URL}`);
    await downloadToFile(TOOL_URL, archivePath, {
      timeoutMs: deadline.step(downloadTimeoutMs, "download"),
      expectedBytes: TOOL_BYTES,
      maxBytes: TOOL_BYTES,
      shouldCancel
    });
  }
  deadline.assertAlive("digest");
  const bytes = fs.statSync(archivePath).size;
  if (bytes !== TOOL_BYTES) throw new Error(`cached ${TOOL_ARCHIVE} is ${bytes} bytes, expected ${TOOL_BYTES}`);
  const sha256 = await fileSha256(archivePath);
  deadline.assertAlive("checksum");
  const vendorChecksum = await fetchVendorChecksum(TOOL_CHECKSUM_URL, {
    timeoutMs: deadline.step(DEFAULT_CHECKSUM_TIMEOUT_MS, "checksum"),
    shouldCancel
  });

  if (!fs.existsSync(pgDump) || !fs.existsSync(pgRestore)) {
    log(`extracting ${TOOL_ARCHIVE}`);
    await withPrepareLock(cacheDir, deadline.step(lockTimeoutMs, "lock"), async () => {
      if (fs.existsSync(pgDump) && fs.existsSync(pgRestore)) return;
      if (shouldCancel()) {
        const error = new Error("tool preparation cancelled before extraction");
        error.cancelled = true;
        throw error;
      }
      // `-tvf` with a finite byte budget: an oversized listing is refused
      // instead of being accumulated without limit or silently truncated.
      const listing = await runCommand("tar", ["-tvf", archivePath], {
        timeoutMs: deadline.step(extractTimeoutMs, "listing"),
        maxStdoutBytes: LISTING_MAX_BYTES,
        shouldCancel,
        closeGraceMs
      });
      if (!listing.closeConfirmed) {
        // An unconfirmed end means the listing result cannot be trusted and no
        // staging/output may be cleaned on its behalf.
        throw new Error("the archive listing child did not report a real close; its result is not trusted");
      }
      if (listing.spawnError) throw new Error("the archive listing could not be started");
      if (listing.timedOut) throw new Error(`listing ${TOOL_ARCHIVE} exceeded ${extractTimeoutMs} ms`);
      if (listing.cancelled) {
        const error = new Error("tool preparation cancelled during the archive listing");
        error.cancelled = true;
        throw error;
      }
      if (listing.stdoutOverflow) {
        throw new Error(`refusing to extract ${TOOL_ARCHIVE}: archive listing exceeded ${LISTING_MAX_BYTES} bytes`);
      }
      if (listing.code !== 0) throw new Error(`listing ${TOOL_ARCHIVE} failed (exit ${listing.code})`);
      parseTarListing(listing.stdout, { maxEntries: LISTING_MAX_ENTRIES });

      const staging = path.join(cacheDir, `.extract-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
      fs.mkdirSync(staging, { recursive: true });
      let extractionClosed = false;
      try {
        const result = await runCommand("tar", ["-xf", archivePath, "-C", staging], {
          timeoutMs: deadline.step(extractTimeoutMs, "extract"),
          shouldCancel,
          closeGraceMs
        });
        extractionClosed = result.closeConfirmed;
        if (!result.closeConfirmed) {
          // Keep this run's staging directory: a child that never reported its
          // close may still be writing into it. The failure says so.
          throw new Error(
            "the archive extraction child did not report a real close; its staging directory was kept for inspection"
          );
        }
        if (result.spawnError) throw new Error("the archive extraction could not be started");
        if (result.timedOut) throw new Error(`extracting ${TOOL_ARCHIVE} exceeded ${extractTimeoutMs} ms`);
        if (result.cancelled) {
          const error = new Error("tool preparation cancelled during extraction");
          error.cancelled = true;
          throw error;
        }
        if (result.code !== 0) throw new Error(`extracting ${TOOL_ARCHIVE} failed (exit ${result.code})`);
        const stagedDir = path.join(staging, "pgsql");
        if (!fs.existsSync(path.join(stagedDir, "bin", "pg_dump.exe"))) {
          throw new Error("extraction finished but pg_dump.exe is missing");
        }
        if (fs.existsSync(extractedDir)) {
          if (fs.existsSync(pgDump)) return;
          // Only a directory that still resolves inside this cache: a replaced
          // link is refused and left untouched.
          assertOwnedDirWithin(cacheDir, extractedDir);
          fs.rmSync(extractedDir, { recursive: true, force: true });
        }
        fs.renameSync(staging, extractedDir);
      } finally {
        if (extractionClosed) {
          try {
            assertOwnedDirWithin(cacheDir, staging);
            fs.rmSync(staging, { recursive: true, force: true });
          } catch {
            /* our own staging directory only */
          }
        }
      }
    }, shouldCancel);
  }

  for (const toolPath of [pgDump, pgRestore]) {
    if (!fs.existsSync(toolPath)) throw new Error(`missing ${toolPath} after preparation`);
    const real = realPathOf(toolPath);
    if (!isInsideDirectory(realPathOf(cacheDir), real)) {
      throw new Error(`Refusing to use '${real}': it resolves outside the tool cache`);
    }
  }

  return {
    cacheDir,
    archivePath,
    bytes,
    sha256,
    sourceUrl: TOOL_URL,
    toolRelease: TOOL_RELEASE,
    expectedMajor: TOOL_MAJOR,
    vendorChecksum,
    binDir,
    pgDump,
    pgRestore
  };
}

/**
 * Real `--version` output for both tools; a tool is never trusted by name.
 * With a shared `deadline` each probe draws from what is left, and both probes
 * must have reported a real close (review-145).
 */
async function toolVersions(tools, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  const deadline = options.deadline;
  const closeGraceMs = assertBudget(options.closeGraceMs, "closeGraceMs", DEFAULT_CLOSE_GRACE_MS);
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const step = (phase) => (deadline ? deadline.step(timeoutMs, phase) : timeoutMs);
  const dump = await runCommand(tools.pgDump, ["--version"], {
    timeoutMs: step("pg_dump-version"),
    shouldCancel,
    closeGraceMs
  });
  const restore = await runCommand(tools.pgRestore, ["--version"], {
    timeoutMs: step("pg_restore-version"),
    shouldCancel,
    closeGraceMs
  });
  for (const [name, result] of [
    ["pg_dump", dump],
    ["pg_restore", restore]
  ]) {
    if (!result.closeConfirmed) {
      throw new Error(`${name} --version did not report a real close; its version is not trusted`);
    }
    if (result.cancelled) {
      const error = new Error(`${name} --version was cancelled`);
      error.cancelled = true;
      throw error;
    }
    if (result.timedOut) {
      const error = new Error(`${name} --version exceeded its time budget`);
      error.timedOut = true;
      throw error;
    }
    if (result.spawnError || result.code !== 0) {
      throw new Error(`${name} --version failed (${result.spawnError ? "spawn" : result.code})`);
    }
  }
  return { pgDump: dump.stdout.trim(), pgRestore: restore.stdout.trim() };
}

/** Parses the real major version out of `pg_dump (PostgreSQL) 16.11`. */
function assertToolMajor(versions, expectedMajor = TOOL_MAJOR) {
  const pattern = /PostgreSQL\)\s+(\d+)(?:\.\d+)*/;
  for (const [name, text] of Object.entries(versions)) {
    const match = String(text).match(pattern);
    if (!match) throw new Error(`${name} version could not be parsed from its --version output`);
    if (Number(match[1]) !== expectedMajor) {
      throw new Error(`${name} major version ${match[1]} does not match the expected ${expectedMajor}`);
    }
  }
  return true;
}

/** argv for pg_dump/pg_restore: never contains a password or an SSL policy. */
function toolArgs(connection, extra = []) {
  if (!connection || typeof connection !== "object") throw new Error("connection details are required");
  const { host, port, database, user } = connection;
  if (!host || !database || !user) throw new Error("connection requires host, database and user");
  return [
    "--host",
    String(host),
    "--port",
    String(port || 5432),
    "--username",
    String(user),
    "--dbname",
    String(database),
    ...extra
  ];
}

/**
 * Reads a certificate file for the client, bounded and without echoing the path
 * in an error (review-152).
 */
function readPemFile(filePath, name) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new Error(`${name} must be a file path`);
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new Error(`${name} does not exist or cannot be read`);
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > 1024 * 1024) {
    throw new Error(`${name} must be a non-empty file of at most 1 MiB`);
  }
  return fs.readFileSync(filePath, "utf8");
}

/**
 * Builds the node-pg TLS options for one connection (review-152/154).
 *
 *   - a supplied `sslrootcert` is always used for verification (libpq's
 *     `require` verifies as soon as a root certificate is available);
 *   - a supplied client certificate/key pair is always presented, including in
 *     the non-verify modes, so it can never be silently ignored;
 *   - `verify-ca`/`verify-full` always verify the chain;
 *   - `verify-full` (and the opportunistic modes) also check the host name,
 *     while `verify-ca` and `require`-with-a-root-certificate verify the chain
 *     only, exactly as libpq does. Skipping the host-name check never turns
 *     verification off: `rejectUnauthorized` stays true and the CA is still
 *     loaded, only node's extra host-name requirement (which libpq does not
 *     apply in those modes) is dropped (review-176).
 */
function buildSslOptions({ verify, checkHostname = true, sslrootcert, sslcert, sslkey }) {
  if (sslcert && !sslkey) throw new Error("sslcert requires sslkey so the client certificate can be presented");
  if (sslkey && !sslcert) throw new Error("sslkey requires sslcert so the client certificate can be presented");
  const options = { rejectUnauthorized: Boolean(verify) };
  if (sslrootcert) options.ca = readPemFile(sslrootcert, "sslrootcert");
  if (sslcert) options.cert = readPemFile(sslcert, "sslcert");
  if (sslkey) options.key = readPemFile(sslkey, "sslkey");
  if (verify && !checkHostname) {
    options.checkServerIdentity = () => undefined;
  }
  return options;
}

/**
 * The internal client's TLS policy for one connection. It is never weaker than
 * the requested mode, and it never ignores an explicit CA or client
 * certificate:
 *
 *   disable          -> false (no TLS; certificate parameters are refused)
 *   unspecified/prefer/allow
 *                    -> undefined, unless a client certificate is configured,
 *                       in which case TLS is used so the certificate is
 *                       actually presented
 *   require          -> TLS; chain-verified when `sslrootcert` is present
 *   verify-ca        -> TLS, chain verified (the parser requires sslrootcert)
 *   verify-full      -> TLS, chain AND host name verified
 */
function sslOptionsForClient(connection = {}) {
  const mode = typeof connection.sslmode === "string" && connection.sslmode.length > 0 ? connection.sslmode : null;
  const hasCa = Boolean(connection.sslrootcert);
  const hasClientPair = Boolean(connection.sslcert) || Boolean(connection.sslkey);
  if (mode === "disable") {
    if (hasCa || hasClientPair) throw new Error("sslmode=disable cannot carry certificate parameters");
    return false;
  }
  if (mode === null || mode === "prefer" || mode === "allow") {
    if (!hasClientPair && !hasCa) return undefined;
    return buildSslOptions({
      verify: hasCa,
      sslrootcert: connection.sslrootcert,
      sslcert: connection.sslcert,
      sslkey: connection.sslkey
    });
  }
  if (mode === "require") {
    return buildSslOptions({
      verify: hasCa,
      // libpq's `require` verifies the certificate chain - never the host name -
      // as soon as a root certificate file is present (review-154/176).
      checkHostname: !hasCa,
      sslrootcert: connection.sslrootcert,
      sslcert: connection.sslcert,
      sslkey: connection.sslkey
    });
  }
  if (mode === "verify-ca") {
    if (!hasCa) {
      // libpq refuses to run verify-ca/verify-full without a root certificate
      // file; falling back to the system store would be a different policy.
      throw new Error(`${mode} requires sslrootcert so the certificate is really verified`);
    }
    return buildSslOptions({
      verify: true,
      checkHostname: false,
      sslrootcert: connection.sslrootcert,
      sslcert: connection.sslcert,
      sslkey: connection.sslkey
    });
  }
  if (mode === "verify-full") {
    if (!hasCa) {
      throw new Error(`${mode} requires sslrootcert so the certificate is really verified`);
    }
    return buildSslOptions({
      verify: true,
      checkHostname: true,
      sslrootcert: connection.sslrootcert,
      sslcert: connection.sslcert,
      sslkey: connection.sslkey
    });
  }
  throw new Error(`unsupported sslmode '${mode}'`);
}

/**
 * Environment for a tool process (review-152/154).
 *
 * The password travels only through PGPASSWORD and the SSL policy only through
 * the standard libpq variables. A stale value inherited from the parent
 * (PGPASSWORD, PGSSLMODE, PGSSLROOTCERT, PGSSLCERT, PGSSLKEY) is ALWAYS removed
 * first: the native tool must use exactly this connection's policy, otherwise
 * the native tool and the internal node-pg client could diverge (for example a
 * stale PGSSLROOTCERT making pg_dump verify while the internal check does not).
 */
function toolEnv(password, connection = {}) {
  const env = { ...process.env };
  for (const name of ["PGPASSWORD", "PGSSLMODE", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY"]) {
    delete env[name];
  }
  if (password) env.PGPASSWORD = String(password);
  const mode = typeof connection.sslmode === "string" && connection.sslmode.length > 0 ? connection.sslmode : null;
  if (mode) env.PGSSLMODE = mode;
  if (connection.sslrootcert) env.PGSSLROOTCERT = String(connection.sslrootcert);
  if (connection.sslcert) env.PGSSLCERT = String(connection.sslcert);
  if (connection.sslkey) env.PGSSLKEY = String(connection.sslkey);
  return env;
}

/** A tool must live inside the prepared cache; an injected path is never spawned. */
function assertToolPath(toolPath, cacheDir) {
  if (typeof toolPath !== "string" || toolPath.length === 0) throw new Error("tool path is required");
  const real = realPathOf(toolPath);
  if (!fs.existsSync(real)) throw new Error("tool path does not exist");
  if (!fs.statSync(real).isFile()) throw new Error("tool path is not a file");
  if (cacheDir) {
    const realCache = realPathOf(cacheDir);
    if (!isInsideDirectory(realCache, real)) {
      throw new Error(`refusing tool path outside the prepared cache: ${path.basename(real)}`);
    }
  }
  return real;
}

/**
 * Exports a custom-format dump. The destination is reserved exclusively with
 * `wx` before any work starts, so two concurrent runs cannot both win and an
 * existing file is never touched; the dump itself is written to a private 0700
 * directory and published with an atomic rename.
 */
async function dumpDatabase({
  tools,
  connection,
  outFile,
  timeoutMs,
  totalBudgetMs,
  closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
  shouldCancel = () => false
}) {
  if (!tools || !tools.pgDump) throw new Error("tools.pgDump is required");
  if (!outFile) throw new Error("outFile is required");
  const budget = assertBudget(timeoutMs, "timeoutMs", DEFAULT_COMMAND_TIMEOUT_MS);
  const operation = createOperationDeadline(totalBudgetMs, "pg_dump");
  operation.assertAlive();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  // Exclusive reservation: the loser of a race fails here, before dumping.
  let reservation;
  try {
    reservation = reserveOutput(outFile);
  } catch (error) {
    throw new Error(`refusing to overwrite existing dump '${path.basename(outFile)}'`);
  }

  const dumpParent = path.dirname(outFile);
  let privateDir = null;
  let failure = null;
  let published = false;
  let dumpCloseUnconfirmed = false;
  let publishedResult = null;
  try {
    const pgDump = assertToolPath(tools.pgDump, tools.cacheDir);
    // The private directory is created inside the (verified) output parent; a
    // failure here releases the reservation instead of leaving it behind.
    privateDir = fs.mkdtempSync(path.join(dumpParent, ".pgdump-"));
    try {
      fs.chmodSync(privateDir, 0o700);
    } catch {
      /* best effort */
    }
    const temp = path.join(privateDir, "dump");
    const result = await runCommand(
      pgDump,
      ["--format=custom", "--no-owner", "--no-privileges", "--file", temp, ...toolArgs(connection)],
      {
        timeoutMs: operation.step(budget),
        env: toolEnv(connection.password, connection),
        shouldCancel,
        closeGraceMs
      }
    );
    if (result.cancelled) {
      const error = new Error("pg_dump was cancelled");
      error.cancelled = true;
      throw error;
    }
    if (result.timedOut) {
      const error = new Error("pg_dump exceeded its time budget");
      error.timedOut = true;
      throw error;
    }
    if (result.spawnError) {
      // An async spawn error can still be followed by a real close, so it is
      // checked explicitly: nothing may be published from a tool that never ran.
      throw new Error("pg_dump could not be started");
    }
    if (!result.closeConfirmed) {
      // The child's end is unknown: its private directory may still be written
      // to, so it is kept and the failure says exactly that.
      dumpCloseUnconfirmed = true;
      throw new Error("pg_dump did not report a real close; its output was not published and its private directory was kept");
    }
    if (result.code !== 0) throw new Error(`pg_dump failed (exit ${result.code}); driver text suppressed`);

    // Publish only over the untouched reservation: if another process replaced
    // the destination meanwhile, refuse instead of overwriting its file.
    if (!reservationHolds(reservation)) {
      throw new Error("dump destination was replaced by another process; refusing to overwrite it");
    }
    fs.renameSync(temp, outFile);
    published = true;
    let mode = reservation.mode;
    try {
      fs.chmodSync(outFile, 0o600);
      mode = fs.statSync(outFile).mode & 0o777;
    } catch {
      /* report the mode that actually applied */
    }
    publishedResult = { outFile, bytes: fs.statSync(outFile).size, mode };
    return publishedResult;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Every cleanup failure is COLLECTED here (review-176). The previous bare
    // `catch {}` made a refused ownership proof or a real `rmSync` failure
    // indistinguishable from a clean removal.
    const cleanupFailures = [];
    if (privateDir && !dumpCloseUnconfirmed) {
      let confirmedOwned = true;
      try {
        // Only a directory this run created, still resolving inside its parent.
        assertOwnedDirWithin(dumpParent, privateDir);
      } catch {
        // Ownership is not confirmed: the directory is left untouched and the
        // failure is visible instead of being swallowed.
        confirmedOwned = false;
        cleanupFailures.push(
          new Error("the private dump directory was not confirmed as this run's own; it was left in place")
        );
      }
      if (confirmedOwned) {
        try {
          fs.rmSync(privateDir, { recursive: true, force: true });
        } catch {
          cleanupFailures.push(new Error("the private dump directory could not be removed; it was left in place"));
        }
        if (fs.existsSync(privateDir)) {
          cleanupFailures.push(new Error("the private dump directory still exists; its removal was not confirmed"));
        }
      }
    }
    if (failure && !published) {
      // The destination is still our untouched, empty reservation; a release
      // that leaves that file behind is a real, visible cleanup failure. A
      // destination someone else replaced is never touched and never reported.
      const released = releaseReservation(reservation);
      if (!released && reservationHolds(reservation)) {
        cleanupFailures.push(new Error("the reserved dump destination could not be removed; it was left in place"));
      }
    }
    if (cleanupFailures.length > 0) {
      if (failure) {
        // The primary failure keeps its identity; every cleanup failure is
        // attached to it instead of being printed or dropped.
        failure.cleanupFailures = cleanupFailures;
      } else if (publishedResult) {
        // The dump is real and stays on disk; the result says exactly that its
        // private working directory was not confirmed cleaned up, so the caller
        // can never report a silent, fully clean success.
        publishedResult.cleanupUnconfirmed = true;
        publishedResult.cleanupFailures = cleanupFailures;
      }
    }
  }
}

function withDeadline(promise, timeoutMs, message) {
  let timer = null;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, limit]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Verifies the restore target is a genuinely empty database: not only tables,
 * but views/materialized views, sequences, indexes, functions, enums/types,
 * extensions and any non-default schema.
 *
 * Every step — connect, identity query, emptiness query and the real end — draws
 * from ONE monotonic deadline (review-156), so the check can never add several
 * full budgets to a restore's total. Cancellation is honoured between steps, and
 * the client is ended with a bounded close grace instead of being "destroyed"
 * through a method the installed pg version does not expose.
 */
function emptyTargetError(message, code) {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}

/**
 * Really ends one client this run created, bounded by its own share of ONE
 * close grace. `destroy()` is deliberately not used: the installed pg version
 * does not expose it, and calling a missing method must never be swallowed as
 * if the connection had been closed.
 *
 * The real `end()` is ALWAYS requested (review-163). A grace that is already
 * spent means the completion cannot be confirmed, never that the socket may be
 * left open; the result then stays `closed: false` and the reason is returned
 * instead of being printed or dropped. The budget is never reset here - the
 * caller's getter hands out what is left of the one monotonic deadline.
 */
async function endClient(client, closeGraceMs) {
  const budget = typeof closeGraceMs === "function" ? closeGraceMs() : closeGraceMs;
  const endFn = client && typeof client.end === "function" ? client.end.bind(client) : null;
  if (!endFn) return { closed: false, error: emptyTargetError("the client exposes no end() to close it") };
  let failure = null;
  let timer = null;
  const attempt = Promise.resolve()
    .then(endFn)
    .then(
      () => "ended",
      (error) => {
        failure = error;
        return "failed";
      }
    );
  if (!(budget > 0)) {
    // Never an unhandled rejection: the late outcome is still observed, but the
    // close stays explicitly unconfirmed.
    attempt.catch(() => {});
    return {
      closed: false,
      endRequested: true,
      error: emptyTargetError(
        "the close grace was already spent; end() was requested but its completion is unconfirmed"
      )
    };
  }
  try {
    const outcome = await Promise.race([
      attempt,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), Math.max(1, Math.floor(budget)));
      })
    ]);
    if (outcome === "ended") return { closed: true, endRequested: true, error: null };
    if (outcome === "timeout") {
      return {
        closed: false,
        endRequested: true,
        error: emptyTargetError("client.end() did not settle within its close grace")
      };
    }
    return { closed: false, endRequested: true, error: failure || emptyTargetError("client.end() failed") };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * SQL the cancellation channel prepares in advance (review-176).
 *
 * These names live only in the channel's own session. `pg_cancel_backend`
 * targets exactly one pid and never a group; the observation reads the same
 * pid out of `pg_stat_activity`.
 */
const CANCEL_STATEMENT = "dataapi_store_tools_cancel_own_backend";
const OBSERVE_STATEMENT = "dataapi_store_tools_observe_own_backend";
const CANCEL_PREPARE_SQL = `PREPARE ${CANCEL_STATEMENT} (int) AS SELECT pg_cancel_backend($1)`;
const OBSERVE_PREPARE_SQL =
  `PREPARE ${OBSERVE_STATEMENT} (int) AS SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state <> 'idle'`;
/**
 * `PREPARE` only resolves the statement; PostgreSQL still PLANS it on its first
 * EXECUTE, and that planning reads the catalogs. The 174 runs measured the
 * consequence: under an ACCESS EXCLUSIVE lock on `pg_proc` the first EXECUTE of
 * a prepared cancel/observe statement blocked exactly like the unprepared one.
 * Both statements are therefore planned AND executed once here, while nothing
 * is locked, so only a cached plan remains for the wind-down.
 *
 * The warm-up parameter is `0`, which identifies no backend at all:
 * `pg_cancel_backend(0)` returns false without signalling anything, and the
 * observation matches no row. No other backend is ever addressed.
 */
const WARMUP_SQLS = [
  `EXPLAIN EXECUTE ${CANCEL_STATEMENT}(0)`,
  `EXPLAIN EXECUTE ${OBSERVE_STATEMENT}(0)`,
  `EXECUTE ${CANCEL_STATEMENT}(0)`,
  `EXECUTE ${OBSERVE_STATEMENT}(0)`
];

/**
 * Arms the SECOND connection this check owns (review-176).
 *
 * Stopping a server-side statement needs statements that can still be parsed
 * while the real query is blocked. A plain `SELECT pg_cancel_backend($1)` is
 * resolved through the catalogs, so a lock that blocks the real query can block
 * the cancellation request too - the 174/169 runs measured exactly that
 * ("cancel request exceeded its deadline"). This channel therefore connects,
 * PREPAREs and WARMS its cancel and observation statements BEFORE the emptiness
 * statement starts, so only a cached plan remains to be executed in the
 * wind-down.
 *
 * Every preparation step draws on the caller's ONE operation deadline and its
 * cancellation flag. The channel uses the same TLS policy and the same
 * credentials as the main connection, and the caller always ends it - including
 * when arming fails part-way, which is why the client is returned through the
 * `onClient` callback before it is connected.
 */
async function openCancellationChannel(connection, options = {}) {
  const { Client } = require("pg");
  const deadline = options.deadline;
  const step = typeof options.step === "function" ? options.step : (phase) => deadline.step(undefined, phase);
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const assertAlive = (phase) => {
    if (deadline && typeof deadline.assertAlive === "function") deadline.assertAlive(phase);
  };
  const takeBudget = (phase) => {
    // `step()` itself throws once the ONE operation budget is spent, so an
    // expired operation never starts a new side effect (review-178). An
    // unusable or sub-millisecond remainder is a strict failure - never a
    // fall-back to a large default and never a clamped 1 ms.
    const value = step(phase);
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw emptyTargetError(
        "the remaining operation budget is not a usable number; the cancellation channel was not started",
        "CANCEL_CHANNEL_UNAVAILABLE"
      );
    }
    if (value < 1) {
      throw emptyTargetError(
        "less than a millisecond of the operation budget was left; the cancellation channel was not started",
        "CANCEL_CHANNEL_UNAVAILABLE"
      );
    }
    return Math.floor(value);
  };

  if (shouldCancel()) {
    throw emptyTargetError("the check was cancelled before its cancellation channel was armed", "CANCELLED");
  }
  assertAlive("management");
  const connectBudget = takeBudget("management");
  const admin = new Client({
    host: connection.host,
    port: connection.port || 5432,
    database: connection.database,
    user: connection.user,
    password: connection.password,
    ssl: sslOptionsForClient(connection),
    connectionTimeoutMillis: connectBudget,
    statement_timeout: connectBudget
  });
  const channel = { client: admin, armed: false };
  // Hand the half-open client back immediately: a failure while connecting or
  // preparing must still end it instead of leaking the socket.
  if (typeof options.onClient === "function") options.onClient(channel);

  try {
    await withDeadline(admin.connect(), connectBudget, "the cancellation channel exceeded its deadline");
  } catch (cause) {
    const error = emptyTargetError(
      "the cancellation channel could not be reached with the requested connection policy",
      "CANCEL_CHANNEL_UNAVAILABLE"
    );
    error.cause = cause;
    throw error;
  }

  for (const sql of [CANCEL_PREPARE_SQL, OBSERVE_PREPARE_SQL]) {
    if (shouldCancel()) {
      throw emptyTargetError("the check was cancelled while arming its cancellation channel", "CANCELLED");
    }
    assertAlive("management");
    const prepareBudget = takeBudget("management");
    try {
      await withDeadline(
        admin.query(sql),
        prepareBudget,
        "the cancellation channel exceeded its deadline while preparing its statements"
      );
    } catch (cause) {
      const error = emptyTargetError(
        "the cancellation channel could not prepare its cancellation statements",
        "CANCEL_CHANNEL_UNAVAILABLE"
      );
      error.cause = cause;
      throw error;
    }
  }
  for (const sql of WARMUP_SQLS) {
    if (shouldCancel()) {
      throw emptyTargetError("the check was cancelled while arming its cancellation channel", "CANCELLED");
    }
    assertAlive("management");
    const warmupBudget = takeBudget("management");
    try {
      await withDeadline(
        admin.query(sql),
        warmupBudget,
        "the cancellation channel exceeded its deadline while warming its statements"
      );
    } catch (cause) {
      const error = emptyTargetError(
        "the cancellation channel could not warm its cancellation statements",
        "CANCEL_CHANNEL_UNAVAILABLE"
      );
      error.cause = cause;
      throw error;
    }
  }
  channel.armed = true;
  return channel;
}

/**
 * Cancels and CONFIRMS the end of one backend this check owns (review-161/176).
 *
 * Closing the socket is not evidence that the server stopped executing a
 * statement, so this executes the statements the channel prepared in advance,
 * then observes `pg_stat_activity` until exactly that backend is no longer
 * active. Only this check's own positive pid is ever targeted; no global
 * environment and no other backend is touched.
 *
 * `channel` is the object returned by {@link openCancellationChannel}; the
 * caller ends that channel itself, so a failed close is never swallowed here.
 */
async function cancelOwnBackend(channel, pid, left) {
  const result = { ended: false, error: null };
  if (!Number.isInteger(pid) || pid <= 0) {
    // Never touch an unknown or foreign backend: only our own positive pid.
    result.error = emptyTargetError("refusing to cancel a backend that is not this check's own positive pid");
    return result;
  }
  if (!channel || !channel.client || !channel.armed) {
    result.error = emptyTargetError(
      "no prepared cancellation channel was available to stop the in-flight query",
      "CANCEL_CHANNEL_UNAVAILABLE"
    );
    return result;
  }
  if (!(left() > 0)) {
    result.error = emptyTargetError("no close grace was left to cancel the in-flight query");
    return result;
  }
  const client = channel.client;
  try {
    await withDeadline(
      client.query(`EXECUTE ${CANCEL_STATEMENT}(${pid})`),
      left(),
      "cancel request exceeded its deadline"
    );
    for (;;) {
      if (!(left() > 0)) {
        result.error = emptyTargetError("the in-flight query was still active when the close grace ended");
        return result;
      }
      const active = await withDeadline(
        client.query(`EXECUTE ${OBSERVE_STATEMENT}(${pid})`),
        left(),
        "cancel observation exceeded its deadline"
      );
      if (active.rowCount === 0) {
        result.ended = true;
        return result;
      }
      await delay(50);
    }
  } catch (error) {
    result.error = error;
    return result;
  }
}

async function assertEmptyTarget(connection, options = {}) {
  const budget = assertBudget(options.timeoutMs, "timeoutMs", 10000);
  const closeGraceMs = assertBudget(options.closeGraceMs, "closeGraceMs", DEFAULT_CLOSE_GRACE_MS);
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const deadline = options.deadline || createCommandDeadline(budget, "restore target check");
  const step = (phase, preferred) => deadline.step(preferred === undefined ? budget : preferred, phase);
  const { Client } = require("pg");
  const connectBudget = step("connect");
  const client = new Client({
    host: connection.host,
    port: connection.port || 5432,
    database: connection.database,
    user: connection.user,
    password: connection.password,
    // The internal emptiness check uses the same TLS policy as the external
    // tool (review-152): `require` stays encrypted, verify-* stays verified.
    ssl: sslOptionsForClient(connection),
    // Real client-side connect bound and a real server-side statement bound, so
    // a stuck socket or statement cannot outlive the check (review-156).
    connectionTimeoutMillis: connectBudget,
    // The server-side statement bound is the REAL remaining budget, never a
    // multiple of it (review-161): a statement that outlives the operation must
    // be cancelled by the server itself.
    statement_timeout: Math.max(1, Math.min(Math.floor(connectBudget), 3600000))
  });

  let failure = null;
  let backendPid = null;
  // The statement that is really in flight right now (review-169). Its raw
  // promise is kept so the wind-down can CONFIRM that the server statement
  // ended, instead of treating a socket close as proof.
  let inFlight = null;
  // The second connection this check owns: it carries the statements that stop
  // this check's own backend (review-176). It is registered before it connects
  // so a failure in any preparation step still ends it.
  let channel = null;

  // Runs the REAL statement and, while it is pending, watches both the single
  // operation deadline and `shouldCancel` (review-169). A cancellation that
  // arrives mid-statement rejects here promptly; the raw promise is then
  // cancelled and awaited in the wind-down. The statement budget is taken and
  // the deadline re-checked BEFORE the query object exists, so an expired or
  // cancelled operation never starts a new statement (review-156/161/163).
  const startGuardedQuery = (sql, phase, timeoutMessage) => {
    deadline.assertAlive(phase);
    const stepBudget = step(phase);
    const raw = client.query(sql);
    const tracked = { phase, raw, settled: false };
    raw.then(
      () => {
        tracked.settled = true;
      },
      () => {
        tracked.settled = true;
      }
    );
    inFlight = tracked;
    return new Promise((resolve, reject) => {
      let done = false;
      let timer = null;
      let poll = null;
      const finish = (settle, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        settle(value);
      };
      timer = setTimeout(() => finish(reject, emptyTargetError(timeoutMessage)), stepBudget);
      poll = setInterval(() => {
        if (done) return;
        if (shouldCancel()) {
          finish(reject, emptyTargetError(`${phase} was cancelled while the statement was running`, "CANCELLED"));
        } else if (deadline.remaining() <= 0) {
          finish(reject, emptyTargetError(timeoutMessage));
        }
      }, 25);
      if (poll.unref) poll.unref();
      raw.then((value) => finish(resolve, value), (error) => finish(reject, error));
    });
  };

  try {
    if (shouldCancel()) throw emptyTargetError("restore target check was cancelled before it connected", "CANCELLED");
    deadline.assertAlive("connect");
    try {
      await withDeadline(client.connect(), connectBudget, "restore target connect exceeded its deadline");
    } catch (error) {
      // A stable class: the test asserts a TLS/connection refusal, not a missing
      // tool, a process timeout or a malformed dump.
      throw emptyTargetError("restore target could not be reached with the requested connection policy", "TARGET_UNREACHABLE");
    }

    // Arm the channel that can stop this check's own statement BEFORE any
    // statement runs (review-176): a catalog lock that blocks the emptiness
    // query must never be able to block the means of stopping it as well.
    channel = await openCancellationChannel(connection, {
      deadline,
      step,
      shouldCancel,
      onClient: (opened) => {
        channel = opened;
      }
    });

    // Knowing this check's own backend lets an expiry or cancellation really end
    // an in-flight statement instead of only closing the socket (review-161).
    const pidResult = await startGuardedQuery(
      "SELECT pg_backend_pid() AS pid",
      "identity",
      "restore target pid lookup exceeded its deadline"
    );
    backendPid = Number(pidResult.rows[0] && pidResult.rows[0].pid) || null;

    if (shouldCancel()) throw emptyTargetError("restore target check was cancelled", "CANCELLED");
    deadline.assertAlive("identity");
    const identity = await startGuardedQuery(
      "SELECT current_database() AS db",
      "identity",
      "restore target identity check exceeded its deadline"
    );
    if (!identity.rows[0] || identity.rows[0].db !== connection.database) {
      throw emptyTargetError("connected database does not match the requested restore target");
    }

    if (shouldCancel()) throw emptyTargetError("restore target check was cancelled", "CANCELLED");
    deadline.assertAlive("counts");
    const counts = await startGuardedQuery(
      `SELECT
         (SELECT count(*)::int FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
             AND c.relkind IN ('r','p','v','m','S','f')) AS relations,
         (SELECT count(*)::int FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname NOT IN ('pg_catalog','information_schema')) AS functions,
         (SELECT count(*)::int FROM pg_type t
            JOIN pg_namespace n ON n.oid = t.typnamespace
           WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND t.typtype = 'e') AS enums,
         (SELECT count(*)::int FROM pg_extension WHERE extname <> 'plpgsql') AS extensions,
         (SELECT count(*)::int FROM pg_namespace
           WHERE nspname NOT IN ('pg_catalog','information_schema','public','pg_toast')) AS schemas`,
      "counts",
      "restore target emptiness check exceeded its deadline"
    );

    const row = counts.rows[0];
    const total =
      Number(row.relations) + Number(row.functions) + Number(row.enums) + Number(row.extensions) + Number(row.schemas);
    if (total > 0) {
      throw emptyTargetError(
        `restore target is not empty (relations=${row.relations}, functions=${row.functions}, enums=${row.enums}, ` +
          `extensions=${row.extensions}, schemas=${row.schemas})`,
        "TARGET_NOT_EMPTY"
      );
    }
    return { relations: 0, functions: 0, enums: 0, extensions: 0, schemas: 0 };
  } catch (error) {
    failure = error;
    // ONE monotonic close deadline for the whole wind-down (review-163): the
    // in-flight cancel, the settlement wait and the real end of BOTH own
    // connections draw from the same window, and every close failure is
    // attached to the primary failure instead of being printed or dropped.
    const closeDeadline = performance.now() + closeGraceMs;
    const graceLeft = () => Math.max(0, closeDeadline - performance.now());
    // A socket close is not proof the server statement stopped. If a real
    // statement is still running, cancel this run's OWN backend and CONFIRM it
    // is no longer active, then confirm the original SQL promise really settled
    // (review-161/169). Every failure stays visible on the primary error.
    if (backendPid !== null && inFlight && !inFlight.settled) {
      const cancelled = await cancelOwnBackend(channel, backendPid, graceLeft);
      if (!cancelled.ended) {
        error.cancelFailure =
          cancelled.error || emptyTargetError("the in-flight query could not be confirmed stopped");
      }
      // The statement has already been confirmed stopped server-side, so this
      // only waits for the client to observe the end of its own promise. It is
      // bounded by what is left of the ONE close grace - never padded with a
      // fresh allowance - and never starts a new statement (review-176).
      const settled = await Promise.race([
        inFlight.raw.then(
          () => true,
          () => true
        ),
        delay(graceLeft()).then(() => false)
      ]);
      if (!settled) {
        error.statementSettlementFailure = emptyTargetError(
          "the in-flight statement did not end within the close grace"
        );
      }
    }
    if (channel && channel.client) {
      const endedChannel = await endClient(channel.client, graceLeft);
      if (!endedChannel.closed) {
        error.cancelEndFailure =
          endedChannel.error || emptyTargetError("the cancellation channel was not confirmed closed");
      }
    }
    const ended = await endClient(client, graceLeft);
    if (!ended.closed) {
      error.endFailure = ended.error || emptyTargetError("the restore target client was not confirmed closed");
    }
    throw error;
  } finally {
    // Only the successful path still needs an end; the failure path above has
    // already ended both own clients inside the same close deadline. Both are
    // ended even when the first close is unconfirmed, and an unconfirmed close
    // is a real failure of the check instead of a silent success.
    if (!failure) {
      // ONE monotonic close deadline here too (review-178): the two own
      // connections share a single window instead of each receiving a fresh
      // full grace, and only real remaining time is ever observed.
      const closeDeadline = performance.now() + closeGraceMs;
      const graceLeft = () => Math.max(0, closeDeadline - performance.now());
      const closeFailures = [];
      if (channel && channel.client) {
        const endedChannel = await endClient(channel.client, graceLeft);
        if (!endedChannel.closed) {
          closeFailures.push(
            endedChannel.error || emptyTargetError("the cancellation channel was not confirmed closed")
          );
        }
      }
      const ended = await endClient(client, graceLeft);
      if (!ended.closed) {
        closeFailures.push(ended.error || emptyTargetError("the restore target client was not confirmed closed"));
      }
      if (closeFailures.length > 0) {
        const [first, ...rest] = closeFailures;
        if (rest.length > 0) first.additionalCloseFailures = rest;
        throw first;
      }
    }
  }
}

/**
 * Restores a custom-format dump into an isolated target. The target must be
 * genuinely empty; there is no bypass flag for normal restores. The restore runs
 * as a single transaction so a corrupted or half-readable dump rolls back
 * completely instead of leaving a partial restore.
 */
async function restoreDatabase({
  tools,
  connection,
  inFile,
  timeoutMs,
  totalBudgetMs,
  closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
  shouldCancel = () => false
}) {
  if (!tools || !tools.pgRestore) throw new Error("tools.pgRestore is required");
  if (!inFile || !fs.existsSync(inFile)) throw new Error("dump file does not exist");
  const budget = assertBudget(timeoutMs, "timeoutMs", DEFAULT_COMMAND_TIMEOUT_MS);
  const operation = createOperationDeadline(totalBudgetMs, "pg_restore");
  const pgRestore = assertToolPath(tools.pgRestore, tools.cacheDir);
  operation.assertAlive();
  // The empty-target check shares the restore's single total budget and its
  // cancellation, and it may not start pg_restore afterwards (review-156).
  await assertEmptyTarget(connection, {
    timeoutMs: Math.min(budget, 30000),
    deadline: operation,
    closeGraceMs,
    shouldCancel
  });
  if (shouldCancel()) {
    const error = new Error("pg_restore was cancelled before it started");
    error.cancelled = true;
    throw error;
  }
  const result = await runCommand(
    pgRestore,
    ["--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges", ...toolArgs(connection, [inFile])],
    { timeoutMs: operation.step(budget), env: toolEnv(connection.password, connection), shouldCancel, closeGraceMs }
  );
  if (result.cancelled) {
    const error = new Error("pg_restore was cancelled");
    error.cancelled = true;
    throw error;
  }
  if (result.timedOut) {
    const error = new Error("pg_restore exceeded its time budget");
    error.timedOut = true;
    throw error;
  }
  if (result.spawnError) {
    throw new Error("pg_restore could not be started");
  }
  if (!result.closeConfirmed) {
    throw new Error(
      "pg_restore did not report a real close; the restore result cannot be confirmed (the single transaction either committed or was rolled back by the server)"
    );
  }
  if (result.code !== 0) {
    throw new Error(`pg_restore failed (exit ${result.code}); driver text suppressed`);
  }
  return { inFile, restored: true };
}

module.exports = {
  TOOL_ARCHIVE,
  TOOL_BYTES,
  TOOL_CHECKSUM_URL,
  TOOL_MAJOR,
  TOOL_RELEASE,
  TOOL_URL,
  CHECKSUM_MAX_BYTES,
  DEFAULT_CHECKSUM_TIMEOUT_MS,
  DEFAULT_CLOSE_GRACE_MS,
  LISTING_MAX_BYTES,
  LISTING_MAX_ENTRIES,
  assertEmptyTarget,
  assertOwnedDirWithin,
  assertToolPath,
  assertToolMajor,
  cancelOwnBackend,
  defaultCacheDir,
  createCommandDeadline,
  createOperationDeadline,
  downloadToFile,
  dumpDatabase,
  endClient,
  fetchVendorChecksum,
  fileSha256,
  parseTarListing,
  preparePgBackupTools,
  readBoundedText,
  readLockRecord,
  redactConnection,
  releaseOwnLock,
  releaseReservation,
  reservationHolds,
  reserveOutput,
  restoreDatabase,
  runCommand,
  toolArgs,
  toolEnv,
  sslOptionsForClient,
  toolVersions,
  tryRecoverDeadLock,
  observeChild,
  waitForChildClose,
  withPrepareLock
};
