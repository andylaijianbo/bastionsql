"use strict";

const { CODES } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { deepFreeze, assertEnvironment, isPlainObject, fail } = require("./common");
const { DEFAULT_POLICY } = require("./policy");
const { evaluatePolicy } = require("./rules");

function normalizeId(value) {
  if (value === null || value === undefined) return null;
  if (isPlainObject(value)) {
    if (value.id === undefined || value.id === null) return null;
    const id = String(value.id);
    return id === "" ? null : id;
  }
  const id = String(value);
  return id === "" ? null : id;
}

function isThenable(value) {
  return Boolean(value) && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}

// The verifier only trusts an explicit, synchronous, current-actor snapshot.
// There is deliberately no fallback to roles/team/status recorded on the
// historical approval: a missing directory, a deleted account, an unknown
// status, or a missing role must all fail closed.
function resolveActor(actorDirectory, reviewerId) {
  if (!actorDirectory || !reviewerId) return null;
  let actor;
  if (typeof actorDirectory === "function") {
    actor = actorDirectory(reviewerId);
  } else if (actorDirectory instanceof Map) {
    actor = actorDirectory.get(reviewerId);
  } else if (isPlainObject(actorDirectory)) {
    actor = actorDirectory[reviewerId];
  } else {
    fail("'actorDirectory' must be a Map, a plain object, or a synchronous function");
  }
  if (isThenable(actor)) {
    fail("'actorDirectory' must return the current actor synchronously, not a Promise");
  }
  return actor || null;
}

function approvalRuleIds(approval) {
  if (Array.isArray(approval.satisfiedRules)) return approval.satisfiedRules;
  if (Array.isArray(approval.ruleIds)) return approval.ruleIds;
  if (typeof approval.ruleId === "string") return [approval.ruleId];
  return [];
}

