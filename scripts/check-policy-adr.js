"use strict";

// Repository check for approval-policy ADR references (R207-12).
//
// Every policy document under `config/` must declare a four-digit `adr` that
// names a document that actually exists in `docs/adr/`. A policy change that
// omits the reference, or points at a document that was never written, fails
// this check - so the "change the policy" path cannot bypass the decision
// record. The check reports the effective version/hash so a reviewer can see
// exactly which policy the build would load.

const fs = require("node:fs");
const path = require("node:path");

const { parsePolicy } = require("../src/server/governance/policy");

const repoRoot = path.resolve(__dirname, "..");
const configDir = path.join(repoRoot, "config");
const adrDirectory = path.join(repoRoot, "docs", "adr");

function policyFiles() {
  if (!fs.existsSync(configDir)) return [];
  return fs
    .readdirSync(configDir)
    .filter((name) => /^approval-policy.*\.ya?ml$/i.test(name))
    .map((name) => path.join(configDir, name))
    .sort();
}

function main() {
  const files = policyFiles();
  if (files.length === 0) {
    // No policy file is a valid state: the built-in rules apply.
    process.stdout.write("no approval policy files found under config/; built-in rules are in effect\n");
    return 0;
  }
  let failed = false;
  for (const file of files) {
    const label = path.relative(repoRoot, file);
    let policy;
    try {
      policy = parsePolicy(fs.readFileSync(file, "utf8"), { source: label, adrDirectory });
    } catch (error) {
      failed = true;
      process.stdout.write(`FAIL ${label}: ${error && error.message ? error.message : String(error)}\n`);
      continue;
    }
    if (!policy.adr) {
      failed = true;
      process.stdout.write(`FAIL ${label}: the policy must declare an 'adr' reference\n`);
      continue;
    }
    process.stdout.write(
      `OK   ${label}: version=${policy.version} adr=${policy.adr} hash=${policy.hash.slice(0, 23)}...\n`
    );
  }
  if (failed) {
    process.stdout.write("approval policy ADR check failed\n");
    return 1;
  }
  process.stdout.write("approval policy ADR check passed\n");
  return 0;
}

process.exitCode = main();
