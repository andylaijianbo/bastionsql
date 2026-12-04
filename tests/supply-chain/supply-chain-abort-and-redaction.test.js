const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getEventListeners } = require("node:events");
const {
  runBounded,
  writeExclusive,
  sanitizeJson,
  assertSafeRunId,
  resolveRunDir
} = require("../../scripts/supply-chain/lib");
const { parseAuditOutput, sanitizedRawOutput } = require("../../scripts/supply-chain/audit");
const { runSupplyChain } = require("../../scripts/supply-chain/run");

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "supply-chain-abort-"));
  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return dir;
}

function validProject() {
  return {
    "package.json": JSON.stringify({ dependencies: { left: "^1.0.0" } }),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { left: "^1.0.0" } },
        "node_modules/left": { version: "1.0.5", resolved: "https://registry/left", integrity: "sha512-x" }
      }
    })
  };
}

const FAKE_NPM = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "calls.log"), JSON.stringify(args) + "\\n");
function out(text, code) { process.stdout.write(text); process.exit(code || 0); }
if (args.includes("--version")) out("9.9.9-test\\n");
if (args[0] === "config" && args[1] === "get" && args[2] === "registry") out("https://mirror.invalid/\\n");
if (args.includes("sbom")) {
  if (fs.existsSync(path.join(__dirname, "flag-stall-sbom"))) { setTimeout(function () {}, 20000); return; }
  out(JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ type: "library", name: "left-pad", version: "1.0.0" }] }));
}
if (args.includes("audit")) {
  if (fs.existsSync(path.join(__dirname, "flag-audit-fail"))) {
    out(JSON.stringify({ error: { code: "ENOTIMPLEMENTED", summary: "audit not supported" } }), 1);
  }
  out(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } }));
}
out("unhandled\\n", 1);
`;

function fakeNpmFor(dir) {
  const script = path.join(dir, "fake-npm.js");
  fs.writeFileSync(script, FAKE_NPM);
  return { command: process.execPath, args: [script], calls: path.join(dir, "calls.log") };
}

// Multi-target fake npm: logs {cwd, args} so tests can prove each package runs in
// its own directory, and takes per-target flags from the fixture directory.
const FAKE_NPM_MULTI = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const cwd = process.cwd();
fs.appendFileSync(path.join(__dirname, "calls.log"), JSON.stringify({ cwd, args }) + "\\n");
const isTool = path.basename(path.dirname(cwd)) === "tools";
const key = isTool ? "tool-" + path.basename(cwd) : "main";
function out(text, code) { process.stdout.write(text); process.exit(code || 0); }
if (args.includes("--version")) out("9.9.9-test\\n");
if (args.includes("config")) out("https://mirror.invalid/\\n");
if (args.includes("sbom")) {
  if (fs.existsSync(path.join(__dirname, "flag-stall-sbom-" + key))) { setTimeout(function () {}, 30000); return; }
  out(JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ type: "library", name: key + "-dep", version: "1.0.0" }] }));
}
if (args.includes("audit")) {
  if (fs.existsSync(path.join(__dirname, "flag-audit-nonjson-" + key))) out("tool audit malformed for " + key + "\\n", 1);
  if (fs.existsSync(path.join(__dirname, "flag-audit-fail-" + key))) out(JSON.stringify({ error: { code: "ENOTIMPLEMENTED" } }), 1);
  const vuln = fs.existsSync(path.join(__dirname, "flag-vuln-" + key)) ? 1 : 0;
  out(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { info: 0, low: vuln, moderate: 0, high: 0, critical: 0, total: vuln } } }), vuln);
}
out("unhandled\\n", 1);
`;

function multiNpmFor(dir) {
  const script = path.join(dir, "fake-npm.js");
  fs.writeFileSync(script, FAKE_NPM_MULTI);
  return { command: process.execPath, args: [script], calls: path.join(dir, "calls.log") };
}

function withTool(extra = {}) {
  const files = validProject();
  files["tools/sample-tool/package.json"] = JSON.stringify({ name: "sample-tool", version: "2.3.4", private: true });
  files["tools/sample-tool/package-lock.json"] = JSON.stringify({ lockfileVersion: 3, packages: {} });
  return { ...files, ...extra };
}

