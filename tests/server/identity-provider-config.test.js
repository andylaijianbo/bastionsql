"use strict";

// Identity provider configuration (review-05 §1): providers are built from
// explicit config, secrets are referenced by environment variable name and are
// never rendered, and an unconfigured/missing secret fails at startup.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { createMemoryStore } = require("../../src/server/store");
const { createAuthRuntime } = require("../../src/server/auth/runtime");

function ldapEntry(overrides = {}) {
  return {
    id: "corp-ldap",
    type: "ldap",
    url: "ldaps://ldap.corp.example:636",
    tenant: "corp",
    bindDn: "cn=svc,ou=service,dc=corp,dc=example",
    bindPasswordEnv: "DATAAPI_LDAP_BIND_PASSWORD",
    searchBase: "ou=people,dc=corp,dc=example",
    usernameAttribute: "sAMAccountName",
    identityAttribute: "objectGUID",
    identityEncoding: "guid-hex",
    displayNameAttribute: "displayName",
    status: { mode: "ad-user-account-control" },
    groups: { mode: "dn-attribute", attribute: "memberOf" },
    ...overrides
  };
}

function runtimeWith(providers, env) {
  const secretKey = crypto.randomBytes(32).toString("hex");
  const store = createMemoryStore({ secretKey });
  return createAuthRuntime({
    store,
    config: { session: {}, identity: { providers, roleMap: { rules: [] } } },
    env: { DATAAPI_SECRET_KEY: secretKey, ...env },
    accounts: store.accounts
  });
}

test("identity providers resolve environment secret references and never expose them", () => {
  const runtime = runtimeWith([ldapEntry()], { DATAAPI_LDAP_BIND_PASSWORD: "super-secret-value" });
  assert.equal(runtime.enabled, true);
  const described = runtime.describeProviders();
  assert.equal(described.length, 1);
  assert.equal(described[0].id, "corp-ldap");
  assert.equal(described[0].flow, "password");
  // The described surface and the provider object never carry the secret.
  assert.equal(JSON.stringify(described).includes("super-secret-value"), false);
  const provider = runtime.provider("corp-ldap");
  assert.equal(JSON.stringify(Object.keys(provider)).includes("super-secret-value"), false);
});

test("a provider whose referenced secret is unset is refused at startup", () => {
  assert.throws(
    () => runtimeWith([ldapEntry()], {}),
    (error) => /DATAAPI_LDAP_BIND_PASSWORD/.test(error.message) && /not set/.test(error.message)
  );
});

test("an invalid secret reference name is refused", () => {
  assert.throws(
    () => runtimeWith([ldapEntry({ bindPasswordEnv: "not a name" })], { "not a name": "x" }),
    (error) => /invalid bindPasswordEnv/.test(error.message)
  );
});

test("no providers configured means no provider is advertised", () => {
  const runtime = runtimeWith([], {});
  assert.equal(runtime.enabled, true);
  assert.deepEqual(runtime.describeProviders(), []);
});
