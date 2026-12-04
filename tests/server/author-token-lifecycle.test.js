"use strict";

// Static author-token lifecycle (G3 §3): source-address binding and rotation.
//
// Two gaps are pinned here. The identity service has always supported an
// `ipAllowlist` on a static `dpat_` token, but nothing on the HTTP or CLI
// surface ever passed one through, so the feature was unreachable. And there
// was no rotation at all: the only way to replace a leaked static token was
// revoke-then-issue, which leaves a window with no working credential and, if
// the issue half fails, no way back.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const crypto = require("node:crypto");

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const DAY_MS = 24 * 60 * 60 * 1000;

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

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

test("a static author token can be bound to a source allow-list and rotated in one transaction", async () => {
  const server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
  const running = await server.listen(0, "127.0.0.1");
  try {
    await server.identity.createAccount({ id: "tok-admin", name: "Tok Admin", roles: [ROLES.PLATFORM_ADMIN] });
    await server.identity.createAccount({ id: "tok-svc", name: "Tok Service", kind: "service", roles: [ROLES.DEVELOPER_OWNER] });
    await server.identity.createAccount({ id: "tok-other", name: "Tok Other", roles: [ROLES.DEVELOPER_OWNER] });
    const admin = await server.identity.issueAuthorToken({ accountId: "tok-admin" });
    const headers = { Authorization: `Bearer ${admin.rawToken}` };

    // --- source-address binding (the HTTP surface now carries it) -----------
    const issued = await jsonFetch(`${running.url}/manage/tokens`, {
      method: "POST",
      headers,
      body: { accountId: "tok-svc", name: "Bound token", ipAllowlist: ["10.0.0.7", "10.0.0.8"] }
    });
    assert.equal(issued.status, 200, issued.text);
    assert.deepEqual(issued.body.ipAllowlist, ["10.0.0.7", "10.0.0.8"]);

    const bound = await server.identity.authenticateAuthor(issued.body.rawToken, { ip: "10.0.0.7" });
    assert.ok(bound, "a listed address authenticates");
    assert.equal(await server.identity.authenticateAuthor(issued.body.rawToken, { ip: "10.0.0.9" }), null, "an unlisted address is refused");
    assert.equal(await server.identity.authenticateAuthor(issued.body.rawToken, { ip: null }), null, "a request that cannot present an address is refused");
    assert.equal(await server.identity.authenticateAuthor(issued.body.rawToken), null, "the binding is not bypassed by omitting the address");

    // A malformed allow-list is refused rather than silently ignored.
    const malformed = await jsonFetch(`${running.url}/manage/tokens`, {
      method: "POST",
      headers,
      body: { accountId: "tok-svc", ipAllowlist: [""] }
    });
    assert.equal(malformed.status, 400);
    const notAList = await jsonFetch(`${running.url}/manage/tokens`, {
      method: "POST",
      headers,
      body: { accountId: "tok-svc", ipAllowlist: "10.0.0.7" }
    });
    assert.equal(notAList.status, 400);

    // --- rotation ----------------------------------------------------------
    const rotated = await jsonFetch(`${running.url}/manage/tokens/${issued.body.id}/rotate`, {
      method: "POST",
      headers,
      body: { ttlDays: 5 }
    });
    assert.equal(rotated.status, 200, rotated.text);
    assert.equal(rotated.body.previousTokenId, issued.body.id);
    assert.ok(rotated.body.rawToken && rotated.body.rawToken.startsWith("dpat_"));
    assert.notEqual(rotated.body.rawToken, issued.body.rawToken);
    // The binding is part of what was rotated, so it survives by default...
    assert.deepEqual(rotated.body.ipAllowlist, ["10.0.0.7", "10.0.0.8"]);
    const rotatedExpiry = Date.parse(rotated.body.expiresAt);
    assert.ok(rotatedExpiry > Date.now() + 4 * DAY_MS && rotatedExpiry < Date.now() + 6 * DAY_MS, "the requested lifetime is honoured");

    // ...and the old token stops working the moment the new one exists.
    assert.equal(await server.identity.authenticateAuthor(issued.body.rawToken, { ip: "10.0.0.7" }), null, "the previous token is revoked by the rotation");
    const newBound = await server.identity.authenticateAuthor(rotated.body.rawToken, { ip: "10.0.0.7" });
    assert.ok(newBound, "the rotated token authenticates from a listed address");
    assert.equal(newBound.id, "tok-svc");
    assert.equal(newBound.tokenId, rotated.body.id, "the rotated token is the one that authenticates");

    // An explicit allow-list replaces the inherited one; an empty list clears it
    // (an omitted key, by contrast, keeps it — asserted above).
    const rebound = await jsonFetch(`${running.url}/manage/tokens/${rotated.body.id}/rotate`, {
      method: "POST",
      headers,
      body: { ipAllowlist: [] }
    });
    assert.equal(rebound.status, 200, rebound.text);
    assert.deepEqual(rebound.body.ipAllowlist, []);
    assert.ok(await server.identity.authenticateAuthor(rebound.body.rawToken, { ip: "10.0.0.9" }), "an unbound token authenticates from anywhere");

    // The rotation is audited, and the audit ties the two ids together.
    const audit = await server.store.auditEvents.list({ action: "token.rotate", limit: 10 });
    assert.ok(audit.length >= 2, "every rotation writes an audit event");
    const entry = audit.find((event) => event.targetId === rotated.body.id);
    assert.ok(entry, "the audit row names the new token");
    assert.equal(entry.details.replacedId, issued.body.id);
    assert.equal(entry.details.replacementId, rotated.body.id);
    assert.equal(entry.details.kind, "service");

    // --- refusals ----------------------------------------------------------
    const again = await jsonFetch(`${running.url}/manage/tokens/${issued.body.id}/rotate`, { method: "POST", headers, body: {} });
    assert.equal(again.status, 400, "rotating a revoked token is refused");
    const unknown = await jsonFetch(`${running.url}/manage/tokens/tok_missing/rotate`, { method: "POST", headers, body: {} });
    assert.equal(unknown.status, 404);

    // A non-admin may rotate its own token but not somebody else's.
    await server.identity.issueAuthorToken({ accountId: "tok-other" });
    const ownToken = await server.identity.issueAuthorToken({ accountId: "tok-other" });
    const otherHeaders = { Authorization: `Bearer ${ownToken.rawToken}` };
    const own = await jsonFetch(`${running.url}/manage/tokens/${ownToken.id}/rotate`, { method: "POST", headers: otherHeaders, body: {} });
    assert.equal(own.status, 200, own.text);
    // The rotation is immediately effective over HTTP: the replacement secret
    // is the one that authenticates from here on.
    const rotatedOtherHeaders = { Authorization: `Bearer ${own.body.rawToken}` };
    const selfCheck = await jsonFetch(`${running.url}/manage/tokens`, { headers: rotatedOtherHeaders });
    assert.equal(selfCheck.status, 200, "the rotated secret is a working credential");
    const foreign = await jsonFetch(`${running.url}/manage/tokens/${rebound.body.id}/rotate`, { method: "POST", headers: rotatedOtherHeaders, body: {} });
    assert.equal(foreign.status, 403, "an actor must not rotate another account's token");
    // The refused rotation left the target alone.
    assert.ok(await server.identity.authenticateAuthor(rebound.body.rawToken, { ip: "10.0.0.9" }), "a refused rotation does not revoke the target");
  } finally {
    await server.close();
  }
});

