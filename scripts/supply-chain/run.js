"use strict";
// Orchestrator: read-only supply-chain evidence for one run.
//
// Default scope: the main application plus every real independent tool package
// one level under tools/ that owns both a package.json and a package-lock.json.
// Exit codes: 0 clean, 2 vulnerabilities found, 3 tooling/lock/integrity
// failure, 4 interrupted before artifacts were written, 5 a stage could not
// confirm that its subprocess was reclaimed.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  snapshotLockfiles,
  diffSnapshots,
  writeExclusive,
  redact,
  sanitizeJson,
  assertSafeRunId,
  resolveRunDir,
  resolveScanScope,
  runBounded
} = require("./lib");
const { checkLockConsistency } = require("./lock-consistency");
const { generateSbom } = require("./sbom");
const { runAudit } = require("./audit");

const NPM_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const REGISTRY_PATTERN = /^https?:\/\/[^\s]+$/i;

// npm is executed through the Node binary on Windows so no shell is involved.
/**
 * The real native SQLite version bundled in this Node runtime (review-165).
 * The npm audit result says nothing about it, so it is recorded in the report
 * environment next to the Node version. A runtime without node:sqlite reports
 * null instead of an invented version.
 */
function nativeSqliteVersion() {
  try {
    const { DatabaseSync } = require("node:sqlite");
    const probe = new DatabaseSync(":memory:");
    try {
      const row = probe.prepare("SELECT sqlite_version() AS version").get();
      return row && row.version ? String(row.version) : null;
    } finally {
      probe.close();
    }
  } catch {
    return null;
  }
}

function defaultNpmInvocation() {
  if (process.platform === "win32") {
    const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (fs.existsSync(cli)) return { command: process.execPath, args: [cli] };
  }
  return { command: process.platform === "win32" ? "npm.cmd" : "npm", args: [] };
}

function defaultRunId() {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
}

function isAborted(signal) {
  return Boolean(signal && signal.aborted);
}

function readPackageMeta(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    return {
      name: typeof parsed.name === "string" ? parsed.name : null,
      version: typeof parsed.version === "string" ? parsed.version : null
    };
  } catch {
    return { name: null, version: null };
  }
}

// Enumerate the main application plus one level of real independent tool
// packages, using the same validated scope as lockfile hashing (review 120).
// Nothing in tools/ is modified, links and escaping paths are rejected instead
// of followed, and a rejected entry is never read.
function discoverTargets(workspace, options = {}, scopeInput) {
  const scope = scopeInput || resolveScanScope(workspace, options);
  const targets = [{ id: "main", kind: "main", name: "main", relPath: ".", abs: scope.workspace }];
  for (const member of scope.members) {
    targets.push({ id: member.id, kind: "tool", name: member.name, relPath: member.relPath, abs: member.abs });
  }
  return { targets, scope };
}

// Main-only mode deliberately excludes tools. It still reports an accurate scope
// by listing names only; it never opens a tool file, so an external link cannot
// be followed even for the report.
function describeExcludedTools(workspace) {
  const toolsDir = path.join(workspace, "tools");
  if (!fs.existsSync(toolsDir)) return [];
  let stats;
  try {
    stats = fs.lstatSync(toolsDir);
  } catch {
    return [{ id: "tools", name: "tools", reason: "tools directory could not be read" }];
  }
  if (stats.isSymbolicLink()) return [{ id: "tools", name: "tools", reason: "tools root is a link" }];
  if (!stats.isDirectory()) return [{ id: "tools", name: "tools", reason: "tools is not a directory" }];
  let realTools;
  let realWorkspace;
  try {
    realTools = fs.realpathSync(toolsDir);
    realWorkspace = fs.realpathSync(workspace);
  } catch {
    return [{ id: "tools", name: "tools", reason: "tools directory could not be resolved" }];
  }
  if (realTools !== path.join(realWorkspace, "tools")) {
    return [{ id: "tools", name: "tools", reason: "tools root escapes the workspace" }];
  }
  return fs
    .readdirSync(toolsDir)
    .sort()
    .map((entry) => ({ id: `tools/${entry}`, name: entry, reason: "main-only mode requested" }));
}

