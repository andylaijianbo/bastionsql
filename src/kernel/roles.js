const ROLES = {
  DEVELOPER_OWNER: "developer-owner",
  REVIEWER: "reviewer",
  API_ADMIN: "api-admin",
  PLATFORM_ADMIN: "platform-admin"
};

const ROLE_LABELS = {
  [ROLES.DEVELOPER_OWNER]: "Developer Owner",
  [ROLES.REVIEWER]: "Reviewer",
  [ROLES.API_ADMIN]: "API Administrator",
  [ROLES.PLATFORM_ADMIN]: "Platform Administrator"
};

const VALID_ROLES = Object.values(ROLES);

module.exports = { ROLES, ROLE_LABELS, VALID_ROLES };