test("rotation cannot renew a person token past the migration deadline", async () => {
  // The person-token window closed in the past: issuing is refused, and
  // rotation must be refused by the SAME policy, or it would become a renewal
  // path that outlives the migration.
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: { serviceTokens: { allowPersonTokens: true, personTokenDeadline: new Date(Date.now() - DAY_MS).toISOString() } }
  });
  try {
    await server.identity.createAccount({ id: "late-person", name: "Late Person", roles: [ROLES.DEVELOPER_OWNER] });
    await assert.rejects(
      () => server.identity.issueAuthorToken({ accountId: "late-person" }),
      /person-token migration window is closed/
    );

    // A person token issued while the window was still open is written
    // directly, since the issuance path is now closed on this server.
    const live = await server.store.authorTokens.create({
      tokenHash: sha256Hex("dpat_left_over_from_before_the_deadline"),
      accountId: "late-person",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "default",
      scope: "author",
      tokenKind: "person",
      ipAllowlist: [],
      name: "Pre-deadline person token",
      tokenPrefix: "dpat_early",
      expiresAt: new Date(Date.now() + 10 * DAY_MS).toISOString(),
      revokedAt: null,
      createdAt: new Date().toISOString()
    });
    await assert.rejects(() => server.identity.rotateAuthorToken(live.id, {}), /person-token migration window is closed/);
    // The refusal left the credential alone rather than half-rotating it.
    const still = await server.store.authorTokens.getById(live.id);
    assert.equal(Boolean(still && still.revokedAt), false, "a refused rotation does not revoke the original");

    // A service token on the same server is unaffected: the policy is per kind.
    await server.identity.createAccount({ id: "late-svc", name: "Late Service", kind: "service", roles: [ROLES.DEVELOPER_OWNER] });
    const svc = await server.identity.issueAuthorToken({ accountId: "late-svc" });
    const rotatedSvc = await server.identity.rotateAuthorToken(svc.id, {});
    assert.equal(rotatedSvc.previousTokenId, svc.id);
    assert.equal(rotatedSvc.tokenKind, "service");
  } finally {
    await server.close();
  }
});

