"use strict";

/**
 * Contract tests for src/server/auth/role-map.js (review-05 §1/§3, review-12 B,
 * review-34).
 *
 * The role map is configuration, not code: unknown roles, duplicate rules,
 * missing team scopes and unknown fields are rejected at load time, and a
 * just-in-time user with no matching rule gets zero roles.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createRoleMap } = require("../../src/server/auth/role-map");
const { AuthProviderError, ERROR_CODES } = require("../../src/server/auth/providers");

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthProviderError, `expected AuthProviderError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

const baseRules = [
  { group: "cn=dataapi-reviewers,ou=groups,dc=corp,dc=example", roles: ["reviewer"], team: "platform" },
  { group: "developers", roles: ["developer-owner"], team: "data-platform" }
];

describe("role map configuration validation", () => {
  test("unknown roles are rejected", () => {
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: ["super-user"], team: "t" }] }),
      assertCode(ERROR_CODES.ROLE_MAP_UNKNOWN_ROLE)
    );
  });

  test("platform-admin cannot be granted from an external group by default", () => {
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: ["platform-admin"], team: "t" }] }),
      assertCode(ERROR_CODES.ROLE_MAP_PLATFORM_ADMIN_FORBIDDEN)
    );
    assert.doesNotThrow(() =>
      createRoleMap({ rules: [{ group: "g", roles: ["platform-admin"], team: "t" }], allowPlatformAdmin: true })
    );
  });

  test("duplicate group rules are rejected", () => {
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: ["reviewer"], team: "a" }, { group: "g", roles: ["api-admin"], team: "b" }] }),
      assertCode(ERROR_CODES.ROLE_MAP_DUPLICATE_RULE)
    );
  });

  test("a rule without a team scope is rejected", () => {
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: ["reviewer"] }] }),
      assertCode(ERROR_CODES.ROLE_MAP_MISSING_TEAM)
    );
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: ["reviewer"], team: "  " }] }),
      assertCode(ERROR_CODES.ROLE_MAP_MISSING_TEAM)
    );
  });

  test("empty role lists and empty groups are rejected", () => {
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: [], team: "t" }] }),
      assertCode(ERROR_CODES.ROLE_MAP_INVALID_RULE)
    );
    assert.throws(
      () => createRoleMap({ rules: [{ group: "", roles: ["reviewer"], team: "t" }] }),
      assertCode(ERROR_CODES.ROLE_MAP_INVALID_RULE)
    );
  });

  test("unknown fields in a rule are rejected", () => {
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: ["reviewer"], team: "t", display: "Guess" }] }),
      assertCode(ERROR_CODES.ROLE_MAP_UNKNOWN_FIELD)
    );
  });

  test("roles not in the deployment's allow-list can be opted in explicitly", () => {
    assert.throws(
      () => createRoleMap({ rules: [{ group: "g", roles: ["compliance-reader"], team: "t" }] }),
      assertCode(ERROR_CODES.ROLE_MAP_UNKNOWN_ROLE)
    );
    const map = createRoleMap({
      rules: [{ group: "g", roles: ["compliance-reader"], team: "t" }],
      allowedRoles: ["reviewer", "compliance-reader"]
    });
    assert.deepEqual(map.resolve(["g"]).roles, ["compliance-reader"]);
  });
});

describe("role map resolution", () => {
  test("a just-in-time user with no matching rule gets no roles and no team", () => {
    const map = createRoleMap({ rules: baseRules });
    assert.deepEqual(map.resolve(["unknown-group"]), { roles: [], team: null, matchedGroups: [] });
    assert.deepEqual(map.resolve([]), { roles: [], team: null, matchedGroups: [] });
  });

  test("matching rules merge roles, dedupe and keep a single team", () => {
    const map = createRoleMap({
      rules: [
        { group: "g1", roles: ["reviewer"], team: "platform" },
        { group: "g2", roles: ["reviewer", "api-admin"], team: "platform" }
      ]
    });
    assert.deepEqual(map.resolve(["g1", "g2"]), {
      roles: ["api-admin", "reviewer"],
      team: "platform",
      matchedGroups: ["g1", "g2"]
    });
  });

  test("two matched rules with different teams fail closed", () => {
    const map = createRoleMap({
      rules: [
        { group: "g1", roles: ["reviewer"], team: "platform" },
        { group: "g2", roles: ["api-admin"], team: "other" }
      ]
    });
    assert.throws(() => map.resolve(["g1", "g2"]), assertCode(ERROR_CODES.ROLE_MAP_TEAM_CONFLICT));
  });

  test("resolution is deterministic and ignores non-string group values", () => {
    const map = createRoleMap({
      rules: [
        { group: "developers", roles: ["developer-owner"], team: "data-platform" },
        { group: "cn=dataapi-reviewers,ou=groups,dc=corp,dc=example", roles: ["reviewer"], team: "data-platform" }
      ]
    });
    const first = map.resolve(["developers", "cn=dataapi-reviewers,ou=groups,dc=corp,dc=example", 42, null]);
    const second = map.resolve(["developers", "cn=dataapi-reviewers,ou=groups,dc=corp,dc=example", 42, null]);
    assert.deepEqual(first, second);
    assert.deepEqual(first.roles, ["developer-owner", "reviewer"]);
    assert.equal(first.team, "data-platform");
  });

  test("configuration change is visible in the exposed summary, without secrets", () => {
    const map = createRoleMap({ rules: baseRules });
    const summary = map.describe();
    assert.equal(summary.ruleCount, 2);
    assert.match(summary.digest, /^[0-9a-f]{16}$/);
    assert.equal(JSON.stringify(summary).includes("dc=corp"), true);
  });
});