// Every stage returns the same teardown fields. A stage must never hide a
// cleanup failure behind a valid payload or a zero exit code (review 110).
function teardownFields(result) {
  return {
    cleanupFailed: Boolean(result.cleanupFailed),
    closeObserved: Boolean(result.closeObserved),
    reaped: result.reaped === undefined ? null : result.reaped,
    pid: result.pid ?? null
  };
}

// Real `npm --version`, via the same npm invocation the scan uses. Never derived
// from npm_config_user_agent (which is null for a direct `node` entry point).
async function probeNpmVersion({ cwd, npm, timeoutMs, signal, runBoundedOptions = {} }) {
  const result = await runBounded(npm.command, [...npm.args, "--version"], { ...runBoundedOptions, cwd, timeoutMs, signal });
  const teardown = teardownFields(result);
  if (result.aborted) return { aborted: true, ...teardown };
  if (result.timedOut) return { version: null, error: "npm --version exceeded its deadline", ...teardown };
  if (result.code !== 0) return { version: null, error: `npm --version exited ${result.code}`, ...teardown };
  const version = result.stdout.trim();
  if (!version) return { version: null, error: "npm --version returned no version", ...teardown };
  return { version, ...teardown };
}

// Effective registry for this run: the explicit option if given, otherwise the
// value npm itself would use. npm's global/user config is never modified.
async function probeRegistry({ cwd, npm, timeoutMs, signal, runBoundedOptions = {} }) {
  const result = await runBounded(npm.command, [...npm.args, "config", "get", "registry"], {
    ...runBoundedOptions,
    cwd,
    timeoutMs,
    signal
  });
  const teardown = teardownFields(result);
  if (result.aborted) return { aborted: true, ...teardown };
  const value = result.stdout.trim();
  if (result.timedOut || result.code !== 0 || !value) {
    return { registry: null, error: "npm config get registry was unavailable", ...teardown };
  }
  return { registry: value, ...teardown };
}

function lockKeysForTarget(snapshot, target) {
  const keys = Object.keys(snapshot);
  if (target.kind === "main") return keys.filter((key) => !key.startsWith("tools/"));
  return keys.filter((key) => key.startsWith(`${target.relPath}/`));
}

function pick(snapshot, keys) {
  const out = {};
  for (const key of keys) if (key in snapshot) out[key] = snapshot[key];
  return out;
}

// Independent tools keep their own package/lock files. Each scanned tool records
// its real version, path and per-target result; skipped entries state the exact
// reason so this run never claims coverage it did not perform.
function toolBoundary(targets, scope, mode, toolResults) {
  const byId = new Map(toolResults.map((entry) => [entry.id, entry]));
  const list = [];
  for (const target of targets.filter((entry) => entry.kind === "tool")) {
    const result = byId.get(target.id);
    const meta = result ? result.package : { name: null, version: null };
    list.push({
      tool: target.name,
      path: target.relPath,
      packageJsonPath: `${target.relPath}/package.json`,
      name: meta.name,
      version: meta.version,
      versionSource: `${target.relPath}/package.json`,
      versionError: meta.version ? null : "package.json has no version field",
      lockfiles: result ? Object.keys(result.lockfiles.before) : [],
      lockfilesChanged: result ? result.lockfiles.changed : [],
      independentlyAudited: true,
      scannedByThisRun: true,
      note: "scanned by this run with its own lockfile, SBOM and audit"
    });
  }
  for (const entry of scope.rejected) {
    list.push({
      tool: entry.name || entry.id,
      path: entry.id,
      packageJsonPath: null,
      name: null,
      version: null,
      versionSource: null,
      versionError: entry.reason,
      lockfiles: [],
      lockfilesChanged: [],
      independentlyAudited: false,
      scannedByThisRun: false,
      rejected: true,
      note: `not scanned: ${entry.reason}`
    });
  }
  for (const entry of scope.notPackages) {
    list.push({
      tool: entry.name,
      path: entry.id,
      packageJsonPath: null,
      name: null,
      version: null,
      versionSource: null,
      versionError: "no package.json (not a package)",
      lockfiles: [],
      lockfilesChanged: [],
      independentlyAudited: false,
      scannedByThisRun: false,
      notPackage: true,
      note: "not a scanned package: the directory has no package.json"
    });
  }
  if (mode === "main") {
    for (const entry of describeExcludedTools(scope.workspace)) {
      list.push({
        tool: entry.name,
        path: entry.id,
        packageJsonPath: null,
        name: null,
        version: null,
        versionSource: null,
        versionError: entry.reason,
        lockfiles: [],
        lockfilesChanged: [],
        independentlyAudited: false,
        scannedByThisRun: false,
        excluded: true,
        note: `not scanned: ${entry.reason}`
      });
    }
  }
  return list;
}

