"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const yaml = require("yaml");

const { CODES, KernelError } = require("../../kernel/errors");
const { VALID_ROLES } = require("../../kernel/roles");
const { RULES } = require("../../kernel/risk");
const { canonicalStringify } = require("../../kernel/hash");
const { ENVIRONMENTS, fail, assertPlainObject, isPlainObject, deepFreeze } = require("./common");

const POLICY_MAX_BYTES = 256 * 1024;
const MAX_RULES = 500;
const MAX_REQUIRED_COUNT = 10;
const MAX_YAML_DEPTH = 40;
const MAX_VERSION_LENGTH = 64;

const RULE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const BUILTIN_RULE_IDS = Object.freeze(Object.keys(RULES));
const OUTCOMES = Object.freeze(["Block", "Approval", "Warning", "Passed"]);
const OUTCOME_RANK = Object.freeze({ Block: 3, Approval: 2, Warning: 1, Passed: 0 });
const TOP_LEVEL_KEYS = new Set(["version", "rules", "adr"]);
const RULE_KEYS = new Set(["id", "appliesTo", "outcome", "requiredRole", "requiredCount", "environment"]);

// A policy change must point at the decision record that justifies it
// (R207-12). The reference is validated against the repository's own ADR
// directory so a change can neither omit it nor name a document that does not
// exist.
const ADR_REFERENCE_PATTERN = /^\d{4}$/;
const DEFAULT_ADR_DIRECTORY = path.resolve(__dirname, "..", "..", "..", "docs", "adr");

function resolveAdrFile(reference, adrDirectory) {
  if (typeof reference !== "string" || !ADR_REFERENCE_PATTERN.test(reference)) {
    fail("Approval policy 'adr' must be a four-digit ADR number, for example '0031'");
  }
  const directory = adrDirectory || DEFAULT_ADR_DIRECTORY;
  let entries;
  try {
    entries = fs.readdirSync(directory);
  } catch (err) {
    fail(`Approval policy 'adr' cannot be verified: ADR directory '${directory}' is not readable`);
  }
  const match = entries.find((entry) => entry.startsWith(reference + "-") && entry.endsWith(".md"));
  if (!match) {
    fail(`Approval policy 'adr' references ADR ${reference}, but no such document exists in ${directory}`);
  }
  return path.join(directory, match);
}

function builtinDefaults() {
  return BUILTIN_RULE_IDS.map((id) => {
    const rule = RULES[id];
    const approval = rule.outcome === "Approval";
    return {
      id,
      appliesTo: null,
      outcome: rule.outcome,
      requiredRole: approval ? rule.approverRole : null,
      requiredCount: approval ? 1 : 0,
      environments: null
    };
  });
}

function normalizeEnvironmentScope(value, ruleId) {
  if (value === undefined || value === null) return null;
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) {
    fail(`Policy rule '${ruleId}' environment list must not be empty`);
  }
  const set = new Set();
  for (const item of list) {
    if (typeof item !== "string" || !ENVIRONMENTS.includes(item)) {
      fail(
        `Policy rule '${ruleId}' has invalid environment '${item}'; expected one of: ${ENVIRONMENTS.join(", ")}`
      );
    }
    set.add(item);
  }
  return [...set].sort();
}

