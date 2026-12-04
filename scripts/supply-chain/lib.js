"use strict";
// Shared helpers for the supply-chain preparation package. Read-only: nothing
// here installs, upgrades, or mutates dependencies.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const LOCKFILES = ["package.json", "package-lock.json"];
const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_REAP_RETRY_MS = 150;
const DEFAULT_REAP_MAX_ATTEMPTS = 40;
const DEFAULT_CLOSE_GRACE_MS = 1500;
const DEFAULT_CLOSE_RELEASE_GRACE_MS = 50;

function sha256File(filePath) {
  const data = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(data).digest("hex");
}

function strictHash(filePath) {
  const stats = fs.lstatSync(filePath);
  if (stats.isSymbolicLink()) throw new Error(`${filePath} is a link`);
  if (!stats.isFile()) throw new Error(`${filePath} is not a regular file`);
  return sha256File(filePath);
}

const SAFE_DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// One validated scope shared by discovery and hashing (review 120). The tools
// root itself must resolve to <workspaceReal>/tools and must not be a link; each
// member must resolve to a direct child of that root. Rejected entries are
// recorded with a reason and are never read or hashed, so no external file is
// touched after a rejection.
function resolveScanScope(root, options = {}) {
  const mode = options.mode === "main" ? "main" : "all";
  const workspace = path.resolve(root);
  let workspaceReal = workspace;
  try {
    workspaceReal = fs.realpathSync(workspace);
  } catch {}
  const scope = { workspace, workspaceReal, mode, toolsRoot: null, members: [], notPackages: [], rejected: [] };
  if (mode === "main") return scope;

  const toolsDir = path.join(workspace, "tools");
  if (!fs.existsSync(toolsDir)) return scope;

  let rootStats;
  try {
    rootStats = fs.lstatSync(toolsDir);
  } catch {
    scope.rejected.push({ id: "tools", name: "tools", reason: "tools directory could not be read" });
    return scope;
  }
  if (rootStats.isSymbolicLink()) {
    scope.rejected.push({ id: "tools", name: "tools", reason: "tools root is a link; refusing to follow it" });
    return scope;
  }
  if (!rootStats.isDirectory()) {
    scope.rejected.push({ id: "tools", name: "tools", reason: "tools is not a directory" });
    return scope;
  }
  let realToolsRoot;
  try {
    realToolsRoot = fs.realpathSync(toolsDir);
  } catch {
    scope.rejected.push({ id: "tools", name: "tools", reason: "tools directory could not be resolved" });
    return scope;
  }
  if (realToolsRoot !== path.join(workspaceReal, "tools")) {
    scope.rejected.push({ id: "tools", name: "tools", reason: "tools root escapes the workspace" });
    return scope;
  }
  scope.toolsRoot = { dir: toolsDir, real: realToolsRoot };

  for (const entry of fs.readdirSync(toolsDir).sort()) {
    const id = `tools/${entry}`;
    const dir = path.join(toolsDir, entry);
    let stats;
    try {
      stats = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) {
      scope.rejected.push({ id, name: entry, reason: "member is a link; refusing to follow it" });
      continue;
    }
    if (!stats.isDirectory()) continue;
    if (!fs.existsSync(path.join(dir, "package.json"))) {
      // A plain directory without a package manifest is simply not a package.
      scope.notPackages.push({ id, name: entry });
      continue;
    }
    if (!SAFE_DIR_NAME.test(entry)) {
      scope.rejected.push({ id, name: entry, reason: "unsafe directory name" });
      continue;
    }
    let realDir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      scope.rejected.push({ id, name: entry, reason: "package directory could not be resolved" });
      continue;
    }
    if (realDir !== path.join(realToolsRoot, entry)) {
      scope.rejected.push({ id, name: entry, reason: "resolved path escapes tools/" });
      continue;
    }
    if (!fs.existsSync(path.join(dir, "package-lock.json"))) {
      scope.rejected.push({ id, name: entry, reason: "no package-lock.json" });
      continue;
    }
    let filesOk = true;
    for (const file of LOCKFILES) {
      const stats2 = fs.lstatSync(path.join(dir, file));
      if (stats2.isSymbolicLink() || !stats2.isFile()) {
        scope.rejected.push({ id, name: entry, reason: `${file} is not a regular file` });
        filesOk = false;
        break;
      }
    }
    if (!filesOk) continue;
    try {
      JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    } catch {
      scope.rejected.push({ id, name: entry, reason: "package.json could not be parsed" });
      continue;
    }
    scope.members.push({ id, name: entry, relPath: id, abs: dir });
  }
  return scope;
}

