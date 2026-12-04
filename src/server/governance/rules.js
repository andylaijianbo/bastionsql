"use strict";

const { evaluateRisk } = require("../../kernel/risk");
const { deepFreeze, assertEnvironment, fail } = require("./common");
const { DEFAULT_POLICY, BUILTIN_RULE_IDS, OUTCOME_RANK } = require("./policy");

function matchesEnvironment(rule, environment) {
  return !rule.environments || rule.environments.includes(environment);
}

function evaluatePolicy({
  candidate = {},
  activeRelease = null,
  bindings = [],
  environment = "prod",
  policy = DEFAULT_POLICY
} = {}) {
  assertEnvironment(environment);
  if (!policy || !Array.isArray(policy.rules)) {
    fail("A valid approval policy is required");
  }

  const candidateObj = {
    api: candidate.api || {},
    fields: candidate.fields || [],
    params: candidate.params || [],
    analysis: candidate.analysis || {}
  };
  const activeDefinition = (activeRelease && activeRelease.definition) || activeRelease || null;
  const risk = evaluateRisk(candidateObj, activeDefinition, {
    bindings: Array.isArray(bindings) ? bindings : []
  });

  const policyById = new Map(policy.rules.map((rule) => [rule.id, rule]));
  const matchedRules = [];

  for (const riskRule of risk.matchedRules) {
    const override = policyById.get(riskRule.id);
    const effective = override && matchesEnvironment(override, environment) ? override : null;
    const builtinOutcome = riskRule.outcome;
    const effectiveOutcome =
      effective && OUTCOME_RANK[effective.outcome] > OUTCOME_RANK[builtinOutcome]
        ? effective.outcome
        : builtinOutcome;
    const isApproval = effectiveOutcome === "Approval";

    const requiredRole = effective
      ? effective.requiredRole
      : isApproval
        ? riskRule.approverRole || null
        : null;
    const requiredCount = effective ? effective.requiredCount : isApproval ? 1 : 0;

    matchedRules.push({
      id: riskRule.id,
      outcome: effectiveOutcome,
      builtinOutcome,
      approverRole: riskRule.approverRole || null,
      requiredRole: requiredRole || null,
      requiredCount,
      policyRuleId: effective ? effective.id : riskRule.id,
      message: riskRule.message
    });

    for (const extra of policy.rules) {
      if (BUILTIN_RULE_IDS.includes(extra.id)) continue;
      if (extra.appliesTo !== riskRule.id) continue;
      if (!matchesEnvironment(extra, environment)) continue;
      matchedRules.push({
        id: extra.id,
        outcome: "Approval",
        builtinOutcome: "Approval",
        approverRole: null,
        requiredRole: extra.requiredRole,
        requiredCount: extra.requiredCount,
        policyRuleId: extra.id,
        message: `Policy rule '${extra.id}' adds an approval requirement for ${riskRule.id}.`
      });
    }
  }

  const seenRequirements = new Set();
  const requiredApprovals = [];
  for (const rule of matchedRules) {
    if (rule.outcome !== "Approval" || !rule.requiredRole) continue;
    const key = `${rule.id}::${rule.requiredRole}`;
    if (seenRequirements.has(key)) continue;
    seenRequirements.add(key);
    requiredApprovals.push({
      ruleId: rule.id,
      requiredRole: rule.requiredRole,
      requiredCount: rule.requiredCount
    });
  }

  let outcome = "Passed";
  for (const rule of matchedRules) {
    if (OUTCOME_RANK[rule.outcome] > OUTCOME_RANK[outcome]) outcome = rule.outcome;
  }

  return deepFreeze({
    policyVersion: policy.version,
    policyHash: policy.hash,
    environment,
    outcome,
    blocking: outcome === "Block",
    matchedRules,
    requiredApprovals
  });
}

module.exports = { evaluatePolicy };
