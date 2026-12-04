"use strict";

/**
 * Real cancellation, failure recovery and full-run concurrency tests for the
 * skills verification tooling (review-76 items 3-5).
 *
 * These tests use real child processes and real sockets; they prove that a
 * deadline actually cancels work instead of merely racing a promise.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  ROOT,
  createIsolation,
  createRunId,
  jsonFetch,
  probePortRefused,
  registerOwnedRun,
  removeIsolation,
  runCli,
  runProcess,
  skillPath,
  hashFile
} = require("../../scripts/lib/skills-verification");

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    server.close(() => resolve());
  });
}

function runNode(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: options.env || process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code: code === null ? -1 : code, stdout, stderr }));
  });
}

describe("deadline cancellation", () => {
  test("the port probe only accepts a real connection refusal", async () => {
    // A real listening socket: connecting succeeds, so it must not be a pass.
    const server = await listen((req, res) => res.end("ok"));
    const openPort = server.address().port;
    try {
      assert.equal(await probePortRefused({ port: openPort, timeoutMs: 2000 }), "connected");
    } finally {
      await closeServer(server);
    }
    // The same port now refuses connections: this is the only passing outcome.
    assert.equal(await probePortRefused({ port: openPort, timeoutMs: 2000 }), "refused");
    // A connect that never answers is a timeout, never a refusal.
    let destroyed = 0;
    let cleared = 0;
    const outcome = await probePortRefused({
      port: 1,
      timeoutMs: 40,
      connect: () => ({
        once() {},
        destroy() {
          destroyed += 1;
        }
      })
    });
    assert.equal(outcome, "timeout");
    assert.equal(destroyed, 1, "socket must be destroyed exactly once");
    // A non-refusal error is also not a pass.
    const errorOutcome = await probePortRefused({
      port: 1,
      connect: () => {
        setTimeout(() => {}, 0);
        return {
          once(event, handler) {
            if (event === "error") setTimeout(() => handler({ code: "EHOSTUNREACH" }), 0);
          },
          destroy() {
            cleared += 1;
          }
        };
      }
    });
    assert.equal(errorOutcome, "error:EHOSTUNREACH");
    assert.equal(cleared, 1, "socket must be destroyed exactly once on error");
  });

  test("a per-call timeout still cancels when an external signal is supplied", async () => {
    const server = await listen((req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }, 80);
    });
    const external = new AbortController();
    try {
      const started = Date.now();
      await assert.rejects(
        jsonFetch("http://127.0.0.1:" + server.address().port + "/", { timeoutMs: 5, signal: external.signal })
      );
      // The short budget must not be shadowed by the outer signal.
      assert.equal(Date.now() - started < 60, true, `took ${Date.now() - started}ms`);
    } finally {
      await closeServer(server);
    }
  });

  test("a hanging CLI child is killed and reaped within the deadline", async () => {
    const isolation = registerOwnedRun(createIsolation(createRunId()));
    try {
      const started = Date.now();
      const result = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
        cwd: isolation.workspace,
        env: isolation.env,
        timeoutMs: 150
      });
      const elapsed = Date.now() - started;
      assert.equal(result.timedOut, true);
      assert.equal(elapsed < 3000, true, `child took ${elapsed}ms to be reaped`);
    } finally {
      removeIsolation(isolation);
    }
  });

  test("a stalled response body is aborted, not merely raced", async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"code":0,');
      // never end the body
    });
    try {
      const started = Date.now();
      await assert.rejects(jsonFetch("http://127.0.0.1:" + server.address().port + "/", { timeoutMs: 120 }));
      assert.equal(Date.now() - started < 3000, true);
    } finally {
      await closeServer(server);
    }
  });

  test("a slow but finite body still completes when it fits the deadline", async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      setTimeout(() => res.end(JSON.stringify({ ok: true })), 50);
    });
    try {
      const result = await jsonFetch("http://127.0.0.1:" + server.address().port + "/", { timeoutMs: 2000 });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, { ok: true });
    } finally {
      await closeServer(server);
    }
  });
});

describe("ownership and recovery", () => {
  test("the real-workspace guard fails on drift (injected, no real file touched)", async () => {
    const guarded = [
      path.join(ROOT, "studio.yaml"),
      path.join(ROOT, "studio-server.yaml"),
      path.join(ROOT, "dataapi.sqlite"),
      skillPath("publish-review")
    ].filter((file) => fs.existsSync(file));
    const hashes = guarded.map((file) => [file, hashFile(file)]);
    const run = await runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SKILLS_TEST_HOOK: JSON.stringify({ guardDrift: true }) },
      timeoutMs: 90_000
    });
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    // The added/removed/changed comparison must actually fail, naming the drift.
    assert.match(run.stdout, /FAIL\s+real workspace files unchanged \(sha256 guard, added\/removed\/changed\)/);
    assert.match(run.stdout, /__synthetic_guard_drift__/);
    // The negative test itself never touches a real file.
    for (const [file, hash] of hashes) assert.equal(hashFile(file), hash, file + " must not be modified");
  });

  test("an in-run work-stage hang is entered, cancelled by the total budget, and cleaned up", async () => {
    const started = Date.now();
    const run = await runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SKILLS_TEST_HOOK: JSON.stringify({ budgetMs: 20_000, cleanupBudgetMs: 500, hangWorkMs: 600_000 }) },
      timeoutMs: 90_000
    });
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    // Bounded by the total budget plus the supervisor's cleanup/kill margin.
    assert.equal(Date.now() - started < 40_000, true);
    // The injected phase must actually have been entered (not just an early
    // expiry before the work stage).
    assert.match(run.stdout, /PHASE work-hang-injected/);
    assert.match(run.stdout, /PASS\s+injected phase was actually entered: work-hang-injected/);
    // The supervisor owns the directory and removed it only after the worker
    // process exited (normally or by being killed and reaped).
    assert.match(run.stdout, /PASS\s+owned directory removed after worker exit/);
  });

  test("a hanging close exceeds the cleanup budget, the worker reports failure, and the directory is removed only after it exited", async () => {
    const run = await runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SKILLS_TEST_HOOK: JSON.stringify({ budgetMs: 20_000, cleanupBudgetMs: 800, hangClose: true }) },
      timeoutMs: 90_000
    });
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    // The worker reported the close failure inside its cleanup budget; the
    // supervisor then removed the directory only after that process exited.
    assert.match(run.stdout, /isolated server close\s+::/);
    assert.match(run.stdout, /owned directory removed after worker exit/);
  });

  test("a seed-stage hang is entered and cancelled inside the deadline", async () => {
    const started = Date.now();
    const run = await runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SKILLS_TEST_HOOK: JSON.stringify({ budgetMs: 20_000, cleanupBudgetMs: 500, hangSeedMs: 600_000 }) },
      timeoutMs: 90_000
    });
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    assert.equal(Date.now() - started < 30_000, true);
    assert.match(run.stdout, /PHASE seed-hang-injected/);
    assert.match(run.stdout, /PASS\s+injected phase was actually entered: seed-hang-injected/);
    assert.match(run.stdout, /PASS\s+owned directory removed after worker exit/);
    assert.match(run.stdout, /PASS\s+worker port refuses connections after exit/);
  });

  test("a real HTTP request hang is entered and cancelled inside the deadline", async () => {
    const started = Date.now();
    const run = await runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SKILLS_TEST_HOOK: JSON.stringify({ budgetMs: 30_000, cleanupBudgetMs: 800, hangRequestMs: 600_000 }) },
      timeoutMs: 90_000
    });
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    assert.equal(Date.now() - started < 45_000, true);
    assert.match(run.stdout, /PHASE request-hang-injected/);
    assert.match(run.stdout, /PASS\s+injected phase was actually entered: request-hang-injected/);
    // The hanging request consumes the remaining budget, so the work stage is
    // cancelled with SKILLS_DEADLINE instead of degrading into a slow response.
    assert.match(run.stdout, /FAIL\s+overall run :: SKILLS_DEADLINE/);
    assert.match(run.stdout, /PASS\s+owned directory removed after worker exit/);
    assert.match(run.stdout, /PASS\s+worker port refuses connections after exit/);
  });

  test("a short total budget is not multiplied by per-step timeouts", async () => {
    const started = Date.now();
    const run = await runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SKILLS_TEST_HOOK: JSON.stringify({ budgetMs: 1500, preStepDelayMs: 2000 }) },
      timeoutMs: 60_000
    });
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    assert.equal(Date.now() - started < 20_000, true);
    assert.match(run.stdout, /overall run/);
    assert.match(run.stdout, /owned directory removed after worker exit/);
  });

  test("the secrecy assertion turns red when an invocation record leaks a raw parameter", async () => {
    const run = await runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], {
      cwd: ROOT,
      env: { ...process.env, DATAAPI_SKILLS_TEST_HOOK: JSON.stringify({ injectLeak: true }) },
      timeoutMs: 120_000
    });
    assert.equal(run.timedOut, false);
    assert.equal(run.code, 1);
    assert.match(run.stdout, /non-empty invocation\/audit records keep only the parameter hash\s+::/);
  });

  test("only a registered run directory can be removed", () => {
    const unregistered = createIsolation(createRunId());
    try {
      assert.throws(() => removeIsolation(unregistered), (error) => error.code === "SKILLS_NOT_OWNED");
      assert.equal(fs.existsSync(unregistered.base), true);
    } finally {
      fs.rmSync(unregistered.base, { recursive: true, force: true });
    }
  });

  test("the script never mutates process.env", () => {
    const script = fs.readFileSync(path.join(ROOT, "scripts", "e2e-verify-skills.js"), "utf8");
    assert.equal(/process\.env\.[A-Za-z0-9_]+ *=/.test(script), false);
  });

  test("two complete scripts run concurrently without sharing workspace, database or port", async () => {
    const runOnce = () =>
      runProcess(process.execPath, ["scripts/e2e-verify-skills.js"], { cwd: ROOT, env: { ...process.env }, timeoutMs: 120_000 });
    const [first, second] = await Promise.all([runOnce(), runOnce()]);
    assert.equal(first.timedOut, false);
    assert.equal(second.timedOut, false);
    assert.equal(first.code, 0, (first.stderr || "").slice(0, 400));
    assert.equal(second.code, 0, (second.stderr || "").slice(0, 400));
    const workspaceOf = (text) => (/workspace=([^ ]+)/.exec(text) || [])[1];
    assert.notEqual(workspaceOf(first.stdout), workspaceOf(second.stdout));
    for (const output of [first.stdout, second.stdout]) {
      assert.match(output, /PASS \d+, FAIL 0/);
      assert.match(output, /Not verified by this script/);
      assert.equal(/[0-9a-f]{48,}/.test(output), false, "no raw secret-like token may be printed");
    }
  });

  test("the skill files used by the guard still exist and are readable", () => {
    for (const id of ["author-sql-api", "debug-run", "governed-consumption", "publish-review"]) {
      assert.equal(fs.existsSync(skillPath(id)), true);
    }
  });
});
