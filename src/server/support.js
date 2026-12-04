// Shared helpers for the server services: transaction scoping, audit writing,
// and audit payload masking.

const { CODES, KernelError } = require("../kernel/errors");
const { ROLES } = require("../kernel/roles");

// Runs fn inside a store transaction when the store provides one. Services call
// this themselves so direct (CLI / task) invocations are as safe as HTTP paths.
function withTransaction(store, fn) {
  if (store && typeof store.transaction === "function") {
    return store.transaction(fn);
  }
  return fn();
}

// A binding expiry is configuration data, not free text. Normalizing it at the
// write boundary is what keeps `Date.parse(...)` from producing NaN later:
// every comparison against NaN is false, so an unreadable value would read as
// "never expires" at exactly the place that is supposed to enforce the expiry.
function normalizeBindingExpiry(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      "binding expiresAt must be a valid ISO-8601 timestamp"
    );
  }
  return new Date(Date.parse(value)).toISOString();
}

// Fail closed: a binding whose stored expiry cannot be parsed is not evidence
// that the binding is still valid.
function bindingIsExpired(binding, nowMs = Date.now()) {
  if (!binding || !binding.expiresAt) return false;
  const at = Date.parse(binding.expiresAt);
  if (!Number.isFinite(at)) return true;
  return at < nowMs;
}

function maskSensitive(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map(maskSensitive);
  }
  const sensitiveRegex = /pass|secret|token|key|connection/i;
  const result = {};
  for (const [k, v] of Object.entries(obj)) {
    if (sensitiveRegex.test(k)) {
      result[k] = "[REDACTED]";
    } else if (v && typeof v === "object") {
      result[k] = maskSensitive(v);
    } else {
      result[k] = v;
    }
  }
  return result;
}

async function recordAudit(store, actor, action, targetType, targetId, summary, details = {}) {
  if (store && store.auditEvents) {
    await store.auditEvents.create({
      actor,
      action,
      targetType,
      targetId,
      summary,
      details: maskSensitive(details)
    });
  }
}

function auditActor(actor, fallback = null) {
  if (actor && (actor.id || actor.actorId)) {
    return {
      id: actor.id || actor.actorId,
      roles: actor.roles || [],
      team: actor.team || null
    };
  }
  if (fallback && (fallback.id || fallback.actorId)) {
    return {
      id: fallback.id || fallback.actorId,
      roles: fallback.roles || [],
      team: fallback.team || null
    };
  }
  return { id: "system", roles: [] };
}

function hasRole(actor, role) {
  return Array.isArray(actor?.roles) && actor.roles.includes(role);
}

function hasAnyRole(actor, roles) {
  return Array.isArray(actor?.roles) && roles.some((r) => actor.roles.includes(r));
}

// Resource scope for API ownership. Platform / API admins are unrestricted;
// developers and reviewers only see APIs owned by their own team or user.
// A missing team never matches, so production cannot fall back to cross-team.
function isApiVisibleToActor(api, actor) {
  if (!api || !actor) return false;
  if (hasAnyRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN])) return true;
  if (hasAnyRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER])) {
    if (api.ownerTeam && actor.team && api.ownerTeam === actor.team) return true;
    if (api.owner) {
      if (Array.isArray(api.owner)) {
        if (api.owner.includes(actor.id)) return true;
      } else if (api.owner === actor.id) {
        return true;
      }
    }
  }
  return false;
}

function checkRole(actor, allowedRoles, operationName = "operation") {
  if (!hasAnyRole(actor, allowedRoles)) {
    throw new KernelError(
      CODES.SQLAPI_FORBIDDEN,
      `Actor '${actor?.id}' lacks required role to perform ${operationName}; requires one of: ${allowedRoles.join(", ")}`
    );
  }
}

function authorizeApiAction(actor, api, action = "manage") {
  if (hasAnyRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN])) return;
  if (hasAnyRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.REVIEWER]) && isApiVisibleToActor(api, actor)) return;
  throw new KernelError(
    CODES.SQLAPI_FORBIDDEN,
    `Actor '${actor?.id}' is not authorized to ${action} API '${api?.id}' owned by team '${api?.ownerTeam || "unknown"}'`
  );
}

module.exports = {
  withTransaction,
  normalizeBindingExpiry,
  bindingIsExpired,
  maskSensitive,
  recordAudit,
  auditActor,
  hasRole,
  hasAnyRole,
  isApiVisibleToActor,
  checkRole,
  authorizeApiAction
};
