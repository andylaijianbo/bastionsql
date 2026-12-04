"use strict";
const fs = require("node:fs");
const path = require("node:path");

// Range satisfaction uses npm's own bundled semver when it is available; the
// tool never hand-rolls version comparison. When semver cannot be loaded the
// check is explicitly reported as not verified instead of guessed.
function loadNpmSemver() {
  const candidates = [];
  if (process.execPath) {
    candidates.push(path.join(path.dirname(process.execPath), "node_modules", "npm", "node_modules", "semver"));
  }
  candidates.push("semver");
  for (const candidate of candidates) {
    try {
      const loaded = require(candidate);
      if (loaded && typeof loaded.satisfies === "function") return loaded;
    } catch {}
  }
  return null;
}

const SEMVER = loadNpmSemver();
function checkLockConsistency(root) {
  const problems = [];
  const pkgPath = path.join(root, "package.json");
  const lockPath = path.join(root, "package-lock.json");
  if (!fs.existsSync(pkgPath)) return { ok: false, problems: ["package.json is missing"] };
  if (!fs.existsSync(lockPath)) return { ok: false, problems: ["package-lock.json is missing"] };
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  if (!lock.lockfileVersion) problems.push("lockfileVersion is missing");
  if (typeof lock.lockfileVersion !== "number") problems.push("lockfileVersion must be a number");
  const rootEntry = (lock.packages && lock.packages[""]) || {};
  if (!lock.packages || typeof lock.packages !== "object") problems.push("lock 'packages' map is missing");
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const declared = pkg[field] || {};
    const locked = rootEntry[field] || {};
    for (const [name, range] of Object.entries(declared)) {
      if (!(name in locked)) problems.push(`${field} '${name}' is declared but missing from the lock root entry`);
      else if (locked[name] !== range) problems.push(`${field} '${name}' range differs (package.json '${range}' vs lock '${locked[name]}')`);
      const entry = lock.packages[`node_modules/${name}`];
      if (!entry) { problems.push(`${field} '${name}' has no locked package entry`); continue; }
      if (entry.version && SEMVER && !SEMVER.satisfies(entry.version, range, { includePrerelease: true })) {
        problems.push(`${field} '${name}' locked version ${entry.version} does not satisfy '${range}'`);
      }
      if (!entry.link && !entry.resolved) problems.push(`${field} '${name}' lock entry has no 'resolved'`);
      if (!entry.link && !entry.integrity) problems.push(`${field} '${name}' lock entry has no 'integrity'`);
    }
  }
  // Transitive entries must at least carry version + resolved/integrity; the tool
  // does not claim to prove every transitive range constraint.
  for (const [entryPath, entry] of Object.entries(lock.packages || {})) {
    if (entryPath === "" || entry.link) continue;
    if (!entry.version) problems.push(`lock entry '${entryPath}' has no version`);
    if (!entry.resolved) problems.push(`lock entry '${entryPath}' has no resolved`);
    if (!entry.integrity) problems.push(`lock entry '${entryPath}' has no integrity`);
  }
  return {
    ok: problems.length === 0,
    problems,
    rangeSatisfaction: SEMVER ? "npm-bundled-semver" : "not-verified"
  };
}

module.exports = { checkLockConsistency, loadNpmSemver };
