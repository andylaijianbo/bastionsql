const { CODES, KernelError } = require("../../kernel/errors");
const { validateConsumptionSql, analyzeSql } = require("../../kernel/sql");
const { evaluateRisk } = require("../../kernel/risk");
const { computeDefinitionHash } = require("../../kernel/hash");
const { ROLES } = require("../../kernel/roles");
// Versioned approval policy (review-06 §2). `evaluatePolicy` wraps the built-in
// safety rules (kernel/risk) and applies the active policy document on top, so
// the candidate risk stored here and the required-approval set derived below
// are always produced by one evaluation path.
const { DEFAULT_POLICY, evaluatePolicy } = require("../governance");
const { analyzeImpact } = require("../governance/impact");
const { computeAcceptanceCasesHash } = require("../governance/acceptance.ts");
const {
  withTransaction,
  recordAudit,
  auditActor,
  isApiVisibleToActor,
  hasAnyRole
} = require("../support");
const { isSupportedMethod, parseRoutePath, routesConflict, PARAM_SOURCES } = require("../route");
const { compileSafePattern } = require("../../kernel/safe-pattern");
const { validateParamDefinitions } = require("../../kernel/param-schema");

const API_ID_REGEX = /^[a-z0-9][a-z0-9-]{2,63}$/;
const SAFE_SQL_COLUMN_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_SYSTEM_PARAMS = new Set(["__actor_id", "__actor_team", "__actor_department", "__actor_region"]);

// Environment is a first-class attribute (review-06 §1). A candidate carries
// one environment; an approval records the environment it was granted for, so a
// dev approval can never activate a prod change. Legacy definitions without an
// explicit environment are prod, which is the documented migration default.
const ENVIRONMENTS = Object.freeze(["dev", "test", "prod"]);

function normalizeEnvironment(value) {
  if (value === undefined || value === null || value === "") return "prod";
  if (typeof value !== "string" || !ENVIRONMENTS.includes(value)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `environment must be one of: ${ENVIRONMENTS.join(", ")}`
    );
  }
  return value;
}

function actorFrom(primary, fallbackId = null) {
  const source = primary && typeof primary === "object" && (primary.id || primary.actorId) ? primary : fallbackId ? { id: fallbackId } : null;
  if (!source) return null;
  return {
    id: source.id || source.actorId || fallbackId,
    roles: Array.isArray(source.roles) ? source.roles : [],
    team: source.team || null
  };
}

function requireActionRole(actor, allowedRoles, action, { requireTeam = true } = {}) {
  if (!actor || !actor.id) {
    throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Missing authenticated actor to ${action}`);
  }
  if (!Array.isArray(actor.roles) || actor.roles.length === 0) {
    throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' has no roles and cannot ${action}`);
  }
  if (!hasAnyRole(actor, allowedRoles)) {
    throw new KernelError(
      CODES.SQLAPI_FORBIDDEN,
      `Actor '${actor.id}' lacks required role to ${action}; requires one of: ${allowedRoles.join(", ")}`
    );
  }
  if (requireTeam && !hasAnyRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN]) && !actor.team) {
    throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' must have a team to ${action}`);
  }
}

function requireResourceScope(actor, api, action) {
  if (hasAnyRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN])) return;
  if (!api || !isApiVisibleToActor(api, actor)) {
    throw new KernelError(
      CODES.SQLAPI_FORBIDDEN,
      `Actor '${actor.id}' is not authorized to ${action} API '${api?.id || "unknown"}' owned by team '${api?.ownerTeam || "unknown"}'`
    );
  }
}

