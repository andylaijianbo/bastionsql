"use strict";

// Unified authorization table (R207-18).
//
// Permission checks used to be written inline in each route. That makes it easy
// for one route to forget a boundary (an environment, a team, the zero-role
// case) and hard to state the intended scope of a role. This module is the
// single place where an action's required roles and its scope are declared:
//
//   scope "global"  - a system-wide capability (platform-admin / api-admin).
//                     api-admin is deliberately global because it administers
//                     API assets and datasources across teams; ADR-0037 records
//                     that decision and its contract.
//   scope "team"    - the actor must be a member of the resource's team.
//   scope "self"    - the actor may only act on their own resource.
//
// `authorize()` fails closed: an unknown action, an actor with no roles, or a
// team-scoped action without a matching team is denied.

const { ROLES } = require("../../kernel/roles");

export type AuthorizationScope = "global" | "team" | "self";

export type ActionPolicyEntry = {
  readonly roles: readonly string[];
  readonly scope: AuthorizationScope;
};

export type AuthorizationActor = {
  id?: string | null;
  actorId?: string | null;
  roles?: readonly string[] | null;
  team?: string | null;
};

export type AuthorizationResource = {
  team?: string | null;
  environment?: string | null;
  actorId?: string | null;
  ownerId?: string | null;
};

export type AuthorizationDecision = {
  allowed: boolean;
  reason: string | null;
  scope?: AuthorizationScope;
  required?: string[];
};

const TEAM_SCOPED_ROLES: ReadonlySet<string> = new Set([ROLES.DEVELOPER_OWNER, ROLES.REVIEWER]);

const ACTIONS: Readonly<Record<string, ActionPolicyEntry>> = Object.freeze({
  // Read-only operational surfaces.
  "audit.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.AUDITOR], scope: "global" },
  "audit.chain.verify": { roles: [ROLES.PLATFORM_ADMIN, ROLES.AUDITOR], scope: "global" },
  "keys.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.AUDITOR], scope: "global" },
  "settings.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.AUDITOR], scope: "global" },
  // Consumption records: a developer reads their own team's APIs, which the
  // route narrows per API; the action itself is the same set the list endpoint
  // has always enforced.
  "invocations.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER], scope: "global" },
  "notifications.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.AUDITOR], scope: "global" },
  "jobs.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.AUDITOR], scope: "global" },
  // Triggering a scheduled job is not a read: an identity sync can deactivate
  // accounts and a notification dispatch sends real messages. It is therefore
  // reserved for platform-admin — deliberately narrower than jobs.read, which
  // an auditor also holds.
  "jobs.run": { roles: [ROLES.PLATFORM_ADMIN], scope: "global" },
  "system.health.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.AUDITOR], scope: "global" },
  "metrics.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.AUDITOR], scope: "global" },
  // Whether spans leave this process is deployment state an auditor has to be
  // able to read (ADR-0024: the UI may only show what the server enforces).
  "tracing.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.AUDITOR], scope: "global" },
  // Writes.
  "keys.rotate": { roles: [ROLES.PLATFORM_ADMIN], scope: "global" },
  "governance.policy.read": { roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.AUDITOR], scope: "global" },
  // Candidate lifecycle and debug execution. A developer owns their team's APIs,
  // a reviewer its approvals, and api-admin/platform-admin the whole asset set.
  "candidate.propose": { roles: [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], scope: "team" },
  "candidate.review": { roles: [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], scope: "team" },
  "candidate.activate": {
    roles: [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN],
    scope: "team"
  },
  "release.rollback": { roles: [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], scope: "team" },
  "api.debug": { roles: [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], scope: "team" },
  // Management administration surfaces.
  "consumers.manage": { roles: [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], scope: "global" },
  "credentials.manage": { roles: [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], scope: "global" },
  "bindings.manage": { roles: [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], scope: "global" },
  "accounts.manage": { roles: [ROLES.PLATFORM_ADMIN], scope: "global" },
  "tokens.read": {
    roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
    scope: "self"
  },
  "tokens.manage": {
    roles: [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER],
    scope: "self"
  },
  "datasources.manage": { roles: [ROLES.PLATFORM_ADMIN], scope: "global" }
});

function hasRole(actor: AuthorizationActor | null | undefined, role: string): boolean {
  if (!actor || !Array.isArray(actor.roles)) return false;
  return actor.roles.includes(role);
}

function isPlatformAdmin(actor: AuthorizationActor | null | undefined): boolean {
  return hasRole(actor, ROLES.PLATFORM_ADMIN);
}

function isApiAdmin(actor: AuthorizationActor | null | undefined): boolean {
  return hasRole(actor, ROLES.API_ADMIN);
}

/**
 * Decide whether `actor` may perform `action` on `resource`.
 *
 * `resource` may carry `team` and, for environment-bound actions, `environment`.
 * Nothing about the caller's identity is inferred from the request body: the
 * actor must have been resolved from a real credential first.
 */
function authorize(
  actor: AuthorizationActor | null | undefined,
  action: string,
  resource: AuthorizationResource = {}
): AuthorizationDecision {
  const entry = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : undefined;
  if (!entry) return { allowed: false, reason: "unknown-action" };
  if (!actor || !actor.id) return { allowed: false, reason: "unauthenticated" };
  const roles = Array.isArray(actor.roles) ? actor.roles : [];
  if (roles.length === 0) return { allowed: false, reason: "no-roles" };
  const holdsRole = entry.roles.some((role) => roles.includes(role));
  if (!holdsRole) return { allowed: false, reason: "missing-role", required: entry.roles.slice() };
  if (entry.scope === "global" || isPlatformAdmin(actor) || isApiAdmin(actor)) {
    return { allowed: true, reason: null, scope: entry.scope };
  }
  if (entry.scope === "self") {
    const selfId = resource.actorId || resource.ownerId || null;
    if (selfId && String(selfId) !== String(actor.id)) return { allowed: false, reason: "not-owner" };
    return { allowed: true, reason: null, scope: entry.scope };
  }
  // team scope
  const team = resource.team || null;
  if (!team) return { allowed: false, reason: "resource-team-unknown" };
  if (!actor.team) return { allowed: false, reason: "actor-team-unknown" };
  if (actor.team !== team) return { allowed: false, reason: "cross-team" };
  return { allowed: true, reason: null, scope: entry.scope };
}

/** Read-only view of the table (no secrets, no runtime state). */
function describeActions(): Array<{ action: string; roles: string[]; scope: AuthorizationScope }> {
  return Object.entries(ACTIONS).map(([action, entry]) => ({
    action,
    roles: entry.roles.slice(),
    scope: entry.scope
  }));
}

module.exports = { ACTIONS, TEAM_SCOPED_ROLES, authorize, describeActions, hasRole, isApiAdmin, isPlatformAdmin };
