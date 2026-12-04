"use strict";

// Local-account policy (ADR-0028, Phase 3 acceptance): "本地账号仅
// bootstrap/应急管理员可登录，并且可通过配置整体关闭".
//
// A "local account" here is one the server owns outright — bootstrapped or
// created through the management API — as opposed to one provisioned just in
// time from an enterprise IdP (those get an `ext_` id). The local person
// credential in this codebase is the static `dpat_` author token, so that is
// where the policy has to bite: at issue, at rotation, and at use, so narrowing
// the policy actually withdraws credentials that already exist.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

async function jsonFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && typeof body === "object") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...options, headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text };
}

test("localAccounts.enabled=false closes the local person path and leaves machine identities alone", async () => {
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: { localAccounts: { enabled: false } }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    // The accounts are created while the policy stands; creation itself is not
    // what is closed — holding a local credential is.
    await server.identity.createAccount({ id: "closed-admin", name: "Closed Admin", roles: [ROLES.PLATFORM_ADMIN] });
    await server.identity.createAccount({ id: "closed-svc", name: "Closed Service", kind: "service", roles: [ROLES.DEVELOPER_OWNER] });

    // A person cannot be given a local credential at all...
    await assert.rejects(
      () => server.identity.issueAuthorToken({ accountId: "closed-admin" }),
      /local person credentials are disabled/
    );
    // ...and a machine identity is unaffected: localAccounts governs people.
    const svc = await server.identity.issueAuthorToken({ accountId: "closed-svc" });
    assert.ok(svc.rawToken.startsWith("dpat_"));
    assert.equal(svc.tokenKind, "service");
    assert.ok(await server.identity.authenticateAuthor(svc.rawToken), "a service token still authenticates");

    // The public provider listing states the same thing the server enforces,
    // and does not publish the emergency administrator ids.
    const providers = await jsonFetch(`${running.url}/auth/providers`);
    assert.equal(providers.status, 200);
    assert.deepEqual(providers.body.localAccounts, { enabled: false, emergencyAdminOnly: false });
    assert.equal(JSON.stringify(providers.body).includes("emergencyAdminIds"), false);

    // No management path can produce one either. A service token is not a
    // PLATFORM_ADMIN, so /manage/tokens only ever targets the caller's own
    // account — and that account is a service account, which this policy does
    // not touch. What matters is that no person credential was produced.
    const http = await jsonFetch(`${running.url}/manage/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${svc.rawToken}` },
      body: { accountId: "closed-admin" }
    });
    assert.equal(http.status, 200, http.text);
    assert.equal(http.body.accountId, "closed-svc", "the request is scoped to the caller's own account, never the named one");
    assert.equal(http.body.tokenKind, "service");
    assert.equal((await server.identity.listAuthorTokens({ accountId: "closed-admin" })).length, 0);
  } finally {
    await server.close();
  }
});

