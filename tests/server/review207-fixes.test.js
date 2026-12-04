"use strict";

// Focused regression coverage for the review-207 revision batch. Each test
// drives the real service entry (or the real store primitive the entry uses)
// rather than a copy of the implementation.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createMemoryStore } = require("../../src/server/store");
const { createIdentityService, sha256 } = require("../../src/server/identity");
const { createPublicationService } = require("../../src/server/publication");
const { createAuthRuntime } = require("../../src/server/auth/runtime");
const { createRoleMap } = require("../../src/server/auth/role-map");
const { createWebhookChannel, createEmailChannel, enqueueReminders } = require("../../src/server/operations/notification-dispatch");
const { createAuditStoreChain, deriveAuditChainKey } = require("../../src/server/operations/audit-store-chain");
const { rotateDatasourceSecrets } = require("../../src/server/operations/key-rotation");
const { createStudioServer } = require("../../src/server");
const { normalizeServerConfig } = require("../../src/server/config");
const { authorize } = require("../../src/server/authorization");
const { ROLES } = require("../../src/kernel/roles");

const SECRET = "review207_memory_store_secret_key_32b";

function memoryStore() {
  return createMemoryStore({ secretKey: SECRET, auditKeyMaterial: SECRET });
}

/* ---------------------------------------------------------------- R207-02 */

test("R207-02: an author token must carry a real bounded future expiry", async () => {
  const store = memoryStore();
  const identity = createIdentityService(store, {});
  await identity.createAccount({ id: "person-1", roles: [ROLES.DEVELOPER_OWNER] });

  await assert.rejects(
    () => identity.issueAuthorToken({ accountId: "person-1", expiresAt: "invalid-date" }),
    /valid ISO-8601/
  );
  await assert.rejects(
    () => identity.issueAuthorToken({ accountId: "person-1", expiresAt: new Date(Date.now() - 1000).toISOString() }),
    /future/
  );
  // An over-long requested TTL is clamped to the policy maximum, never granted.
  const bounded = await identity.issueAuthorToken({ accountId: "person-1", ttlDays: 4000 });
  const boundedDays = (Date.parse(bounded.expiresAt) - Date.now()) / (24 * 60 * 60 * 1000);
  assert.ok(boundedDays <= 31, `the person-token window is bounded, got ${boundedDays} days`);

  // A stored row whose expiry is unparseable must fail closed at authentication.
  const issued = await identity.issueAuthorToken({ accountId: "person-1" });
  await store.authorTokens.update(sha256(issued.token), { expiresAt: "not-a-date" });
  assert.equal(await identity.authenticateAuthor(issued.token), null);
});

test("R207-02: source-address binding and the service-account policy are enforced", async () => {
  const store = memoryStore();
  const identity = createIdentityService(store, {});
  await identity.createAccount({ id: "svc-1", kind: "service", roles: [ROLES.DEVELOPER_OWNER] });
  const issued = await identity.issueAuthorToken({ accountId: "svc-1", ipAllowlist: ["10.0.0.7"] });
  assert.ok(await identity.authenticateAuthor(issued.token, { ip: "10.0.0.7" }));
  assert.equal(await identity.authenticateAuthor(issued.token, { ip: "10.0.0.8" }), null);
  assert.equal(await identity.authenticateAuthor(issued.token), null, "a missing address never bypasses the binding");

  // Closing the migration window refuses new person tokens but keeps service
  // tokens working.
  const closed = createIdentityService(store, { serviceTokens: { allowPersonTokens: false } });
  await closed.createAccount({ id: "person-2", roles: [ROLES.DEVELOPER_OWNER] });
  await assert.rejects(() => closed.issueAuthorToken({ accountId: "person-2" }), /service accounts/);
  await closed.issueAuthorToken({ accountId: "svc-1" });
  assert.deepEqual(closed.describeServiceTokenPolicy().allowPersonTokens, false);
});

/* ---------------------------------------------------------------- R207-03 */