function renderMarkdown(report) {
  const lines = [
    `# Supply-chain run ${report.runId}`,
    "",
    `- generated: ${report.generatedAt}`,
    `- node: ${report.environment.node}`,
    `- native sqlite: ${report.environment.nativeSqlite ?? "unavailable"} (bundled in this Node runtime; npm audit does not cover it)`,
    `- npm: ${report.environment.npm ?? "unknown"}${report.environment.npmError ? ` (${report.environment.npmError})` : ""}`,
    `- registry: ${report.environment.registry ?? "unknown"} (${report.environment.registrySource})`,
    `- scope: ${report.scope}`,
    ""
  ];
  for (const target of report.targets) {
    lines.push(`## ${target.id}${target.package.version ? ` (${target.package.name} ${target.package.version})` : ""}`);
    lines.push("");
    lines.push(`- lock consistency: ${target.lockConsistency.ok ? "ok" : target.lockConsistency.problems.join("; ")}`);
    lines.push(
      `- SBOM: ${target.sbom.ok ? `${target.sbom.format} (${target.sbom.components} components, redacted)` : `failed (${target.sbom.reason})`}`
    );
    lines.push(
      `- audit: ${target.audit.status}${target.audit.total !== null ? ` (total ${target.audit.total})` : ""}${target.audit.reason ? ` - ${target.audit.reason}` : ""}`
    );
    lines.push(`- lockfiles changed during the run: ${target.lockfiles.changed.length === 0 ? "no" : target.lockfiles.changed.join(", ")}`);
    lines.push("");
  }
  const skipped = report.boundary.independentTools.filter((tool) => !tool.scannedByThisRun);
  lines.push(`- independent tools scanned: ${report.boundary.independentTools.filter((tool) => tool.scannedByThisRun).map((tool) => `${tool.tool} ${tool.version ?? "(version unknown)"}`).join(", ") || "none"}`);
  lines.push(`- independent tools not scanned: ${skipped.map((tool) => `${tool.tool} (${tool.versionError})`).join(", ") || "none"}`);
  lines.push(`- exit code: ${report.exitCode}`);
  lines.push("");
  lines.push("Read-only evidence. A clean audit result is not a guarantee of zero risk;");
  lines.push("see docs/security/supply-chain-threat-model.md.");
  return lines.join("\n");
}

function targetSummary(target, sbom, audit, lockConsistency, lockfiles) {
  return {
    id: target.id,
    kind: target.kind,
    path: target.relPath,
    package: target.package,
    npmVersion: target.npmVersion,
    registry: target.registry,
    lockConsistency,
    lockfiles,
    sbom: sbom.ok
      ? { ok: true, format: sbom.format, components: Array.isArray(sbom.payload.components) ? sbom.payload.components.length : null, redacted: true }
      : { ok: false, reason: sbom.reason },
    audit: {
      status: audit.status,
      total: audit.total ?? null,
      reason: audit.reason || null,
      exitCode: audit.exitCode ?? null,
      registry: audit.registry
    }
  };
}

