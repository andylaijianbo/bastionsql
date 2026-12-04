"use strict";

// External-group to internal-role mapping (review-05 §1/§3, review-12 B,
// review-34).
//
// The mapping is configuration, not code, so it is validated strictly at load
// time: unknown roles, duplicate group rules, rules without a team scope and
// unknown fields are all rejected. A just-in-time user whose groups match
// nothing gets zero roles and no team; nothing is granted by default.
//
// platform-admin is a system scope, not a team role, so granting it from an
// external directory group requires an explicit opt-in.

const crypto = require("node:crypto");
const { VALID_ROLES } = require("../../kernel/roles");
const { ERROR_CODES, providerError } = require("./providers/errors");
const { isPlainObject, requireObject } = require("./providers/shared");

const RULE_FIELDS = new Set(["group", "roles", "team"]);
const CONFIG_FIELDS = new Set(["rules", "allowedRoles", "allowPlatformAdmin"]);
const PLATFORM_ADMIN = "platform-admin";

function roleMapError(code, message) {
  return providerError(code, message, { providerType: "role-map" });
}

function normalizeRule(rawRule, index, allowedRoles, allowPlatformAdmin) {
  if (!isPlainObject(rawRule)) {
    throw roleMapError(ERROR_CODES.ROLE_MAP_INVALID_RULE, "rules[" + index + "] must be an object");
  }
  for (const key of Object.keys(rawRule)) {
    if (!RULE_FIELDS.has(key)) {
      throw roleMapError(ERROR_CODES.ROLE_MAP_UNKNOWN_FIELD, "rules[" + index + "] has unknown field '" + key + "'");
    }
  }
  const group = rawRule.group;
  if (typeof group !== "string" || group.trim() === "") {
    throw roleMapError(ERROR_CODES.ROLE_MAP_INVALID_RULE, "rules[" + index + "].group must be a non-empty string");
  }
  if (!Array.isArray(rawRule.roles) || rawRule.roles.length === 0) {
    throw roleMapError(ERROR_CODES.ROLE_MAP_INVALID_RULE, "rules[" + index + "].roles must be a non-empty array");
  }
  const roles = [];
  for (const role of rawRule.roles) {
    if (typeof role !== "string" || role.trim() === "") {
      throw roleMapError(ERROR_CODES.ROLE_MAP_INVALID_RULE, "rules[" + index + "].roles must contain non-empty strings");
    }
    const normalized = role.trim();
    if (normalized === PLATFORM_ADMIN && !allowPlatformAdmin) {
      throw roleMapError(
        ERROR_CODES.ROLE_MAP_PLATFORM_ADMIN_FORBIDDEN,
        "platform-admin is a system scope and cannot be granted from an external group unless allowPlatformAdmin is enabled"
      );
    }
    if (!allowedRoles.includes(normalized)) {
      throw roleMapError(ERROR_CODES.ROLE_MAP_UNKNOWN_ROLE, "'" + normalized + "' is not a known role");
    }
    roles.push(normalized);
  }
  if (typeof rawRule.team !== "string" || rawRule.team.trim() === "") {
    throw roleMapError(ERROR_CODES.ROLE_MAP_MISSING_TEAM, "rules[" + index + "] must declare a team scope");
  }
  return Object.freeze({ group: group.trim(), roles: Object.freeze([...new Set(roles)].sort()), team: rawRule.team.trim() });
}

function createRoleMap(rawConfig, options = {}) {
  const config = requireObject(rawConfig === undefined ? {} : rawConfig, "role map config");
  for (const key of Object.keys(config)) {
    if (!CONFIG_FIELDS.has(key)) {
      throw roleMapError(ERROR_CODES.ROLE_MAP_UNKNOWN_FIELD, "role map config has unknown field '" + key + "'");
    }
  }
  const allowedRoles = options.allowedRoles || config.allowedRoles || VALID_ROLES;
  if (!Array.isArray(allowedRoles) || allowedRoles.some((role) => typeof role !== "string" || role.trim() === "")) {
    throw roleMapError(ERROR_CODES.ROLE_MAP_INVALID_CONFIG, "allowedRoles must be an array of non-empty strings");
  }
  if (config.allowPlatformAdmin !== undefined && typeof config.allowPlatformAdmin !== "boolean") {
    throw roleMapError(ERROR_CODES.ROLE_MAP_INVALID_CONFIG, "allowPlatformAdmin must be a boolean");
  }
  const allowPlatformAdmin = options.allowPlatformAdmin === true || config.allowPlatformAdmin === true;
  const rules = config.rules;
  if (!Array.isArray(rules)) {
    throw roleMapError(ERROR_CODES.ROLE_MAP_INVALID_CONFIG, "rules must be an array");
  }

  const seen = new Set();
  const normalizedRules = rules.map((rule, index) => {
    const normalized = normalizeRule(rule, index, allowedRoles, allowPlatformAdmin);
    const key = normalized.group.toLowerCase();
    if (seen.has(key)) {
      throw roleMapError(ERROR_CODES.ROLE_MAP_DUPLICATE_RULE, "group '" + normalized.group + "' is mapped more than once");
    }
    seen.add(key);
    return normalized;
  });

  return {
    rules: Object.freeze(normalizedRules.slice()),

    resolve(groups) {
      const members = (Array.isArray(groups) ? groups : []).filter((value) => typeof value === "string").map((value) => value.trim().toLowerCase());
      const matchedGroups = [];
      const roles = new Set();
      const teams = new Set();
      for (const rule of normalizedRules) {
        if (!members.includes(rule.group.toLowerCase())) continue;
        matchedGroups.push(rule.group);
        for (const role of rule.roles) roles.add(role);
        teams.add(rule.team);
      }
      if (teams.size > 1) {
        throw roleMapError(
          ERROR_CODES.ROLE_MAP_TEAM_CONFLICT,
          "matched rules assign different team scopes: " + [...teams].sort().join(", ")
        );
      }
      return {
        roles: [...roles].sort(),
        team: teams.size === 1 ? [...teams][0] : null,
        matchedGroups
      };
    },

    describe() {
      const roles = [...new Set(normalizedRules.flatMap((rule) => rule.roles))].sort();
      const teams = [...new Set(normalizedRules.map((rule) => rule.team))].sort();
      const digest = crypto
        .createHash("sha256")
        .update(JSON.stringify(normalizedRules.map((rule) => ({ group: rule.group.toLowerCase(), roles: rule.roles, team: rule.team }))))
        .digest("hex")
        .slice(0, 16);
      return {
        ruleCount: normalizedRules.length,
        roles,
        teams,
        digest,
        rules: normalizedRules.map((rule) => ({ group: rule.group, roles: rule.roles.slice(), team: rule.team }))
      };
    }
  };
}

module.exports = { PLATFORM_ADMIN, RULE_FIELDS, createRoleMap };
