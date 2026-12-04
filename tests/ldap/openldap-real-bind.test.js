"use strict";

// Real directory bind (roadmap Phase 3 acceptance, review-05 §4).
//
// Every other LDAP test in this repository runs the provider against a scripted
// ldapts client or a protocol fixture, and says so. This suite is the one that
// talks to a real LDAP server: it builds a directory over LDAP itself (so the
// entries, the group membership and the account statuses are the server's, not
// a fixture's), then drives the provider's real `authenticate` and its real
// group read against it.
//
//   * A correct password binds; a wrong password is refused.
//   * An unknown user is refused rather than guessed at; an empty password never
//     reaches the directory, because an LDAP bind with an empty password is an
//     anonymous bind that would otherwise succeed.
//   * A directory change is a role change: adding a group membership to the
//     entry changes the groups the next sign-in reports, and the role map turns
//     those into a different role.
//   * A username carrying LDAP filter syntax is escaped: it matches no entry,
//     and in particular it cannot widen a search to somebody else's entry.
//
// TWO DIRECTORY MODES, and the suite never skips:
//
//   * external (the CI job): when DATAAPI_TEST_LDAP_URL and its four companions
//     are set, this suite talks to the real OpenLDAP container. That run is the
//     roadmap's gate, and `verification.liveVerification` in
//     src/server/auth/providers/ldap.js may only flip after it is green.
//   * in-process (the default): with no variables set, the suite starts the
//     LDAPS directory in tests/fixtures/ldap/in-process-directory.js on an
//     ephemeral loopback port and runs the same assertions against it.
//
// The in-process mode is a real LDAP server and a real certificate, so bind
// refusal, search scope, filter matching and group modification are the
// server's own answers — but it is NOT OpenLDAP: it does not exercise
// OpenLDAP's schema, ACLs or its own TLS stack. That is why it runs the gate
// without being the gate, and why the report records which mode ran. A
// half-configured external directory (some variables set, some missing) is a
// failure, never a silent fall back to in-process.
//
// Required environment for external mode (the CI job sets all five):
//   DATAAPI_TEST_LDAP_URL            ldaps://localhost:1636
//   DATAAPI_TEST_LDAP_ADMIN_DN       the directory's administrator entry
//   DATAAPI_TEST_LDAP_ADMIN_PASSWORD its password
//   DATAAPI_TEST_LDAP_BASE_DN        the suffix the directory was created with
//   DATAAPI_TEST_LDAP_CA_FILE        PEM file signing the server certificate
//
// It is deliberately matched by neither database runner (`scripts/lib/
// test-selection.js`, guarded by tests/test-runner-selection/selection.test.js)
// and is invoked by name, because neither runner provides a directory.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { Client, Change, Attribute } = require("ldapts");
const { createIdentityProvider } = require("../../src/server/auth/providers");
const { createRoleMap } = require("../../src/server/auth/role-map");
const { ROLES } = require("../../src/kernel/roles");
const directory = require("../fixtures/ldap/openldap-directory");
const { startDirectory } = require("../fixtures/ldap/in-process-directory");

const ENV_KEYS = directory.ENV_KEYS;

// 60 attempts two seconds apart: a container that is still importing its schema
// has to produce a clear failure rather than a hang, and a directory that never
// answers must not be reported as a pass.
const READY_ATTEMPTS = 60;
const READY_DELAY_MS = 2000;

const ENTRY_MISSING = 32;
const ENTRY_EXISTS = 68;

// The certificate the in-process directory serves. It is the checked-in MySQL
// TLS fixture — CN=localhost, SAN DNS:localhost, signed by its own ca.pem — so
// in-process mode verifies a real chain with the same client settings as
// external mode, and no new key material enters the repository.
const TLS = path.join(__dirname, "..", "fixtures", "mysql", "tls");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function externalSettings() {
  const missing = Object.values(ENV_KEYS).filter((name) => !process.env[name] || process.env[name].trim() === "");
  if (missing.length === 0) {
    return {
      mode: "external",
      url: process.env[ENV_KEYS.url],
      adminDn: process.env[ENV_KEYS.adminDn],
      adminPassword: process.env[ENV_KEYS.adminPassword],
      baseDn: process.env[ENV_KEYS.baseDn],
      ca: fs.readFileSync(path.resolve(process.env[ENV_KEYS.caFile]), "utf8")
    };
  }
  const present = Object.values(ENV_KEYS).filter((name) => process.env[name] && process.env[name].trim() !== "");
  if (present.length > 0) {
    // Half a directory is a misconfiguration, not a reason to start another
    // one: falling back here would hide a CI job that lost one variable.
    assert.fail(
      "the LDAP environment is incomplete: set all five or none. Present: " +
        present.join(", ") +
        "; missing: " +
        missing.join(", ") +
        "\nFalling back to the in-process directory would hide a misconfigured external run."
    );
  }
  return null;
}