function normalizeRule(entry, index) {
  const label = `rules[${index}]`;
  assertPlainObject(entry, label);
  for (const key of Object.keys(entry)) {
    if (!RULE_KEYS.has(key)) {
      fail(`Unknown key in approval policy ${label}: '${key}'`);
    }
  }

  const id = entry.id;
  if (typeof id !== "string" || !RULE_ID_REGEX.test(id)) {
    fail(`Policy ${label} must have a stable id matching ${RULE_ID_REGEX}`);
  }
  const isBuiltin = BUILTIN_RULE_IDS.includes(id);
  const base = isBuiltin ? RULES[id] : null;

  let appliesTo = entry.appliesTo === undefined ? null : entry.appliesTo;
  if (appliesTo !== null) {
    if (typeof appliesTo !== "string" || !BUILTIN_RULE_IDS.includes(appliesTo)) {
      fail(`Policy rule '${id}' appliesTo must be a built-in rule id: ${BUILTIN_RULE_IDS.join(", ")}`);
    }
    if (appliesTo === id) {
      fail(`Policy rule '${id}' cannot apply to itself`);
    }
  }
  if (isBuiltin && appliesTo !== null) {
    fail(`Built-in policy rule '${id}' cannot declare appliesTo`);
  }
  if (!isBuiltin && appliesTo === null) {
    fail(`Policy rule '${id}' must declare appliesTo referencing a built-in rule id`);
  }

  const outcome = entry.outcome === undefined ? (isBuiltin ? base.outcome : "Approval") : entry.outcome;
  if (typeof outcome !== "string" || !OUTCOMES.includes(outcome)) {
    fail(`Policy rule '${id}' has invalid outcome '${entry.outcome}'`);
  }
  if (isBuiltin && OUTCOME_RANK[outcome] < OUTCOME_RANK[base.outcome]) {
    fail(
      `Policy rule '${id}' cannot weaken the built-in outcome '${base.outcome}' to '${outcome}'; approval policy files cannot disable enforced safety rules`
    );
  }
  if (!isBuiltin && outcome !== "Approval") {
    fail(`Enterprise policy rule '${id}' may only add approvals; outcome must be 'Approval'`);
  }

  const requiresApproval = outcome === "Approval";
  let requiredRole;
  if (entry.requiredRole === undefined || entry.requiredRole === null) {
    requiredRole = requiresApproval && isBuiltin ? base.approverRole : null;
  } else {
    requiredRole = entry.requiredRole;
  }
  if (requiresApproval) {
    if (!requiredRole) {
      fail(`Policy rule '${id}' requires an approver role`);
    }
    if (!VALID_ROLES.includes(requiredRole)) {
      fail(`Policy rule '${id}' has unknown approver role '${requiredRole}'; expected one of: ${VALID_ROLES.join(", ")}`);
    }
    if (isBuiltin && base.outcome === "Approval" && requiredRole !== base.approverRole) {
      fail(
        `Policy rule '${id}' cannot change the built-in approver role '${base.approverRole}' to '${requiredRole}'; approval policy files cannot weaken the enforced approver role`
      );
    }
  } else if (requiredRole !== null) {
    fail(`Policy rule '${id}' has outcome '${outcome}' and cannot require an approver role`);
  }

  let requiredCount;
  if (entry.requiredCount === undefined || entry.requiredCount === null) {
    requiredCount = requiresApproval ? 1 : 0;
  } else {
    requiredCount = entry.requiredCount;
  }
  if (requiresApproval) {
    if (!Number.isInteger(requiredCount) || requiredCount < 1 || requiredCount > MAX_REQUIRED_COUNT) {
      fail(`Policy rule '${id}' requiredCount must be an integer between 1 and ${MAX_REQUIRED_COUNT}`);
    }
  } else if (requiredCount !== 0) {
    fail(`Policy rule '${id}' has outcome '${outcome}' and cannot require an approval count`);
  }

  return {
    id,
    appliesTo,
    outcome,
    requiredRole,
    requiredCount,
    environments: normalizeEnvironmentScope(entry.environment, id)
  };
}