async function runSupplyChain({
  root,
  runId,
  timeoutMs = 120000,
  npm = defaultNpmInvocation(),
  registry,
  auditRegistry,
  signal,
  runBoundedOptions = {},
  mode = "all"
} = {}) {
  const workspace = root || process.cwd();
  const id = assertSafeRunId(runId || defaultRunId());
  const outDir = resolveRunDir(workspace, id);
  const probeTimeoutMs = Math.min(timeoutMs, 30000);
  const registrySource = registry ? "explicit-option" : "npm-config";
  // `npm audit` needs the audit API, which some mirrors do not implement. An
  // explicit audit registry lets the run reach a registry that does, instead of
  // reporting an unavailable audit as the whole result. Nothing is fabricated:
  // whichever registry answers is recorded in the report.
  const effectiveAuditRegistry = auditRegistry || registry || null;
  const auditRegistrySource = auditRegistry ? "explicit-audit-option" : registry ? "explicit-option" : "npm-config";
  const scope = mode === "main" ? "main-only" : "main-and-tools";

  const scanScope = resolveScanScope(workspace, { mode });
  const { targets } = discoverTargets(workspace, { mode }, scanScope);

  const interrupted = (stage, report, info = {}, targetId = null) => ({
    aborted: true,
    cleanupFailed: Boolean(info.cleanupFailed),
    stage,
    target: targetId,
    wroteArtifacts: false,
    outDir,
    report,
    closeObserved: info.closeObserved ?? null,
    reaped: info.reaped === undefined ? null : info.reaped,
    pid: info.pid ?? null
  });

  const cleanupFailure = (stage, report, info = {}, targetId = null) => {
    const reason = `stage ${stage}${targetId ? ` (${targetId})` : ""} could not confirm subprocess cleanup (pid ${info.pid ?? "unknown"})`;
    const failure = {
      aborted: false,
      cleanupFailed: true,
      stage,
      target: targetId,
      wroteArtifacts: false,
      outDir,
      report,
      reason,
      closeObserved: info.closeObserved ?? null,
      reaped: info.reaped === undefined ? null : info.reaped,
      pid: info.pid ?? null
    };
    if (report) {
      report.cleanupFailure = {
        stage,
        target: targetId,
        reason,
        pid: info.pid ?? null,
        closeObserved: info.closeObserved ?? null,
        reaped: info.reaped === undefined ? null : info.reaped
      };
      report.exitCode = 5;
    }
    return failure;
  };

  if (isAborted(signal)) return interrupted("before-start", null);

  // Required evidence that cannot be established must not end in an overall
  // success (review 120): this is a tooling failure, not a user cancellation.
  const unknownFailure = (stage, report, message, targetId = null) => {
    const failure = {
      aborted: false,
      cleanupFailed: false,
      failed: true,
      exitCode: 3,
      stage,
      target: targetId,
      wroteArtifacts: false,
      outDir,
      report,
      reason: message
    };
    if (report) {
      report.unknownFailure = { stage, target: targetId, reason: message };
      report.exitCode = 3;
    }
    return failure;
  };

  const before = snapshotLockfiles(workspace, scanScope);
  const version = await probeNpmVersion({ cwd: workspace, npm, timeoutMs: probeTimeoutMs, signal, runBoundedOptions });
  if (version.cleanupFailed) return cleanupFailure("npm-version", null, version);
  if (version.aborted) return interrupted("npm-version", null, version);
  if (!version.version || !NPM_VERSION_PATTERN.test(version.version)) {
    return unknownFailure(
      "npm-version",
      null,
      version.error ||
        `npm --version returned an unusable version ${JSON.stringify(redact(String(version.version ?? "")).slice(0, 80))}`
    );
  }

  let effectiveRegistry = registry || null;
  if (!effectiveRegistry) {
    const probed = await probeRegistry({ cwd: workspace, npm, timeoutMs: probeTimeoutMs, signal, runBoundedOptions });
    if (probed.cleanupFailed) return cleanupFailure("registry-probe", null, probed);
    if (probed.aborted) return interrupted("registry-probe", null, probed);
    if (!probed.registry || !REGISTRY_PATTERN.test(probed.registry)) {
      return unknownFailure("registry-probe", null, probed.error || "npm config get registry returned an unusable registry");
    }
    effectiveRegistry = probed.registry;
  }
  if (isAborted(signal)) return interrupted("after-probes", null);

  const report = {
    schemaVersion: 3,
    runId: id,
    generatedAt: new Date().toISOString(),
    scope,
    environment: {
      node: process.version,
      // The real native SQLite bundled in this Node runtime (review-165): the
      // npm audit result says nothing about it, so it is recorded explicitly.
      nativeSqlite: nativeSqliteVersion(),
      npm: version.version ?? null,
      npmError: version.error || null,
      npmUserAgent: process.env.npm_config_user_agent || null,
      platform: process.platform,
      registry: effectiveRegistry ?? null,
      registrySource,
      auditRegistry: effectiveAuditRegistry,
      auditRegistrySource
    }
  };

  const targetResults = [];
  for (const target of targets) {
    target.package = readPackageMeta(target.abs);
    target.npmVersion = version.version ?? null;
    target.registry = effectiveRegistry ?? null;

    const lockConsistency = checkLockConsistency(target.abs);
    const sbom = await generateSbom({
      cwd: target.abs,
      npmCommand: npm.command,
      npmArgs: npm.args,
      registry,
      timeoutMs,
      signal,
      runBoundedOptions
    });
    if (sbom.cleanupFailed) return cleanupFailure("sbom", report, sbom, target.id);
    if (sbom.aborted) return interrupted("sbom", report, sbom, target.id);

    const audit = await runAudit({
      cwd: target.abs,
      npmCommand: npm.command,
      npmArgs: npm.args,
      registry: effectiveAuditRegistry,
      timeoutMs,
      signal,
      runBoundedOptions
    });
    if (audit.cleanupFailed) return cleanupFailure("audit", report, audit, target.id);
    if (audit.aborted) return interrupted("audit", report, audit, target.id);
    if (isAborted(signal)) return interrupted("after-target", report, {}, target.id);

    const keys = lockKeysForTarget(before, target);
    targetResults.push({
      id: target.id,
      kind: target.kind,
      path: target.relPath,
      package: target.package,
      npmVersion: target.npmVersion,
      registry: target.registry,
      lockConsistency,
      lockKeys: keys,
      sbom,
      audit
    });
  }

  const after = snapshotLockfiles(workspace, scanScope);
  const changedAll = diffSnapshots(before, after);
  for (const result of targetResults) {
    result.lockfiles = {
      before: pick(before, result.lockKeys),
      after: pick(after, result.lockKeys),
      changed: result.lockKeys.filter((key) => before[key] !== after[key])
    };
  }

  report.targets = targetResults.map((result) => targetSummary(result, result.sbom, result.audit, result.lockConsistency, result.lockfiles));
  const mainResult = targetResults.find((result) => result.kind === "main");
  report.lockfiles = mainResult ? mainResult.lockfiles : { before: {}, after: {}, changed: [] };
  report.sbom = mainResult ? report.targets.find((t) => t.kind === "main").sbom : null;
  report.audit = mainResult ? report.targets.find((t) => t.kind === "main").audit : null;
  report.boundary = {
    scope,
    independentTools: toolBoundary(targets, scanScope, mode, targetResults),
    independentToolsAudited:
      mode !== "main" && targets.some((target) => target.kind === "tool") && scanScope.rejected.length === 0,
    rejectedTools: scanScope.rejected.map((entry) => ({ id: entry.id, reason: entry.reason })),
    notPackageTools: scanScope.notPackages.map((entry) => entry.id)
  };

  // A rejected entry in the full scope is unverified, so the run cannot succeed;
  // the same holds for any per-target tooling failure.
  const scopeFailure = mode !== "main" && scanScope.rejected.length > 0;
  const toolingFailure =
    scopeFailure ||
    targetResults.some(
      (result) =>
        !result.sbom.ok ||
        result.audit.status === "command-failed" ||
        result.lockConsistency.ok === false ||
        result.lockfiles.changed.length > 0
    );
  const vulnerabilities = targetResults.some((result) => result.audit.status === "vulnerabilities-found");

  if (toolingFailure) report.exitCode = 3;
  else if (vulnerabilities) report.exitCode = 2;
  else report.exitCode = 0;

  if (isAborted(signal)) return interrupted("before-write", report);

  const safeReport = sanitizeJson(report);
  fs.mkdirSync(outDir, { recursive: true });
  const artifactModes = { targets: {} };
  for (const result of targetResults) {
    const targetDir = result.kind === "main" ? outDir : path.join(outDir, result.path);
    const sbomWrite = result.sbom.ok ? writeExclusive(path.join(targetDir, "sbom.cdx.json"), JSON.stringify(result.sbom.payload, null, 2)) : null;
    const auditWrite = writeExclusive(path.join(targetDir, "audit.json"), result.audit.sanitizedRaw || "{}");
    const summary = targetSummary(result, result.sbom, result.audit, result.lockConsistency, result.lockfiles);
    const summaryWrite = writeExclusive(path.join(targetDir, "target.json"), JSON.stringify(sanitizeJson(summary), null, 2));
    artifactModes.targets[result.id] = {
      dir: targetDir,
      sbom: sbomWrite ? sbomWrite.modeEnforced : null,
      audit: auditWrite.modeEnforced,
      summary: summaryWrite.modeEnforced
    };
  }
  const reportWrite = writeExclusive(path.join(outDir, "report.json"), JSON.stringify(safeReport, null, 2));
  const markdownWrite = writeExclusive(path.join(outDir, "report.md"), redact(renderMarkdown(report)));
  artifactModes.report = reportWrite.modeEnforced;
  artifactModes.markdown = markdownWrite.modeEnforced;

  return {
    aborted: false,
    cleanupFailed: false,
    stage: null,
    outDir,
    wroteArtifacts: true,
    artifactModes,
    report,
    safeReport
  };
}

