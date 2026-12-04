"use strict";

// The directory the real-bind suite builds, and the configuration it drives the
// provider with (review-05 §4, roadmap Phase 3 acceptance).
//
// It lives here, apart from the suite, so that what CAN be checked without a
// container engine IS checked: `tests/server/ldap-openldap-fixture.test.js`
// proves this configuration is one the real provider accepts, that the identity
// attribute is not the username and has no fallback, and that the injection
// list still contains the values that tell a working escape apart from a
// missing one. What remains unverifiable in an environment without a container
// engine is the directory itself — nothing else about this suite is asserted
// on faith.
//
// No directory is started from this module, and no environment variable is read
// by it: it is data and configuration only.

// The variables the suite requires before it will look at a directory at all.
// They live in the fixture, not in the suite, so the CI job and the suite
// cannot drift apart: `tests/deploy/workflow-syntax.test.js` asserts the
// `openldap` job sets exactly these, and the suite refuses to run without them.
const ENV_KEYS = Object.freeze({
  url: "DATAAPI_TEST_LDAP_URL",
  adminDn: "DATAAPI_TEST_LDAP_ADMIN_DN",
  adminPassword: "DATAAPI_TEST_LDAP_ADMIN_PASSWORD",
  baseDn: "DATAAPI_TEST_LDAP_BASE_DN",
  caFile: "DATAAPI_TEST_LDAP_CA_FILE"
});

const PASSWORD = "Directory-Test-Password-1";

// Everything the suite writes lives under one entry of its own, so the reset
// between tests can never reach the directory's administrator or its schema.
const TEST_ROOT_RDN = "ou=openldap-real-bind";
const TEST_ROOT_ATTRIBUTES = Object.freeze({ objectClass: ["top", "organizationalUnit"], ou: "openldap-real-bind" });
const PEOPLE_OU = "people";
const GROUPS_OU = "groups";

// employeeNumber rather than the directory's binary entryUUID: a real AD
// deployment configures objectGUID with identityEncoding 'guid-hex' and that
// path has its own tests. Keeping this directory to string attributes is what
// keeps this suite about protocol behaviour.
const IDENTITY_ATTRIBUTE = "employeeNumber";

// `alice2` is not decoration: it is what makes `alice*` discriminate. Unescaped,
// `(uid=alice*)` matches two entries and the provider reports AMBIGUOUS_USER;
// escaped, it is an exact match for a username that does not exist. The suite
// requires USER_NOT_FOUND, so this second entry is what proves the escaping
// happened rather than some other failure having occurred.
const USERS = Object.freeze([
  Object.freeze({ uid: "alice", number: "1001", status: "active" }),
  Object.freeze({ uid: "alice2", number: "1004", status: "active" }),
  Object.freeze({ uid: "bob", number: "1002", status: "active" }),
  Object.freeze({ uid: "carol", number: "1003", status: "disabled" })
]);

// groupOfNames requires at least one member, so each group starts with one and
// is mutated later rather than created empty.
const GROUPS = Object.freeze([
  Object.freeze({ cn: "dataapi-reviewers", member: "alice" }),
  Object.freeze({ cn: "dataapi-ops", member: "bob" })
]);

const ROLES_FOR_GROUPS = Object.freeze({ "dataapi-reviewers": "reviewer", "dataapi-ops": "developer-owner" });

const ROLE_RULES = Object.freeze([
  Object.freeze({ group: "dataapi-reviewers", roles: ["reviewer"], team: "data-platform" }),
  Object.freeze({ group: "dataapi-ops", roles: ["developer-owner"], team: "data-platform" })
]);

// Each value would select alice's entry, select both alice's and alice2's, or
// make the filter malformed, if the username were pasted into the search filter
// unescaped. Escaped, each is an exact match for a username that does not
// exist, so the required outcome is USER_NOT_FOUND — not merely "some failure",
// because a malformed filter and an ambiguous match are both errors too.
const INJECTED_USERNAMES = Object.freeze([
  "*",
  "alice*",
  "alice)(|(uid=*",
  "*)(uid=alice",
  "alice)(uid=alice",
  "*)(employeeNumber=1001",
  "alice)(|(objectClass=*",
  "alice\\"
]);

function testRoot(baseDn) {
  return `${TEST_ROOT_RDN},${baseDn}`;
}
function peopleOu(baseDn) {
  return `ou=${PEOPLE_OU},${testRoot(baseDn)}`;
}
function groupsOu(baseDn) {
  return `ou=${GROUPS_OU},${testRoot(baseDn)}`;
}
function userDn(baseDn, uid) {
  return `uid=${uid},${peopleOu(baseDn)}`;
}
function groupDn(baseDn, cn) {
  return `cn=${cn},${groupsOu(baseDn)}`;
}

/**
 * The provider configuration a deployment would write: a service account binds
 * to search, the user's own entry binds to authenticate, the immutable identity
 * is an attribute that is not the username, and the groups come from a real
 * group search.
 */
function providerConfig(connection) {
  return {
    providerId: "corp-ldap",
    type: "ldap",
    tenant: "corp",
    url: connection.url,
    tls: { ca: connection.ca },
    searchBase: peopleOu(connection.baseDn),
    usernameAttribute: "uid",
    identityAttribute: IDENTITY_ATTRIBUTE,
    identityEncoding: "string",
    displayNameAttribute: "displayName",
    emailAttribute: "mail",
    bindDn: connection.adminDn,
    bindPassword: connection.adminPassword,
    status: { mode: "attribute", attribute: "employeeType", enabledValues: ["active"], disabledValues: ["disabled"] },
    groups: {
      mode: "search",
      searchBase: groupsOu(connection.baseDn),
      memberAttribute: "member",
      groupIdentifierAttribute: "cn"
    }
  };
}

/** The ldapts entry attributes for one fixture user. */
function userEntry(user) {
  return {
    objectClass: ["top", "inetOrgPerson"],
    cn: `${user.uid} Example`,
    sn: "Example",
    uid: user.uid,
    displayName: `${user.uid} Example`,
    [IDENTITY_ATTRIBUTE]: user.number,
    employeeType: user.status,
    mail: `${user.uid}@dataapi.test`,
    userPassword: PASSWORD
  };
}

module.exports = {
  ENV_KEYS,
  GROUPS,
  GROUPS_OU,
  IDENTITY_ATTRIBUTE,
  INJECTED_USERNAMES,
  PASSWORD,
  PEOPLE_OU,
  ROLE_RULES,
  ROLES_FOR_GROUPS,
  TEST_ROOT_ATTRIBUTES,
  TEST_ROOT_RDN,
  USERS,
  groupDn,
  groupsOu,
  peopleOu,
  providerConfig,
  testRoot,
  userDn,
  userEntry
};
