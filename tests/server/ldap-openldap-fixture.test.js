"use strict";

// The half of the real-OpenLDAP suite that does not need a directory.
//
// `tests/ldap/openldap-real-bind.test.js` is the roadmap's real-bind gate, and
// it cannot run in an environment with no container engine. Its provider
// configuration, its identity/username separation, its injection list and its
// role rules can be checked anyway — so they are, here, against the shared
// fixture. What is left asserted on faith in this repository is the directory
// itself and nothing else (review-05 §4, roadmap Phase 3 acceptance).

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const directory = require("../fixtures/ldap/openldap-directory");
const { createIdentityProvider } = require("../../src/server/auth/providers");
const { createRoleMap } = require("../../src/server/auth/role-map");
const { VALID_ROLES } = require("../../src/kernel/roles");

const CONNECTION = {
  url: "ldaps://localhost:1636",
  adminDn: "cn=admin,dc=dataapi,dc=test",
  adminPassword: "fixture-password-placeholder",
  baseDn: "dc=dataapi,dc=test",
  ca: "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n"
};

test("the real-directory fixture's configuration is one the ldap provider accepts", () => {
  const provider = createIdentityProvider(directory.providerConfig(CONNECTION));
  assert.equal(provider.id, "corp-ldap");
  assert.equal(provider.type, "ldap");
  assert.equal(provider.tenant, "corp");
  assert.equal(provider.externalIdType, directory.IDENTITY_ATTRIBUTE);
  assert.deepEqual(provider.capabilities, { authenticate: true, groups: true, statusSync: true, protocol: "ldap" });
  // The suite that needs a container engine has not run, so the provider that
  // came out of it is not described here as live-verified. This assertion is
  // what makes "flip it only then" a checkable instruction rather than a note.
  assert.equal(provider.verification.liveVerification, "pending");
  assert.equal(provider.verification.simulated, true);
});

test("the fixture identifies users by an attribute that is not the username, and every user has one", () => {
  const config = directory.providerConfig(CONNECTION);
  assert.notEqual(config.identityAttribute.toLowerCase(), config.usernameAttribute.toLowerCase());
  assert.equal(config.identityEncoding, "string", "a binary identity encoding needs a binary directory attribute");
  assert.equal(config.searchBase, directory.peopleOu(CONNECTION.baseDn));
  assert.equal(config.groups.searchBase, directory.groupsOu(CONNECTION.baseDn));

  const numbers = directory.USERS.map((user) => user.number);
  assert.equal(new Set(numbers).size, numbers.length, "two users sharing an identity would make every lookup ambiguous");
  assert.equal(new Set(directory.USERS.map((user) => user.uid)).size, directory.USERS.length);
  for (const user of directory.USERS) {
    const entry = directory.userEntry(user);
    assert.deepEqual(entry[directory.IDENTITY_ATTRIBUTE], user.number, "each seeded entry carries exactly the identity it is looked up by");
  }
});

test("the injection list still tells a working escape apart from a missing one", () => {
  // "*" widens a filter to every entry; escaped, it matches nothing.
  assert.ok(directory.INJECTED_USERNAMES.includes("*"));
  // "alice*" is the discriminating case: unescaped it expands to a wildcard and
  // matches two entries, which the provider reports as AMBIGUOUS_USER. The
  // suite demands USER_NOT_FOUND, so the escape is what the outcome proves.
  assert.ok(directory.INJECTED_USERNAMES.includes("alice*"));
  assert.equal(
    directory.USERS.filter((user) => user.uid.startsWith("alice")).length,
    2,
    "the wildcard case needs a second uid that starts with the same string"
  );
  // A trailing backslash is malformed inside a filter and a literal once
  // escaped, so it discriminates an escape from no escape without needing a
  // second entry.
  assert.ok(directory.INJECTED_USERNAMES.includes("alice\\"));
  assert.ok(directory.INJECTED_USERNAMES.some((username) => username.includes("(") && username.includes(")")));
  // Every injected value is a username no entry has: that is what makes
  // "matched nothing" the only correct outcome.
  for (const username of directory.INJECTED_USERNAMES) {
    assert.equal(directory.USERS.some((user) => user.uid === username), false, `"${username}" unexpectedly exists`);
  }
});

test("the fixture's reset is scoped to its own entry and never reaches the administrator", () => {
  const root = directory.testRoot(CONNECTION.baseDn);
  assert.notEqual(root.toLowerCase(), CONNECTION.baseDn.toLowerCase(), "a reset at the directory suffix could delete the administrator");
  assert.ok(root.toLowerCase().endsWith("," + CONNECTION.baseDn.toLowerCase()));
  assert.equal(root, `${directory.TEST_ROOT_RDN},${CONNECTION.baseDn}`);
  // The administrator the suite binds with is a sibling of that entry, not a
  // child of it.
  assert.equal(CONNECTION.adminDn.toLowerCase().startsWith(root.toLowerCase() + ","), false);
  assert.ok(directory.userDn(CONNECTION.baseDn, "alice").endsWith("," + directory.peopleOu(CONNECTION.baseDn)));
  assert.ok(directory.groupDn(CONNECTION.baseDn, "dataapi-ops").endsWith("," + directory.groupsOu(CONNECTION.baseDn)));
});

test("the fixture's role rules map its own groups to real roles, with a team scope each", () => {
  const roleMap = createRoleMap({ rules: directory.ROLE_RULES.map((rule) => ({ ...rule, roles: [...rule.roles] })) });
  const byGroup = new Map(directory.ROLE_RULES.map((rule) => [rule.group, rule]));
  for (const group of directory.GROUPS) {
    const rule = byGroup.get(group.cn);
    assert.ok(rule, `group ${group.cn} has no role rule, so its membership could never change a role`);
    assert.deepEqual(rule.roles, [directory.ROLES_FOR_GROUPS[group.cn]]);
    assert.ok(VALID_ROLES.includes(rule.roles[0]), `${rule.roles[0]} is not a known role`);
    assert.equal(typeof rule.team, "string");
    assert.equal(roleMap.resolve([group.cn]).roles[0], rule.roles[0]);
  }
  // One group per rule: a rule that matches two fixture groups would make the
  // team scopes conflict at resolve time rather than at load time.
  assert.equal(new Set(directory.ROLE_RULES.map((rule) => rule.group)).size, directory.ROLE_RULES.length);
  assert.deepEqual(roleMap.resolve([]).roles, [], "no group membership grants nothing");
  assert.equal(roleMap.resolve(["dataapi-reviewers", "dataapi-ops"]).team, "data-platform");
});
