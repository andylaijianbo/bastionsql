const { CODES, KernelError } = require("../../kernel/errors");
const { validateConsumptionSql, analyzeSql } = require("../../kernel/sql");
const { evaluateRisk } = require("../../kernel/risk");
const { computeDefinitionHash } = require("../../kernel/hash");
const { ROLES } = require("../../kernel/roles");

function validateConsumable(definition, { store, config } = {}) {
  const missing = [];
  if (!definition || typeof definition !== "object") {
    throw new KernelError(CODES.SQLAPI_DEFINITION_INVALID, "Definition must be an object", { missingFields: ["definition"] });
  }

  const api = definition.api;
  if (!api || typeof api !== "object") {
    throw new KernelError(CODES.SQLAPI_DEFINITION_INVALID, "api metadata is required", { missingFields: ["api"] });
  }

  if (!api.description || typeof api.description !== "string" || !api.description.trim()) {
    missing.push("api.description");
  }
  if (!api.name || typeof api.name !== "string" || !api.name.trim()) {
    missing.push("api.name");
  }
  if (!api.method || typeof api.method !== "string" || !api.method.trim()) {
    missing.push("api.method");
  }
  if (!api.path || typeof api.path !== "string" || !api.path.startsWith("/")) {
    missing.push("api.path");
  }
  if (!api.dataSource || typeof api.dataSource !== "string" || !api.dataSource.trim()) {
    missing.push("api.dataSource");
  }
  if (!api.limits || typeof api.limits !== "object") {
    missing.push("api.limits");
  } else {
    if (typeof api.limits.timeoutMs !== "number" || api.limits.timeoutMs <= 0 || api.limits.timeoutMs > 30000) {
      missing.push("api.limits.timeoutMs (must be 1..30000)");
    }
    if (typeof api.limits.maxRows !== "number" || api.limits.maxRows <= 0 || api.limits.maxRows > 5000) {
      missing.push("api.limits.maxRows (must be 1..5000)");
    }
    if (config?.limits?.maxMaxRows && typeof api.limits.maxRows === "number" && api.limits.maxRows > config.limits.maxMaxRows) {
      throw new KernelError(
        CODES.SQLAPI_DEFINITION_INVALID,
        `api.limits.maxRows (${api.limits.maxRows}) exceeds maximum allowed server limit of ${config.limits.maxMaxRows}`,
        { field: "api.limits.maxRows" }
      );
    }
    if (config?.limits?.maxTimeoutMs && typeof api.limits.timeoutMs === "number" && api.limits.timeoutMs > config.limits.maxTimeoutMs) {
      throw new KernelError(
        CODES.SQLAPI_DEFINITION_INVALID,
        `api.limits.timeoutMs (${api.limits.timeoutMs}) exceeds maximum allowed server limit of ${config.limits.maxTimeoutMs}`,
        { field: "api.limits.timeoutMs" }
      );
    }
  }

  if (missing.length > 0) {
    throw new KernelError(
      CODES.SQLAPI_DEFINITION_INVALID,
      `Definition missing or invalid required consumption fields: ${missing.join(", ")}`,
      { missingFields: missing }
    );
  }
}

