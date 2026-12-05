export type RoleName =
  | "developer-owner"
  | "reviewer"
  | "api-admin"
  | "platform-admin"
  | "auditor";

const ROLES = {
  DEVELOPER_OWNER: "developer-owner",
  REVIEWER: "reviewer",
  API_ADMIN: "api-admin",
  PLATFORM_ADMIN: "platform-admin",
  // Read-only compliance/audit role (review-05 §3.3, review-07 §2): an auditor
  // may read audit, job, health and settings state and nothing else. It never
  // holds a management write scope.
  AUDITOR: "auditor"
} as const;

const ROLE_LABELS: Record<RoleName, string> = {
  [ROLES.DEVELOPER_OWNER]: "Developer Owner",
  [ROLES.REVIEWER]: "Reviewer",
  [ROLES.API_ADMIN]: "API Administrator",
  [ROLES.PLATFORM_ADMIN]: "Platform Administrator",
  [ROLES.AUDITOR]: "Auditor (read-only)"
};

const VALID_ROLES: RoleName[] = Object.values(ROLES);

module.exports = { ROLES, ROLE_LABELS, VALID_ROLES };
