"use strict";

// G4 governance module: versioned approval policy loading, policy matching,
// pure multi-rule approval verification, and change impact analysis. The
// publication service consumes `evaluatePolicy`/`requiredApprovals` (review-06
// §2) so a configured policy file is effective in the running service; the
// server loads the file at startup and exposes only its hash/version/source.

const policy = require("./policy");
const { evaluatePolicy } = require("./rules");
const { verifyApprovals } = require("./approval");
const { analyzeImpact, classifyCompatibility } = require("./impact");
const {
  MAX_ACCEPTANCE_CASES,
  normalizeAcceptanceCases,
  computeAcceptanceCasesHash,
  evaluateChannelAssertions,
  createAcceptanceService
} = require("./acceptance.ts");
const { createWriteTicketService } = require("./write-tickets.ts");
const { ENVIRONMENTS } = require("./common");

module.exports = {
  // policy loading and inspection
  ENVIRONMENTS,
  POLICY_MAX_BYTES: policy.POLICY_MAX_BYTES,
  MAX_RULES: policy.MAX_RULES,
  MAX_REQUIRED_COUNT: policy.MAX_REQUIRED_COUNT,
  BUILTIN_RULE_IDS: policy.BUILTIN_RULE_IDS,
  DEFAULT_POLICY: policy.DEFAULT_POLICY,
  normalizePolicy: policy.normalizePolicy,
  parsePolicy: policy.parsePolicy,
  loadPolicyFile: policy.loadPolicyFile,
  loadPolicy: policy.loadPolicy,
  computePolicyHash: policy.computePolicyHash,
  policySummary: policy.policySummary,

  // matching and verification
  evaluatePolicy,
  verifyApprovals,

  // change analysis & acceptance
  analyzeImpact,
  classifyCompatibility,
  MAX_ACCEPTANCE_CASES,
  normalizeAcceptanceCases,
  computeAcceptanceCasesHash,
  evaluateChannelAssertions,
  createAcceptanceService,
  createWriteTicketService
};
