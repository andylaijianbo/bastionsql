"use strict";
// Generate a real SBOM through the npm CLI's built-in sbom capability and return
// a structurally sanitized payload for an exclusive, controlled path.
const { runBounded, redact, sanitizeJson } = require("./lib");

async function generateSbom({ cwd, npmCommand, npmArgs = [], registry, format = "cyclonedx", timeoutMs = 120000, signal, runBoundedOptions = {} } = {}) {
  const args = [...npmArgs, "sbom", "--sbom-format", format];
  if (registry) args.push(`--registry=${registry}`);
  const result = await runBounded(npmCommand, args, { ...runBoundedOptions, cwd, timeoutMs, signal });
  // A stage never hides its own teardown state: even a valid payload must carry
  // cleanupFailed/closeObserved/reaped back to the orchestrator (review 110).
  const cleanup = {
    cleanupFailed: Boolean(result.cleanupFailed),
    closeObserved: Boolean(result.closeObserved),
    reaped: result.reaped === undefined ? null : result.reaped,
    pid: result.pid ?? null
  };
  if (result.aborted) {
    return { ok: false, aborted: true, reason: "npm sbom was interrupted", ...cleanup };
  }
  if (result.timedOut) {
    return { ok: false, reason: "npm sbom exceeded its deadline", ...cleanup };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      reason: `npm sbom exited ${result.code}`,
      stderr: redact(result.stderr).slice(0, 4000),
      ...cleanup
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { ok: false, reason: "npm sbom did not return JSON", ...cleanup };
  }
  const identified = parsed.bomFormat === "CycloneDX" || parsed.spdxVersion || parsed.SPDXID;
  if (!identified) return { ok: false, reason: "unrecognised SBOM payload", ...cleanup };
  // Sanitize before the payload ever reaches disk: a compromised registry answer
  // could echo a credential inside a component name.
  const payload = sanitizeJson(parsed);
  return { ok: true, format, payload, ...cleanup };
}

module.exports = { generateSbom };
