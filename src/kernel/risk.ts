/**
 * Risk evaluation module (ADR-0004, ADR-0021, and Governed Consumption MVP Spec)
 * Evaluates candidate against active release and active access bindings.
 */

import type { RoleName } from "./roles.ts";

const { ROLES } = require("./roles") as { ROLES: Record<string, RoleName> };

export type RiskOutcome = "Block" | "Approval" | "Warning" | "Passed";

export interface RiskRule {
  id: string;
  name: string;
  outcome: Exclude<RiskOutcome, "Passed">;
  approverRole: RoleName | null;
}

export interface MatchedRiskRule extends RiskRule {
  message: string;
}

export interface RiskEvaluationResult {
  outcome: RiskOutcome;
  approverRoles: RoleName[];
  matchedRules: MatchedRiskRule[];
}

export interface RiskFieldLike {
  name: string;
  type?: string;
  sensitive?: boolean;
  permission?: string;
}

export interface RiskParamLike {
  name: string;
  type?: string;
  required?: boolean;
}

export interface RiskApiLike {
  method?: string;
  path?: string;
  dataSource?: string;
  source?: string;
  limits?: {
    timeoutMs?: number | string;
    maxRows?: number | string;
  };
}

export interface RiskAnalysisLike {
  isReadOnly?: boolean;
  tables?: string[];
}

export interface RiskCandidateLike {
  analysis?: RiskAnalysisLike;
  api?: RiskApiLike;
  fields?: RiskFieldLike[];
  params?: RiskParamLike[];
  definition?: RiskCandidateLike;
}

const RULES: Record<"R1" | "R2" | "R3" | "R4" | "R5" | "R6", RiskRule> = {
  R1: { id: "R1", name: "Write statement", outcome: "Block", approverRole: null },
  R2: { id: "R2", name: "Sensitive exposure", outcome: "Approval", approverRole: ROLES.REVIEWER },
  R3: { id: "R3", name: "Breaking contract", outcome: "Approval", approverRole: ROLES.API_ADMIN },
  R4: { id: "R4", name: "Data source change", outcome: "Approval", approverRole: ROLES.PLATFORM_ADMIN },
  R5: { id: "R5", name: "Elevated limits", outcome: "Approval", approverRole: ROLES.PLATFORM_ADMIN },
  R6: { id: "R6", name: "New tables", outcome: "Warning", approverRole: null }
};

