"use strict";

/**
 * Contract tests for src/server/auth/providers/ldap.js (review-05 §4,
 * review-12 B, review-27, review-34 I03).
 *
 * The provider runs against a scripted ldapts client factory, so bind/search
 * ordering, RFC 4515 escaping, immutable-identity handling, nested-group bounds
 * and fail-closed status handling are verified without a directory server. A
 * real OpenLDAP/AD bind is still required before any deployment claim; these
 * tests cannot and do not claim that.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { EqualityFilter } = require("ldapts");
const { createIdentityProvider, identityKey, AuthProviderError, ERROR_CODES } = require("../../src/server/auth/providers");
const {
  createScriptedLdapFactory,
  entryFromAttributes,
  ldapError,
  materializeDirectory
} = require("../fixtures/auth/harness");
const fixture = require("../fixtures/auth/ldap-directory.json");

// "alice-renamed" carries the same immutable id under a new DN/username and
// "alice-recreated" reuses the old username with a new immutable id; both model
// lifecycle events that cannot coexist with the original entry, so the default
// directory used by the other tests excludes them.
const ALL_ENTRIES = materializeDirectory(fixture.entries);
const ENTRIES = Object.fromEntries(
  Object.entries(ALL_ENTRIES).filter(([key]) => key !== "alice-recreated" && key !== "alice-renamed")
);
const ALICE_GUID = "44332211-6655-8877-99aa-bbccddeeff00";
const RECREATED_GUID = "ddccbbaa-1100-3322-4455-66778899ff00";

function baseConfig(overrides = {}) {
  return { ...fixture.baseConfig, ...overrides };
}

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthProviderError, `expected AuthProviderError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

function readValues(entry, attribute) {
  const key = Object.keys(entry).find((name) => name.toLowerCase() === String(attribute).toLowerCase());
  if (key === undefined) return [];
  const value = entry[key];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function sameValue(a, b) {
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
  return a === b;
}

function matchEntries(entries, base, options) {
  const filter = options && options.filter;
  let list = Object.values(entries);
  if (typeof filter === "string") {
    const match = /^\(([^=]+)=(.+)\)$/.exec(filter);
    if (match) {
      const [, attribute, rawValue] = match;
      const value = unescapeFilterValue(rawValue);
      list = list.filter((entry) => readValues(entry, attribute).some((candidate) => sameValue(candidate, value)));
    }
  } else if (filter && typeof filter === "object" && filter.attribute !== undefined) {
    list = list.filter((entry) => readValues(entry, filter.attribute).some((candidate) => sameValue(candidate, filter.value)));
  }
  if (options && options.scope === "base") list = list.filter((entry) => entry.dn === base);
  if (options && options.sizeLimit) list = list.slice(0, options.sizeLimit);
  return { searchEntries: list.map((entry) => entryFromAttributes(entry.dn, entry)), searchReferences: [] };
}

function unescapeFilterValue(value) {
  return String(value).replace(/\\([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function directoryFactory(entries = ENTRIES, extra = {}) {
  return createScriptedLdapFactory({
    bind: ({ dn, password }) => (extra.onBind ? extra.onBind({ dn, password }) : undefined),
    search: ({ base, options }) => {
      if (extra.onSearch) {
        const forced = extra.onSearch({ base, options });
        if (forced) return forced;
      }
      return matchEntries(entries, base, options);
    }
  });
}

// A directory double that only returns the attributes the client explicitly
// requested, like a real directory does. A provider that forgets to request a
// field will see it as absent here instead of being rescued by a liberal fake.
function strictDirectoryFactory(entries = ENTRIES) {
  return createScriptedLdapFactory({
    search: ({ base, options }) => {
      const result = matchEntries(entries, base, options);
      const requested = (options.attributes || []).map((attribute) => String(attribute).toLowerCase());
      const projected = result.searchEntries.map((entry) => {
        const out = { dn: entry.dn };
        for (const [key, value] of Object.entries(entry)) {
          if (key === "dn") continue;
          if (requested.includes(key.toLowerCase())) out[key] = value;
        }
        return out;
      });
      return { searchEntries: projected, searchReferences: [] };
    }
  });
}

describe("ldap provider configuration", () => {
  test("unknown configuration fields are rejected, including inside nested blocks", () => {
    assert.throws(() => createIdentityProvider(baseConfig({ bindPasswordFile: "/run/secret" })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ tls: { insecure: true } })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(
      () => createIdentityProvider(baseConfig({ status: { mode: "ad-user-account-control", attribute: "userAccountControl" } })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
    assert.throws(
      () => createIdentityProvider(baseConfig({ groups: { mode: "dn-attribute", attribute: "memberOf", nested: true } })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
    assert.throws(() => createIdentityProvider(baseConfig({ timeouts: { operationMs: 1000, retries: 3 } })), assertCode(ERROR_CODES.CONFIG_INVALID));
  });

  test("TLS cannot be downgraded below 1.2 and CA material must be strings", () => {
    assert.throws(() => createIdentityProvider(baseConfig({ tls: { minVersion: "TLSv1" } })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ tls: { minVersion: "TLSv1.1" } })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ tls: { ca: [Buffer.from("pem")] } })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ tls: { startTLS: "yes" } })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.doesNotThrow(() => createIdentityProvider(baseConfig({ tls: { minVersion: "TLSv1.3", ca: ["-----BEGIN CERTIFICATE-----"] } })));
  });

  test("attribute names must be valid LDAP descriptions", () => {
    for (const attribute of ["sAMAccountName)(|(uid=*", "object GUID", "(objectGUID)", "-bad", "a".repeat(70)]) {
      assert.throws(() => createIdentityProvider(baseConfig({ identityAttribute: attribute })), assertCode(ERROR_CODES.CONFIG_INVALID));
    }
    assert.doesNotThrow(() => createIdentityProvider(baseConfig({ identityAttribute: "objectGUID" })));
  });

  test("plain ldap:// without StartTLS is refused", () => {
    assert.throws(
      () => createIdentityProvider(baseConfig({ url: "ldap://ldap.corp.example:389" })),
      assertCode(ERROR_CODES.TLS_REQUIRED)
    );
  });

  test("disabling certificate verification is refused", () => {
    assert.throws(
      () => createIdentityProvider(baseConfig({ tls: { rejectUnauthorized: false } })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
  });

  test("usernameAttribute and identityAttribute are both required and distinct", () => {
    const withoutUsername = baseConfig();
    delete withoutUsername.usernameAttribute;
    assert.throws(() => createIdentityProvider(withoutUsername), assertCode(ERROR_CODES.CONFIG_INVALID));

    const withoutIdentity = baseConfig();
    delete withoutIdentity.identityAttribute;
    assert.throws(() => createIdentityProvider(withoutIdentity), assertCode(ERROR_CODES.CONFIG_INVALID));

    assert.throws(
      () => createIdentityProvider(baseConfig({ identityAttribute: "sAMAccountName" })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
  });

  test("identityEncoding must be a declared, invertible encoding", () => {
    assert.throws(
      () => createIdentityProvider(baseConfig({ identityEncoding: "guess" })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
    assert.doesNotThrow(() => createIdentityProvider(baseConfig({ identityAttribute: "entryUUID", identityEncoding: "string" })));
  });

  test("status mode must be explicit", () => {
    const config = baseConfig();
    delete config.status;
    assert.throws(() => createIdentityProvider(config), assertCode(ERROR_CODES.CONFIG_INVALID));
  });
});

describe("ldap authentication", () => {
  test("empty password is refused before any bind", async () => {
    const createClient = directoryFactory();
    const provider = createIdentityProvider(baseConfig(), { createClient });
    await assert.rejects(provider.authenticate({ username: "alice", password: "" }), assertCode(ERROR_CODES.CREDENTIALS_INVALID));
    assert.equal(createClient.calls.filter((c) => c.op === "bind").length, 0);
    assert.equal(createClient.calls.filter((c) => c.op === "search").length, 0);
  });

  test("the immutable identity attribute, not the username, becomes externalId", async () => {
    const createClient = directoryFactory();
    const provider = createIdentityProvider(baseConfig(), { createClient });
    const identity = await provider.authenticate({ username: "alice", password: "user-password" });

    assert.deepEqual(identity, {
      providerId: "corp-ldap",
      providerType: "ldap",
      tenant: "corp",
      externalId: ALICE_GUID,
      externalIdType: "objectGUID",
      displayName: "Alice Chen",
      email: "alice@corp.example",
      groups: ["cn=dataapi-reviewers,ou=groups,dc=corp,dc=example", "CN=staff,ou=groups,dc=corp,dc=example"],
      status: "active"
    });
    assert.notEqual(identity.externalId, "alice");

    const binds = createClient.calls.filter((c) => c.op === "bind");
    assert.equal(binds[0].dn, fixture.baseConfig.bindDn);
    assert.equal(binds[1].dn, ENTRIES.alice.dn);
    assert.equal(createClient.calls.filter((c) => c.op === "unbind").length, 2);
  });

  test("escapes RFC 4515 filter characters in the username", async () => {
    const createClient = directoryFactory();
    const provider = createIdentityProvider(baseConfig(), { createClient });
    await assert.rejects(
      provider.authenticate({ username: "*)(uid=joe)", password: "x" }),
      assertCode(ERROR_CODES.USER_NOT_FOUND)
    );
    const search = createClient.calls.find((c) => c.op === "search");
    assert.equal(search.options.filter, "(sAMAccountName=\\2a\\29\\28uid=joe\\29)");
    assert.equal(search.options.filter.includes("*"), false);
  });

  test("multiple directory matches are refused instead of picking one", async () => {
    const duplicated = { alice: ENTRIES.alice, "alice-two": { ...ENTRIES.alice, dn: "cn=Alice Two,ou=people,dc=corp,dc=example" } };
    const createClient = directoryFactory(duplicated);
    const provider = createIdentityProvider(baseConfig(), { createClient });
    await assert.rejects(
      provider.authenticate({ username: "alice", password: "user-password" }),
      assertCode(ERROR_CODES.AMBIGUOUS_USER)
    );
  });

  test("unknown user and invalid password are distinct failures", async () => {
    const notFound = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    await assert.rejects(notFound.authenticate({ username: "nobody", password: "x" }), assertCode(ERROR_CODES.USER_NOT_FOUND));

    const createClient = directoryFactory(ENTRIES, {
      onBind: ({ dn }) => {
        if (dn === ENTRIES.alice.dn) throw ldapError("InvalidCredentialsError", "Invalid credentials", 49);
        return undefined;
      }
    });
    const wrongPassword = createIdentityProvider(baseConfig(), { createClient });
    await assert.rejects(wrongPassword.authenticate({ username: "alice", password: "wrong" }), assertCode(ERROR_CODES.CREDENTIALS_INVALID));
  });

  test("a driver error echoing the service password never reaches the caller", async () => {
    const createClient = directoryFactory(ENTRIES, {
      onBind: ({ dn }) => {
        if (dn === fixture.baseConfig.bindDn) {
          throw new Error(`bind failed for password=${fixture.baseConfig.bindPassword}`);
        }
        return undefined;
      }
    });
    const provider = createIdentityProvider(baseConfig(), { createClient });
    await assert.rejects(provider.authenticate({ username: "alice", password: "user-password" }), (error) => {
      assert.ok(error instanceof AuthProviderError);
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes(fixture.baseConfig.bindPassword), false);
      assert.equal(serialized.includes("password=" + fixture.baseConfig.bindPassword), false);
      return true;
    });
  });

  test("a disabled directory account is refused", async () => {
    const provider = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    await assert.rejects(
      provider.authenticate({ username: "bob-disabled", password: "user-password" }),
      assertCode(ERROR_CODES.IDENTITY_DISABLED)
    );
  });

  test("a missing status attribute is unknown, never active", async () => {
    const provider = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    await assert.rejects(
      provider.authenticate({ username: "carol-no-status", password: "user-password" }),
      assertCode(ERROR_CODES.IDENTITY_UNKNOWN)
    );
    await assert.rejects(
      provider.isActive({ externalId: "13121110-1514-1716-1819-1a1b1c1d1e1f", externalIdType: "objectGUID" }),
      assertCode(ERROR_CODES.IDENTITY_UNKNOWN)
    );
  });

  test("StartTLS is negotiated before both binds on ldap:// urls", async () => {
    const createClient = directoryFactory();
    const provider = createIdentityProvider(baseConfig({ url: "ldap://ldap.corp.example:389", tls: { startTLS: true } }), { createClient });
    await provider.authenticate({ username: "alice", password: "user-password" });
    const ops = createClient.calls.filter((c) => c.op === "startTLS" || c.op === "bind").map((c) => c.op);
    assert.deepEqual(ops, ["startTLS", "bind", "startTLS", "bind"]);
  });
});

describe("ldap immutable identity (review-34 I03)", () => {
  test("the status attribute is always requested, including in AD userAccountControl mode", async () => {
    const createClient = strictDirectoryFactory();
    const provider = createIdentityProvider(baseConfig(), { createClient });
    const identity = await provider.authenticate({ username: "alice", password: "user-password" });
    assert.equal(identity.status, "active");
    const lookup = createClient.calls.find((call) => call.op === "search");
    assert.equal(lookup.options.attributes.some((attribute) => attribute.toLowerCase() === "useraccountcontrol"), true);
  });

  test("two current entries sharing one immutable id are refused", async () => {
    const clone = {
      ...ENTRIES.alice,
      dn: "cn=Alice Clone,ou=people,dc=corp,dc=example",
      sAMAccountName: ["alice-clone"]
    };
    const provider = createIdentityProvider(baseConfig(), {
      createClient: directoryFactory({ alice: ENTRIES.alice, "alice-clone": clone })
    });
    await assert.rejects(
      provider.fetchGroups({ externalId: ALICE_GUID, externalIdType: "objectGUID" }),
      assertCode(ERROR_CODES.AMBIGUOUS_USER)
    );
    await assert.rejects(
      provider.isActive({ externalId: ALICE_GUID, externalIdType: "objectGUID" }),
      assertCode(ERROR_CODES.AMBIGUOUS_USER)
    );
  });

  test("arbitrary upstream text is never carried into an error", async () => {
    const sentinel = 'RAW_SECRET_SENTINEL {"nested":{"deep":"RAW_SECRET_SENTINEL"}} password=hunter2';
    const createClient = directoryFactory(ENTRIES, {
      onBind: ({ dn }) => {
        if (dn === fixture.baseConfig.bindDn) throw new Error(sentinel);
        return undefined;
      }
    });
    const provider = createIdentityProvider(baseConfig(), { createClient });
    await assert.rejects(provider.authenticate({ username: "alice", password: "user-password" }), (error) => {
      assert.ok(error instanceof AuthProviderError);
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes("RAW_SECRET_SENTINEL"), false);
      assert.equal(serialized.includes("hunter2"), false);
      assert.deepEqual(error.details, {});
      return true;
    });
  });

  test("renaming the account or moving its DN keeps the same externalId", async () => {
    const before = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    const after = createIdentityProvider(baseConfig(), {
      createClient: directoryFactory({ "alice-renamed": ALL_ENTRIES["alice-renamed"] })
    });
    const oldIdentity = await before.authenticate({ username: "alice", password: "user-password" });
    const renamedIdentity = await after.authenticate({ username: "alice.zhao", password: "user-password" });
    assert.equal(renamedIdentity.externalId, oldIdentity.externalId);
    assert.equal(renamedIdentity.displayName, "Alice Zhao");
  });

  test("a recreated account with the same username gets a different externalId", async () => {
    const provider = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    const original = await provider.authenticate({ username: "alice", password: "user-password" });
    const recreated = createIdentityProvider(baseConfig(), {
      createClient: directoryFactory({ alice: ALL_ENTRIES["alice-recreated"] })
    });
    const newIdentity = await recreated.authenticate({ username: "alice", password: "user-password" });
    assert.equal(original.externalId, ALICE_GUID);
    assert.equal(newIdentity.externalId, RECREATED_GUID);
    assert.notEqual(newIdentity.externalId, original.externalId);
  });

  test("a missing, multi-valued or malformed identity attribute is refused without fallback", async () => {
    const missing = createIdentityProvider(baseConfig(), {
      createClient: directoryFactory({ "carol-no-guid": ENTRIES["carol-no-guid"] })
    });
    await assert.rejects(
      missing.authenticate({ username: "carol-no-guid", password: "user-password" }),
      assertCode(ERROR_CODES.IDENTITY_ATTRIBUTE_MISSING)
    );

    const multi = createIdentityProvider(baseConfig(), {
      createClient: directoryFactory({ "carol-multi-value": ENTRIES["carol-multi-value"] })
    });
    await assert.rejects(
      multi.authenticate({ username: "carol-multi-value", password: "user-password" }),
      assertCode(ERROR_CODES.IDENTITY_ATTRIBUTE_AMBIGUOUS)
    );

    const malformed = createIdentityProvider(baseConfig(), {
      createClient: directoryFactory({ "carol-bad-guid": ENTRIES["carol-bad-guid"] })
    });
    await assert.rejects(
      malformed.authenticate({ username: "carol-bad-guid", password: "user-password" }),
      assertCode(ERROR_CODES.IDENTITY_ATTRIBUTE_INVALID)
    );
  });

  test("group and status lookups resolve by the stable identity value, not the username", async () => {
    const createClient = directoryFactory();
    const provider = createIdentityProvider(baseConfig(), { createClient });
    assert.equal(await provider.isActive({ externalId: ALICE_GUID, externalIdType: "objectGUID" }), true);

    const lookup = createClient.calls.find((c) => c.op === "search" && c.options.filter instanceof EqualityFilter);
    assert.ok(lookup, "expected an EqualityFilter identity lookup");
    assert.equal(lookup.options.filter.attribute, "objectGUID");
    assert.ok(Buffer.isBuffer(lookup.options.filter.value));
    assert.equal(lookup.options.filter.value.toString("hex"), fixture.guidHex.alice);
    assert.equal(lookup.options.explicitBufferAttributes.includes("objectGUID"), true);
    assert.equal(
      createClient.calls.some((c) => c.op === "search" && typeof c.options.filter === "string" && c.options.filter.includes("alice")),
      false
    );
  });

  test("an unknown stable identity is not silently mapped to another user", async () => {
    const provider = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    await assert.rejects(
      provider.fetchGroups({ externalId: "ffffffff-ffff-ffff-ffff-ffffffffffff", externalIdType: "objectGUID" }),
      assertCode(ERROR_CODES.USER_NOT_FOUND)
    );
  });

  test("identityKey isolates providers and tenants that share an identity value", () => {
    const identity = { providerId: "corp-ldap", tenant: "corp", externalId: ALICE_GUID, externalIdType: "objectGUID" };
    const otherTenant = { ...identity, tenant: "corp-b" };
    const otherProvider = { ...identity, providerId: "corp-ldap-2" };
    assert.notEqual(identityKey(identity), identityKey(otherTenant));
    assert.notEqual(identityKey(identity), identityKey(otherProvider));
    assert.equal(identityKey(identity), identityKey({ ...identity, displayName: "someone else" }));
  });

  test("an identity claim with a foreign externalIdType is refused", async () => {
    const provider = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    await assert.rejects(
      provider.isActive({ externalId: ALICE_GUID, externalIdType: "sAMAccountName" }),
      assertCode(ERROR_CODES.IDENTITY_TYPE_MISMATCH)
    );
  });
});

describe("ldap nested group search", () => {
  test("expands nested groups with a visited set and bounded depth", async () => {
    const { config, user, groups } = fixture.groupSearch;
    const createClient = createScriptedLdapFactory({
      search: ({ base, options }) => {
        const filter = String(options.filter);
        if (filter.startsWith("(member=")) {
          const member = unescapeFilterValue(/(?<=^\()member=(.*)\)$/.exec(filter)[1]);
          return { searchEntries: Object.values(groups).filter((g) => (g.member || []).includes(member)), searchReferences: [] };
        }
        if (/^\(uid=/.test(filter)) return { searchEntries: [entryFromAttributes(user.dn, user)], searchReferences: [] };
        if (groups[base]) return { searchEntries: [entryFromAttributes(groups[base].dn, groups[base])], searchReferences: [] };
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(config, { createClient });
    const identity = await provider.authenticate({ username: "dave", password: "user-password" });
    assert.equal(identity.externalId, "6f7e1e3a-3f0e-4b2a-9f5b-0f5c8f1c2d3e");
    assert.equal(identity.externalIdType, "entryUUID");
    assert.deepEqual(identity.groups, ["developers", "engineering", "platform"]);
    const nestedBaseSearches = createClient.calls.filter((c) => c.op === "search" && c.options.scope === "base").map((c) => c.base);
    assert.deepEqual(nestedBaseSearches, ["cn=engineering,ou=groups,dc=corp,dc=example"]);
  });

  test("looking groups up by stable id never searches by username", async () => {
    const { config, user, groups } = fixture.groupSearch;
    const createClient = createScriptedLdapFactory({
      search: ({ base, options }) => {
        const filter = String(options.filter);
        if (filter.startsWith("(entryUUID=")) return { searchEntries: [entryFromAttributes(user.dn, user)], searchReferences: [] };
        if (filter.startsWith("(member=")) {
          const member = unescapeFilterValue(/(?<=^\()member=(.*)\)$/.exec(filter)[1]);
          return { searchEntries: Object.values(groups).filter((g) => (g.member || []).includes(member)), searchReferences: [] };
        }
        if (groups[base]) return { searchEntries: [entryFromAttributes(groups[base].dn, groups[base])], searchReferences: [] };
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(config, { createClient });
    const fetched = await provider.fetchGroups({ externalId: user.entryUUID[0], externalIdType: "entryUUID" });
    assert.deepEqual(fetched, ["developers", "engineering", "platform"]);
    const filters = createClient.calls.filter((c) => c.op === "search").map((c) => String(c.options.filter));
    assert.equal(filters.includes("(uid=dave)"), false);
    assert.equal(filters.some((f) => f.startsWith("(entryUUID=")), true);
  });

  test("exceeding the recursion depth limit fails closed", async () => {
    const { config, user } = fixture.groupSearch;
    const shallow = { ...config, groups: { ...config.groups, recursion: { attribute: "memberOf", maxDepth: 1, maxGroups: 10 } } };
    const deep = {
      "cn=a,ou=groups,dc=corp,dc=example": { dn: "cn=a,ou=groups,dc=corp,dc=example", cn: ["a"], member: [user.dn], memberOf: ["cn=b,ou=groups,dc=corp,dc=example"] },
      "cn=b,ou=groups,dc=corp,dc=example": { dn: "cn=b,ou=groups,dc=corp,dc=example", cn: ["b"], member: [], memberOf: ["cn=c,ou=groups,dc=corp,dc=example"] },
      "cn=c,ou=groups,dc=corp,dc=example": { dn: "cn=c,ou=groups,dc=corp,dc=example", cn: ["c"], member: [], memberOf: ["cn=d,ou=groups,dc=corp,dc=example"] }
    };
    const createClient = createScriptedLdapFactory({
      search: ({ base, options }) => {
        const filter = String(options.filter);
        if (filter.startsWith("(member=")) {
          const member = unescapeFilterValue(/(?<=^\()member=(.*)\)$/.exec(filter)[1]);
          return { searchEntries: Object.values(deep).filter((g) => (g.member || []).includes(member)), searchReferences: [] };
        }
        if (/^\(uid=/.test(filter)) return { searchEntries: [entryFromAttributes(user.dn, user)], searchReferences: [] };
        if (deep[base]) return { searchEntries: [deep[base]], searchReferences: [] };
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(shallow, { createClient });
    await assert.rejects(
      provider.authenticate({ username: "dave", password: "user-password" }),
      assertCode(ERROR_CODES.GROUP_LIMIT_EXCEEDED)
    );
  });

  test("permission failure while reading groups is not reported as an empty group list", async () => {
    const { config, user } = fixture.groupSearch;
    const createClient = createScriptedLdapFactory({
      search: ({ base, options }) => {
        const filter = String(options.filter);
        if (/^\(uid=/.test(filter)) return { searchEntries: [entryFromAttributes(user.dn, user)], searchReferences: [] };
        if (filter.startsWith("(member=")) throw ldapError("InsufficientAccessError", "insufficient access rights", 50);
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(config, { createClient });
    await assert.rejects(
      provider.authenticate({ username: "dave", password: "user-password" }),
      assertCode(ERROR_CODES.PERMISSION_DENIED)
    );
  });
});

describe("ldap group bounds (review-41 item 1)", () => {
  function dnAttributeConfig(limits) {
    return baseConfig({ groups: { mode: "dn-attribute", attribute: "memberOf", limits } });
  }

  test("dn-attribute membership is bounded by count and bytes", async () => {
    const threeGroups = {
      ...ENTRIES.alice,
      memberOf: [
        "cn=a,ou=groups,dc=corp,dc=example",
        "cn=b,ou=groups,dc=corp,dc=example",
        "cn=c,ou=groups,dc=corp,dc=example"
      ]
    };
    const tooMany = createIdentityProvider(dnAttributeConfig({ maxGroups: 2 }), {
      createClient: directoryFactory({ alice: threeGroups })
    });
    await assert.rejects(
      tooMany.authenticate({ username: "alice", password: "user-password" }),
      assertCode(ERROR_CODES.GROUP_LIMIT_EXCEEDED)
    );

    const tooBig = createIdentityProvider(dnAttributeConfig({ maxBytes: 16 }), {
      createClient: directoryFactory({ alice: threeGroups })
    });
    await assert.rejects(
      tooBig.authenticate({ username: "alice", password: "user-password" }),
      assertCode(ERROR_CODES.GROUP_LIMIT_EXCEEDED)
    );
  });

  test("search mode without recursion is still bounded", async () => {
    const config = baseConfig({
      groups: {
        mode: "search",
        searchBase: "ou=groups,dc=corp,dc=example",
        memberAttribute: "member",
        groupIdentifierAttribute: "cn",
        limits: { maxGroups: 2 }
      }
    });
    const createClient = createScriptedLdapFactory({
      search: ({ base, options }) => {
        const filter = String(options.filter);
        if (filter.startsWith("(sAMAccountName=")) return { searchEntries: [entryFromAttributes(ENTRIES.alice.dn, ENTRIES.alice)], searchReferences: [] };
        if (filter.startsWith("(member=")) {
          return {
            searchEntries: ["a", "b", "c"].map((name) => ({ dn: "cn=" + name + ",ou=groups,dc=corp,dc=example", cn: [name] })),
            searchReferences: []
          };
        }
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(config, { createClient });
    await assert.rejects(
      provider.authenticate({ username: "alice", password: "user-password" }),
      assertCode(ERROR_CODES.GROUP_LIMIT_EXCEEDED)
    );
  });

  test("entries without an identifier still count toward the entry limit", async () => {
    const config = baseConfig({
      groups: {
        mode: "search",
        searchBase: "ou=groups,dc=corp,dc=example",
        memberAttribute: "member",
        groupIdentifierAttribute: "cn",
        limits: { maxEntries: 2 }
      }
    });
    const createClient = createScriptedLdapFactory({
      search: ({ options }) => {
        const filter = String(options.filter);
        if (filter.startsWith("(sAMAccountName=")) return { searchEntries: [entryFromAttributes(ENTRIES.alice.dn, ENTRIES.alice)], searchReferences: [] };
        if (filter.startsWith("(member=")) {
          return {
            searchEntries: [1, 2, 3].map((index) => ({ dn: "cn=anonymous" + index + ",ou=groups,dc=corp,dc=example" })),
            searchReferences: []
          };
        }
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(config, { createClient });
    await assert.rejects(
      provider.authenticate({ username: "alice", password: "user-password" }),
      assertCode(ERROR_CODES.GROUP_LIMIT_EXCEEDED)
    );
  });

  test("the nested frontier is bounded as well", async () => {
    const config = baseConfig({
      groups: {
        mode: "search",
        searchBase: "ou=groups,dc=corp,dc=example",
        memberAttribute: "member",
        groupIdentifierAttribute: "cn",
        recursion: { attribute: "memberOf", maxDepth: 3, maxGroups: 10 },
        limits: { maxQueue: 1 }
      }
    });
    const createClient = createScriptedLdapFactory({
      search: ({ options }) => {
        const filter = String(options.filter);
        if (filter.startsWith("(sAMAccountName=")) return { searchEntries: [entryFromAttributes(ENTRIES.alice.dn, ENTRIES.alice)], searchReferences: [] };
        if (filter.startsWith("(member=")) {
          return {
            searchEntries: [
              { dn: "cn=root,ou=groups,dc=corp,dc=example", cn: ["root"], memberOf: ["cn=p1,ou=groups,dc=corp,dc=example", "cn=p2,ou=groups,dc=corp,dc=example"] }
            ],
            searchReferences: []
          };
        }
        return { searchEntries: [], searchReferences: [] };
      }
    });
    const provider = createIdentityProvider(config, { createClient });
    await assert.rejects(
      provider.authenticate({ username: "alice", password: "user-password" }),
      assertCode(ERROR_CODES.GROUP_LIMIT_EXCEEDED)
    );
  });

  test("the whole-flow deadline is configurable and independent of the per-call timeout", () => {
    assert.doesNotThrow(() => createIdentityProvider(baseConfig({ timeouts: { operationMs: 1000, connectMs: 500, totalMs: 4000 } })));
    // A flow deadline below the per-call timeout is valid: it bounds the whole
    // sequence even when each individual call would be allowed to run longer.
    assert.doesNotThrow(() => createIdentityProvider(baseConfig({ timeouts: { operationMs: 5000, connectMs: 500, totalMs: 1000 } })));
    assert.throws(() => createIdentityProvider(baseConfig({ timeouts: { totalMs: 0 } })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ timeouts: { cleanupMs: -5 } })), assertCode(ERROR_CODES.CONFIG_INVALID));
  });
});

describe("ldap status strictness (review-41 item 2)", () => {
  function authenticateWithStatus(entry, statusConfig) {
    const config = statusConfig ? baseConfig({ status: statusConfig }) : baseConfig();
    const provider = createIdentityProvider(config, { createClient: directoryFactory({ alice: { ...ENTRIES.alice, ...entry } }) });
    return provider.authenticate({ username: "alice", password: "user-password" });
  }

  test("an empty or non-integer userAccountControl is unknown, never active", async () => {
    for (const value of ["", "   ", "abc", "512.5", true]) {
      await assert.rejects(
        authenticateWithStatus({ userAccountControl: [value] }),
        assertCode(ERROR_CODES.IDENTITY_UNKNOWN)
      );
    }
    const active = await authenticateWithStatus({ userAccountControl: ["512"] });
    assert.equal(active.status, "active");
  });

  test("attribute mode requires an explicit healthy value list", () => {
    assert.throws(
      () => createIdentityProvider(baseConfig({ status: { mode: "attribute", attribute: "nsAccountLock", disabledValues: ["true"] } })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
    assert.throws(
      () =>
        createIdentityProvider(
          baseConfig({ status: { mode: "attribute", attribute: "nsAccountLock", disabledValues: ["true"], enabledValues: ["true", "false"] } })
        ),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
  });

  test("attribute mode refuses an unrecognised value instead of treating it as active", async () => {
    const statusConfig = { mode: "attribute", attribute: "nsAccountLock", disabledValues: ["true"], enabledValues: ["false"] };
    await assert.rejects(authenticateWithStatus({ nsAccountLock: ["maybe"] }, statusConfig), assertCode(ERROR_CODES.IDENTITY_UNKNOWN));
    const active = await authenticateWithStatus({ nsAccountLock: ["FALSE"] }, statusConfig);
    assert.equal(active.status, "active");
  });
});

describe("ldap identity binding (review-41 item 3)", () => {
  test("provider, tenant and identity-type mismatches are refused", async () => {
    const provider = createIdentityProvider(baseConfig(), { createClient: directoryFactory() });
    await assert.rejects(
      provider.isActive({ externalId: ALICE_GUID, externalIdType: "objectGUID", providerId: "other-ldap" }),
      assertCode(ERROR_CODES.IDENTITY_MISMATCH)
    );
    await assert.rejects(
      provider.isActive({ externalId: ALICE_GUID, externalIdType: "objectGUID", tenant: "other-tenant" }),
      assertCode(ERROR_CODES.IDENTITY_MISMATCH)
    );
    await assert.rejects(
      provider.fetchGroups({ externalId: ALICE_GUID, externalIdType: "objectGUID", providerType: "feishu" }),
      assertCode(ERROR_CODES.IDENTITY_MISMATCH)
    );
    await assert.rejects(
      provider.fetchGroups({ externalId: ALICE_GUID, externalIdType: "sAMAccountName" }),
      assertCode(ERROR_CODES.IDENTITY_TYPE_MISMATCH)
    );
  });
});
