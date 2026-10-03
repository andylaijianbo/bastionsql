const crypto = require("node:crypto");
const yaml = require("yaml");
const { CODES, KernelError } = require("../../kernel/errors");
const { validateConsumptionSql, analyzeSql } = require("../../kernel/sql");
const { evaluateRisk } = require("../../kernel/risk");

function computeDefinitionHash(definition) {
  const apiStr = typeof definition.api === "string" ? definition.api : yaml.stringify(definition.api || {}, { lineWidth: 0 });
  const sqlStr = String(definition.sql || "");
  const paramsStr = typeof definition.params === "string" ? definition.params : yaml.stringify(definition.params || [], { lineWidth: 0 });
  const fieldsStr = typeof definition.fields === "string" ? definition.fields : yaml.stringify(definition.fields || [], { lineWidth: 0 });

  return "sha256:" + crypto.createHash("sha256")
    .update(apiStr)
    .update(sqlStr)
    .update(paramsStr)
    .update(fieldsStr)
    .digest("hex");
}

function createPublicationService(store) {
  return {
    async propose({ apiId, definition, proposedBy, proposedVia = "cli" }) {
      if (!apiId) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "apiId is required");
      }
      if (!definition) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "definition is required");
      }

      const hash = computeDefinitionHash(definition);

      // Idempotency: return open candidate with identical hash
      const existing = await store.candidates.findOpenByHash(apiId, hash);
      if (existing) {
        return { candidate: existing, isIdempotent: true };
      }

      // Check current active release
      const activeRelease = await store.releases.getActive(apiId);
      const baseReleaseNo = activeRelease ? activeRelease.releaseNo : 0;

      // Ensure API entry exists in store
      await store.apis.upsert({
        id: apiId,
        name: definition.api.name || apiId,
        ownerTeam: definition.api.owner || "default"
      });

      // SQL analysis and consumption validation
      const dialect = definition.api.dataSource || definition.api.source || "postgresql";
      const validation = validateConsumptionSql(definition.sql, {
        dialect,
        operation: definition.api.operation || "SELECT",
        params: definition.params || [],
        fields: definition.fields || []
      });

      let analysis = validation.analysis;
      if (!analysis) {
        analysis = analyzeSql(definition.sql, { dialect, operation: definition.api.operation });
      }

      // Risk evaluation against active release
      const bindings = await store.bindings.list({ apiId });
      const candidateObj = {
        api: definition.api,
        fields: definition.fields,
        params: definition.params,
        analysis
      };
      const risk = evaluateRisk(candidateObj, activeRelease, { bindings });

      // State determination
      let state = "Ready";
      if (!validation.valid || risk.outcome === "Block") {
        state = "Blocked";
      } else if (risk.outcome === "Approval") {
        state = "AwaitingApproval";
      }

      const candidate = await store.candidates.create({
        apiId,
        definitionHash: hash,
        definition,
        analysis,
        risk,
        validationErrors: validation.errors || [],
        baseReleaseNo,
        proposedBy: proposedBy ? proposedBy.id || proposedBy : "unknown",
        proposedVia,
        state
      });

      return { candidate, validation, risk, isIdempotent: false };
    },

    async approve({ candidateId, reviewer, decision = "approve", comment = "" }) {
      const candidate = await store.candidates.get(candidateId);
      if (!candidate) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found`);
      }

      if (!["AwaitingApproval", "Ready"].includes(candidate.state)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Cannot review candidate in '${candidate.state}' state`);
      }

      const reviewerId = reviewer.id || reviewer;
      const reviewerRoles = Array.isArray(reviewer.roles) ? reviewer.roles : [];

      // Proposer check: ADR-0019
      if (candidate.proposedBy === reviewerId) {
        throw new KernelError(CODES.SQLAPI_SELF_APPROVAL, "Candidate proposer cannot approve their own candidate");
      }

      // Check required roles if decision is approve
      if (decision === "approve" && candidate.risk && candidate.risk.approverRoles) {
        const isPlatformAdmin = reviewerRoles.includes("platform-admin") || reviewerRoles.includes("platform admin");
        if (!isPlatformAdmin) {
          for (const requiredRole of candidate.risk.approverRoles) {
            const hasRole = reviewerRoles.some((r) => r.toLowerCase().replace(/[-_ ]/g, "") === requiredRole.toLowerCase().replace(/[-_ ]/g, ""));
            if (!hasRole) {
              throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Reviewer lacks required approver role: '${requiredRole}'`);
            }
          }
        }
      }

      const record = await store.approvals.create({
        candidateId,
        definitionHash: candidate.definitionHash,
        reviewer: reviewerId,
        role: reviewerRoles[0] || "reviewer",
        rules: candidate.risk?.matchedRules ? candidate.risk.matchedRules.map((r) => r.id) : [],
        decision,
        comment,
        at: new Date().toISOString()
      });

      let nextState = candidate.state;
      if (decision === "approve") {
        nextState = "Ready";
      } else if (decision === "request-changes") {
        nextState = "ChangesRequested";
      }

      await store.candidates.update(candidateId, { state: nextState });
      return { approval: record, candidateState: nextState };
    },

    async activate({ candidateId, actor }) {
      const candidate = await store.candidates.get(candidateId);
      if (!candidate) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found`);
      }

      if (candidate.state === "AwaitingApproval") {
        throw new KernelError(CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, "Candidate requires approval before activation");
      }
      if (candidate.state !== "Ready") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Candidate cannot be activated from state '${candidate.state}'`);
      }

      // Stale base check: ADR-0020
      const activeRelease = await store.releases.getActive(candidate.apiId);
      const currentActiveNo = activeRelease ? activeRelease.releaseNo : 0;
      if (candidate.baseReleaseNo !== currentActiveNo) {
        await store.candidates.update(candidateId, { state: "Stale" });
        throw new KernelError(
          CODES.SQLAPI_RELEASE_BASE_STALE,
          `Base release ${candidate.baseReleaseNo} is stale; current active release is ${currentActiveNo}`
        );
      }

      // Hash consistency check with approvals
      const approvals = await store.approvals.listForCandidate(candidateId);
      for (const appr of approvals) {
        if (appr.decision === "approve" && appr.definitionHash !== candidate.definitionHash) {
          throw new KernelError(CODES.SQLAPI_APPROVAL_STALE, "Recorded approval hash does not match candidate hash");
        }
      }

      const nextReleaseNo = currentActiveNo + 1;
      const release = await store.releases.create({
        apiId: candidate.apiId,
        releaseNo: nextReleaseNo,
        candidateId: candidate.id,
        definitionHash: candidate.definitionHash,
        definition: candidate.definition,
        analysis: candidate.analysis,
        approvals,
        activatedBy: actor.id || actor,
        activatedAt: new Date().toISOString()
      });

      // Update API active release pointer
      await store.apis.upsert({
        id: candidate.apiId,
        activeReleaseNo: nextReleaseNo
      });

      // Update candidate state
      await store.candidates.update(candidateId, { state: "Released" });

      // Record activation event
      await store.activations.create({
        apiId: candidate.apiId,
        fromReleaseNo: currentActiveNo,
        toReleaseNo: nextReleaseNo,
        kind: "publish",
        actor: actor.id || actor,
        at: new Date().toISOString()
      });

      return release;
    },

    async rollback({ apiId, toReleaseNo, actor }) {
      const targetNo = Number(toReleaseNo);
      const release = await store.releases.get(apiId, targetNo);
      if (!release) {
        throw new KernelError(CODES.SQLAPI_NO_SNAPSHOT, `Release ${targetNo} not found for '${apiId}'`);
      }

      const activeRelease = await store.releases.getActive(apiId);
      const fromReleaseNo = activeRelease ? activeRelease.releaseNo : null;

      // Re-evaluate against current policy
      const bindings = await store.bindings.list({ apiId });
      const risk = evaluateRisk(release, activeRelease, { bindings });
      if (risk.outcome === "Block") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Rollback target violates current safety policy");
      }

      // Update active release pointer
      await store.apis.upsert({
        id: apiId,
        activeReleaseNo: targetNo
      });

      // Record activation event
      const event = await store.activations.create({
        apiId,
        fromReleaseNo,
        toReleaseNo: targetNo,
        kind: "rollback",
        actor: actor.id || actor,
        at: new Date().toISOString()
      });

      return { apiId, activeReleaseNo: targetNo, event };
    }
  };
}

module.exports = {
  createPublicationService,
  computeDefinitionHash
};