function sensitiveDefinition() {
  return {
    api: {
      name: "Customer PII",
      description: "Customer PII lookup",
      operation: "SELECT",
      method: "GET",
      path: "/customers/pii",
      dataSource: "pg-payments",
      limits: { timeoutMs: 3000, maxRows: 100 }
    },
    sql: "SELECT customer_id, ssn FROM customers WHERE customer_id = :cust_id",
    params: [{ name: "cust_id", type: "UUID", required: true, description: "Customer ID" }],
    fields: [
      { name: "customer_id", type: "UUID", permission: "Allowed", description: "id" },
      { name: "ssn", type: "STRING", permission: "Allowed", sensitive: true, description: "SSN" }
    ]
  };
}

test("R207-03: a disabled or de-roled reviewer no longer satisfies activation", async () => {
  const store = memoryStore();
  await store.datasources.create({ id: "pg-payments", name: "Payments", dialect: "postgresql" });
  await store.accounts.create({ id: "rev-1", name: "Rev", roles: [ROLES.REVIEWER], team: "t" });
  const pub = createPublicationService(store, {});
  const proposed = await pub.propose({
    apiId: "r207-03-api",
    definition: sensitiveDefinition(),
    proposedBy: { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
  });
  assert.equal(proposed.candidate.state, "AwaitingApproval");
  await pub.approve({ candidateId: proposed.candidate.id, reviewer: { id: "rev-1", roles: [ROLES.REVIEWER], team: "t" } });

  // Disable the reviewer AFTER the approval: activation must re-check.
  await store.accounts.update("rev-1", { status: "disabled", roles: [] });
  await assert.rejects(
    () =>
      pub.activate({
        candidateId: proposed.candidate.id,
        actor: { id: "admin-1", roles: [ROLES.PLATFORM_ADMIN], team: "t" }
      }),
    /approval/i
  );
});

test("R207-03: a policy change after proposal makes the candidate stale", async () => {
  const store = memoryStore();
  await store.datasources.create({ id: "pg-payments", name: "Payments", dialect: "postgresql" });
  await store.accounts.create({ id: "rev-2", name: "Rev2", roles: [ROLES.REVIEWER], team: "t" });
  const gov = require("../../src/server/governance");
  const policyA = gov.normalizePolicy({ version: "1", rules: [] }, { source: "test-a" });
  const policyB = gov.normalizePolicy({ version: "2", rules: [] }, { source: "test-b" });
  const pubA = createPublicationService(store, { policy: policyA });
  const proposed = await pubA.propose({
    apiId: "r207-03-policy-api",
    definition: sensitiveDefinition(),
    proposedBy: { id: "dev-1", roles: [ROLES.DEVELOPER_OWNER], team: "t" }
  });
  await pubA.approve({ candidateId: proposed.candidate.id, reviewer: { id: "rev-2", roles: [ROLES.REVIEWER], team: "t" } });
  assert.equal(proposed.candidate.risk.policyHash, policyA.hash);

  // Same candidate, different live policy: activation must refuse.
  const pubB = createPublicationService(store, { policy: policyB });
  await assert.rejects(
    () =>
      pubB.activate({
        candidateId: proposed.candidate.id,
        actor: { id: "admin-1", roles: [ROLES.PLATFORM_ADMIN], team: "t" }
      }),
    /policy/i
  );
});

/* ---------------------------------------------------------------- R207-04 */

test("R207-04: a rollback cannot write a release into another environment", async () => {
  const store = memoryStore();
  await store.apis.upsert({ id: "env-api", name: "Env", ownerTeam: "t" });
  await store.releases.create({
    apiId: "env-api",
    releaseNo: 1,
    definition: { api: { name: "v1", method: "GET", path: "/v1" }, fields: [], params: [] },
    definitionHash: "h1",
    environment: "dev"
  });
  const pub = createPublicationService(store, {});
  await assert.rejects(
    () =>
      pub.rollback({
        apiId: "env-api",
        toReleaseNo: 1,
        environment: "prod",
        actor: { id: "admin-1", roles: [ROLES.PLATFORM_ADMIN], team: "t" }
      }),
    /environment/
  );
});

/* ---------------------------------------------------------------- R207-13 */

test("R207-13: an error response carries the same traceId as the request header", async () => {
  const server = createStudioServer({ ephemeral: true });
  const { url, close } = await server.listen(0);
  try {
    const clientId = "trace-client-0001";
    const res = await fetch(`${url}/manage/apis`, { headers: { "x-request-id": clientId } });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(res.headers.get("x-request-id"), clientId);
    assert.equal(body.traceId, clientId, "the error body must match the logged/echoed traceId");
  } finally {
    await close();
  }
});

/* ---------------------------------------------------------------- R207-14 */

test("R207-14: key rotation does not overwrite a concurrent connection PATCH", async () => {
  const oldKey = "old_key_material_32_bytes_long_x";
  const newKey = "new_key_material_32_bytes_long_x";
  const store = createMemoryStore({
    secretKey: "instance_secret_key_32_bytes_long_",
    keyRing: { activeVersion: "v2", legacyVersion: "v1", keys: { v1: oldKey, v2: newKey } }
  });
  // A data source encrypted under the OLD key.
  const legacyStore = createMemoryStore({
    secretKey: "instance_secret_key_32_bytes_long_",
    keyRing: { activeVersion: "v1", keys: { v1: oldKey } }
  });
  const created = await legacyStore.datasources.create({
    id: "ds-race",
    name: "Race",
    dialect: "postgresql",
    connection: { host: "db.internal", database: "app", user: "u", password: "old-password" }
  });
  void created;
  // Move the ciphertext into the rotating store and scan it.
  const legacyRow = legacyStore.__state?.datasources?.get?.("ds-race");
  void legacyRow;

  // Simpler and closer to the real race: encrypt under v1 inside one store, then
  // swap the active version and write a NEW connection before rotating.
  const single = createMemoryStore({
    secretKey: "instance_secret_key_32_bytes_long_",
    keyRing: { activeVersion: "v1", keys: { v1: oldKey } }
  });
  await single.datasources.create({
    id: "ds-race",
    name: "Race",
    dialect: "postgresql",
    connection: { host: "old.internal", database: "app", user: "u", password: "old-password" }
  });
  const snapshot = await single.datasourceKeyVersions.list();
  assert.equal(snapshot.length, 1);

  // The concurrent PATCH changes the row after the scan.
  await single.datasources.update("ds-race", {
    connection: { host: "new.internal", database: "app", user: "u", password: "new-password" }
  });

  const outcome = await single.datasources.reencryptIfFingerprint("ds-race", snapshot[0].ciphertextFingerprint);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "concurrent");
  const after = await single.datasources.get("ds-race");
  assert.equal(after.connection.host, "new.internal", "the concurrent write must survive");
});