function createPublicationService(store, options = {}) {
  const config = options.config || {};
  return {
    async propose({ apiId, definition, proposedBy, proposedVia = "cli" }) {
      if (!apiId) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "apiId is required");
      }
      if (!definition) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "definition is required");
      }

      // Validate required consumption fields (P1-5 & N7)
      validateConsumable(definition, { store, config });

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

      // Check if data source is registered in store and retrieve its dialect (S2)
      let dsRegistered = true;
      let dsError = null;
      let dialect = "postgresql";
      if (store && store.datasources) {
        const ds = await store.datasources.get(definition.api.dataSource);
        if (ds) {
          dialect = ds.dialect || "postgresql";
        } else {
          dsRegistered = false;
          dsError = `Data source '${definition.api.dataSource}' is not registered in data sources`;
        }
      }

      // SQL analysis and consumption validation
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

      if (!dsRegistered) {
        validation.valid = false;
        validation.errors = validation.errors || [];
        validation.errors.push(dsError);
      }

      // Risk evaluation against active release
      const bindings = await store.bindings.list({ apiId });
      const candidateObj = {
        api: definition.api,
        fields: definition.fields,
        params: definition.params,
        analysis
      };
      const risk = evaluateRisk(candidateObj, activeRelease ? activeRelease.definition : null, { bindings });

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
      const proposerId = typeof candidate.proposedBy === "object" ? candidate.proposedBy.id : String(candidate.proposedBy || "");
      if (proposerId === String(reviewerId)) {
        throw new KernelError(CODES.SQLAPI_SELF_APPROVAL, "Candidate proposer cannot approve their own candidate");
      }

      if (decision === "request-changes") {
        const record = await store.approvals.create({
          candidateId,
          definitionHash: candidate.definitionHash,
          reviewer: reviewerId,
          role: reviewerRoles[0] || "reviewer",
          decision,
          comment,
          at: new Date().toISOString()
        });
        await store.candidates.update(candidateId, { state: "ChangesRequested" });
        return { approval: record, candidateState: "ChangesRequested" };
      }

      // For approval: determine which required rules this reviewer satisfies (P1-1, A3)
      const matchedApprovalRules = (candidate.risk?.matchedRules || []).filter((r) => r.outcome === "Approval");
      const isPlatformAdmin = reviewerRoles.includes(ROLES.PLATFORM_ADMIN);

      const satisfiedRules = [];
      for (const rule of matchedApprovalRules) {
        const reqRole = rule.approverRole;
        const hasRole = isPlatformAdmin || reviewerRoles.includes(reqRole);
        if (hasRole) {
          satisfiedRules.push(rule.id);
        }
      }

      if (matchedApprovalRules.length > 0 && satisfiedRules.length === 0) {
        const needed = matchedApprovalRules.map((r) => r.approverRole).join(", ");
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Reviewer lacks required approver role; needed one of: ${needed}`);
      }

      const record = await store.approvals.create({
        candidateId,
        definitionHash: candidate.definitionHash,
        reviewer: reviewerId,
        role: reviewerRoles[0] || "reviewer",
        satisfiedRules,
        decision: "approve",
        comment,
        at: new Date().toISOString()
      });

      // Check whether ALL required approval rules are now satisfied across approvals for this hash
      const allCandidateApprovals = await store.approvals.listForCandidate(candidateId);
      const validApprovals = allCandidateApprovals.filter(
        (a) => a.decision === "approve" && a.definitionHash === candidate.definitionHash && String(a.reviewer) !== proposerId
      );

      const allSatisfiedRuleIds = new Set();
      for (const app of validApprovals) {
        if (Array.isArray(app.satisfiedRules)) {
          for (const ruleId of app.satisfiedRules) {
            allSatisfiedRuleIds.add(ruleId);
          }
        }
      }

      const allRulesSatisfied = matchedApprovalRules.every((r) => allSatisfiedRuleIds.has(r.id));
      const nextState = allRulesSatisfied ? "Ready" : "AwaitingApproval";

      await store.candidates.update(candidateId, { state: nextState });
      return { approval: record, candidateState: nextState };
    },

    async activate({ candidateId, actor }) {
      const candidate = await store.candidates.get(candidateId);
      if (!candidate) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found`);
      }

      if (candidate.state === "Stale") {
        throw new KernelError(
          CODES.SQLAPI_RELEASE_BASE_STALE,
          `Candidate base release ${candidate.baseReleaseNo} is stale`
        );
      }
      if (candidate.state === "AwaitingApproval") {
        throw new KernelError(CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, "Candidate requires approval before activation");
      }
      if (candidate.state !== "Ready") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Candidate cannot be activated from state '${candidate.state}'`);
      }

      // Recompute definition hash and ensure it matches (P1-1)
      const currentHash = computeDefinitionHash(candidate.definition);
      if (currentHash !== candidate.definitionHash) {
        throw new KernelError(CODES.SQLAPI_APPROVAL_STALE, "Approved definition hash no longer matches current candidate content");
      }

      // Check approvals hash consistency
      const approvals = await store.approvals.listForCandidate(candidateId);
      const matchedApprovalRules = (candidate.risk?.matchedRules || []).filter((r) => r.outcome === "Approval");

      if (matchedApprovalRules.length > 0) {
        for (const appr of approvals) {
          if (appr.decision === "approve" && appr.definitionHash !== currentHash) {
            throw new KernelError(CODES.SQLAPI_APPROVAL_STALE, "Recorded approval hash does not match candidate hash");
          }
        }

        const proposerId = typeof candidate.proposedBy === "object" ? candidate.proposedBy?.id : String(candidate.proposedBy || "");
        const validApprovals = approvals.filter(
          (a) => a.decision === "approve" && a.definitionHash === currentHash && String(a.reviewer) !== proposerId
        );
        const allSatisfiedRuleIds = new Set();
        for (const app of validApprovals) {
          if (Array.isArray(app.satisfiedRules)) {
            for (const ruleId of app.satisfiedRules) {
              allSatisfiedRuleIds.add(ruleId);
            }
          }
        }
        const allRulesSatisfied = matchedApprovalRules.every((r) => allSatisfiedRuleIds.has(r.id));
        if (!allRulesSatisfied) {
          throw new KernelError(CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, "Pending rule approvals remain unsatisfied");
        }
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

      // Route conflict check (P1-6)
      const allApis = await store.apis.list();
      for (const otherApi of allApis) {
        if (otherApi.id !== candidate.apiId) {
          const otherActive = await store.releases.getActive(otherApi.id);
          if (otherActive && otherActive.definition && otherActive.definition.api) {
            const sameMethod = otherActive.definition.api.method === candidate.definition.api.method;
            const samePath = otherActive.definition.api.path === candidate.definition.api.path;
            if (sameMethod && samePath) {
              throw new KernelError(
                CODES.SQLAPI_ROUTE_CONFLICT,
                `Route conflict: ${candidate.definition.api.method} ${candidate.definition.api.path} is already active in API '${otherApi.id}'`
              );
            }
          }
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

      // Update current candidate state
      await store.candidates.update(candidateId, { state: "Released" });

      // Mark other open candidates for the same API as Stale (P1-6)
      const otherCandidates = await store.candidates.list({ apiId: candidate.apiId });
      for (const other of otherCandidates) {
        if (other.id !== candidateId && ["Proposed", "Ready", "AwaitingApproval"].includes(other.state)) {
          await store.candidates.update(other.id, { state: "Stale" });
        }
      }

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

      // Disallow rollback to currently active release (P1-3)
      if (fromReleaseNo === targetNo) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Cannot rollback to the currently active release ${targetNo}`);
      }

      // Re-evaluate risk with actual release definition (P1-3)
      const bindings = await store.bindings.list({ apiId });
      const candidateObj = {
        api: release.definition.api,
        fields: release.definition.fields,
        params: release.definition.params,
        analysis: release.analysis
      };
      const risk = evaluateRisk(candidateObj, activeRelease ? activeRelease.definition : null, { bindings });

      if (risk.outcome === "Block") {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Rollback target violates current safety policy");
      }
      if (risk.outcome === "Approval") {
        const rules = (risk.matchedRules || []).map((r) => r.id).join(", ");
        throw new KernelError(
          CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL,
          `Rollback target introduces new risks requiring approval: ${rules}`
        );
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
  computeDefinitionHash,
  validateConsumable
};
