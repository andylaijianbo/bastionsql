"use strict";
const { runBounded, redact, sanitizeJson } = require("./lib");

const SEVERITIES = ["info", "low", "moderate", "high", "critical"];

function parseAuditOutput(code, stdout, timedOut = false) {
  if (timedOut) return { status: "command-failed", reason: "npm audit exceeded its deadline" };
  if (code !== 0 && code !== 1) {
    return { status: "command-failed", reason: `npm audit exited with an unexpected code ${code}`, exitCode: code };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { status: "command-failed", reason: `npm audit did not return JSON (exit ${code})`, exitCode: code };
  }
  if (!parsed || typeof parsed !== "object") {
    return { status: "command-failed", reason: "npm audit returned a non-object payload", exitCode: code };
  }
  if (parsed.error) {
    // Real npm audit failures carry { message, method, uri, headers, body, error }.
    // Keep the precise cause (mirror 404, network error) instead of a vague label.
    const detail =
      parsed.error.summary ||
      parsed.error.detail ||
      parsed.error.code ||
      (parsed.body && parsed.body.error) ||
      parsed.message ||
      (parsed.statusCode ? `HTTP ${parsed.statusCode}` : "unknown error");
    return { status: "command-failed", reason: `npm audit reported ${String(detail).slice(0, 300)}`, exitCode: code };
  }
  const vulnerabilities = parsed.metadata && parsed.metadata.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== "object") {
    return { status: "command-failed", reason: "npm audit returned no vulnerability metadata", exitCode: code };
  }
  // Real npm shape: metadata.vulnerabilities carries each severity plus its own
  // `total`; summing every entry would double count.
  let severitySum = 0;
  for (const severity of SEVERITIES) {
    const count = vulnerabilities[severity];
    if (count === undefined) continue;
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {
      return { status: "command-failed", reason: `npm audit reported an invalid ${severity} count`, exitCode: code };
    }
    severitySum += count;
  }
  const total = vulnerabilities.total;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0) {
    return { status: "command-failed", reason: "npm audit reported an invalid total", exitCode: code };
  }
  if (total !== severitySum) {
    return { status: "command-failed", reason: "npm audit vulnerability counts are inconsistent", exitCode: code };
  }
  if (total > 0 && code === 0) {
    return { status: "command-failed", reason: "npm audit exited 0 while reporting vulnerabilities", exitCode: code };
  }
  if (total === 0 && code !== 0) {
    return { status: "command-failed", reason: `npm audit exited ${code} without findings`, exitCode: code };
  }
  return { status: total > 0 ? "vulnerabilities-found" : "clean", exitCode: code, total, vulnerabilities };
}

// Persist a sanitized copy of the raw npm payload so the evidence file never
// carries registry token material from error headers or URLs. The result is
// always a JSON string: valid npm JSON is stored (sanitized) as-is, while
// non-JSON tool output is wrapped in an explicit command-failed envelope instead
// of being written as unparsable text (review 111).
function sanitizedRawOutput(stdout, options = {}) {
  try {
    return JSON.stringify(sanitizeJson(JSON.parse(stdout)), null, 2);
  } catch {
    const envelope = {
      artifactVersion: 1,
      kind: "unparsed-npm-audit-output",
      status: "command-failed",
      reason: options.reason || "npm audit stdout was not JSON",
      exitCode: options.exitCode === undefined || options.exitCode === null ? null : options.exitCode,
      rawText: redact(String(stdout ?? "")).slice(0, 200000),
      stderrText: redact(String(options.stderr ?? "")).slice(0, 20000)
    };
    return JSON.stringify(sanitizeJson(envelope), null, 2);
  }
}

async function runAudit({ cwd, npmCommand, npmArgs = [], registry, timeoutMs = 60000, signal, runBoundedOptions = {} } = {}) {
  const args = [...npmArgs, "audit", "--json"];
  if (registry) args.push(`--registry=${registry}`);
  const result = await runBounded(npmCommand, args, { ...runBoundedOptions, cwd, timeoutMs, signal });
  const parsed = parseAuditOutput(result.code, result.stdout, result.timedOut);
  parsed.aborted = Boolean(result.aborted);
  parsed.cleanupFailed = Boolean(result.cleanupFailed);
  parsed.closeObserved = Boolean(result.closeObserved);
  parsed.reaped = result.reaped === undefined ? null : result.reaped;
  parsed.pid = result.pid ?? null;
  parsed.registry = registry || null;
  parsed.sanitizedRaw = sanitizedRawOutput(result.stdout, {
    reason: parsed.reason,
    exitCode: parsed.exitCode === undefined ? result.code : parsed.exitCode,
    stderr: result.stderr
  });
  parsed.stderrRedacted = redact(result.stderr).slice(0, 20000);
  return parsed;
}

module.exports = { parseAuditOutput, runAudit, sanitizedRawOutput, SEVERITIES };