/* ----------------------------------------------------------- R207-05/19 */

test("R207-05: controlled retention keeps the chain verifiable through a signed boundary", async () => {
  const store = memoryStore();
  const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
  await store.auditEvents.create({ id: "a1", action: "seed", targetId: "t", at: old });
  await store.auditEvents.create({ id: "a2", action: "seed", targetId: "t", at: old });
  await store.auditEvents.create({ id: "a3", action: "seed", targetId: "t" });

  const purged = await store.auditEvents.purgeOlderThan(30);
  assert.equal(purged, 2);
  const boundary = await store.auditEvents.getChainStart();
  assert.ok(boundary, "a retention boundary is recorded");
  assert.equal(store.auditChain.verifyBoundary(boundary).valid, true);

  const rows = await store.auditEvents.chain({ limit: 100 });
  const verification = store.auditChain.verify(rows, { start: boundary });
  assert.equal(verification.valid, true, "the surviving chain still verifies");

  // A forged boundary is refused.
  const forged = { ...boundary, prunedRanges: [[1, 99]] };
  assert.equal(store.auditChain.verifyBoundary(forged).valid, false);
});

test("R207-19: an incomplete prefix and an invalid checkpoint are never reported as valid", async () => {
  const server = createStudioServer({ ephemeral: true, config: { store: { type: "memory" } } });
  await server.ready;
  await server.store.accounts.create({ id: "admin-1", name: "Admin", roles: [ROLES.PLATFORM_ADMIN], team: "platform" });
  const token = await server.identity.issueAuthorToken({ accountId: "admin-1" });
  for (let index = 0; index < 5; index += 1) {
    await server.store.auditEvents.create({ id: `evt-${index}`, action: "seed", targetId: "t" });
  }
  const { url, close } = await server.listen(0);
  try {
    const headers = { Authorization: `Bearer ${token.token}` };
    const partial = await (await fetch(`${url}/manage/audit/verify?limit=2`, { headers })).json();
    assert.equal(partial.complete, false);
    assert.equal(partial.valid, false);
    assert.equal(partial.reason, "incomplete");

    const full = await (await fetch(`${url}/manage/audit/verify?limit=100`, { headers })).json();
    assert.equal(full.complete, true);
    assert.equal(full.valid, true);

    const checkpoint = await (await fetch(`${url}/manage/audit/checkpoint`, { method: "POST", headers })).json();
    const broken = { ...checkpoint.checkpoint, hmac: "0".repeat(64) };
    const encoded = Buffer.from(JSON.stringify(broken), "utf8").toString("base64url");
    const withBad = await (await fetch(`${url}/manage/audit/verify?checkpoint=${encoded}`, { headers })).json();
    assert.equal(withBad.valid, false);
    assert.equal(withBad.reason, "checkpoint-invalid");
  } finally {
    await close();
  }
});