/** The in-process directory, described so a run says which mode it proved. */
async function inProcessSettings() {
  const server = await startDirectory({
    baseDn: "dc=dataapi,dc=test",
    adminDn: "cn=admin,dc=dataapi,dc=test",
    adminPassword: "in-process-directory-password",
    certificate: fs.readFileSync(path.join(TLS, "server-cert.pem"), "utf8"),
    key: fs.readFileSync(path.join(TLS, "server-key.pem"), "utf8")
  });
  return {
    mode: "in-process",
    server,
    url: server.url,
    adminDn: "cn=admin,dc=dataapi,dc=test",
    adminPassword: "in-process-directory-password",
    baseDn: "dc=dataapi,dc=test",
    ca: fs.readFileSync(path.join(TLS, "ca.pem"), "utf8")
  };
}

const CONNECTION = { value: null };

function live() {
  assert.ok(CONNECTION.value, "the directory connection was never established");
  return CONNECTION.value;
}

function clientFor(connection, timeout) {
  return new Client({
    url: connection.url,
    connectTimeout: 5000,
    timeout,
    tlsOptions: { ca: connection.ca, rejectUnauthorized: true }
  });
}

/** A real ldapts client, bound as the directory administrator. */
async function adminClient(connection) {
  const client = clientFor(connection, 10000);
  await client.bind(connection.adminDn, connection.adminPassword);
  return client;
}

function isCode(error, code) {
  return Boolean(error) && (error.code === code || Number(error.code) === code);
}

// "The entry is not there" is the one ignorable outcome of a clean-up call; any
// other failure must surface, or a broken directory would look like a seeded one.
async function tolerate(work, code) {
  try {
    await work();
    return true;
  } catch (error) {
    if (isCode(error, code)) return false;
    throw error;
  }
}

/** Depth of a DN in RDNs. None of the DNs this suite writes escapes a comma. */
function rdnDepth(dn) {
  return String(dn).split(",").length;
}

/**
 * Removes everything under the fixture's test entry, deepest first. A subtree
 * delete is not portable (the control that exists is Active Directory's, and
 * OpenLDAP does not implement it), so the order is explicit: children before
 * parents, and the test entry itself kept.
 */
async function resetTestEntry(client, connection) {
  const root = directory.testRoot(connection.baseDn);
  const { searchEntries } = await client.search(root, {
    scope: "sub",
    filter: "(objectClass=*)",
    attributes: ["objectClass"]
  });
  const rootKey = root.trim().toLowerCase();
  const doomed = searchEntries
    .map((entry) => String(entry.dn))
    .filter((dn) => dn.trim().toLowerCase() !== rootKey)
    .sort((a, b) => rdnDepth(b) - rdnDepth(a));
  for (const dn of doomed) {
    await tolerate(() => client.del(dn), ENTRY_MISSING);
  }
}

/**
 * The directory this suite needs, created through LDAP. It is written by the
 * administrator bind rather than bootstrapped into the image, because that is
 * also how the suite changes a group membership later: one mechanism, and the
 * same one an operator uses.
 */
async function seedDirectory(connection) {
  const client = await adminClient(connection);
  try {
    await tolerate(() => client.add(directory.testRoot(connection.baseDn), directory.TEST_ROOT_ATTRIBUTES), ENTRY_EXISTS);
    await resetTestEntry(client, connection);
    const organizationalUnit = { objectClass: ["top", "organizationalUnit"] };
    await client.add(directory.peopleOu(connection.baseDn), { ...organizationalUnit, ou: directory.PEOPLE_OU });
    await client.add(directory.groupsOu(connection.baseDn), { ...organizationalUnit, ou: directory.GROUPS_OU });
    for (const user of directory.USERS) {
      await client.add(directory.userDn(connection.baseDn, user.uid), directory.userEntry(user));
    }
    for (const group of directory.GROUPS) {
      await client.add(directory.groupDn(connection.baseDn, group.cn), {
        objectClass: ["top", "groupOfNames"],
        cn: group.cn,
        member: [directory.userDn(connection.baseDn, group.member)]
      });
    }
  } finally {
    await client.unbind();
  }
}

