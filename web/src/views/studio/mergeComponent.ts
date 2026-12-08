import type { APIDefinitionPayload, ComponentRecord, FieldDef, ParamDef } from "../../api/client";

export interface ComponentApplyResult {
  draft: APIDefinitionPayload;
  message: string;
}

/**
 * Merge a reusable component (mask profile, param schema, row scope, guardrail)
 * into a draft contract. Returns null when the component kind does not apply.
 */
export function mergeComponentIntoDraft(
  draftDef: APIDefinitionPayload,
  comp: ComponentRecord
): ComponentApplyResult | null {
  const spec = comp.spec || {};

  if (comp.kind === "mask_profile" && Array.isArray(spec.fields)) {
    const incoming = spec.fields as FieldDef[];
    const merged = [...(draftDef.fields || [])];
    for (const inf of incoming) {
      const idx = merged.findIndex((f) => f.name === inf.name);
      if (idx >= 0) {
        merged[idx] = { ...merged[idx], ...inf };
      } else {
        merged.push({ ...inf, type: inf.type || "TEXT" });
      }
    }
    return {
      draft: { ...draftDef, fields: merged },
      message: `Applied mask profile: ${comp.name}`,
    };
  }

  if (comp.kind === "param_schema" && Array.isArray(spec.params)) {
    const incoming = spec.params as ParamDef[];
    const merged = [...(draftDef.params || [])];
    for (const inp of incoming) {
      const idx = merged.findIndex((p) => p.name === inp.name);
      if (idx >= 0) {
        merged[idx] = { ...merged[idx], ...inp };
      } else {
        merged.push({ ...inp });
      }
    }
    return {
      draft: { ...draftDef, params: merged },
      message: `Applied param schema: ${comp.name}`,
    };
  }

  if (comp.kind === "row_scope" && spec.agentic && typeof spec.agentic === "object") {
    const ag = spec.agentic as NonNullable<APIDefinitionPayload["api"]["agentic"]>;
    return {
      draft: { ...draftDef, api: { ...draftDef.api, agentic: structuredClone(ag) } },
      message: `Applied row-scope profile: ${comp.name}`,
    };
  }

  if (comp.kind === "guardrail_profile") {
    const nextApi = { ...draftDef.api };
    if (spec.limits && typeof spec.limits === "object") {
      nextApi.limits = { ...nextApi.limits, ...(spec.limits as Record<string, number>) };
    }
    if (spec.pagination && typeof spec.pagination === "object") {
      nextApi.pagination = structuredClone(spec.pagination as APIDefinitionPayload["api"]["pagination"]);
    }
    return {
      draft: { ...draftDef, api: nextApi },
      message: `Applied guardrail profile: ${comp.name}`,
    };
  }

  return null;
}