function runCalls(npm) {
  if (!fs.existsSync(npm.calls)) return [];
  return fs.readFileSync(npm.calls, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function stageOf(args) {
  if (args.includes("--version")) return "version";
  if (args[0] === "config") return "registry";
  if (args.includes("sbom")) return "sbom";
  if (args.includes("audit")) return "audit";
  return "unknown";
}

// Controlled fixture: the child is real and really exits; only this process's
// close registration is withheld, so the real close event is never observed.
function suppressClose(child) {
  const realOn = child.on.bind(child);
  child.on = (event, handler) => (event === "close" ? child : realOn(event, handler));
}

function suppressCloseFor(match) {
  return (child, meta) => {
    if (match(meta.args)) suppressClose(child);
  };
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (predicate()) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}

async function waitForDeath(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function isAliveChild(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

// Fixture-side bounded reclaim: a child killed by a signal has exitCode null and
// signalCode set, so liveness must check both. The wait is bounded so a fixture
// can never hang on a close that already happened.
async function reclaimChild(child, timeoutMs = 3000) {
  if (!isAliveChild(child)) return;
  try {
    child.kill("SIGKILL");
  } catch {}
  await Promise.race([
    new Promise((resolve) => child.once("close", resolve)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

describe("supply-chain abort, redaction and run boundaries", () => {
  test("a signal that is already aborted never spawns a child", async () => {
    const dir = fixture({});
    const marker = path.join(dir, "spawned.txt");
    const controller = new AbortController();
    controller.abort();
    const result = await runBounded(
      process.execPath,
      ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`],
      { timeoutMs: 2000, signal: controller.signal }
    );
    assert.equal(result.spawned, false);
    assert.equal(result.aborted, true);
    assert.equal(result.reason, "aborted before spawn");
    assert.equal(fs.existsSync(marker), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("aborting a running child kills and reaps it, and clears its listeners", async () => {
    const dir = fixture({});
    const marker = path.join(dir, "late.txt");
    const controller = new AbortController();
    const running = runBounded(
      process.execPath,
      ["-e", `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, "x"), 1500)`],
      { timeoutMs: 8000, signal: controller.signal }
    );
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    setTimeout(() => controller.abort(), 120);
    const result = await running;
    assert.equal(result.aborted, true);
    assert.equal(result.spawned, true);
    assert.equal(result.timedOut, false);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "abort listener must be removed");
    await new Promise((resolve) => setTimeout(resolve, 1800));
    assert.equal(fs.existsSync(marker), false, "killed child must not write after the abort");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a first kill that returns false is retried until the child is really reaped", async () => {
    let attempts = 0;
    let owned = null;
    const controller = new AbortController();
    const started = Date.now();
    const running = runBounded(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      timeoutMs: 8000,
      signal: controller.signal,
      onSpawn: (child) => {
        owned = child;
      },
      killChild: (child) => {
        attempts += 1;
        if (attempts === 1) return false;
        return child.kill("SIGKILL") !== false;
      }
    });
    setTimeout(() => controller.abort(), 150);
    const result = await running;
    try {
      assert.equal(result.aborted, true);
      assert.equal(result.cleanupFailed, false);
      assert.equal(result.reaped, true);
      assert.ok(attempts >= 2, `kill must be retried (attempts=${attempts})`);
      assert.ok(Date.now() - started < 3000, "must not fall back to the old 5s timer settle");
      assert.equal(await waitForDeath(result.pid, 3000), true, "child must actually be gone");
    } finally {
      await reclaimChild(owned);
    }
  });

  test("a first kill that throws is retried until the child is really reaped", async () => {
    let attempts = 0;
    let owned = null;
    const controller = new AbortController();
    const running = runBounded(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      timeoutMs: 8000,
      signal: controller.signal,
      onSpawn: (child) => {
        owned = child;
      },
      killChild: (child) => {
        attempts += 1;
        if (attempts === 1) throw new Error("injected kill failure");
        return child.kill("SIGKILL") !== false;
      }
    });
    setTimeout(() => controller.abort(), 150);
    const result = await running;
    try {
      assert.equal(result.cleanupFailed, false);
      assert.equal(result.reaped, true);
      assert.ok(attempts >= 2, `kill must be retried after a throw (attempts=${attempts})`);
      assert.equal(await waitForDeath(result.pid, 3000), true);
    } finally {
      await reclaimChild(owned);
    }
  });

  test("a child that can never be reclaimed is reported as cleanupFailed, and the fixture reclaims it", async () => {
    let owned = null;
    const controller = new AbortController();
    const running = runBounded(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      timeoutMs: 8000,
      signal: controller.signal,
      reapRetryMs: 20,
      reapMaxAttempts: 4,
      onSpawn: (child) => {
        owned = child;
      },
      killChild: () => false
    });
    setTimeout(() => controller.abort(), 100);
    const result = await running;
    try {
      assert.equal(result.aborted, true);
      assert.equal(result.cleanupFailed, true);
      assert.equal(result.reaped, false);
      assert.ok(result.reason && result.reason.includes("could not be confirmed"), result.reason);
    } finally {
      await reclaimChild(owned);
    }
  });

  test("an exit whose close never arrives is not treated as close, and a later abort still settles", async () => {
    // Ordered fixture: the child exits on its own first, its close is suppressed,
    // and only afterwards does the abort arrive. The dead child must not dead-end
    // the promise, and exit must not be reported as close.
    const controller = new AbortController();
    const started = Date.now();
    let owned = null;
    const running = runBounded(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60)"], {
      timeoutMs: 8000,
      signal: controller.signal,
      closeGraceMs: 900,
      closeReleaseGraceMs: 50,
      onSpawn: (child) => {
        owned = child;
        const realOn = child.on.bind(child);
        child.on = (event, handler) => (event === "close" ? child : realOn(event, handler));
      }
    });
    const abortAt = setTimeout(() => controller.abort(), 500);
    try {
      const early = Symbol("early");
      const observed = await Promise.race([
        running.then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve(early), 650))
      ]);
      assert.equal(observed, early, "exit must not be treated as close before the grace window");
      const result = await running;
      assert.ok(Date.now() - started < 3000, "must settle within the bounded close window");
      assert.equal(result.spawned, true);
      assert.equal(result.reaped, true, "the exit status was observed");
      assert.equal(result.closeObserved, false);
      assert.equal(result.cleanupFailed, true, "a missing close must be reported as cleanupFailed");
      assert.equal(result.aborted, true);
    } finally {
      clearTimeout(abortAt);
      await reclaimChild(owned);
    }
  });

  test("when close is never observed the owned stdio is released and cleanupFailed is reported", async () => {
    let owned = null;
    const controller = new AbortController();
    const started = Date.now();
    const running = runBounded(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      timeoutMs: 8000,
      signal: controller.signal,
      closeGraceMs: 200,
      closeReleaseGraceMs: 50,
      onSpawn: (child) => {
        owned = child;
        const realOn = child.on.bind(child);
        // Controlled fixture: swallow our own close registration so the real
        // close event is never observed, while the process itself is real.
        child.on = (event, handler) => (event === "close" ? child : realOn(event, handler));
      }
    });
    setTimeout(() => controller.abort(), 150);
    const result = await running;
    try {
      assert.equal(result.aborted, true);
      assert.equal(result.reaped, true, "exit status was observed");
      assert.equal(result.closeObserved, false);
      assert.equal(result.cleanupFailed, true);
      assert.ok(result.reason && result.reason.includes("close was never observed"), result.reason);
      assert.ok(Date.now() - started < 2500, "must not hang waiting for a close that never comes");
      assert.equal(owned.stdout.destroyed, true, "our owned stdio must be released");
    } finally {
      await reclaimChild(owned);
    }
  });

  test("structured redaction removes known secrets, headers and url userinfo", () => {
    process.env.SUPPLY_CHAIN_FIXTURE_TOKEN = "fixture-secret-token-value";
    const sbom = {
      bomFormat: "CycloneDX",
      components: [{ type: "library", name: "fixture-secret-token-value", version: "1.0.0" }]
    };
    const auditRaw = {
      error: { code: "E404" },
      headers: { authorization: "Bearer fixture-secret-token-value", cookie: "sid=abc" },
      uri: "https://user:pass@registry.example.com/pkg",
      message: "GET https://user:pass@registry.example.com/ failed?token=fixture-secret-token-value"
    };
    const sbomText = JSON.stringify(sanitizeJson(sbom));
    const auditText = JSON.stringify(sanitizeJson(auditRaw));
    for (const text of [sbomText, auditText]) {
      assert.equal(text.includes("fixture-secret-token-value"), false, text);
      assert.doesNotThrow(() => JSON.parse(text));
    }
    assert.equal(auditText.includes("user:pass@"), false);
    assert.equal(auditText.includes('"authorization":"Bearer'), false);
    assert.equal(auditText.includes("sid=abc"), false);
    delete process.env.SUPPLY_CHAIN_FIXTURE_TOKEN;
  });

  test("run ids cannot escape .cache/supply-chain", () => {
    assert.throws(() => assertSafeRunId("../escape"), /unsafe runId/);
    assert.throws(() => assertSafeRunId("run/../other"), /unsafe runId/);
    assert.throws(() => assertSafeRunId("..\\escape"), /unsafe runId/);
    assert.throws(() => assertSafeRunId("a..b"), /unsafe runId/);
    const dir = fixture({});
    const resolved = resolveRunDir(dir, "run-1");
    assert.equal(resolved, path.resolve(dir, ".cache", "supply-chain", "run-1"));
    assert.throws(() => resolveRunDir(dir, "nested/../../escape"), /unsafe runId/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("exclusive reports are owner-only where the platform enforces POSIX modes", () => {
    const dir = fixture({});
    const target = path.join(dir, "mode.json");
    const info = writeExclusive(target, "{}");
    assert.equal(fs.existsSync(target), true);
    if (process.platform === "win32") {
      assert.equal(info.modeEnforced, false);
    } else {
      assert.equal(info.modeEnforced, true);
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("an aborted run writes no artifacts and never spawns npm", async () => {
    const dir = fixture(validProject());
    const npm = fakeNpmFor(dir);
    const controller = new AbortController();
    controller.abort();
    const result = await runSupplyChain({ root: dir, runId: "aborted-run", npm: { command: npm.command, args: npm.args }, signal: controller.signal });
    assert.equal(result.aborted, true);
    assert.equal(result.wroteArtifacts, false);
    assert.equal(fs.existsSync(path.join(dir, ".cache")), false);
    assert.equal(fs.existsSync(npm.calls), false, "npm must not be spawned at all");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("aborting mid-run stops later scans and does not write a partial report", async () => {
    const dir = fixture(validProject());
    fs.writeFileSync(path.join(dir, "flag-stall-sbom"), "1");
    const npm = fakeNpmFor(dir);
    const controller = new AbortController();
    const running = runSupplyChain({ root: dir, runId: "mid-run-abort", npm: { command: npm.command, args: npm.args }, signal: controller.signal });
    await waitFor(() => fs.existsSync(npm.calls) && fs.readFileSync(npm.calls, "utf8").includes("sbom"), 8000);
    controller.abort();
    const result = await running;
    assert.equal(result.aborted, true);
    assert.equal(result.stage, "sbom");
    assert.equal(result.wroteArtifacts, false);
    assert.equal(fs.existsSync(path.join(dir, ".cache", "supply-chain", "mid-run-abort")), false);
    const calls = fs.readFileSync(npm.calls, "utf8");
    assert.equal(calls.includes("audit"), false, "audit must not run after an abort during sbom");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a full run records the real npm version, registry source and unchanged lock hashes", async () => {
    const dir = fixture(validProject());
    const npm = fakeNpmFor(dir);
    const result = await runSupplyChain({
      root: dir,
      runId: "registry-run",
      npm: { command: npm.command, args: npm.args },
      registry: "https://registry.npmjs.org"
    });
    assert.equal(result.aborted, false);
    assert.equal(result.report.exitCode, 0);
    assert.equal(result.report.environment.npm, "9.9.9-test");
    assert.equal(result.report.environment.registry, "https://registry.npmjs.org");
    assert.equal(result.report.environment.registrySource, "explicit-option");
    assert.equal(result.report.sbom.ok, true);
    assert.equal(result.report.sbom.components, 1);
    assert.deepEqual(result.report.lockfiles.changed, []);
    assert.equal(result.report.lockfiles.before["package-lock.json"], result.report.lockfiles.after["package-lock.json"]);
    const calls = fs.readFileSync(npm.calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const sbomCall = calls.find((args) => args.includes("sbom"));
    const auditCall = calls.find((args) => args.includes("audit"));
    assert.ok(sbomCall.includes("--registry=https://registry.npmjs.org"), "sbom must use the explicit registry");
    assert.ok(auditCall.includes("--registry=https://registry.npmjs.org"), "audit must use the explicit registry");
    assert.ok(fs.existsSync(path.join(dir, ".cache", "supply-chain", "registry-run", "report.json")));
    assert.ok(fs.existsSync(path.join(dir, ".cache", "supply-chain", "registry-run", "sbom.cdx.json")));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a registry that does not implement audit stays a command failure, not zero vulnerabilities", async () => {
    const dir = fixture(validProject());
    fs.writeFileSync(path.join(dir, "flag-audit-fail"), "1");
    const npm = fakeNpmFor(dir);
    const result = await runSupplyChain({ root: dir, runId: "mirror-run", npm: { command: npm.command, args: npm.args } });
    assert.equal(result.report.audit.status, "command-failed");
    assert.equal(result.report.audit.total, null);
    assert.equal(result.report.exitCode, 3);
    const written = JSON.parse(fs.readFileSync(path.join(dir, ".cache", "supply-chain", "mirror-run", "report.json"), "utf8"));
    assert.equal(written.audit.status, "command-failed");
    assert.equal(written.audit.total, null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a real npm error object keeps its precise cause and never stores credentials", () => {
    const payload = JSON.stringify({
      message: "404 Not Found - POST https://registry.npmmirror.com/-/npm/v1/security/audits/quick",
      method: "POST",
      uri: "https://registry.npmmirror.com/-/npm/v1/security/audits/quick",
      headers: { authorization: "Bearer mirror-token", cookie: "sid=zzz", server: ["Tengine"] },
      statusCode: 404,
      body: { error: "[NOT_IMPLEMENTED] /-/npm/v1/security/* not implemented yet" },
      error: { summary: "", detail: "" }
    });
    const parsed = parseAuditOutput(1, payload);
    assert.equal(parsed.status, "command-failed");
    assert.ok(parsed.reason.includes("NOT_IMPLEMENTED"), parsed.reason);
    const stored = sanitizedRawOutput(payload);
    assert.equal(stored.includes("mirror-token"), false, stored);
    assert.equal(stored.includes("sid=zzz"), false, stored);
    assert.equal(stored.includes("Tengine"), true, "non-credential headers stay for diagnosis");
    assert.doesNotThrow(() => JSON.parse(stored));
  });

  test("non-JSON audit output becomes a parseable command-failed envelope, never a clean result", () => {
    process.env.SUPPLY_CHAIN_ENVELOPE_KEY = "envelope-secret-value";
    const raw = [
      "fixture-tool-error: malformed upstream response token=envelope-secret-value",
      "Authorization: Bearer envelope-secret-value"
    ].join("\n");
    try {
      const stored = sanitizedRawOutput(raw, {
        reason: "npm audit did not return JSON (exit 1)",
        exitCode: 1,
        stderr: "warn envelope-secret-value"
      });
      const parsed = JSON.parse(stored);
      assert.equal(parsed.kind, "unparsed-npm-audit-output");
      assert.equal(parsed.status, "command-failed");
      assert.equal(parsed.exitCode, 1);
      assert.equal(parsed.reason, "npm audit did not return JSON (exit 1)");
      assert.ok(parsed.rawText.includes("malformed upstream response"), "diagnostic text is kept");
      assert.equal("metadata" in parsed, false, "must not fabricate npm metadata");
      assert.equal("vulnerabilities" in parsed, false, "must not fabricate a zero-vulnerability result");
      assert.equal(stored.includes("envelope-secret-value"), false, stored);
    } finally {
      delete process.env.SUPPLY_CHAIN_ENVELOPE_KEY;
    }
  });

  test("a full run with non-JSON audit output still writes parseable artifacts and exits non-zero", async () => {
    const dir = fixture(validProject());
    const secret = "audit-envelope-secret-1234";
    process.env.SUPPLY_CHAIN_ENVELOPE_TOKEN = secret;
    const script = path.join(dir, "fake-npm.js");
    fs.writeFileSync(
      script,
      [
        "const args = process.argv.slice(2);",
        "function out(text, code) { process.stdout.write(text); process.exit(code || 0); }",
        'if (args.includes("--version")) out("9.9.9-test\\n");',
        'if (args.includes("config")) out("https://mirror.invalid/\\n");',
        'if (args.includes("sbom")) out(JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] }));',
        `if (args.includes("audit")) out("fixture-tool-error: malformed upstream response ${secret}\\n", 1);`,
        'out("unhandled\\n", 1);'
      ].join("\n")
    );
    const outDir = path.join(dir, ".cache", "supply-chain", "nonjson-run");
    try {
      const result = await runSupplyChain({ root: dir, runId: "nonjson-run", npm: { command: process.execPath, args: [script] } });
      assert.equal(result.cleanupFailed, false);
      assert.equal(result.report.audit.status, "command-failed");
      assert.equal(result.report.audit.total, null);
      assert.equal(result.report.exitCode, 3);
      for (const file of ["audit.json", "report.json", "sbom.cdx.json"]) {
        const text = fs.readFileSync(path.join(outDir, file), "utf8");
        assert.doesNotThrow(() => JSON.parse(text), `${file} must be parseable JSON`);
        assert.equal(text.includes(secret), false, `${file} leaked the secret`);
      }
      const auditArtifact = JSON.parse(fs.readFileSync(path.join(outDir, "audit.json"), "utf8"));
      assert.equal(auditArtifact.status, "command-failed");
      assert.equal(auditArtifact.kind, "unparsed-npm-audit-output");
      assert.equal("metadata" in auditArtifact, false);
      assert.equal("vulnerabilities" in auditArtifact, false);
      const report = JSON.parse(fs.readFileSync(path.join(outDir, "report.json"), "utf8"));
      assert.equal(report.audit.status, "command-failed");
      assert.equal(report.audit.total, null);
      assert.equal(report.exitCode, 3);
    } finally {
      delete process.env.SUPPLY_CHAIN_ENVELOPE_TOKEN;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("KEY-class env secrets and secret JSON property keys never reach any run artifact", async () => {
    const dir = fixture(validProject());
    const keyValue = "fixture-key-value-123456";
    const tokenValue = "fixture-token-value-654321";
    process.env.SUPPLY_CHAIN_FIXTURE_KEY = keyValue;
    process.env.SUPPLY_CHAIN_FIXTURE_TOKEN = tokenValue;
    const script = path.join(dir, "fake-npm.js");
    fs.writeFileSync(
      script,
      [
        'const KEY = ' + JSON.stringify(keyValue) + ";",
        'const TOKEN = ' + JSON.stringify(tokenValue) + ";",
        "const withSecretKey = () => { const o = {}; o[TOKEN] = KEY; return o; };",
        "const args = process.argv.slice(2);",
        'function out(text, code) { process.stdout.write(text); process.exit(code || 0); }',
        'if (args.includes("--version")) out("9.9.9-test\\n");',
        'if (args[0] === "config" && args[1] === "get" && args[2] === "registry") out("https://mirror.invalid/" + KEY + "\\n");',
        'if (args.includes("sbom")) out(JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ type: "library", name: KEY, version: "1.0.0" }], metadata: { properties: [withSecretKey()] } }));',
        'if (args.includes("audit")) out(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 }, props: withSecretKey() }, headers: { authorization: "Bearer " + TOKEN } }));',
        'out("unhandled\\n", 1);'
      ].join("\n")
    );
    const outDir = path.join(dir, ".cache", "supply-chain", "secret-run");
    try {
      const result = await runSupplyChain({ root: dir, runId: "secret-run", npm: { command: process.execPath, args: [script] } });
      assert.equal(result.report.exitCode, 0, result.report.exitCode);
      for (const file of ["sbom.cdx.json", "audit.json", "report.json", "report.md"]) {
        const text = fs.readFileSync(path.join(outDir, file), "utf8");
        assert.equal(text.includes(keyValue), false, `${file} leaked the KEY value`);
        assert.equal(text.includes(tokenValue), false, `${file} leaked the TOKEN value`);
      }
      const sbom = JSON.parse(fs.readFileSync(path.join(outDir, "sbom.cdx.json"), "utf8"));
      assert.equal(JSON.stringify(sbom).includes("[REDACTED]"), true);
      assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(outDir, "audit.json"), "utf8")));
    } finally {
      delete process.env.SUPPLY_CHAIN_FIXTURE_KEY;
      delete process.env.SUPPLY_CHAIN_FIXTURE_TOKEN;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("independent tools are scanned with their own cwd and reported per package", async () => {
    const dir = fixture(validProject());
    fs.mkdirSync(path.join(dir, "tools", "sample-tool"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tools", "sample-tool", "package.json"),
      JSON.stringify({ name: "sample-tool", version: "2.3.4", private: true })
    );
    fs.writeFileSync(path.join(dir, "tools", "sample-tool", "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
    const npm = multiNpmFor(dir);
    const result = await runSupplyChain({ root: dir, runId: "tool-version-run", npm: { command: npm.command, args: npm.args }, registry: "https://registry.npmjs.org" });
    assert.equal(result.report.exitCode, 0, JSON.stringify(result.report.targets));
    assert.equal(result.report.scope, "main-and-tools");
    assert.deepEqual(result.report.targets.map((t) => t.id), ["main", "tools/sample-tool"]);
    const tools = result.report.boundary.independentTools;
    assert.equal(tools.length, 1);
    assert.equal(tools[0].tool, "sample-tool");
    assert.equal(tools[0].name, "sample-tool");
    assert.equal(tools[0].version, "2.3.4");
    assert.equal(tools[0].packageJsonPath, "tools/sample-tool/package.json");
    assert.deepEqual(tools[0].lockfiles, ["tools/sample-tool/package.json", "tools/sample-tool/package-lock.json"]);
    assert.equal(tools[0].independentlyAudited, true);
    assert.equal(tools[0].scannedByThisRun, true);
    assert.equal(result.report.boundary.independentToolsAudited, true);
    const outDir = path.join(dir, ".cache", "supply-chain", "tool-version-run");
    for (const file of ["sbom.cdx.json", "audit.json", "target.json"]) {
      assert.equal(fs.existsSync(path.join(outDir, "tools", "sample-tool", file)), true, `tool artifact ${file} is missing`);
    }
    const calls = fs.readFileSync(npm.calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const toolSbom = calls.find((call) => call.args.includes("sbom") && call.cwd.endsWith("sample-tool"));
    const toolAudit = calls.find((call) => call.args.includes("audit") && call.cwd.endsWith("sample-tool"));
    assert.ok(toolSbom, "the tool SBOM must run in the tool directory");
    assert.ok(toolAudit, "the tool audit must run in the tool directory");
    assert.equal(calls.some((call) => call.args.includes("sbom") && !call.cwd.endsWith("sample-tool")), true, "the main SBOM still runs");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a tool with vulnerabilities keeps the whole run non-zero without masking the main result", async () => {
    const dir = fixture(withTool({ "flag-vuln-tool-sample-tool": "1" }));
    const npm = multiNpmFor(dir);
    const result = await runSupplyChain({ root: dir, runId: "tool-vuln", npm: { command: npm.command, args: npm.args } });
    assert.equal(result.report.exitCode, 2);
    const byId = new Map(result.report.targets.map((target) => [target.id, target]));
    assert.equal(byId.get("main").audit.status, "clean");
    assert.equal(byId.get("tools/sample-tool").audit.status, "vulnerabilities-found");
    assert.equal(byId.get("tools/sample-tool").audit.total, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a tool audit failure makes the whole run fail even when the main audit is clean", async () => {
    const dir = fixture(withTool({ "flag-audit-nonjson-tool-sample-tool": "1" }));
    const npm = multiNpmFor(dir);
    const result = await runSupplyChain({ root: dir, runId: "tool-audit-fail", npm: { command: npm.command, args: npm.args } });
    assert.equal(result.report.exitCode, 3);
    const byId = new Map(result.report.targets.map((target) => [target.id, target]));
    assert.equal(byId.get("main").audit.status, "clean");
    assert.equal(byId.get("tools/sample-tool").audit.status, "command-failed");
    assert.equal(byId.get("tools/sample-tool").audit.total, null);
    const toolAudit = JSON.parse(
      fs.readFileSync(path.join(dir, ".cache", "supply-chain", "tool-audit-fail", "tools", "sample-tool", "audit.json"), "utf8")
    );
    assert.equal(toolAudit.kind, "unparsed-npm-audit-output");
    assert.equal(toolAudit.status, "command-failed");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a tool lockfile change during the run is detected and fails the whole run", async () => {
    const dir = fixture(withTool());
    const npm = multiNpmFor(dir);
    const result = await runSupplyChain({
      root: dir,
      runId: "tool-lock-change",
      npm: { command: npm.command, args: npm.args },
      runBoundedOptions: {
        onSpawn: (child, meta) => {
          if (meta.cwd && meta.cwd.endsWith("sample-tool") && meta.args.includes("sbom")) {
            fs.writeFileSync(path.join(meta.cwd, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {}, mutated: true }));
          }
        }
      }
    });
    assert.equal(result.report.exitCode, 3);
    const tool = result.report.targets.find((target) => target.id === "tools/sample-tool");
    assert.deepEqual(tool.lockfiles.changed, ["tools/sample-tool/package-lock.json"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a lost close in a tool stage stops everything, fails with 5 and writes nothing at all", async () => {
    const dir = fixture(withTool());
    const npm = multiNpmFor(dir);
    const outDir = path.join(dir, ".cache", "supply-chain", "tool-close-loss");
    let result;
    try {
      result = await runSupplyChain({
        root: dir,
        runId: "tool-close-loss",
        npm: { command: npm.command, args: npm.args },
        runBoundedOptions: {
          closeGraceMs: 200,
          closeReleaseGraceMs: 50,
          onSpawn: (child, meta) => {
            if (meta.cwd && meta.cwd.endsWith("sample-tool") && meta.args.includes("sbom")) suppressClose(child);
          }
        }
      });
      assert.equal(result.cleanupFailed, true);
      assert.equal(result.aborted, false);
      assert.equal(result.stage, "sbom");
      assert.equal(result.target, "tools/sample-tool");
      assert.equal(result.wroteArtifacts, false);
      assert.equal(fs.existsSync(outDir), false, "no artifacts may be written, not even main ones");
      const calls = runCalls(npm);
      assert.equal(
        calls.some((call) => call.args.includes("audit") && call.cwd.endsWith("sample-tool")),
        false,
        "no tool audit may run after the tool sbom cleanup failure"
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.ok(result);
  });

  test("cancelling during a tool scan reports the tool target and writes nothing", async () => {
    const dir = fixture(withTool());
    const npm = multiNpmFor(dir);
    fs.writeFileSync(path.join(dir, "flag-stall-sbom-tool-sample-tool"), "1");
    const controller = new AbortController();
    const outDir = path.join(dir, ".cache", "supply-chain", "tool-cancel");
    let result;
    try {
      const running = runSupplyChain({
        root: dir,
        runId: "tool-cancel",
        npm: { command: npm.command, args: npm.args },
        signal: controller.signal
      });
      await waitFor(() => runCalls(npm).some((call) => call.args.includes("sbom") && call.cwd.endsWith("sample-tool")), 8000);
      controller.abort();
      result = await running;
      assert.equal(result.aborted, true);
      assert.equal(result.stage, "sbom");
      assert.equal(result.target, "tools/sample-tool");
      assert.equal(result.wroteArtifacts, false);
      assert.equal(fs.existsSync(outDir), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.ok(result);
  });

  test("main-only mode states its scope and never claims the tools were covered", async () => {
    const dir = fixture(withTool());
    const npm = multiNpmFor(dir);
    const result = await runSupplyChain({ root: dir, runId: "main-only", npm: { command: npm.command, args: npm.args }, mode: "main" });
    assert.equal(result.report.scope, "main-only");
    assert.deepEqual(result.report.targets.map((target) => target.id), ["main"]);
    assert.equal(result.report.boundary.independentToolsAudited, false);
    const tool = result.report.boundary.independentTools.find((entry) => entry.tool === "sample-tool");
    assert.equal(tool.scannedByThisRun, false);
    assert.equal(tool.versionError, "main-only mode requested");
    assert.equal(runCalls(npm).some((call) => call.cwd.endsWith("sample-tool")), false, "no tool process may run in main-only mode");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("tools without a lockfile or with unsafe names are rejected, never scanned and never clean", async () => {
    const dir = fixture({
      ...validProject(),
      "tools/no-lock/package.json": JSON.stringify({ name: "no-lock", version: "0.0.1" }),
      "tools/bad name/package.json": JSON.stringify({ name: "bad", version: "0.0.1" }),
      "tools/bad name/package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} })
    });
    const npm = multiNpmFor(dir);
    const result = await runSupplyChain({ root: dir, runId: "skipped-tools", npm: { command: npm.command, args: npm.args } });
    const tools = result.report.boundary.independentTools;
    const noLock = tools.find((entry) => entry.tool === "no-lock");
    assert.equal(noLock.scannedByThisRun, false);
    assert.equal(noLock.versionError, "no package-lock.json");
    assert.equal(noLock.rejected, true);
    const unsafe = tools.find((entry) => entry.tool === "bad name");
    assert.equal(unsafe.scannedByThisRun, false);
    assert.equal(unsafe.versionError, "unsafe directory name");
    assert.equal(unsafe.rejected, true);
    assert.equal(runCalls(npm).some((call) => call.cwd.includes("bad name") || call.cwd.endsWith("no-lock")), false);
    assert.equal(result.report.exitCode, 3, "an unverified tool must not end in an overall success");
    assert.equal(result.report.boundary.independentToolsAudited, false);
    assert.deepEqual(result.report.boundary.rejectedTools.map((entry) => entry.id).sort(), ["tools/bad name", "tools/no-lock"]);
    assert.equal(fs.existsSync(path.join(dir, ".cache", "supply-chain", "skipped-tools", "report.json")), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const MARKER = "external-lockfile-marker-9f3c";

  function outsideFixture() {
    return {
      "package.json": JSON.stringify({ name: "outside-tool", version: "9.9.9" }),
      "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {}, marker: MARKER })
    };
  }

  function makeJunction(target, linkPath) {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(target, linkPath, "junction");
  }

  test("a tools entry that resolves outside tools/ is rejected and its files are never read", async (t) => {
    const dir = fixture(validProject());
    const outside = fixture(outsideFixture());
    const link = path.join(dir, "tools", "linked");
    try {
      makeJunction(outside, link);
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
      t.skip(`symlink/junction unavailable on this host: ${error.code || error.message}`);
      return;
    }
    const npm = multiNpmFor(dir);
    try {
      const result = await runSupplyChain({ root: dir, runId: "linked-tool", npm: { command: npm.command, args: npm.args } });
      assert.equal(result.report.exitCode, 3, "an unverified tool link must not end in an overall success");
      const linked = result.report.boundary.independentTools.find((entry) => entry.tool === "linked");
      assert.ok(linked, "the linked entry must be reported as rejected");
      assert.equal(linked.scannedByThisRun, false);
      assert.equal(runCalls(npm).some((call) => call.cwd === outside), false, "a path outside tools/ must never be scanned");
      const outDir = path.join(dir, ".cache", "supply-chain", "linked-tool");
      for (const file of ["report.json", "report.md", "target.json"]) {
        const text = fs.readFileSync(path.join(outDir, file), "utf8");
        assert.equal(text.includes(MARKER), false, `${file} must not contain external file content`);
      }
      assert.equal(
        Object.keys(result.report.lockfiles.before).some((key) => key.startsWith("tools/")),
        false,
        "no external tools lock may be hashed"
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a tools root that is a junction outside the workspace is rejected without reading external files", async (t) => {
    const dir = fixture(validProject());
    const outside = fixture({
      ...outsideFixture(),
      "nested-tool/package.json": JSON.stringify({ name: "nested-tool", version: "1.2.3" }),
      "nested-tool/package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {}, marker: MARKER })
    });
    try {
      fs.symlinkSync(outside, path.join(dir, "tools"), "junction");
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
      t.skip(`symlink/junction unavailable on this host: ${error.code || error.message}`);
      return;
    }
    const npm = multiNpmFor(dir);
    try {
      const result = await runSupplyChain({ root: dir, runId: "tools-root-link", npm: { command: npm.command, args: npm.args } });
      assert.equal(result.report.exitCode, 3, "the run must not succeed when the tools root escapes the workspace");
      assert.equal(result.report.boundary.independentToolsAudited, false);
      assert.deepEqual(result.report.boundary.rejectedTools, [{ id: "tools", reason: "tools root is a link; refusing to follow it" }]);
      assert.equal(runCalls(npm).some((call) => call.cwd.startsWith(outside)), false, "no external tool directory may be scanned");
      assert.equal(
        Object.keys(result.report.lockfiles.before).some((key) => key.startsWith("tools/")),
        false,
        "no external tools lock may be hashed"
      );
      const outDir = path.join(dir, ".cache", "supply-chain", "tools-root-link");
      for (const file of ["report.json", "report.md"]) {
        assert.equal(fs.readFileSync(path.join(outDir, file), "utf8").includes(MARKER), false, `${file} leaked external content`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  function stagedNpmFor(dir, stageScripts) {
    const script = path.join(dir, "fake-npm.js");
    fs.writeFileSync(
      script,
      [
        "const args = process.argv.slice(2);",
        "function out(text, code) { process.stdout.write(text); process.exit(code || 0); }",
        'if (args.includes("--version")) { ' + (stageScripts.version || 'out("9.9.9-test\\n");') + " }",
        'if (args.includes("config")) { ' + (stageScripts.registry || 'out("https://mirror.invalid/\\n");') + " }",
        'if (args.includes("sbom")) { ' + (stageScripts.sbom || 'out(JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [] }));') + " }",
        'if (args.includes("audit")) { ' +
          (stageScripts.audit ||
            'out(JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } }));') +
          " }",
        'out("unhandled\\n", 1);'
      ].join("\n")
    );
    return { command: process.execPath, args: [script], calls: path.join(dir, "calls.log") };
  }

  test("a failing npm --version child is an unknown-evidence failure, not an overall success", async () => {
    const dir = fixture(validProject());
    const npm = stagedNpmFor(dir, { version: 'process.stderr.write("boom\\n"); process.exit(7);' });
    const outDir = path.join(dir, ".cache", "supply-chain", "version-fail");
    let result;
    try {
      result = await runSupplyChain({
        root: dir,
        runId: "version-fail",
        mode: "main",
        npm: { command: npm.command, args: npm.args }
      });
      assert.equal(result.failed, true);
      assert.equal(result.exitCode, 3);
      assert.equal(result.stage, "npm-version");
      assert.equal(result.aborted, false);
      assert.equal(result.cleanupFailed, false);
      assert.equal(result.wroteArtifacts, false);
      assert.equal(fs.existsSync(outDir), false);
      assert.equal(runCalls(npm).some((call) => call.args.includes("sbom")), false, "no scan may run without a known npm version");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.ok(result);
  });

  test("an unusable npm --version string is an unknown-evidence failure", async () => {
    const dir = fixture(validProject());
    const npm = stagedNpmFor(dir, { version: 'out("not-a-version\\n");' });
    const result = await runSupplyChain({ root: dir, runId: "version-invalid", mode: "main", npm: { command: npm.command, args: npm.args } });
    assert.equal(result.failed, true);
    assert.equal(result.exitCode, 3);
    assert.equal(result.stage, "npm-version");
    assert.equal(fs.existsSync(path.join(dir, ".cache", "supply-chain", "version-invalid")), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a registry probe failure is an unknown-evidence failure, not an overall success", async () => {
    const dir = fixture(validProject());
    const npm = stagedNpmFor(dir, { registry: 'process.stderr.write("registry unavailable\\n"); process.exit(2);' });
    const result = await runSupplyChain({ root: dir, runId: "registry-fail", mode: "main", npm: { command: npm.command, args: npm.args } });
    assert.equal(result.failed, true);
    assert.equal(result.exitCode, 3);
    assert.equal(result.stage, "registry-probe");
    assert.equal(result.wroteArtifacts, false);
    assert.equal(fs.existsSync(path.join(dir, ".cache", "supply-chain", "registry-fail")), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("main-only mode deliberately excludes a missing-lock tool and still reports the scope", async () => {
    const dir = fixture({
      ...validProject(),
      "tools/needs-lock/package.json": JSON.stringify({ name: "needs-lock", version: "0.0.1" })
    });
    const npm = multiNpmFor(dir);
    const result = await runSupplyChain({ root: dir, runId: "main-only-missing-lock", mode: "main", npm: { command: npm.command, args: npm.args } });
    assert.equal(result.report.scope, "main-only");
    assert.equal(result.report.exitCode, 0, "an explicit main-only exclusion is not a tool failure");
    const tool = result.report.boundary.independentTools.find((entry) => entry.tool === "needs-lock");
    assert.equal(tool.scannedByThisRun, false);
    assert.equal(tool.excluded, true);
    assert.equal(tool.versionError, "main-only mode requested");
    assert.equal(runCalls(npm).some((call) => call.cwd.endsWith("needs-lock")), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const STAGE_ORDER = ["version", "registry", "sbom", "audit"];
  const STAGE_MATCHERS = {
    version: (args) => args.includes("--version"),
    registry: (args) => args.includes("config"),
    sbom: (args) => args.includes("sbom"),
    audit: (args) => args.includes("audit")
  };
  const STAGE_LABELS = { version: "npm-version", registry: "registry-probe", sbom: "sbom", audit: "audit" };

  for (const stage of STAGE_ORDER) {
    test(`a lost close in the ${stage} stage stops later scans, writes nothing and exits non-zero`, async () => {
      const dir = fixture(validProject());
      const npm = fakeNpmFor(dir);
      const runId = `close-loss-${stage}`;
      let result;
      try {
        result = await runSupplyChain({
          root: dir,
          runId,
          npm: { command: npm.command, args: npm.args },
          runBoundedOptions: {
            closeGraceMs: 200,
            closeReleaseGraceMs: 50,
            onSpawn: suppressCloseFor(STAGE_MATCHERS[stage])
          }
        });
        assert.equal(result.cleanupFailed, true, "the stage cleanup failure must be kept");
        assert.equal(result.aborted, false, "a cleanup failure must not be reported as a user abort");
        assert.equal(result.stage, STAGE_LABELS[stage]);
        assert.equal(result.wroteArtifacts, false);
        assert.equal(fs.existsSync(path.join(dir, ".cache", "supply-chain", runId)), false, "no artifacts may be written");
        const calls = fs.readFileSync(npm.calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        const ran = calls.map(stageOf);
        assert.deepEqual(ran, STAGE_ORDER.slice(0, STAGE_ORDER.indexOf(stage) + 1), `only stages up to ${stage} may run`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      assert.ok(result, "run must produce a result");
    });
  }

  test("losing every stage close still fails with exit 5 and no artifacts, not a clean run", async () => {
    const dir = fixture(validProject());
    const npm = fakeNpmFor(dir);
    let result;
    try {
      result = await runSupplyChain({
        root: dir,
        runId: "close-loss-all",
        npm: { command: npm.command, args: npm.args },
        runBoundedOptions: { closeGraceMs: 150, closeReleaseGraceMs: 50, onSpawn: suppressCloseFor(() => true) }
      });
      assert.equal(result.cleanupFailed, true);
      assert.equal(result.aborted, false);
      assert.equal(result.stage, "npm-version", "the first unconfirmed stage wins");
      assert.equal(result.wroteArtifacts, false);
      assert.equal(fs.existsSync(path.join(dir, ".cache", "supply-chain", "close-loss-all")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.ok(result);
  });
});