async function modifyMembership(connection, cn, dn, operation) {
  const client = await adminClient(connection);
  try {
    await client.modify(directory.groupDn(connection.baseDn, cn), [
      new Change({ operation, modification: new Attribute({ type: "member", values: [dn] }) })
    ]);
  } finally {
    await client.unbind();
  }
}

const ROLE_MAP = createRoleMap({ rules: directory.ROLE_RULES.map((rule) => ({ ...rule, roles: [...rule.roles] })) });

function provider(connection) {
  return createIdentityProvider(directory.providerConfig(connection));
}

function expectCode(code) {
  return (error) => {
    assert.equal(error && error.code, code, `expected ${code}, got ${error && error.code}: ${error && error.message}`);
    return true;
  };
}

/**
 * Waits for the directory to answer a real administrator bind over verified
 * TLS. Readiness is asserted with the same client, certificate and bind the
 * tests use: a TCP probe, or one that skips verification, would report ready
 * for a directory this suite still could not talk to.
 */
async function waitForDirectory(connection) {
  let lastError = null;
  for (let attempt = 1; attempt <= READY_ATTEMPTS; attempt += 1) {
    let client;
    try {
      client = clientFor(connection, 5000);
      await client.bind(connection.adminDn, connection.adminPassword);
      await client.unbind();
      return;
    } catch (error) {
      lastError = error;
      if (client) await client.unbind().catch(() => {});
      if (attempt < READY_ATTEMPTS) await sleep(READY_DELAY_MS);
    }
  }
  assert.fail(
    "the directory at " +
      connection.url +
      " never accepted an administrator bind within " +
      (READY_ATTEMPTS * READY_DELAY_MS) / 1000 +
      "s; last failure: " +
      (lastError && lastError.message)
  );
}

test.before(async () => {
  const connection = externalSettings() || (await inProcessSettings());
  await waitForDirectory(connection);
  // Each test below re-seeds the test entry from scratch, so the connection is
  // resolved once, here, and a directory that never answers is reported as one
  // clear failure rather than as three unrelated ones.
  CONNECTION.value = connection;
  // Recorded, not decoration: the external run is the gate and the in-process
  // run is the portable one, and a report that does not say which ran would let
  // the weaker one be read as the stronger.
  console.log(`[ldap-real-bind] directory mode: ${connection.mode} (${connection.url})`);
});

test.after(async () => {
  if (CONNECTION.value && CONNECTION.value.server) await CONNECTION.value.server.close();
});

test("a real directory bind authenticates the right password and refuses the wrong one", async () => {
  const connection = live();
  await seedDirectory(connection);
  const ldap = provider(connection);

  const alice = await ldap.authenticate({ username: "alice", password: directory.PASSWORD });
  assert.equal(alice.providerId, "corp-ldap");
  assert.equal(alice.providerType, "ldap");
  assert.equal(alice.tenant, "corp");
  assert.equal(alice.externalId, "1001", "the identity is the directory's own attribute, not the username");
  assert.equal(alice.externalIdType, "employeeNumber");
  assert.equal(alice.displayName, "alice Example");
  assert.equal(alice.email, "alice@dataapi.test");
  assert.equal(alice.status, "active");
  assert.deepEqual(alice.groups, ["dataapi-reviewers"]);

  // A wrong password is refused by the directory itself, not by a check here:
  // the provider binds the user's own entry with the supplied password.
  await assert.rejects(() => ldap.authenticate({ username: "alice", password: `${directory.PASSWORD}-wrong` }), expectCode("AUTH_PROVIDER_CREDENTIALS_INVALID"));
  // An unknown login searches to nothing, so no bind is ever attempted and the
  // failure is "no entry matched" rather than a guess at a similar one.
  await assert.rejects(() => ldap.authenticate({ username: "nobody-at-all", password: directory.PASSWORD }), expectCode("AUTH_PROVIDER_USER_NOT_FOUND"));
  // The disabled account is refused with the password it really has: the status
  // is the server's attribute value, not an assumption from the configuration.
  await assert.rejects(() => ldap.authenticate({ username: "carol", password: directory.PASSWORD }), expectCode("AUTH_PROVIDER_IDENTITY_DISABLED"));
  // An empty password never reaches the directory: an LDAP bind with an empty
  // password is an anonymous bind, which most directories answer with success.
  await assert.rejects(() => ldap.authenticate({ username: "alice", password: "" }), expectCode("AUTH_PROVIDER_CREDENTIALS_INVALID"));
});