/* ---------------------------------------------------------------- R207-06 */

test("R207-06: bot business errors, empty allow-lists, redirects and email transports are enforced", async () => {
  // A non-loopback target with no allow-list is refused.
  assert.throws(() => createWebhookChannel({ url: "https://anywhere.example/hook" }), /allowedHosts/);
  // Embedded credentials are refused.
  assert.throws(
    () => createWebhookChannel({ url: "https://u:p@host.example/hook", allowedHosts: ["host.example"] }),
    /credentials/
  );
  // The email channel refuses to exist without a transport.
  assert.throws(() => createEmailChannel({ from: "a@example.com", to: ["b@example.com"] }), /SMTP transport/);

  // A 200 body that carries a WeCom business error is a failure, not a success.
  const wecom = createWebhookChannel({
    type: "wecom-bot",
    url: "http://127.0.0.1:9/hook",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ errcode: 40014, errmsg: "invalid access_token" });
      }
    })
  });
  const result = await wecom.send({ kind: "approval-sla", payload: {} });
  assert.equal(result.ok, false);
  assert.match(result.errorCode, /BIZ_40014/);

  // A redirect is never followed.
  const redirecting = createWebhookChannel({
    url: "http://127.0.0.1:9/hook",
    fetchImpl: async () => ({ ok: false, status: 302 })
  });
  const redirectResult = await redirecting.send({ kind: "approval-sla", payload: {} });
  assert.equal(redirectResult.ok, false);
  assert.equal(redirectResult.errorCode, "REDIRECT_REFUSED");
});

/* ---------------------------------------------------------------- R207-01 */

test("R207-01: identity sync uses the provider refresh contract and audits atomically", async () => {
  const store = memoryStore();
  const admin = crypto.randomBytes(32).toString("hex");
  const runtime = createAuthRuntime({
    store,
    config: {
      session: {},
      identity: {
        providers: [
          {
            id: "corp",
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
            groups: { mode: "dn-attribute", attribute: "memberOf" }
          }
        ],
        roleMap: { rules: [{ group: "reviewers", roles: [ROLES.REVIEWER], team: "sec" }] }
      }
    },
    env: { DATAAPI_SECRET_KEY: admin, DATAAPI_LDAP_BIND_PASSWORD: "bind-secret" },
    accounts: store.accounts
  });
  // The runtime created the LDAP provider from config; replace the live entry
  // with a scripted provider so the sync logic runs unchanged against a fake
  // network boundary (the enterprise directory is the external dependency).
  let active = true;
  let groups = ["reviewers"];
  const fakeProvider = {
    type: "ldap",
    async authenticate() {
      return { providerId: "corp", tenant: "corp", externalId: "u-1", displayName: "User One", groups: ["reviewers"] };
    },
    async refreshIdentity() {
      return { providerId: "corp", tenant: "corp", externalId: "u-1", groups, status: active ? "active" : "disabled" };
    }
  };
  runtime.providerById.set("corp", fakeProvider);

  const login = await runtime.loginPassword({ providerId: "corp", username: "u", password: "p" });
  assert.ok(login.accountId, "the account is created and linked");
  const link = await store.meta.get("identity.link/" + login.accountId);
  assert.equal(link.externalId, "u-1", "the external link is persisted for later refreshes");

  const recomputed = await runtime.syncIdentities();
  assert.equal(recomputed.checked, 1);
  const account = await store.accounts.get(login.accountId);
  assert.deepEqual(account.roles, [ROLES.REVIEWER]);
  assert.equal(account.team, "sec");

  // Removing the group drops the role on the next sync (not just the login).
  groups = [];
  await runtime.syncIdentities();
  const afterGroupRemoval = await store.accounts.get(login.accountId);
  assert.deepEqual(afterGroupRemoval.roles, [], "an unmapped group grants no role");

  // Deactivation disables the account and revokes the session.
  active = false;
  await runtime.syncIdentities();
  const disabled = await store.accounts.get(login.accountId);
  assert.equal(disabled.status, "disabled");

  const audits = await store.auditEvents.list({ action: "account.disabled.sync" });
  assert.ok(audits.length >= 1, "the change is audited");
});