function verifyApprovals({
  candidate = {},
  activeRelease = null,
  bindings = [],
  policy = DEFAULT_POLICY,
  environment = "prod",
  approvals = [],
  actorDirectory = null
} = {}) {
  if (!Array.isArray(approvals)) {
    fail("'approvals' must be an array");
  }
  assertEnvironment(environment);

  const evaluation = evaluatePolicy({ candidate, activeRelease, bindings, environment, policy });
  const candidateId = normalizeId(candidate.id);
  const candidateTeam = candidate.ownerTeam || candidate.team || null;
  const proposerId = normalizeId(candidate.proposedBy);
  const candidateDefinitionHash = candidate.definitionHash || null;
  const candidatePolicyHash = candidate.policyHash || null;
  const candidateBase =
    candidate.baseReleaseNo === undefined || candidate.baseReleaseNo === null ? 0 : candidate.baseReleaseNo;
  const activeReleaseNo = activeRelease ? activeRelease.releaseNo : null;
  const hasDirectory = actorDirectory !== null && actorDirectory !== undefined;

  const reasons = [];
  const rejectedApprovals = [];
  const accepted = [];
  let globalInvalid = false;

  const addReason = (code, message, extra = {}) => {
    reasons.push({ code, message, ...extra });
  };
  const reject = (entry, code, message) => {
    rejectedApprovals.push({ id: entry.id, reviewer: entry.reviewer, code, reason: code, message });
    addReason(code, message);
  };

  // Candidate-side identity and scope must be explicit. Anything missing means
  // the approval cannot be bound, so it must not count.
  if (!candidateId) {
    globalInvalid = true;
    addReason(CODES.SQLAPI_FORBIDDEN, "Candidate id is required to bind approvals");
  }
  if (!candidateDefinitionHash) {
    globalInvalid = true;
    addReason(CODES.SQLAPI_FORBIDDEN, "Candidate definition hash is required to bind approvals");
  }
  if (!proposerId) {
    globalInvalid = true;
    addReason(CODES.SQLAPI_FORBIDDEN, "Candidate proposer is required to verify self-approval");
  }
  if (!candidate.environment) {
    globalInvalid = true;
    addReason(CODES.SQLAPI_VALIDATION_FAILED, "Candidate environment is required");
  } else if (candidate.environment !== environment) {
    globalInvalid = true;
    addReason(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Candidate environment '${candidate.environment}' does not match '${environment}'`
    );
  }
  if (activeRelease && activeRelease.environment && activeRelease.environment !== environment) {
    globalInvalid = true;
    addReason(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Active release environment '${activeRelease.environment}' does not match '${environment}'`
    );
  }
  if (candidatePolicyHash !== policy.hash) {
    globalInvalid = true;
    addReason(CODES.SQLAPI_APPROVAL_STALE, "Candidate was proposed under a different approval policy version");
  }
  if (activeRelease) {
    if (String(candidateBase) !== String(activeReleaseNo)) {
      globalInvalid = true;
      addReason(
        CODES.SQLAPI_RELEASE_BASE_STALE,
        `Candidate base release ${candidateBase} does not match the active release ${activeReleaseNo}`
      );
    }
  } else if (String(candidateBase) !== "0") {
    globalInvalid = true;
    addReason(
      CODES.SQLAPI_RELEASE_BASE_STALE,
      `Candidate claims base release ${candidateBase} but no active release exists`
    );
  }

  for (let i = 0; i < approvals.length; i++) {
    const source = approvals[i];
    if (!isPlainObject(source)) {
      fail(`'approvals[${i}]' must be an object`);
    }
    const id = source.id !== undefined ? source.id : `approvals[${i}]`;
    const reviewerId = normalizeId(source.reviewer);
    const entry = { id, reviewer: reviewerId };

    if (source.decision !== "approve") {
      reject(entry, CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, `Approval '${id}' is not an explicit approval decision`);
      continue;
    }
    if (!reviewerId) {
      reject(entry, CODES.SQLAPI_FORBIDDEN, `Approval '${id}' has no reviewer identity`);
      continue;
    }
    if (!candidateId || normalizeId(source.candidateId) !== candidateId) {
      reject(entry, CODES.SQLAPI_APPROVAL_STALE, `Approval '${id}' is not bound to this candidate`);
      continue;
    }
    if (proposerId && proposerId === reviewerId) {
      reject(entry, CODES.SQLAPI_SELF_APPROVAL, `The proposer '${proposerId}' cannot approve their own candidate`);
      continue;
    }
    if (source.policyHash !== policy.hash) {
      reject(entry, CODES.SQLAPI_APPROVAL_STALE, `Approval '${id}' was recorded under a different policy version`);
      continue;
    }
    if (!candidateDefinitionHash || source.definitionHash !== candidateDefinitionHash) {
      reject(entry, CODES.SQLAPI_APPROVAL_STALE, `Approval '${id}' does not match the candidate definition hash`);
      continue;
    }
    if (source.environment === undefined || source.environment === null) {
      reject(entry, CODES.SQLAPI_VALIDATION_FAILED, `Approval '${id}' has no environment and cannot be bound`);
      continue;
    }
    if (source.environment !== environment) {
      reject(
        entry,
        CODES.SQLAPI_VALIDATION_FAILED,
        `Approval '${id}' environment '${source.environment}' does not match '${environment}'`
      );
      continue;
    }
    if (
      source.baseReleaseNo === undefined ||
      source.baseReleaseNo === null ||
      String(source.baseReleaseNo) !== String(candidateBase)
    ) {
      reject(entry, CODES.SQLAPI_RELEASE_BASE_STALE, `Approval '${id}' is not bound to the candidate base release`);
      continue;
    }
    if (!hasDirectory) {
      reject(
        entry,
        CODES.SQLAPI_FORBIDDEN,
        `Reviewer '${reviewerId}' cannot be verified without a current actor snapshot`
      );
      continue;
    }

    const actor = resolveActor(actorDirectory, reviewerId);
    if (!actor) {
      reject(entry, CODES.SQLAPI_FORBIDDEN, `Reviewer '${reviewerId}' is not a currently valid actor`);
      continue;
    }
    if (actor.status !== "active") {
      reject(entry, CODES.SQLAPI_FORBIDDEN, `Reviewer '${reviewerId}' is not an active actor`);
      continue;
    }
    const roles = Array.isArray(actor.roles) ? actor.roles : [];
    const isPlatformAdmin = roles.includes(ROLES.PLATFORM_ADMIN);
    const reviewerTeam = actor.team === undefined ? null : actor.team;
    if (!isPlatformAdmin) {
      if (!candidateTeam) {
        reject(entry, CODES.SQLAPI_FORBIDDEN, "Candidate owning team is required to verify reviewer scope");
        continue;
      }
      if (!reviewerTeam) {
        reject(entry, CODES.SQLAPI_FORBIDDEN, `Reviewer '${reviewerId}' has no team and cannot be verified`);
        continue;
      }
      if (reviewerTeam !== candidateTeam) {
        reject(
          entry,
          CODES.SQLAPI_FORBIDDEN,
          `Reviewer '${reviewerId}' is not in the owning team '${candidateTeam}'`
        );
        continue;
      }
    }

    accepted.push({ id, reviewer: reviewerId, roles, team: reviewerTeam, ruleIds: approvalRuleIds(source) });
  }

  const requirements = evaluation.requiredApprovals.map((requirement) => {
    const eligible = [];
    for (const approval of accepted) {
      if (!approval.ruleIds.includes(requirement.ruleId)) continue;
      const hasRole =
        approval.roles.includes(requirement.requiredRole) || approval.roles.includes(ROLES.PLATFORM_ADMIN);
      if (!hasRole) {
        if (!rejectedApprovals.some((entry) => entry.id === approval.id)) {
          const message = `Reviewer '${approval.reviewer}' does not hold the required role '${requirement.requiredRole}' for rule '${requirement.ruleId}'`;
          rejectedApprovals.push({
            id: approval.id,
            reviewer: approval.reviewer,
            code: CODES.SQLAPI_FORBIDDEN,
            reason: CODES.SQLAPI_FORBIDDEN,
            message
          });
          addReason(CODES.SQLAPI_FORBIDDEN, message, { ruleId: requirement.ruleId });
        }
        continue;
      }
      eligible.push(approval);
    }

    const satisfiedBy = [];
    for (const approval of eligible) {
      if (!satisfiedBy.includes(approval.reviewer)) satisfiedBy.push(approval.reviewer);
    }
    const satisfied = satisfiedBy.length >= requirement.requiredCount;
    const missingCount = satisfied ? 0 : requirement.requiredCount - satisfiedBy.length;
    if (!satisfied) {
      addReason(
        CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL,
        `Rule '${requirement.ruleId}' needs ${requirement.requiredCount} distinct approver(s) with role '${requirement.requiredRole}'; ${satisfiedBy.length} recorded`,
        { ruleId: requirement.ruleId, missingCount }
      );
    }
    return {
      ruleId: requirement.ruleId,
      requiredRole: requirement.requiredRole,
      requiredCount: requirement.requiredCount,
      satisfied,
      missingCount,
      satisfiedBy
    };
  });

  const blocking = evaluation.blocking;
  if (blocking) {
    addReason(CODES.SQLAPI_SQL_REJECTED, "Candidate is blocked by a built-in safety rule and cannot be approved");
  }

  const satisfied = !blocking && !globalInvalid && requirements.every((requirement) => requirement.satisfied);

  return deepFreeze({
    policyVersion: evaluation.policyVersion,
    policyHash: evaluation.policyHash,
    environment,
    satisfied,
    blocking,
    requirements,
    reasons,
    rejectedApprovals,
    acceptedApprovals: accepted.map((approval) => ({ id: approval.id, reviewer: approval.reviewer })),
    evaluation
  });
}

module.exports = { verifyApprovals };