function snapshotLockfiles(root, scopeInput) {
  const scope = scopeInput && Array.isArray(scopeInput.members) ? scopeInput : resolveScanScope(root, { mode: "all" });
  const snapshot = {};
  const record = (rel, abs) => {
    try {
      snapshot[rel] = strictHash(abs);
    } catch {}
  };
  for (const rel of LOCKFILES) record(rel, path.join(scope.workspace, rel));
  // Independent developer tools own their own lockfiles; record only members
  // that passed the shared scope validation, never a rejected or external path.
  for (const member of scope.members) {
    for (const rel of LOCKFILES) record(`${member.relPath}/${rel}`, path.join(member.abs, rel));
  }
  return snapshot;
}

function diffSnapshots(before, after) {
  const changed = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] !== after[key]) changed.push(key);
  }
  return changed;
}

// Environment variables whose *name* looks like a credential are treated as
// known secrets. This intentionally includes bare KEY names (review 109: the
// earlier pattern dropped KEY and leaked FIXTURE_KEY values). Value length 6
// avoids redacting booleans/flags such as "true".
const SECRET_ENV_NAME = /(TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|APIKEY|AUTH)/i;

// Header/credential keys inside structured payloads (npm error objects carry a
// `headers` map with authorization/cookie, for example).
const SENSITIVE_KEY =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|access[-_]?token|token|password|passwd|_auth|_authtoken|_password|npm-auth-token|npm[-_]?token|auth|authtoken|client[-_]?secret|secret|private[-_]?key)$/i;

function redactKnownSecrets(text) {
  let output = String(text ?? "");
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || value.length < 6) continue;
    if (!SECRET_ENV_NAME.test(key)) continue;
    output = output.split(value).join("[REDACTED]");
  }
  return output;
}

// Redact Authorization/Cookie style header lines, URL userinfo and query-string
// credentials. These never come from the scanning inputs; they only ever appear
// in error/tool output, so masking them cannot alter the scan basis.
function redactKnownShapes(text) {
  let output = String(text ?? "");
  output = output.replace(
    /(["']?(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic|Token)\s+[^\s,;"'}]+|[^\s,;"'}]+)/gi,
    "$1[REDACTED]"
  );
  output = output.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/@\s"']+)@/gi, "$1[REDACTED]@");
  output = output.replace(
    /([?&](?:token|api[_-]?key|access[_-]?token|auth|password|npm[_-]?token)=)[^&\s"']+/gi,
    "$1[REDACTED]"
  );
  return output;
}

function redact(text) {
  return redactKnownShapes(redactKnownSecrets(text));
}

function uniqueKey(store, key) {
  if (!Object.prototype.hasOwnProperty.call(store, key)) return key;
  let index = 2;
  while (Object.prototype.hasOwnProperty.call(store, `${key}#${index}`)) index += 1;
  return `${key}#${index}`;
}

// Structural sanitizer for persisted JSON. Both values and *property keys* are
// sanitized (review 109: a secret that appears as a JSON key previously leaked),
// and keys that name credentials are masked wholesale.
function sanitizeJson(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item));
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      const safeKey = uniqueKey(output, redact(key));
      if (SENSITIVE_KEY.test(key) && entry !== null && typeof entry !== "object") {
        output[safeKey] = "[REDACTED]";
      } else {
        output[safeKey] = sanitizeJson(entry);
      }
    }
    return output;
  }
  return value;
}