/* ---------------------------------------------------------------- R207-06b */

test("R207-06: a long-unused credential produces one idempotent reminder", async () => {
  const store = memoryStore();
  await store.consumers.create({ id: "c-1", name: "Consumer", kind: "system", team: "t" });
  const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
  await store.credentials.create({
    consumerId: "c-1",
    name: "Key",
    tokenHash: "hash-1",
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    createdAt: old,
    lastUsedAt: old
  });
  const first = await enqueueReminders({ store, config: { channel: "ops", credentialUnusedWarnDays: 30 } });
  assert.equal(first.credentialUnused, 1);
  const second = await enqueueReminders({ store, config: { channel: "ops", credentialUnusedWarnDays: 30 } });
  assert.equal(second.credentialUnused, 0, "the reminder is idempotent");
});

/* ---------------------------------------------------------------- R207-11 */

test("R207-11: unknown identity/session keys and bad values fail startup", () => {
  assert.throws(() => normalizeServerConfig({ identity: { nope: 1 } }, process.env), /identity/);
  assert.throws(() => normalizeServerConfig({ session: { nope: 1 } }, process.env), /session/);
  assert.throws(
    () => normalizeServerConfig({ identity: { providers: [{ id: "a", type: "ldap" }, { id: "a", type: "ldap" }] } }, process.env),
    /duplicate/
  );
  assert.throws(() => normalizeServerConfig({ session: { idleTtlMs: 10, absoluteTtlMs: 5 } }, process.env), /idleTtlMs/);
  assert.throws(
    () => normalizeServerConfig({ identity: { providers: [{ id: "a", type: "ldap", bindPasswordEnv: "X", bindPassword: "y" }] } }, process.env),
    /must not set both/
  );
});

/* ---------------------------------------------------------------- R207-18 */

test("R207-18: the authorization table fails closed", () => {
  assert.equal(authorize({ id: "nobody", roles: [] }, "audit.read").reason, "no-roles");
  assert.equal(authorize({ id: "dev", roles: [ROLES.DEVELOPER_OWNER], team: "a" }, "audit.read").reason, "missing-role");
  assert.equal(authorize({ id: "dev", roles: [ROLES.DEVELOPER_OWNER], team: "a" }, "candidate.propose", { team: "b" }).reason, "cross-team");
  assert.equal(authorize({ id: "dev", roles: [ROLES.DEVELOPER_OWNER], team: "a" }, "candidate.propose", { team: "a" }).allowed, true);
  assert.equal(authorize({ id: "rev", roles: [ROLES.REVIEWER], team: "a" }, "candidate.activate", { team: "a" }).reason, "missing-role");
  assert.equal(authorize({ id: "aud", roles: [ROLES.AUDITOR] }, "keys.rotate").reason, "missing-role");
  assert.equal(authorize({ id: "adm", roles: [ROLES.PLATFORM_ADMIN] }, "keys.rotate").allowed, true);
});

/* ---------------------------------------------------------------- R207-08 */

