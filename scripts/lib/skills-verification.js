"use strict";

// Isolation helpers for the skills verification script (review-74).
//
// Everything here creates its own workspace, database, loopback server and
// fixture identities. Nothing reads or writes the developer's real workspace,
// existing dataapi.sqlite, accounts or locks.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const CLI_ENTRY = path.join(ROOT, "src", "cli", "bin.js");
const SKILL_IDS = ["author-sql-api", "debug-run", "governed-consumption", "publish-review"];
const SKILL_ROOT = path.join(ROOT, ".agents", "skills");

function createRunId() {
  return crypto.randomBytes(6).toString("hex");
}

function createIsolation(runId) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-skills-" + runId + "-"));
  const workspace = path.join(base, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  return {
    runId,
    base,
    workspace,
    dbPath: path.join(base, "dataapi-isolated.sqlite"),
    logs: path.join(base, "logs")
  };
}

const OWNED_RUNS = new Set();

function registerOwnedRun(isolation) {
  OWNED_RUNS.add(path.resolve(isolation.base));
  return isolation;
}

function isOwnedRun(candidate) {
  const target = path.resolve(candidate);
  if (!OWNED_RUNS.has(target)) return false;
  const real = fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
  return real === target;
}

// A candidate path must stay inside its run directory; anything else is refused
// instead of being cleaned up.
function assertContained(rootDir, candidate) {
  const root = path.resolve(rootDir);
  const target = path.resolve(candidate);
  if (target !== root && !target.startsWith(root + path.sep)) {
    const error = new Error("refusing to touch a path outside the isolated run directory");
    error.code = "SKILLS_PATH_ESCAPE";
    throw error;
  }
  return target;
}

function hashFile(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function hashTree(entries) {
  const out = {};
  for (const entry of entries) {
    if (fs.existsSync(entry)) out[entry] = hashFile(entry);
  }
  return out;
}

function skillPath(id) {
  const file = path.join(SKILL_ROOT, id, "SKILL.md");
  assertContained(SKILL_ROOT, file);
  return file;
}

function readSkill(id) {
  return fs.readFileSync(skillPath(id), "utf8");
}

function assertSkillContains(id, needles, label) {
  const text = readSkill(id);
  for (const needle of needles) {
    if (!text.includes(needle)) {
      const error = new Error(`${label || id}: SKILL.md does not contain the required rule ${JSON.stringify(needle)}`);
      error.code = "SKILLS_RULE_MISSING";
      throw error;
    }
  }
  return text;
}

// Generic bounded child runner: the deadline kills and reaps the child instead
// of merely racing its promise.
function runProcess(command, args, options = {}) {
  const timeout = options.timeoutMs === undefined ? 30_000 : options.timeoutMs;
  const childEnv = options.env || process.env;
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const kill = () => {
      if (settled) return;
      timedOut = true;
      // A real kill, not a race: the child must actually stop.
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(kill, Math.max(1, timeout));
    if (options.signal) {
      if (options.signal.aborted) kill();
      else options.signal.addEventListener("abort", kill, { once: true });
    }
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", kill);
      resolve({ code, timedOut, stdout, stderr });
    };
    child.on("close", (code) => finish(code === null ? -1 : code));
    child.on("error", () => finish(-1));
  });
}

function runCli(isolation, args, options = {}) {
  return runProcess(process.execPath, [CLI_ENTRY, ...args], {
    cwd: options.cwd || isolation.workspace,
    env: options.env || isolation.env || process.env,
    timeoutMs: options.timeoutMs,
    signal: options.signal
  });
}

async function withDeadline(promiseFactory, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(promiseFactory),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`${label} exceeded its ${timeoutMs}ms deadline`);
          error.code = "SKILLS_DEADLINE";
          reject(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function jsonFetch(url, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  // Always own a controller: the per-call budget must abort even when an outer
  // signal is also supplied (the two budgets must combine, not shadow).
  const controller = new AbortController();
  const signal = controller.signal;
  const onOuterAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  let timer = null;
  if (options.timeoutMs) {
    timer = setTimeout(() => controller.abort(), Math.max(1, options.timeoutMs));
  }
  let response;
  try {
    const request = fetch(url, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal
    });
    const resolved = await request;
    // The body read stays under the same abort signal: a stalled body is
    // cancelled, not merely raced past the header.
    const text = await resolved.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: resolved.status, body };
  } finally {
    if (timer) clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener("abort", onOuterAbort);
  }
}