function parseArgs(argv) {
  const parsed = {
    root: process.cwd(),
    runId: undefined,
    registry: undefined,
    auditRegistry: process.env.DATAAPI_AUDIT_REGISTRY || undefined,
    timeoutMs: undefined,
    mode: "all"
  };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--run-id") parsed.runId = argv[++i];
    else if (arg.startsWith("--run-id=")) parsed.runId = arg.slice("--run-id=".length);
    else if (arg === "--registry") parsed.registry = argv[++i];
    else if (arg.startsWith("--registry=")) parsed.registry = arg.slice("--registry=".length);
    else if (arg === "--audit-registry") parsed.auditRegistry = argv[++i];
    else if (arg.startsWith("--audit-registry=")) parsed.auditRegistry = arg.slice("--audit-registry=".length);
    else if (arg === "--timeout-ms") parsed.timeoutMs = Number(argv[++i]);
    else if (arg.startsWith("--timeout-ms=")) parsed.timeoutMs = Number(arg.slice("--timeout-ms=".length));
    else if (arg === "--main-only") parsed.mode = "main";
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else rest.push(arg);
  }
  if (rest.length > 0) parsed.root = rest[0];
  if (parsed.timeoutMs !== undefined && (!Number.isInteger(parsed.timeoutMs) || parsed.timeoutMs <= 0)) {
    throw new Error("--timeout-ms must be a positive integer");
  }
  if (parsed.mode !== "all" && parsed.mode !== "main") {
    throw new Error("--mode must be 'all' or 'main'");
  }
  return parsed;
}