function canonicalRules(policy) {
  const rules = Array.isArray(policy && policy.rules) ? policy.rules : [];
  return rules
    .map((rule) => ({
      id: rule.id,
      appliesTo: rule.appliesTo === undefined ? null : rule.appliesTo,
      outcome: rule.outcome,
      requiredRole: rule.requiredRole === undefined ? null : rule.requiredRole,
      requiredCount: rule.requiredCount === undefined ? 0 : rule.requiredCount,
      environments: Array.isArray(rule.environments) ? [...rule.environments].sort() : null
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function computePolicyHash(policy) {
  const canonical = canonicalStringify({
    version: String(policy && policy.version),
    // The ADR reference is part of the policy identity: changing which decision
    // record justifies a rule set is itself a change that must invalidate
    // approvals granted against the previous document (R207-12).
    adr: policy && policy.adr != null ? String(policy.adr) : null,
    rules: canonicalRules(policy)
  });
  return "sha256:" + crypto.createHash("sha256").update(Buffer.from(canonical, "utf8")).digest("hex");
}

function normalizePolicy(raw, { source = "inline", adrDirectory = null } = {}) {
  assertPlainObject(raw, "policy");
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      fail(
        `Unknown key in approval policy: '${key}'. Approval policy files cannot add or disable behaviour outside the documented schema.`
      );
    }
  }

  let version;
  if (typeof raw.version === "string") {
    if (raw.version.trim() === "" || raw.version.length > MAX_VERSION_LENGTH) {
      fail("Approval policy 'version' must be a non-empty string (max 64 characters)");
    }
    version = raw.version;
  } else if (Number.isInteger(raw.version) && raw.version >= 0) {
    version = String(raw.version);
  } else {
    fail("Approval policy 'version' is required and must be a non-empty string or integer");
  }

  const rawRules = raw.rules === undefined ? [] : raw.rules;
  if (!Array.isArray(rawRules)) {
    fail("Approval policy 'rules' must be an array");
  }
  if (rawRules.length > MAX_RULES) {
    fail(`Approval policy has too many rules (max ${MAX_RULES})`);
  }

  // Detect duplicate ids before role/outcome validation so a duplicate file is
  // always reported as a duplicate, not as whichever rule happens to be checked
  // second.
  const seenIds = new Set();
  for (let i = 0; i < rawRules.length; i++) {
    const entry = rawRules[i];
    if (isPlainObject(entry) && typeof entry.id === "string") {
      if (seenIds.has(entry.id)) {
        fail(`Duplicate policy rule id '${entry.id}'`);
      }
      seenIds.add(entry.id);
    }
  }

  const overrides = [];
  for (let i = 0; i < rawRules.length; i++) {
    const rule = normalizeRule(rawRules[i], i);
    overrides.push(rule);
  }

  const effective = new Map(builtinDefaults().map((rule) => [rule.id, rule]));
  for (const rule of overrides) {
    effective.set(rule.id, rule);
  }
  const rules = [...effective.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const policy = { version, source: String(source), rules };
  // An optional ADR reference, validated strictly when present: it must be a
  // four-digit number naming a document that exists in the repository.
  if (raw.adr !== undefined && raw.adr !== null) {
    policy.adr = String(raw.adr);
    policy.adrFile = resolveAdrFile(policy.adr, adrDirectory);
  }
  policy.hash = computePolicyHash(policy);
  return deepFreeze(policy);
}

function assertDepth(node, depth) {
  if (depth > MAX_YAML_DEPTH) {
    fail(`Approval policy YAML nesting is too deep (max ${MAX_YAML_DEPTH})`);
  }
  if (Array.isArray(node)) {
    for (const item of node) assertDepth(item, depth + 1);
    return;
  }
  if (node !== null && typeof node === "object") {
    for (const key of Object.keys(node)) assertDepth(node[key], depth + 1);
  }
}

function parsePolicy(text, { source = "inline", adrDirectory = null } = {}) {
  if (typeof text !== "string") {
    fail("Approval policy content must be a string");
  }
  if (Buffer.byteLength(text, "utf8") > POLICY_MAX_BYTES) {
    fail(`Approval policy content is too large (max ${POLICY_MAX_BYTES} bytes)`);
  }
  if (text.trim() === "") {
    fail("Approval policy content is empty");
  }

  let documents;
  try {
    documents = yaml.parseAllDocuments(text, { uniqueKeys: true, merge: false });
  } catch (err) {
    fail(`Failed to parse approval policy YAML: ${err.message}`);
  }
  if (documents.length > 1) {
    fail(`Approval policy must contain exactly one YAML document (found ${documents.length})`);
  }
  const document = documents[0];
  if (!document) {
    fail("Approval policy content is empty");
  }
  if (Array.isArray(document.errors) && document.errors.length > 0) {
    fail(`Failed to parse approval policy YAML: ${document.errors[0].message}`);
  }

  let hasAlias = false;
  yaml.visit(document, {
    Alias() {
      hasAlias = true;
      return yaml.visit.SKIP;
    }
  });
  if (hasAlias) {
    fail("Approval policy YAML aliases (and anchors) are not allowed");
  }
  assertDepth(document.contents, 0);

  return normalizePolicy(document.toJS(), { source, adrDirectory });
}

function loadPolicyFile(filePath, { source = "file", adrDirectory = null } = {}) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    fail("Approval policy file path must be a non-empty string");
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Approval policy file not found: ${filePath}`);
    }
    fail(`Cannot read approval policy file '${filePath}': ${err.message}`);
  }
  if (!stat.isFile()) {
    fail(`Approval policy path is not a file: ${filePath}`);
  }
  if (stat.size > POLICY_MAX_BYTES) {
    fail(`Approval policy file is too large (${stat.size} bytes; max ${POLICY_MAX_BYTES} bytes)`);
  }
  const content = fs.readFileSync(filePath, "utf8");
  return parsePolicy(content, { source, adrDirectory });
}

const DEFAULT_POLICY = normalizePolicy({ version: "1", rules: [] }, { source: "builtin" });

function loadPolicy(filePath, options = {}) {
  if (filePath === null || filePath === undefined) return DEFAULT_POLICY;
  return loadPolicyFile(filePath, options);
}

function policySummary(policy) {
  const target = policy || DEFAULT_POLICY;
  return deepFreeze({
    version: target.version,
    hash: target.hash,
    source: target.source,
    adr: target.adr || null,
    ruleCount: Array.isArray(target.rules) ? target.rules.length : 0
  });
}

module.exports = {
  POLICY_MAX_BYTES,
  MAX_RULES,
  MAX_REQUIRED_COUNT,
  BUILTIN_RULE_IDS,
  OUTCOMES,
  OUTCOME_RANK,
  DEFAULT_POLICY,
  normalizePolicy,
  parsePolicy,
  loadPolicyFile,
  loadPolicy,
  computePolicyHash,
  policySummary
  ,
  ADR_REFERENCE_PATTERN,
  resolveAdrFile,
  DEFAULT_ADR_DIRECTORY
};