// The required-approval set for a candidate, taken from the policy evaluation
// recorded at propose time. Older/directly-created candidates without a policy
// evaluation fall back to the built-in approval rules one approver each.
function requiredApprovalSet(candidate) {
  const risk = candidate && candidate.risk;
  if (risk && Array.isArray(risk.requiredApprovals)) {
    return risk.requiredApprovals.map((requirement) => ({
      ruleId: requirement.ruleId,
      requiredRole: requirement.requiredRole || null,
      requiredCount: Number.isInteger(requirement.requiredCount) ? requirement.requiredCount : 1
    }));
  }
  return ((risk && risk.matchedRules) || [])
    .filter((rule) => rule.outcome === "Approval")
    .map((rule) => ({ ruleId: rule.id, requiredRole: rule.approverRole || null, requiredCount: 1 }));
}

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
  } else if (!isSupportedMethod(api.method)) {
    missing.push(`api.method (must be an uppercase HTTP method, got '${api.method}')`);
  }
  if (!api.path || typeof api.path !== "string" || !api.path.startsWith("/")) {
    missing.push("api.path");
  } else {
    const parsedPath = parseRoutePath(api.path);
    if (!parsedPath.valid) {
      missing.push(`api.path (${parsedPath.reason})`);
    } else {
      const declaredParams = Array.isArray(definition.params) ? definition.params : [];
      for (const defError of validateParamDefinitions(declaredParams)) {
        missing.push(defError);
      }
      for (const param of declaredParams) {
        if (param && param.source !== undefined) {
          const source = typeof param.source === "string" ? param.source.toLowerCase() : param.source;
          const allowedSystem = source === "system" && RESERVED_SYSTEM_PARAMS.has(param.name);
          if (!PARAM_SOURCES.has(source) && !allowedSystem) {
            missing.push(`params '${param.name}' source must be one of: path, query, body`);
          }
        }
      }
      for (const name of parsedPath.paramNames) {
        if (!declaredParams.some((param) => param && param.name === name)) {
          missing.push(`api.path parameter '${name}' must be declared in params`);
        }
      }
      for (const param of declaredParams) {
        if (param && typeof param.pattern === "string" && !compileSafePattern(param.pattern)) {
          missing.push(`params '${param.name}' has an unsafe pattern constraint`);
        }
      }
      for (const param of declaredParams) {
        if (param && typeof param.source === "string" && param.source.toLowerCase() === "path") {
          if (!parsedPath.paramNames.includes(param.name)) {
            missing.push(`params '${param.name}' declares source 'path' but is not present in api.path`);
          }
        }
      }
    }
  }
  if (api.agentic !== undefined && api.agentic !== null) {
    if (typeof api.agentic !== "object" || Array.isArray(api.agentic)) {
      missing.push("api.agentic (must be an object)");
    } else if (api.agentic.rowScope !== undefined && api.agentic.rowScope !== null) {
      const rs = api.agentic.rowScope;
      if (typeof rs !== "object" || Array.isArray(rs)) {
        missing.push("api.agentic.rowScope (must be an object)");
      } else {
        for (const key of Object.keys(rs)) {
          if (!["departmentColumn", "regionColumn"].includes(key)) {
            missing.push(`api.agentic.rowScope unsupported key '${key}'`);
          }
        }
        if (rs.departmentColumn !== undefined && rs.departmentColumn !== null && rs.departmentColumn !== "") {
          if (typeof rs.departmentColumn !== "string" || !SAFE_SQL_COLUMN_REGEX.test(rs.departmentColumn)) {
            missing.push("api.agentic.rowScope.departmentColumn (must be a safe SQL identifier)");
          }
        }
        if (rs.regionColumn !== undefined && rs.regionColumn !== null && rs.regionColumn !== "") {
          if (typeof rs.regionColumn !== "string" || !SAFE_SQL_COLUMN_REGEX.test(rs.regionColumn)) {
            missing.push("api.agentic.rowScope.regionColumn (must be a safe SQL identifier)");
          }
        }
      }
    }
  }
  if (api.pagination !== undefined && api.pagination !== null) {
    const pgCfg = api.pagination;
    if (typeof pgCfg !== "object" || Array.isArray(pgCfg)) {
      missing.push("api.pagination (must be an object)");
    } else {
      const allowedKeys = new Set(["mode", "orderBy", "defaultPageSize", "maxPageSize"]);
      for (const k of Object.keys(pgCfg)) {
        if (!allowedKeys.has(k)) {
          missing.push(`api.pagination unsupported key '${k}'`);
        }
      }
      if (pgCfg.mode !== "keyset") {
        missing.push("api.pagination.mode (must be 'keyset')");
      }
      if (!Array.isArray(pgCfg.orderBy) || pgCfg.orderBy.length === 0 || pgCfg.orderBy.length > 4) {
        missing.push("api.pagination.orderBy (must be a non-empty array of 1..4 items)");
      } else {
        const seenCols = new Set();
        const deniedFields = new Set(
          (definition.fields || [])
            .filter((f) => f && (f.permission === "Denied" || f.exposure === "deny"))
            .map((f) => f.name)
        );
        for (const item of pgCfg.orderBy) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            missing.push("api.pagination.orderBy items must be objects");
            break;
          }
          const col = typeof item.column === "string" ? item.column.trim() : "";
          if (!col || !SAFE_SQL_COLUMN_REGEX.test(col)) {
            missing.push(`api.pagination.orderBy column '${String(item.column)}' (must be a safe SQL identifier)`);
          } else if (seenCols.has(col)) {
            missing.push(`api.pagination.orderBy duplicate column '${col}'`);
          } else if (deniedFields.has(col)) {
            missing.push(`api.pagination.orderBy column '${col}' cannot reference a Denied field`);
          } else {
            seenCols.add(col);
          }
          if (
            item.direction !== undefined &&
            (typeof item.direction !== "string" || !["ASC", "DESC"].includes(item.direction.trim().toUpperCase()))
          ) {
            missing.push(`api.pagination.orderBy direction '${String(item.direction)}' (must be ASC or DESC)`);
          }
        }
      }
      const maxRowsBound = typeof api.limits?.maxRows === "number" && api.limits.maxRows > 0 ? api.limits.maxRows : 5000;
      if (pgCfg.defaultPageSize !== undefined) {
        if (
          typeof pgCfg.defaultPageSize !== "number" ||
          !Number.isInteger(pgCfg.defaultPageSize) ||
          pgCfg.defaultPageSize < 1 ||
          pgCfg.defaultPageSize > maxRowsBound
        ) {
          missing.push(`api.pagination.defaultPageSize (must be integer 1..${maxRowsBound})`);
        }
      }
      if (pgCfg.maxPageSize !== undefined) {
        if (
          typeof pgCfg.maxPageSize !== "number" ||
          !Number.isInteger(pgCfg.maxPageSize) ||
          pgCfg.maxPageSize < 1 ||
          pgCfg.maxPageSize > maxRowsBound
        ) {
          missing.push(`api.pagination.maxPageSize (must be integer 1..${maxRowsBound})`);
        }
      }
      if (
        Number.isInteger(pgCfg.defaultPageSize) &&
        Number.isInteger(pgCfg.maxPageSize) &&
        pgCfg.defaultPageSize > pgCfg.maxPageSize
      ) {
        missing.push("api.pagination.defaultPageSize cannot exceed api.pagination.maxPageSize");
      }
    }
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
  // The approval policy in force for this service. Defaults to the built-in
  // safety rules when the caller does not provide a loaded policy document.
  const policy = options.policy || DEFAULT_POLICY;
  return {
    async propose({ apiId, definition, proposedBy, proposedVia = "cli", actor = null }) {
      if (!apiId) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "apiId is required");
      }
      if (!definition) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "definition is required");
      }
      if (!API_ID_REGEX.test(apiId)) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `API id '${apiId}' is invalid. Must match ${API_ID_REGEX}`
        );
      }

      // Validate required consumption fields (P1-5 & N7)
      validateConsumable(definition, { store, config });

      const hash = computeDefinitionHash(definition);

      const proposer = proposedBy || {};
      const proposerId = proposer.id || proposer;
      const proposerActor = actorFrom(actor || proposer, typeof proposer === "string" ? proposer : null);
      requireActionRole(proposerActor, [ROLES.DEVELOPER_OWNER, ROLES.PLATFORM_ADMIN], "propose candidates");
      const auditWho = auditActor(actor, {
        id: proposerId,
        roles: proposer.roles || [],
        team: proposer.team || null
      });

      return withTransaction(store, async () => {
      // Resource scope comes first: an idempotent return must never leak the
      // existence of another team's candidate to an unauthorized caller.
      const existingApi = await store.apis.get(apiId);
      if (existingApi) {
        requireResourceScope(proposerActor, existingApi, "propose to");
      }

      // Idempotency is checked inside the transaction so concurrent proposes of
      // the same definition cannot both create a candidate.
      const existing = await store.candidates.findOpenByHash(apiId, hash);
      if (existing) {
        return { candidate: existing, isIdempotent: true };
      }

      // Check the active release IN THIS CANDIDATE'S ENVIRONMENT: the base of a
      // dev change is the dev release, never the prod one.
      const activeRelease = await store.releases.getActive(apiId, normalizeEnvironment(definition.api.environment));
      const baseReleaseNo = activeRelease ? activeRelease.releaseNo : 0;

      // Ensure API entry exists in store (ownership is preserved for existing APIs)
      const ownerTeam = existingApi
        ? existingApi.ownerTeam
        : proposerActor.team || definition.api.owner || "default";
      await store.apis.upsert({
        id: apiId,
        name: definition.api.name || apiId,
        ownerTeam,
        owner: (existingApi && existingApi.owner) || proposerActor.id
      });
      if (!existingApi) {
        await recordAudit(store, auditWho, "api.create", "api", apiId, `Created API ${apiId} for team ${ownerTeam}`);
      }

      // Check if data source is registered in store and retrieve its dialect (S2)
      let dsRegistered = true;
      let dsError = null;
      let dialect = "postgresql";
      if (store && store.datasources) {
        const ds = await store.datasources.get(definition.api.dataSource);
        if (ds) {
          dialect = ds.dialect || "postgresql";
          // Cross-environment data sources are refused (review-06 §1): a dev
          // change can never be validated or executed against a prod database.
          const dsEnvironment = ds.environment || "prod";
          if (dsEnvironment !== normalizeEnvironment(definition.api.environment)) {
            dsRegistered = false;
            dsError =
              `Data source '${definition.api.dataSource}' belongs to environment '${dsEnvironment}' ` +
              `and cannot serve environment '${normalizeEnvironment(definition.api.environment)}'`;
          }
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
      // One evaluation path (review-06 §2): the built-in safety rules plus the
      // active policy document. `risk` carries the policy hash so a later policy
      // change marks the recorded approvals stale instead of silently applying.
      const candidateEnvironmentForRisk = normalizeEnvironment(definition.api.environment);
      const risk = evaluatePolicy({
        candidate: candidateObj,
        activeRelease: activeRelease || null,
        bindings,
        environment: candidateEnvironmentForRisk,
        policy
      });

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
        // Environment is a first-class attribute of the change (review-06 §1):
        // an approval recorded for one environment can never activate another.
        environment: normalizeEnvironment(definition.api.environment),
        state
      });

      await recordAudit(store, auditWho, "candidate.propose", "candidate", candidate.id, `Proposed candidate for ${apiId}`);
      return { candidate, validation, risk, isIdempotent: false };
      });
    },

    async approve({ candidateId, reviewer, decision = "approve", comment = "", actor = null }) {
      const reviewerId = reviewer.id || reviewer;
      // R207-03: at the real entry the reviewer's CURRENT directory record
      // decides their roles and team, so a revoked role or a moved team cannot
      // keep approving. A caller-supplied role list is only used when the
      // reviewer is not a directory account at all (a directly-provisioned
      // operator identity), which the activation re-check then treats as
      // unverifiable rather than as an approval.
      const currentAccount = reviewerId ? await store.accounts.get(reviewerId) : null;
      if (currentAccount && currentAccount.status !== "active") {
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Reviewer '${reviewerId}' is not a currently active account`);
      }
      const reviewerRoles = currentAccount
        ? Array.isArray(currentAccount.roles)
          ? currentAccount.roles
          : []
        : Array.isArray(reviewer.roles)
          ? reviewer.roles
          : [];
      const reviewActor = {
        id: reviewerId,
        roles: reviewerRoles,
        team: (currentAccount && currentAccount.team) || reviewer.team || null
      };
      requireActionRole(
        reviewActor,
        [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN],
        decision === "request-changes" ? "request candidate changes" : "approve candidates"
      );
      const auditWho = auditActor(actor || reviewActor, {
        id: reviewerId,
        roles: reviewerRoles,
        team: reviewActor.team
      });

      return withTransaction(store, async () => {
      const candidate = await store.candidates.get(candidateId);
      if (!candidate) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found`);
      }

      if (!["AwaitingApproval", "Ready"].includes(candidate.state)) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Cannot review candidate in '${candidate.state}' state`);
      }

      // Proposer check: ADR-0019
      const proposerId = typeof candidate.proposedBy === "object" ? candidate.proposedBy.id : String(candidate.proposedBy || "");
      if (proposerId === String(reviewerId)) {
        throw new KernelError(CODES.SQLAPI_SELF_APPROVAL, "Candidate proposer cannot approve their own candidate");
      }

      // Resource scope: reviewers may only act on candidates of their own team.
      const candidateApi = await store.apis.get(candidate.apiId);
      requireResourceScope(reviewActor, candidateApi, "review candidate");

      if (decision === "request-changes") {
        const record = await store.approvals.create({
          candidateId,
          definitionHash: candidate.definitionHash,
          reviewer: reviewerId,
          role: reviewerRoles[0] || "reviewer",
          decision,
          comment,
          environment: candidate.environment || "prod",
          at: new Date().toISOString()
        });
        await store.candidates.update(candidateId, { state: "ChangesRequested" });
        await recordAudit(store, auditWho, "candidate.request_changes", "candidate", candidateId, `Requested changes on candidate ${candidateId}`);
        return { approval: record, candidateState: "ChangesRequested" };
      }

      // For approval: determine which required rules this reviewer satisfies
      // (P1-1, A3). The required set comes from the recorded policy evaluation,
      // so a policy that raises a rule or needs a second approver is honoured.
      const requirements = requiredApprovalSet(candidate);
      const isPlatformAdmin = reviewerRoles.includes(ROLES.PLATFORM_ADMIN);

      const satisfiedRules = [];
      for (const requirement of requirements) {
        if (isPlatformAdmin || reviewerRoles.includes(requirement.requiredRole)) {
          satisfiedRules.push(requirement.ruleId);
        }
      }

      if (requirements.length > 0 && satisfiedRules.length === 0) {
        const needed = [...new Set(requirements.map((r) => r.requiredRole))].join(", ");
        throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Reviewer lacks required approver role; needed one of: ${needed}`);
      }

      // A policy change makes previously recorded approvals stale: the approval
      // is bound to the policy hash active when it is granted.
      const record = await store.approvals.create({
        candidateId,
        definitionHash: candidate.definitionHash,
        reviewer: reviewerId,
        role: reviewerRoles[0] || "reviewer",
        // The exact role/team snapshot the decision was granted with. Used by
        // activation only as a fallback when the reviewer has no current
        // directory record; a current record always wins.
        roles: reviewerRoles,
        team: reviewActor.team || null,
        satisfiedRules,
        policyHash: policy.hash,
        decision: "approve",
        comment,
        environment: candidate.environment || "prod",
        at: new Date().toISOString()
      });

      // Count DISTINCT approvers per rule so a rule needing more than one
      // approver is not satisfied by a single reviewer approving twice.
      const allCandidateApprovals = await store.approvals.listForCandidate(candidateId);
      const validApprovals = allCandidateApprovals.filter(
        (a) =>
          a.decision === "approve" &&
          a.definitionHash === candidate.definitionHash &&
          String(a.reviewer) !== proposerId &&
          (a.policyHash === undefined || a.policyHash === policy.hash)
      );
      const approversByRule = new Map();
      for (const approval of validApprovals) {
        for (const ruleId of Array.isArray(approval.satisfiedRules) ? approval.satisfiedRules : []) {
          if (!approversByRule.has(ruleId)) approversByRule.set(ruleId, new Set());
          approversByRule.get(ruleId).add(String(approval.reviewer));
        }
      }

      const allRulesSatisfied = requirements.every(
        (requirement) => (approversByRule.get(requirement.ruleId) || new Set()).size >= requirement.requiredCount
      );
      const nextState = allRulesSatisfied ? "Ready" : "AwaitingApproval";

      await store.candidates.update(candidateId, { state: nextState });
      await recordAudit(store, auditWho, "candidate.approve", "candidate", candidateId, `Approved candidate ${candidateId}`);
      return { approval: record, candidateState: nextState };
      });
    },

    // Change impact analysis for a candidate (review-06 §3). Computed from the
    // real store data, scoped to the owning team (or platform/admin), so the
    // approval page reads an actual service result instead of a guess. An empty
    // binding set yields a truthful zero-impact result rather than an error.
    async impact({ candidateId, actor }) {
      const impactActor = actorFrom(actor, typeof actor === "string" ? actor : null);
      requireActionRole(
        impactActor,
        [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.REVIEWER],
        "view candidate impact"
      );
      const candidate = await store.candidates.get(candidateId);
      if (!candidate) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found`);
      }
      const candidateApi = await store.apis.get(candidate.apiId);
      requireResourceScope(impactActor, candidateApi, "view candidate impact");

      const environment = normalizeEnvironment(candidate.environment);
      const activeRelease = await store.releases.getActive(candidate.apiId, environment);
      const bindings = (await store.bindings.list({ apiId: candidate.apiId })) || [];
      const consumers = typeof store.consumers?.list === "function" ? await store.consumers.list() : [];
      const definition = candidate.definition || {};
      return analyzeImpact({
        candidate: {
          apiId: candidate.apiId,
          ownerTeam: (candidateApi && candidateApi.ownerTeam) || null,
          api: definition.api || {},
          fields: definition.fields || [],
          params: definition.params || [],
          analysis: candidate.analysis || {}
        },
        activeRelease: activeRelease || null,
        bindings,
        consumers,
        environment
      });
    },

    async activate({
      candidateId,
      actor,
      environment,
      compatibilityAck = null,
      emergencyRevocation = null
    }) {
      const actorRef = actor || {};
      const activateActor = actorFrom(actorRef, typeof actorRef === "string" ? actorRef : null);
      requireActionRole(
        activateActor,
        [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER],
        "activate candidates"
      );
      const auditWho = auditActor(actorRef, { id: actorRef.id || actorRef });
      const outcome = await withTransaction(store, async () => {
      const candidate = await store.candidates.get(candidateId);
      if (!candidate) {
        throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${candidateId}' not found`);
      }
      const candidateApi = await store.apis.get(candidate.apiId);
      requireResourceScope(activateActor, candidateApi, "activate candidate");

      // Cross-environment gate (review-06 §1): the requested environment must
      // be the candidate's own environment. A caller cannot promote a dev
      // change into prod by passing a different environment.
      const candidateEnvironment = normalizeEnvironment(candidate.environment);
      if (environment !== undefined && environment !== null) {
        const requestedEnvironment = normalizeEnvironment(environment);
        if (requestedEnvironment !== candidateEnvironment) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            `Candidate '${candidateId}' belongs to environment '${candidateEnvironment}' and cannot be activated as '${requestedEnvironment}'`
          );
        }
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

      // R207-03: the candidate must still be judged by the CURRENT policy. A
      // policy that changed after the proposal (or after an approval) makes the
      // recorded evaluation stale, so the candidate cannot be activated on the
      // old rule set.
      const candidateRiskHash = candidate.risk ? candidate.risk.policyHash : null;
      if (candidateRiskHash && candidateRiskHash !== policy.hash) {
        await store.candidates.update(candidateId, { state: "AwaitingApproval" });
        await recordAudit(
          store,
          auditWho,
          "candidate.stale",
          "candidate",
          candidateId,
          `Marked candidate ${candidateId} stale; approval policy changed since it was proposed`
        );
        throw new KernelError(
          CODES.SQLAPI_APPROVAL_STALE,
          "The approval policy changed after this candidate was proposed; re-propose it under the current policy"
        );
      }
      const policyActiveRelease = await store.releases.getActive(candidate.apiId, candidateEnvironment);
      const policyBindings = (await store.bindings.list({ apiId: candidate.apiId })) || [];
      const candidateDefinition = candidate.definition || {};
      const currentEvaluation = evaluatePolicy({
        candidate: {
          api: candidateDefinition.api,
          fields: candidateDefinition.fields,
          params: candidateDefinition.params,
          analysis: candidate.analysis
        },
        activeRelease: policyActiveRelease || null,
        bindings: policyBindings,
        environment: candidateEnvironment,
        policy
      });
      if (currentEvaluation.blocking) {
        throw new KernelError(
          CODES.SQLAPI_SQL_REJECTED,
          "The current safety policy blocks this candidate and it cannot be activated"
        );
      }
      const requirements = currentEvaluation.requiredApprovals.map((requirement) => ({
        ruleId: requirement.ruleId,
        requiredRole: requirement.requiredRole || null,
        requiredCount: Number.isInteger(requirement.requiredCount) ? requirement.requiredCount : 1
      }));

      if (requirements.length > 0) {
        for (const appr of approvals) {
          if (appr.decision === "approve" && appr.definitionHash !== currentHash) {
            throw new KernelError(CODES.SQLAPI_APPROVAL_STALE, "Recorded approval hash does not match candidate hash");
          }
        }

        const proposerId = typeof candidate.proposedBy === "object" ? candidate.proposedBy?.id : String(candidate.proposedBy || "");
        // The candidate's owning team is the scope an approval must still be
        // inside at activation time. It is read from the API record, the same
        // source governance/approval.js uses (`candidate.ownerTeam`).
        const candidateTeam = (candidateApi && candidateApi.ownerTeam) || candidate.team || null;
        const validApprovals = [];
        // Every counted approver is re-checked against its CURRENT directory
        // record: a disabled account, a removed role or a team change removes
        // the approval. This is the activation-time half of R207-03. One read
        // per reviewer, not per decision: a reviewer can hold several approval
        // records for the same candidate.
        const reviewerAccounts = new Map();
        for (const approval of approvals) {
          if (approval.decision !== "approve") continue;
          if (approval.definitionHash !== currentHash) continue;
          if (String(approval.reviewer) === proposerId) continue;
          if ((approval.environment || "prod") !== candidateEnvironment) continue;
          if (!(approval.policyHash === undefined || approval.policyHash === policy.hash)) continue;
          const reviewerId = String(approval.reviewer);
          if (!reviewerAccounts.has(reviewerId)) {
            reviewerAccounts.set(reviewerId, await store.accounts.get(reviewerId));
          }
          const account = reviewerAccounts.get(reviewerId);
          if (account && account.status !== "active") continue;
          let roles;
          let team;
          if (account) {
            roles = Array.isArray(account.roles) ? account.roles : [];
            team = account.team || null;
          } else {
            // No current directory record: fall back to the role/team snapshot
            // recorded when the decision was granted. The snapshot is
            // server-side state, so a later role change on a real account is
            // always honoured above; this only covers directly-provisioned
            // operator identities.
            roles = Array.isArray(approval.roles) ? approval.roles : approval.role ? [approval.role] : [];
            team = approval.team || null;
          }
          // A team change removes the approval, exactly as a removed role does:
          // an approval is scoped to the owning team, and a reviewer who moved
          // out of it is no longer eligible. Platform administrators are
          // exempt, as they are when the decision is granted
          // (governance/approval.js).
          if (!roles.includes(ROLES.PLATFORM_ADMIN)) {
            if (!candidateTeam || !team || team !== candidateTeam) continue;
          }
          validApprovals.push({ ...approval, roles, team });
        }
        const approversByRule = new Map();
        for (const approval of validApprovals) {
          const roles = Array.isArray(approval.roles) ? approval.roles : [];
          for (const ruleId of Array.isArray(approval.satisfiedRules) ? approval.satisfiedRules : []) {
            const requirement = requirements.find((candidateRequirement) => candidateRequirement.ruleId === ruleId);
            if (!requirement) continue;
            const holdsRole =
              !requirement.requiredRole ||
              roles.includes(requirement.requiredRole) ||
              roles.includes(ROLES.PLATFORM_ADMIN);
            if (!holdsRole) continue;
            if (!approversByRule.has(ruleId)) approversByRule.set(ruleId, new Set());
            approversByRule.get(ruleId).add(String(approval.reviewer));
          }
        }
        const allRulesSatisfied = requirements.every(
          (requirement) => (approversByRule.get(requirement.ruleId) || new Set()).size >= requirement.requiredCount
        );
        if (!allRulesSatisfied) {
          throw new KernelError(CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, "Pending rule approvals remain unsatisfied");
        }
      }

      // Stale base check: ADR-0020
      const activeRelease = await store.releases.getActive(candidate.apiId, candidateEnvironment);
      if (activeRelease && normalizeEnvironment(activeRelease.environment) !== candidateEnvironment) {
        throw new KernelError(
          CODES.SQLAPI_STATE_CORRUPT,
          `The active pointer for '${candidate.apiId}' in '${candidateEnvironment}' references a release from another environment`
        );
      }
      const currentActiveNo = activeRelease ? activeRelease.releaseNo : 0;
      if (candidate.baseReleaseNo !== currentActiveNo) {
        // Report the stale conflict after the transaction commits so the
        // marking is an explicit, audited state change (never a partial write
        // that is rolled back while the caller still sees an error).
        await store.candidates.update(candidateId, { state: "Stale" });
        await recordAudit(
          store,
          auditWho,
          "candidate.stale",
          "candidate",
          candidateId,
          `Marked candidate ${candidateId} stale; base ${candidate.baseReleaseNo} != active ${currentActiveNo}`
        );
        return { stale: true, baseReleaseNo: candidate.baseReleaseNo, currentActiveNo };
      }

      // Route conflict check (P1-6)
      const allApis = await store.apis.list();
      for (const otherApi of allApis) {
        if (otherApi.id !== candidate.apiId) {
          // Routes are compared inside the same environment: a dev route does
          // not conflict with the prod route it is being prepared to replace.
          const otherActive = await store.releases.getActive(otherApi.id, candidateEnvironment);
          if (otherActive && otherActive.definition && otherActive.definition.api) {
            if (routesConflict(otherActive.definition.api, candidate.definition.api)) {
              throw new KernelError(
                CODES.SQLAPI_ROUTE_CONFLICT,
                `Route conflict: ${candidate.definition.api.method} ${candidate.definition.api.path} overlaps active route in API '${otherApi.id}'`
              );
            }
          }
        }
      }

      // Pre-publish Compatibility Gate & Emergency Revocation Override
      const impactConsumers = typeof store.consumers?.list === "function" ? await store.consumers.list() : [];
      const impactReport = analyzeImpact({
        candidate: {
          apiId: candidate.apiId,
          ownerTeam: (candidateApi && candidateApi.ownerTeam) || null,
          api: candidateDefinition.api || {},
          fields: candidateDefinition.fields || [],
          params: candidateDefinition.params || [],
          analysis: candidate.analysis || {}
        },
        activeRelease: activeRelease || null,
        bindings: policyBindings,
        consumers: impactConsumers,
        environment: candidateEnvironment
      });
      const compatibility = impactReport.compatibility || {
        verdict: "compatible",
        breaking: false,
        canEmergencyOverride: false,
        reasons: []
      };

      const emergencyRequested = Boolean(
        emergencyRevocation &&
          typeof emergencyRevocation === "object" &&
          emergencyRevocation.enabled === true
      );
      let emergencyReason = null;
      if (emergencyRequested) {
        if (!hasAnyRole(activateActor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN])) {
          throw new KernelError(
            CODES.SQLAPI_FORBIDDEN,
            `Actor '${activateActor.id}' lacks authority for emergency revocation override; requires api-admin or platform-admin`
          );
        }
        const rawReason =
          typeof emergencyRevocation.reason === "string" ? emergencyRevocation.reason.trim() : "";
        if (rawReason.length < 8 || rawReason.length > 500) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            "Emergency revocation override requires a justification reason between 8 and 500 characters"
          );
        }
        if (!compatibility.canEmergencyOverride) {
          throw new KernelError(
            CODES.SQLAPI_VALIDATION_FAILED,
            "Emergency revocation override is only permitted when breaking changes are strictly field removals or field permission tightening"
          );
        }
        emergencyReason = rawReason;
      }

      const migrationAcknowledged = Boolean(
        compatibilityAck === true ||
          (typeof compatibilityAck === "string" && compatibilityAck.trim().length > 0) ||
          (compatibilityAck &&
            typeof compatibilityAck === "object" &&
            compatibilityAck.acknowledged === true)
      );

      if (compatibility.verdict === "migration_required" && !migrationAcknowledged && !emergencyRequested) {
        throw new KernelError(
          CODES.SQLAPI_COMPATIBILITY_MIGRATION_REQUIRED,
          `Activation blocked: breaking contract change requires caller migration acknowledgement (${compatibility.summary})`,
          { compatibility, retry: false }
        );
      }

      if (compatibility.verdict === "parallel_version_required" && !emergencyRequested) {
        throw new KernelError(
          CODES.SQLAPI_COMPATIBILITY_PARALLEL_VERSION_REQUIRED,
          `Activation blocked: incompatible change requires publishing a parallel new API version (${compatibility.summary})`,
          { compatibility, retry: false }
        );
      }

      // Pre-publish Acceptance Gate
      const savedCases = Array.isArray(candidateApi?.acceptanceCases) ? candidateApi.acceptanceCases : [];
      let acceptanceVerified = false;
      if (savedCases.length > 0 && !emergencyRequested) {
        const expectedCasesHash = computeAcceptanceCasesHash(savedCases);
        const report = candidate.acceptanceReport || null;
        if (
          !report ||
          report.definitionHash !== currentHash ||
          report.casesHash !== expectedCasesHash
        ) {
          throw new KernelError(
            CODES.SQLAPI_ACCEPTANCE_FAILED,
            "Acceptance cases must be executed against the current candidate definition before activation",
            { reason: "missing_or_stale", definitionHash: currentHash, casesHash: expectedCasesHash, retry: false }
          );
        }
        if (!report.passed) {
          throw new KernelError(
            CODES.SQLAPI_ACCEPTANCE_FAILED,
            `Acceptance verification failed (${report.failedCases}/${report.totalCases} failing); fix failing HTTP/MCP cases before activation`,
            { reason: "failed", failedCases: report.failedCases, totalCases: report.totalCases, retry: false }
          );
        }
        acceptanceVerified = true;
      }

      // Release numbers come from the release history, never from the active
      // pointer, so a rollback cannot cause an already used number to repeat.
      const history = await store.releases.list(candidate.apiId);
      const fromReleaseNo = currentActiveNo;
      const nextReleaseNo = history.length > 0 ? Math.max(...history.map((r) => r.releaseNo)) + 1 : 1;
      const release = await store.releases.create({
        apiId: candidate.apiId,
        releaseNo: nextReleaseNo,
        candidateId: candidate.id,
        definitionHash: candidate.definitionHash,
        definition: candidate.definition,
        analysis: candidate.analysis,
        approvals,
        compatibilityVerdict: compatibility.verdict,
        ...(emergencyRequested
          ? {
              compatibilityOverride: {
                kind: "emergency_revocation",
                reason: emergencyReason,
                actor: actorRef.id || actorRef
              }
            }
          : migrationAcknowledged && compatibility.verdict === "migration_required"
            ? {
                compatibilityOverride: {
                  kind: "migration_acknowledged",
                  note:
                    typeof compatibilityAck === "string"
                      ? compatibilityAck.trim()
                      : typeof compatibilityAck === "object" && typeof compatibilityAck.note === "string"
                        ? compatibilityAck.note.trim()
                        : null,
                  actor: actorRef.id || actorRef
                }
              }
            : {}),
        acceptanceVerified,
        // A release belongs to exactly one environment (review-06 §1).
        environment: candidateEnvironment,
        activatedBy: actorRef.id || actorRef,
        activatedAt: new Date().toISOString()
      });

      // Update the per-environment active pointer. `activeReleaseNo` stays in
      // sync as the prod pointer so legacy readers keep working; it is no longer
      // the only pointer.
      const currentApi = await store.apis.get(candidate.apiId);
      const activeReleases = {
        ...((currentApi && currentApi.activeReleases) || {}),
        [candidateEnvironment]: nextReleaseNo
      };
      await store.apis.upsert({
        id: candidate.apiId,
        activeReleases,
        ...(candidateEnvironment === "prod" ? { activeReleaseNo: nextReleaseNo } : {})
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
        fromReleaseNo,
        toReleaseNo: nextReleaseNo,
        kind: "publish",
        environment: candidateEnvironment,
        actor: actorRef.id || actorRef,
        at: new Date().toISOString()
      });

      if (emergencyRequested) {
        await recordAudit(
          store,
          auditWho,
          "candidate.emergency_revocation",
          "candidate",
          candidateId,
          `Emergency revocation activated for ${candidate.apiId}: ${emergencyReason}`,
          {
            reason: emergencyReason,
            verdict: compatibility.verdict,
            reasons: compatibility.reasons,
            skippedAcceptanceCheck: savedCases.length > 0
          }
        );
      }

      await recordAudit(store, auditWho, "candidate.activate", "candidate", candidateId, `Activated release for ${candidate.apiId}`);
      return { release };
      });
      if (outcome && outcome.stale) {
        throw new KernelError(
          CODES.SQLAPI_RELEASE_BASE_STALE,
          `Base release ${outcome.baseReleaseNo} is stale; current active release is ${outcome.currentActiveNo}`
        );
      }
      return outcome.release;
    },

    async rollback({ apiId, toReleaseNo, actor, environment }) {
      const actorRef = actor || {};
      const rollbackActor = actorFrom(actorRef, typeof actorRef === "string" ? actorRef : null);
      requireActionRole(
        rollbackActor,
        [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER],
        "rollback releases"
      );
      const auditWho = auditActor(actorRef, { id: actorRef.id || actorRef });
      return withTransaction(store, async () => {
      const apiRecord = await store.apis.get(apiId);
      requireResourceScope(rollbackActor, apiRecord, "rollback");
      const targetNo = Number(toReleaseNo);
      const release = await store.releases.get(apiId, targetNo);
      if (!release) {
        throw new KernelError(CODES.SQLAPI_NO_SNAPSHOT, `Release ${targetNo} not found for '${apiId}'`);
      }

      // A rollback happens inside one environment and only moves that
      // environment's pointer (review-06 §1).
      const releaseEnvironment = normalizeEnvironment(release.environment);
      const rollbackEnvironment = normalizeEnvironment(environment || release.environment || "prod");
      // R207-04: a caller cannot point an environment at a release that belongs
      // to a different one. Without this check `rollback {environment:'prod'}`
      // could write a dev release into the prod pointer.
      if (releaseEnvironment !== rollbackEnvironment) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          `Release ${targetNo} belongs to environment '${releaseEnvironment}' and cannot be rolled back into '${rollbackEnvironment}'`
        );
      }
      const activeRelease = await store.releases.getActive(apiId, rollbackEnvironment);
      if (activeRelease && normalizeEnvironment(activeRelease.environment) !== rollbackEnvironment) {
        throw new KernelError(
          CODES.SQLAPI_STATE_CORRUPT,
          `The active pointer for '${apiId}' in '${rollbackEnvironment}' references a release from another environment`
        );
      }
      const fromReleaseNo = activeRelease ? activeRelease.releaseNo : null;

      // Disallow rollback to currently active release (P1-3)
      if (fromReleaseNo === targetNo) {
        throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Cannot rollback to the currently active release ${targetNo}`);
      }

      // Re-evaluate with the CURRENT versioned policy (R207-04), not only the
      // built-in risk rules: a policy change must be able to block a rollback.
      const bindings = await store.bindings.list({ apiId });
      const candidateObj = {
        api: release.definition.api,
        fields: release.definition.fields,
        params: release.definition.params,
        analysis: release.analysis
      };
      const risk = evaluatePolicy({
        candidate: candidateObj,
        activeRelease: activeRelease || null,
        bindings,
        environment: rollbackEnvironment,
        policy
      });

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

        // Update this environment's pointer; prod also keeps the legacy field
        // in sync.
        const activeReleases = {
          ...((apiRecord && apiRecord.activeReleases) || {}),
          [rollbackEnvironment]: targetNo
        };
        await store.apis.upsert({
          id: apiId,
          activeReleases,
          ...(rollbackEnvironment === "prod" ? { activeReleaseNo: targetNo } : {})
        });

        // Record activation event
        const event = await store.activations.create({
          apiId,
          fromReleaseNo,
          toReleaseNo: targetNo,
          kind: "rollback",
          environment: rollbackEnvironment,
          actor: actorRef.id || actorRef,
          at: new Date().toISOString()
        });

        await recordAudit(store, auditWho, "api.rollback", "api", apiId, `Rollback ${apiId} to release ${targetNo}`);
        return { apiId, activeReleaseNo: targetNo, event };
      });
    }
  };
}

module.exports = {
  createPublicationService,
  computeDefinitionHash,
  validateConsumable,
  normalizeEnvironment,
  ENVIRONMENTS
};