function assertSafeRunId(runId) {
  if (typeof runId !== "string" || !SAFE_RUN_ID.test(runId) || runId.includes("..")) {
    throw new Error(
      `unsafe runId ${JSON.stringify(runId)}: must match ${String(SAFE_RUN_ID)} and contain no path segments`
    );
  }
  return runId;
}

// Controlled output directory: never escapes <workspace>/.cache/supply-chain.
function resolveRunDir(workspace, runId) {
  const base = path.resolve(workspace, ".cache", "supply-chain");
  const dir = path.resolve(base, assertSafeRunId(runId));
  const rel = path.relative(base, dir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`runId ${JSON.stringify(runId)} escapes .cache/supply-chain`);
  }
  return dir;
}

function defaultKill(child) {
  try {
    return child.kill("SIGKILL") !== false;
  } catch {
    return false;
  }
}

// Bounded subprocess: hard timeout, abort kill+reap, always reaped, no detached
// output. A signal that is already aborted never spawns a child at all.
//
// Cancellation/liveness rules (review 109):
//   - `exit` is NOT `close`. Once the process exit status is observed the child
//     is dead, but completion is only confirmed by the real `close` event.
//   - After an exit without close, the owned stdio handles are released inside a
//     bounded window; if close is still never observed the result carries
//     closeObserved:false and cleanupFailed:true rather than pretending success.
//   - A failed or throwing first kill is retried a bounded number of times; a
//     child that can never be confirmed as reclaimed yields cleanupFailed:true.
//
// Test seams (never used by the production entry points): `killChild(child,
// attempt) => boolean` replaces the SIGKILL call, `onSpawn(child)` exposes the
// owned child handle so a fixture can reclaim it in its own finally block, and
// `closeGraceMs`/`closeReleaseGraceMs` shorten the bounded close window.
function runBounded(command, args, options = {}) {
  const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 30000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000) {
    return Promise.reject(new Error("timeoutMs must be a positive integer <= 600000"));
  }
  const signal = options.signal;
  if (signal && signal.aborted) {
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      spawned: false,
      reaped: null,
      closeObserved: false,
      cleanupFailed: false,
      reason: "aborted before spawn"
    });
  }
  const killChild = typeof options.killChild === "function" ? options.killChild : defaultKill;
  const reapRetryMs = Number.isInteger(options.reapRetryMs) && options.reapRetryMs > 0 ? options.reapRetryMs : DEFAULT_REAP_RETRY_MS;
  const reapMaxAttempts =
    Number.isInteger(options.reapMaxAttempts) && options.reapMaxAttempts > 0 ? options.reapMaxAttempts : DEFAULT_REAP_MAX_ATTEMPTS;
  const closeGraceMs = Number.isInteger(options.closeGraceMs) && options.closeGraceMs > 0 ? options.closeGraceMs : DEFAULT_CLOSE_GRACE_MS;
  const closeReleaseGraceMs =
    Number.isInteger(options.closeReleaseGraceMs) && options.closeReleaseGraceMs > 0
      ? options.closeReleaseGraceMs
      : DEFAULT_CLOSE_RELEASE_GRACE_MS;

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let reaped = false;
    let closeObserved = false;
    let cleanupFailed = false;
    let reapAttempts = 0;
    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let stdioReleased = false;
    let timer = null;
    let reapTimer = null;
    let closeGraceTimer = null;
    let closeReleaseTimer = null;
    let child = null;

    const cleanupTimers = () => {
      if (timer) clearTimeout(timer);
      if (reapTimer) clearTimeout(reapTimer);
      if (closeGraceTimer) clearTimeout(closeGraceTimer);
      if (closeReleaseTimer) clearTimeout(closeReleaseTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const finalize = (extra = {}) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({
        code: null,
        stdout,
        stderr,
        timedOut,
        aborted,
        spawned: Boolean(child),
        reaped,
        closeObserved,
        cleanupFailed,
        reapAttempts,
        pid: child && child.pid ? child.pid : null,
        ...extra
      });
    };
    const isAlive = () => Boolean(child) && child.exitCode === null && child.signalCode === null;
    // Release only the stdio handles this process owns; the child's own ends are
    // not ours to close.
    const releaseOwnedStdio = () => {
      if (stdioReleased || !child) return;
      stdioReleased = true;
      for (const stream of [child.stdout, child.stderr]) {
        try {
          if (stream && !stream.destroyed) stream.destroy();
        } catch {}
      }
    };
    // Bounded wait for the real close event after an exit. Only if close is still
    // absent after our own stdio is released do we report a cleanup failure.
    const beginCloseGrace = () => {
      if (settled || closeGraceTimer) return;
      closeGraceTimer = setTimeout(() => {
        if (settled) return;
        releaseOwnedStdio();
        closeReleaseTimer = setTimeout(() => {
          if (settled) return;
          cleanupFailed = true;
          finalize({ code: exitCode, signal: exitSignal, reason: "child exited but close was never observed" });
        }, closeReleaseGraceMs);
      }, closeGraceMs);
    };
    const tryKill = () => {
      let killed = false;
      try {
        killed = killChild(child, reapAttempts) !== false;
      } catch {
        killed = false;
      }
      return killed;
    };
    // Bounded reclaim loop for a live child. An already-exited child is not a
    // reason to settle: it still waits for the real close via beginCloseGrace.
    const reap = () => {
      if (settled) return;
      if (!child || !child.pid) {
        cleanupFailed = true;
        return finalize({ reason: "no owned child handle to reap" });
      }
      if (!isAlive()) {
        reaped = true;
        return beginCloseGrace();
      }
      reapAttempts += 1;
      tryKill();
      if (reapAttempts < reapMaxAttempts) {
        reapTimer = setTimeout(reap, reapRetryMs);
      } else {
        cleanupFailed = true;
        releaseOwnedStdio();
        finalize({ reason: `child ${child.pid} could not be confirmed as reclaimed after ${reapAttempts} attempts` });
      }
    };
    const onAbort = () => {
      if (settled) return;
      aborted = true;
      reap();
    };

    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env || {}) },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      child = null;
      return finalize({ error: String((error && error.message) || error) });
    }
    if (typeof options.onSpawn === "function") {
      try {
        options.onSpawn(child, { command, args, cwd: options.cwd });
      } catch {}
    }

    timer = setTimeout(() => {
      timedOut = true;
      reap();
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      const message = String((error && error.message) || error);
      finalize({ error: message, stderr: stderr + message });
    });
    child.on("exit", (code, signalName) => {
      exited = true;
      reaped = true;
      exitCode = code;
      exitSignal = signalName;
      if (settled) return;
      // Exit status proves the process is gone, but it is not the close event:
      // wait (bounded) for the real close before reporting completion.
      beginCloseGrace();
    });
    child.on("close", (code) => {
      if (settled) return;
      closeObserved = true;
      if (exited || aborted || timedOut) reaped = true;
      finalize({ code });
    });
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
}

// Exclusive, owner-only output: refuses to overwrite an existing report, and
// requests POSIX mode 0600. On Windows the mode argument is not enforced by the
// filesystem; ACL inheritance from the parent directory applies instead.
function writeExclusive(filePath, contents, options = {}) {
  const mode = options.mode === undefined ? 0o600 : options.mode;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const handle = fs.openSync(filePath, "wx", mode);
  try {
    fs.writeFileSync(handle, contents);
  } finally {
    fs.closeSync(handle);
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, mode);
    } catch {}
  }
  return { path: filePath, mode, modeEnforced: process.platform !== "win32" };
}

module.exports = {
  LOCKFILES,
  SAFE_RUN_ID,
  SAFE_DIR_NAME,
  sha256File,
  strictHash,
  resolveScanScope,
  snapshotLockfiles,
  diffSnapshots,
  redact,
  sanitizeJson,
  assertSafeRunId,
  resolveRunDir,
  runBounded,
  writeExclusive
};
