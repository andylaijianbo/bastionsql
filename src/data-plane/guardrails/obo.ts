import type { ResolveOboContextInput, ResolveOboContextResult } from "./types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};

/**
 * Resolve On-Behalf-Of (OBO) delegation context:
 * 1. Anti-spoofing: reject any caller parameter prefixed with `__actor_`.
 * 2. Narrow `bindingAllowedFields` by `delegatedUser.allowedFields` if provided.
 * 3. Inject `__actor_id` and `__actor_team` for declared `system` params when
 *    `delegatedUser` is present.
 */
function resolveOboContext({
  delegatedUser = null,
  callerParams = {},
  declaredParams = [],
  bindingAllowedFields = []
}: ResolveOboContextInput): ResolveOboContextResult {
  const safeCallerParams: Record<string, unknown> =
    callerParams && typeof callerParams === "object" && !Array.isArray(callerParams) ? callerParams : {};

  for (const key in safeCallerParams) {
    if (Object.prototype.hasOwnProperty.call(safeCallerParams, key) && /^__actor_/i.test(key)) {
      throw new KernelError(
        CODES.SQLAPI_PARAM_INVALID,
        `Caller parameter '${key}' is reserved and cannot be supplied directly`,
        { param: key, retry: false }
      );
    }
  }

  const baseAllowed = Array.isArray(bindingAllowedFields) ? bindingAllowedFields : Array.from(bindingAllowedFields || []);
  if (!delegatedUser) {
    return {
      params: safeCallerParams,
      systemParams: {},
      effectiveAllowedFields: baseAllowed,
      actorId: null,
      actorTeam: null,
      actorDepartment: null,
      actorRegion: null
    };
  }
  let effectiveAllowedFields = baseAllowed;
  if (Array.isArray(delegatedUser.allowedFields)) {
    const delegatedSet = new Set(delegatedUser.allowedFields);
    effectiveAllowedFields = baseAllowed.filter((field) => delegatedSet.has(field));
  }

  const actorId = delegatedUser ? delegatedUser.id ?? delegatedUser.actorId ?? delegatedUser.sub ?? null : null;
  const actorTeam = delegatedUser ? delegatedUser.team ?? null : null;
  const actorDepartment = delegatedUser ? (delegatedUser.department ?? delegatedUser.team ?? null) : null;
  const actorRegion = delegatedUser ? delegatedUser.region ?? null : null;

  const systemParams: Record<string, unknown> = {};
  if (delegatedUser) {
    for (const param of declaredParams || []) {
      if (!param || typeof param.source !== "string" || param.source.toLowerCase() !== "system") {
        continue;
      }
      if (param.name === "__actor_id" && actorId !== null && actorId !== undefined) {
        systemParams.__actor_id = actorId;
      } else if (param.name === "__actor_team" && actorTeam !== null && actorTeam !== undefined) {
        systemParams.__actor_team = actorTeam;
      } else if (param.name === "__actor_department" && actorDepartment !== null && actorDepartment !== undefined) {
        systemParams.__actor_department = actorDepartment;
      } else if (param.name === "__actor_region" && actorRegion !== null && actorRegion !== undefined) {
        systemParams.__actor_region = actorRegion;
      }
    }
  }

  return {
    params: { ...safeCallerParams, ...systemParams },
    systemParams,
    effectiveAllowedFields,
    actorId: actorId !== null && actorId !== undefined ? String(actorId) : null,
    actorTeam: actorTeam !== null && actorTeam !== undefined ? String(actorTeam) : null,
    actorDepartment: actorDepartment !== null && actorDepartment !== undefined ? String(actorDepartment) : null,
    actorRegion: actorRegion !== null && actorRegion !== undefined ? String(actorRegion) : null
  };
}

module.exports = { resolveOboContext };