const HELP = [
  "Usage: node scripts/supply-chain/run.js [root] [options]",
  "",
  "  --run-id <id>         output directory name under .cache/supply-chain (safe characters only)",
  "  --registry <url>      use this registry for this run only (e.g. https://registry.npmjs.org)",
  "  --audit-registry <url>  registry used only by `npm audit` (some mirrors do not implement the audit API)",
  "  --timeout-ms <n>      per-subprocess deadline in milliseconds",
  "  --main-only           scan only the main application (default scans main + tools/* real packages)",
  "",
  "Exit codes: 0 clean, 2 vulnerabilities found, 3 tooling/lock failure, 4 interrupted,",
  "            5 a stage could not confirm subprocess cleanup."
].join("\n");

if (require.main === module) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`supply-chain run failed: ${redact(error.message)}\n`);
    process.exit(3);
  }
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    process.exit(0);
  }
  delete options.help;
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  runSupplyChain({ ...options, signal: controller.signal })
    .then((result) => {
      if (result.cleanupFailed) {
        process.stderr.write(
          `${redact(result.reason || `stage ${result.stage} could not confirm subprocess cleanup`)}; no artifacts written\n`
        );
        process.exit(5);
      }
      if (result.failed) {
        process.stderr.write(
          `${redact(result.reason || `supply-chain run could not establish required evidence at ${result.stage}`)}; no artifacts written\n`
        );
        process.exit(result.exitCode || 3);
      }
      if (result.aborted) {
        process.stderr.write(
          `${redact(`supply-chain run interrupted during ${result.stage}${result.target ? ` (${result.target})` : ""}; no artifacts written`)}\n`
        );
        process.exit(4);
      }
      process.stdout.write(`supply-chain report written to ${result.outDir} (exit ${result.report.exitCode})\n`);
      process.exit(result.report.exitCode);
    })
    .catch((error) => {
      process.stderr.write(`supply-chain run failed: ${redact(error.message)}\n`);
      process.exit(3);
    });
}

module.exports = {
  runSupplyChain,
  renderMarkdown,
  defaultNpmInvocation,
  probeNpmVersion,
  probeRegistry,
  parseArgs,
  discoverTargets
};