test("a group membership change in the directory is a role change on the next sign-in", async () => {
  const connection = live();
  await seedDirectory(connection);
  const ldap = provider(connection);
  const bob = directory.userDn(connection.baseDn, "bob");

  const before = await ldap.authenticate({ username: "bob", password: directory.PASSWORD });
  assert.deepEqual(before.groups, ["dataapi-ops"]);
  assert.deepEqual(ROLE_MAP.resolve(before.groups).roles, [ROLES.DEVELOPER_OWNER]);

  // The same identity read is used on the sync path as on the sign-in path, and
  // it is keyed by the directory's own attribute rather than by the username.
  assert.deepEqual(await ldap.fetchGroups({ externalId: "1002", externalIdType: "employeeNumber" }), before.groups);

  // The directory changes; nothing in this process is reconfigured or restarted.
  await modifyMembership(connection, "dataapi-reviewers", bob, "add");

  const after = await ldap.authenticate({ username: "bob", password: directory.PASSWORD });
  assert.equal(after.externalId, before.externalId, "a group change does not change the identity");
  assert.deepEqual(after.groups, ["dataapi-ops", "dataapi-reviewers"]);
  const resolved = ROLE_MAP.resolve(after.groups);
  assert.ok(resolved.roles.includes(ROLES.REVIEWER), "the new membership grants the reviewer role");
  assert.ok(resolved.roles.includes(ROLES.DEVELOPER_OWNER), "the existing membership is not lost");

  // The sync path sees the same change, so a permission refresh does not wait
  // for the next sign-in.
  assert.deepEqual(await ldap.fetchGroups({ externalId: "1002", externalIdType: "employeeNumber" }), after.groups);

  // Removing it again takes the role away: the mapping follows the directory in
  // both directions rather than accumulating what was once granted.
  await modifyMembership(connection, "dataapi-reviewers", bob, "delete");
  const reverted = await ldap.authenticate({ username: "bob", password: directory.PASSWORD });
  assert.deepEqual(reverted.groups, ["dataapi-ops"]);
  assert.equal(ROLE_MAP.resolve(reverted.groups).roles.includes(ROLES.REVIEWER), false);
});

test("a username carrying LDAP filter syntax is escaped and selects nothing", async (t) => {
  const connection = live();
  await seedDirectory(connection);
  const ldap = provider(connection);

  // The control: the plain username with its own password authenticates, so
  // every refusal below is about the injected value and not about the directory
  // or the login being shut.
  assert.equal((await ldap.authenticate({ username: "alice", password: directory.PASSWORD })).externalId, "1001");

  // Each value would select alice's entry, select both alice's and alice2's, or
  // make the filter malformed, if the username were pasted into the search
  // filter unescaped. Escaped, each is an exact match for a username that does
  // not exist — so the required outcome is USER_NOT_FOUND rather than merely
  // "some failure": a malformed filter and an ambiguous match are errors too,
  // and either would mean the escaping is not happening.
  for (const username of directory.INJECTED_USERNAMES) {
    await assert.rejects(() => ldap.authenticate({ username, password: directory.PASSWORD }), expectCode("AUTH_PROVIDER_USER_NOT_FOUND"));
  }

  // The group read takes a DN, and the DN is the directory's own: a membership
  // added for alice is visible on the next sign-in without any caller-supplied
  // string reaching a filter, which is what makes the group search safe.
  const alice = directory.userDn(connection.baseDn, "alice");
  await modifyMembership(connection, "dataapi-ops", alice, "add");
  t.after(() => modifyMembership(connection, "dataapi-ops", alice, "delete").catch(() => {}));
  assert.deepEqual((await ldap.authenticate({ username: "alice", password: directory.PASSWORD })).groups, ["dataapi-ops", "dataapi-reviewers"]);
});