function evaluateRisk(
  candidate: RiskCandidateLike,
  activeRelease: RiskCandidateLike | null | undefined,
  { bindings = [] }: { bindings?: unknown[] } = {}
): RiskEvaluationResult {
  const matchedRules: MatchedRiskRule[] = [];
  const analysis = candidate.analysis || {};
  const candApi = candidate.api || {};
  const candFields = candidate.fields || [];
  const candParams = candidate.params || [];

  const activeDef = (activeRelease && activeRelease.definition) || activeRelease || {};
  const activeFields = activeDef.fields || (activeRelease && activeRelease.fields) || [];
  const activeApi = activeDef.api || (activeRelease && activeRelease.api) || {};
  const activeParams = activeDef.params || (activeRelease && activeRelease.params) || [];
  const activeAnalysis = (activeRelease && activeRelease.analysis) || {};

  // R1: Write statement
  if (analysis.isReadOnly === false) {
    matchedRules.push({
      ...RULES.R1,
      message: "SQL contains write operations or data-modifying CTEs; activation is blocked."
    });
  }

  // R2: Sensitive exposure
  // A field with sensitive: true is Allowed and was not exposed in the Active Release
  const activeExposedSensitive = new Set(
    activeFields
      .filter((f) => f.sensitive === true && f.permission !== "Denied")
      .map((f) => f.name)
  );

  for (const field of candFields) {
    if (field.sensitive === true && field.permission !== "Denied" && !activeExposedSensitive.has(field.name)) {
      matchedRules.push({
        ...RULES.R2,
        message: `Field '${field.name}' is sensitive and Allowed, which exposes new sensitive data.`
      });
      break;
    }
  }

  // R3: Breaking contract
  // Active bindings exist and the candidate removes a field, changes a field or param type,
  // adds a required param, or changes method/path
  if (activeRelease && Array.isArray(bindings) && bindings.length > 0) {
    let isBreaking = false;
    let breakReason = "";

    if (activeApi.method && candApi.method && activeApi.method !== candApi.method) {
      isBreaking = true;
      breakReason = `HTTP method changed from ${activeApi.method} to ${candApi.method}.`;
    } else if (activeApi.path && candApi.path && activeApi.path !== candApi.path) {
      isBreaking = true;
      breakReason = `Route path changed from ${activeApi.path} to ${candApi.path}.`;
    }

    if (!isBreaking) {
      const candFieldMap = new Map(candFields.map((f) => [f.name, f]));
      for (const af of activeFields) {
        const cf = candFieldMap.get(af.name);
        if (!cf) {
          isBreaking = true;
          breakReason = `Field '${af.name}' was removed from the active contract.`;
          break;
        }
        if (cf.type !== af.type) {
          isBreaking = true;
          breakReason = `Field '${af.name}' type changed from ${af.type} to ${cf.type}.`;
          break;
        }
      }
    }

    if (!isBreaking) {
      const activeParamMap = new Map(activeParams.map((p) => [p.name, p]));
      for (const cp of candParams) {
        if (cp.required && !activeParamMap.has(cp.name)) {
          isBreaking = true;
          breakReason = `New required parameter '${cp.name}' was added.`;
          break;
        }
        const ap = activeParamMap.get(cp.name);
        if (ap && ap.type !== cp.type) {
          isBreaking = true;
          breakReason = `Parameter '${cp.name}' type changed from ${ap.type} to ${cp.type}.`;
          break;
        }
      }
    }

    if (isBreaking) {
      matchedRules.push({
        ...RULES.R3,
        message: breakReason
      });
    }
  }

  // R4: Data source change
  if (activeRelease && activeApi && candApi.dataSource) {
    const activeDs = activeApi.dataSource || activeApi.source;
    const candDs = candApi.dataSource || candApi.source;
    if (activeDs && candDs && activeDs !== candDs) {
      matchedRules.push({
        ...RULES.R4,
        message: `Data source changed from '${activeDs}' to '${candDs}'.`
      });
    }
  }

  // R5: Elevated limits
  const limits = candApi.limits || {};
  const timeoutMs = Number(limits.timeoutMs) || 0;
  const maxRows = Number(limits.maxRows) || 0;
  if (timeoutMs > 10000 || maxRows > 10000) {
    matchedRules.push({
      ...RULES.R5,
      message: `Execution limits exceed approval threshold (timeoutMs: ${timeoutMs}, maxRows: ${maxRows}).`
    });
  }

  // R6: New tables
  if (activeRelease && Array.isArray(activeAnalysis.tables)) {
    const activeTables = new Set(activeAnalysis.tables);
    const candTables = analysis.tables || [];
    const newTables = candTables.filter((t) => !activeTables.has(t));
    if (newTables.length > 0) {
      matchedRules.push({
        ...RULES.R6,
        message: `Query references new tables not in active release: ${newTables.join(", ")}.`
      });
    }
  }

  // Determine overall outcome and required approver roles
  let outcome: RiskOutcome = "Passed";
  if (matchedRules.some((r) => r.outcome === "Block")) {
    outcome = "Block";
  } else if (matchedRules.some((r) => r.outcome === "Approval")) {
    outcome = "Approval";
  } else if (matchedRules.some((r) => r.outcome === "Warning")) {
    outcome = "Warning";
  }

  const approverRoles = [
    ...new Set(
      matchedRules
        .filter((r) => r.outcome === "Approval" && r.approverRole !== null)
        .map((r) => r.approverRole as RoleName)
    )
  ];

  return {
    outcome,
    approverRoles,
    matchedRules
  };
}

module.exports = {
  RULES,
  evaluateRisk
};