// One absolute deadline for a whole operation: every child fetch/spawn receives
// the derived signal and the remaining time. Aborting actually cancels the I/O.
function createDeadline(timeoutMs, label) {
  const controller = new AbortController();
  // Monotonic time so a wall-clock jump cannot extend or shorten the budget.
  const startedAt = performance.now();
  const expiresAt = startedAt + timeoutMs;
  let timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    label,
    signal: controller.signal,
    startedAt,
    remainingMs: () => Math.max(0, expiresAt - performance.now()),
    expired: () => performance.now() >= expiresAt,
    check(step) {
      if (this.expired()) {
        const error = new Error(`${label} exceeded its budget before ${step || "the next step"}`);
        error.code = "SKILLS_DEADLINE";
        throw error;
      }
      return true;
    },
    budgetFor() {
      return Math.max(1, Math.floor(this.remainingMs()));
    },
    // For a stage with no cancel API of its own the call rejects at the
    // deadline; the real stop for such a stage is the controlled child process
    // being killed, never a promise left running in the background.
    bound(promiseFactory, label) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          const error = new Error(`${this.label} exceeded its budget during ${label || "a step"}`);
          error.code = "SKILLS_DEADLINE";
          reject(error);
        };
        if (this.signal.aborted) return onAbort();
        this.signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(onAbort, this.budgetFor());
        Promise.resolve()
          .then(promiseFactory)
          .then(
            (value) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              this.signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            (error) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              this.signal.removeEventListener("abort", onAbort);
              reject(error);
            }
          );
      });
    },
    abort: () => {
      if (timer) clearTimeout(timer);
      controller.abort();
    },
    dispose: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };
}

// Poll until a predicate holds or the deadline expires; used to prove that a
// port is actually closed / a child actually reaped.
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) {
      const error = new Error(`${label || "condition"} was not satisfied within ${timeoutMs}ms`);
      error.code = "SKILLS_WAIT_TIMEOUT";
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function createRunEnv(extra = {}) {
  // A per-run snapshot: the process environment is never mutated.
  return { ...process.env, ...extra };
}

// Probe a port after a process exited. Only a real connection refusal proves the
// port stopped: a successful connect, a timeout and any other error are
// failures. The socket and the timer are always cleared exactly once, and an
// injected `connect` is accepted for the dedicated negative fixtures.
function probePortRefused(options = {}) {
  const port = options.port;
  const host = options.host || "127.0.0.1";
  const timeoutMs = options.timeoutMs === undefined ? 2000 : options.timeoutMs;
  const connect =
    options.connect ||
    ((settings) => {
      const net = require("node:net");
      return net.connect(settings);
    });
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    let settled = false;
    let timer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // already destroyed
      }
      resolve(outcome);
    };
    socket.once("connect", () => finish("connected"));
    socket.once("error", (error) => finish(error && error.code === "ECONNREFUSED" ? "refused" : "error:" + ((error && error.code) || "unknown")));
    timer = setTimeout(() => finish("timeout"), timeoutMs);
  });
}

function removeIsolation(isolation) {
  if (!isOwnedRun(isolation.base)) {
    const error = new Error("refusing to remove a directory this process does not own");
    error.code = "SKILLS_NOT_OWNED";
    throw error;
  }
  const target = assertContained(os.tmpdir(), isolation.base);
  if (!target.includes("dataapi-skills-")) {
    const error = new Error("refusing to remove a directory outside the skills-verification prefix");
    error.code = "SKILLS_PATH_ESCAPE";
    throw error;
  }
  fs.rmSync(target, { recursive: true, force: true });
  OWNED_RUNS.delete(target);
}

module.exports = {
  CLI_ENTRY,
  ROOT,
  SKILL_IDS,
  SKILL_ROOT,
  assertContained,
  assertSkillContains,
  createIsolation,
  createDeadline,
  createRunEnv,
  createRunId,
  hashFile,
  hashTree,
  jsonFetch,
  isOwnedRun,
  probePortRefused,
  readSkill,
  registerOwnedRun,
  removeIsolation,
  runCli,
  runProcess,
  skillPath,
  waitFor,
  withDeadline
};