test("rotation refuses a token that is revoked, unknown, or whose account is gone", async () => {
  const server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
  try {
    await server.identity.createAccount({ id: "svc-dis", name: "Disabled Service", kind: "service", roles: [ROLES.DEVELOPER_OWNER] });
    const token = await server.identity.issueAuthorToken({ accountId: "svc-dis" });
    // Disabling an account revokes its tokens immediately, so the rotation is
    // refused as "already revoked" before the account state is reached.
    await server.identity.updateAccount("svc-dis", { status: "disabled" });
    assert.equal(await server.identity.revokeAuthorToken(token.id), false, "disabling already revoked the token");
    await assert.rejects(() => server.identity.rotateAuthorToken(token.id, {}), /already revoked/);

    // A live token whose account has been disabled cannot be rotated either.
    await server.identity.createAccount({ id: "svc-2", name: "Service Two", kind: "service", roles: [ROLES.DEVELOPER_OWNER] });
    const second = await server.identity.issueAuthorToken({ accountId: "svc-2" });
    await server.store.accounts.update("svc-2", { status: "disabled" });
    await assert.rejects(() => server.identity.rotateAuthorToken(second.id, {}), /is disabled/);

    // A live token whose account is gone is refused rather than re-issued
    // against a dangling account id. Accounts have no delete in the store, so
    // the row is written straight into the token namespace.
    const orphan = await server.store.authorTokens.create({
      tokenHash: sha256Hex("dpat_orphaned_token"),
      accountId: "account-that-does-not-exist",
      roles: [ROLES.DEVELOPER_OWNER],
      team: "default",
      scope: "author",
      tokenKind: "service",
      ipAllowlist: [],
      name: "Orphaned",
      tokenPrefix: "dpat_orph",
      expiresAt: new Date(Date.now() + 10 * DAY_MS).toISOString(),
      revokedAt: null,
      createdAt: new Date().toISOString()
    });
    await assert.rejects(() => server.identity.rotateAuthorToken(orphan.id, {}), /not found/);

    await assert.rejects(() => server.identity.rotateAuthorToken("", {}), /id is required/);
    await assert.rejects(() => server.identity.rotateAuthorToken("tok_missing", {}), /not found/);
  } finally {
    await server.close();
  }
});