test("R207-08: the consumer OpenAPI endpoint is real, filtered and validated", async () => {
  const server = createStudioServer({ ephemeral: true });
  await server.ready;
  await server.identity.createConsumer({ id: "cons-1", name: "Consumer", kind: "system", team: "t" });
  const credential = await server.identity.issueConsumerCredential("cons-1");
  // Publish a release with an Allowed and a Denied field.
  await server.store.datasources.create({ id: "ds-1", name: "DS", dialect: "postgresql" });
  await server.store.apis.upsert({ id: "r207-08-api", name: "API", ownerTeam: "t" });
  await server.store.releases.create({
    apiId: "r207-08-api",
    releaseNo: 1,
    definition: {
      api: { name: "API", description: "d", method: "GET", path: "/r207", environment: "prod" },
      sql: "SELECT a, b FROM t WHERE a = :x",
      params: [{ name: "x", type: "STRING", required: true, source: "query" }],
      fields: [
        { name: "a", type: "STRING", permission: "Allowed" },
        { name: "b", type: "STRING", permission: "Denied" }
      ]
    },
    definitionHash: "h",
    environment: "prod"
  });
  await server.store.apis.upsert({ id: "r207-08-api", activeReleases: { prod: 1 }, activeReleaseNo: 1 });
  await server.store.bindings.create({
    id: "bind-1",
    consumerId: "cons-1",
    apiId: "r207-08-api",
    environment: "prod",
    allowedFields: ["a", "b"],
    status: "active",
    expiresAt: new Date(Date.now() + 86400000).toISOString()
  });

  const { url, close } = await server.listen(0);
  try {
    const res = await fetch(`${url}/svc/_openapi`, { headers: { Authorization: `Bearer ${credential.token}` } });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("x-openapi-validator-version"), "a real validator ran");
    const document = await res.json();
    assert.equal(document.openapi, "3.1.0");
    assert.ok(document.paths["/r207"], "the published path is present");
    const serialized = JSON.stringify(document);
    assert.ok(serialized.includes("\"a\""), "the Allowed field is documented");
    assert.equal(serialized.includes("\"b\""), false, "a Denied field never appears");
  } finally {
    await close();
  }
});

/* ---------------------------------------------------------------- R207-07 */

test("R207-07: the modern MCP transport validates metadata, origin and subscriptions", async () => {
  const server = createStudioServer({ ephemeral: true });
  await server.ready;
  await server.identity.createConsumer({ id: "mcp-cons", name: "MCP", kind: "system", team: "t" });
  const credential = await server.identity.issueConsumerCredential("mcp-cons");
  const { url, close } = await server.listen(0);
  try {
    const base = { Authorization: `Bearer ${credential.token}`, "Content-Type": "application/json" };
    // A modern request without params._meta is refused before it runs.
    const missingMeta = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...base, "Mcp-Protocol-Version": "2026-07-28" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    assert.equal(missingMeta.status, 400);
    assert.equal((await missingMeta.json()).code, -32600);

    // Header/body mismatch is refused with the documented code.
    const mismatch = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...base, "Mcp-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { protocolVersion: "2026-07-28" } } })
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).code, -32020);

    // An untrusted Origin is refused.
    const badOrigin = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...base, Origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })
    });
    assert.equal(badOrigin.status, 403);

    // A valid modern call succeeds and echoes the protocol version header.
    const ok = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...base, "Mcp-Protocol-Version": "2026-07-28" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/list",
        params: { _meta: { protocolVersion: "2026-07-28" } }
      })
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("mcp-protocol-version"), "2026-07-28");

    // 2025-11-25 is a session-based version: a non-initialize request without a
    // session id is refused.
    const sessionRequired = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...base, "Mcp-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} })
    });
    assert.equal(sessionRequired.status, 400);

    // subscriptions/listen opens an SSE stream whose first event acknowledges.
    // The acknowledgement is the 2026-07-28 `notifications/subscriptions/
    // acknowledged` (the earlier `notifications/acknowledged` is not a method
    // that revision defines) and carries the subscription's own `_meta` key.
    const controller = new AbortController();
    const stream = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { ...base, "Mcp-Protocol-Version": "2026-07-28" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "subscriptions/listen",
        params: { _meta: { protocolVersion: "2026-07-28" } }
      }),
      signal: controller.signal
    });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    const first = await reader.read();
    const text = Buffer.from(first.value).toString("utf8");
    assert.match(text, /"method":"notifications\/subscriptions\/acknowledged"/);
    assert.match(text, /io\.modelcontextprotocol\/subscriptionId/);
    controller.abort();
  } finally {
    await close();
  }
});