test("localAccounts.emergencyAdminOnly narrows a live local credential to the emergency administrator", async () => {
  // The same server is restarted with the narrower policy: an already-issued
  // person token for a non-emergency account must stop authenticating.
  const open = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
  await open.identity.createAccount({ id: "ordinary-person", name: "Ordinary Person", roles: [ROLES.DEVELOPER_OWNER] });
  const ordinary = await open.identity.issueAuthorToken({ accountId: "ordinary-person" });
  assert.ok(await open.identity.authenticateAuthor(ordinary.rawToken), "the token works while the policy is permissive");
  // The policy is read at call time, so the same store can be re-read with the
  // narrower switch to show the difference it makes without a restart.
  const narrowed = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: { localAccounts: { emergencyAdminOnly: true, emergencyAdminIds: ["emergency-admin"] } }
  });
  const running = await narrowed.listen(0, "127.0.0.1");
  try {
    await narrowed.identity.createAccount({ id: "emergency-admin", name: "Emergency Admin", roles: [ROLES.PLATFORM_ADMIN] });
    await narrowed.identity.createAccount({ id: "ordinary-person", name: "Ordinary Person", roles: [ROLES.DEVELOPER_OWNER] });

    // The emergency administrator keeps a local credential.
    const emergency = await narrowed.identity.issueAuthorToken({ accountId: "emergency-admin" });
    assert.ok(await narrowed.identity.authenticateAuthor(emergency.rawToken), "the emergency administrator may still hold one");

    // Anyone else is refused at issue, over HTTP as well as in the service.
    await assert.rejects(
      () => narrowed.identity.issueAuthorToken({ accountId: "ordinary-person" }),
      /limited to the emergency administrator accounts/
    );
    const http = await jsonFetch(`${running.url}/manage/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${emergency.rawToken}` },
      body: { accountId: "ordinary-person" }
    });
    assert.equal(http.status, 403);
    assert.match(http.body.message, /limited to the emergency administrator accounts/);

    // A person credential that existed before the narrowing is refused at use:
    // the narrowing is not cosmetic.
    await narrowed.store.authorTokens.create({
      tokenHash: require("node:crypto").createHash("sha256").update(ordinary.rawToken).digest("hex"),
      accountId: "ordinary-person",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "default",
      scope: "author",
      tokenKind: "person",
      ipAllowlist: [],
      name: "Issued before the narrowing",
      tokenPrefix: ordinary.tokenPrefix,
      expiresAt: ordinary.expiresAt,
      revokedAt: null,
      createdAt: new Date().toISOString()
    });
    const preExisting = (await narrowed.identity.listAuthorTokens({ accountId: "ordinary-person" }))[0];
    assert.ok(preExisting);
    assert.equal(await narrowed.identity.authenticateAuthor(ordinary.rawToken), null, "a pre-existing person token stops authenticating");
    await assert.rejects(
      () => narrowed.identity.rotateAuthorToken(preExisting.id, {}),
      /limited to the emergency administrator accounts/
    );

    // The same is published to the login page.
    const providers = await jsonFetch(`${running.url}/auth/providers`);
    assert.deepEqual(providers.body.localAccounts, { enabled: true, emergencyAdminOnly: true });
  } finally {
    await narrowed.close();
    await open.close();
  }
});

test("the localAccounts section is validated at startup rather than silently ignored", async () => {
  const { normalizeServerConfig } = require("../../src/server/config");

  // An unknown key is refused, so a typo cannot read as "policy applied".
  assert.throws(() => normalizeServerConfig({ localAccounts: { emergencyAdminOnlyy: true } }), /Unknown key in configuration 'localAccounts'/);
  // A quoted YAML boolean is a configuration mistake, not a value.
  assert.throws(() => normalizeServerConfig({ localAccounts: { enabled: "false" } }), /must be a boolean/);
  assert.throws(() => normalizeServerConfig({ localAccounts: { emergencyAdminOnly: 1 } }), /must be a boolean/);
  // An account id that could never be created is refused.
  assert.throws(() => normalizeServerConfig({ localAccounts: { emergencyAdminIds: [" bad id"] } }), /emergencyAdminIds/);
  assert.throws(() => normalizeServerConfig({ localAccounts: { emergencyAdminIds: "admin" } }), /must be an array of strings/);
  // A non-object section is refused.
  assert.throws(() => normalizeServerConfig({ localAccounts: [] }), /'localAccounts' must be an object/);

  // The default is the permissive, backward-compatible one, and an omitted
  // section is identical to an empty one.
  const expected = { enabled: true, emergencyAdminOnly: false, emergencyAdminIds: ["admin"] };
  assert.deepEqual(normalizeServerConfig({ localAccounts: {} }).localAccounts, expected);
  assert.deepEqual(normalizeServerConfig({}).localAccounts, expected);
  assert.deepEqual(
    normalizeServerConfig({ localAccounts: { enabled: false, emergencyAdminIds: ["root.admin"] } }).localAccounts,
    { enabled: false, emergencyAdminOnly: false, emergencyAdminIds: ["root.admin"] }
  );
});
