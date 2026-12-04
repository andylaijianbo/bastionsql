"use strict";

// Consumer credential lifetime + rotation (review-06 §3): every machine
// credential carries a bounded future expiry, and a rotation issues the new
// secret while revoking the previous one in the same transaction.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const DAY_MS = 24 * 60 * 60 * 1000;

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

test("credential TTL default/max/future enforcement and one-transaction rotation", async () => {
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: { store: { type: "memory" }, credentials: { defaultTtlDays: 30, maxTtlDays: 60 } }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    await server.identity.createAccount({ id: "cred-admin", name: "Cred Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const author = await server.identity.issueAuthorToken({ accountId: "cred-admin" });
    const headers = { Authorization: `Bearer ${author.rawToken}` };
    await server.identity.createConsumer({ id: "cred-app", name: "Cred App", team: "t" });

    const now = Date.now();
    // 1. No expiresAt is not "forever": the configured default is applied.
    const defaulted = await jsonFetch(`${running.url}/manage/consumers/cred-app/credentials`, {
      method: "POST",
      headers,
      body: { name: "Default TTL" }
    });
    assert.equal(defaulted.status, 200);
    const defaultExpiry = Date.parse(defaulted.body.expiresAt);
    assert.ok(Number.isFinite(defaultExpiry), "the default credential has a real expiry");
    assert.ok(defaultExpiry > now + 29 * DAY_MS && defaultExpiry < now + 31 * DAY_MS, "the default TTL is the configured 30 days");

    // 2. A past date is refused.
    const past = await jsonFetch(`${running.url}/manage/consumers/cred-app/credentials`, {
      method: "POST",
      headers,
      body: { expiresAt: new Date(now - DAY_MS).toISOString() }
    });
    assert.equal(past.status, 400);

    // 3. A date beyond the configured maximum is refused.
    const tooLong = await jsonFetch(`${running.url}/manage/consumers/cred-app/credentials`, {
      method: "POST",
      headers,
      body: { expiresAt: new Date(now + 90 * DAY_MS).toISOString() }
    });
    assert.equal(tooLong.status, 400);

    // 4. An unparseable date is refused.
    const invalid = await jsonFetch(`${running.url}/manage/consumers/cred-app/credentials`, {
      method: "POST",
      headers,
      body: { expiresAt: "not-a-date" }
    });
    assert.equal(invalid.status, 400);

    // 5. Rotation: the new secret authenticates and the old one does not.
    const issued = await jsonFetch(`${running.url}/manage/consumers/cred-app/credentials`, {
      method: "POST",
      headers,
      body: { name: "Before Rotation", expiresAt: new Date(now + 10 * DAY_MS).toISOString() }
    });
    assert.equal(issued.status, 200);

    const rotated = await jsonFetch(`${running.url}/manage/consumers/cred-app/credentials/${issued.body.credentialId}/rotate`, {
      method: "POST",
      headers,
      body: {}
    });
    assert.equal(rotated.status, 200, rotated.text);
    assert.equal(rotated.body.previousCredentialId, issued.body.credentialId);
    assert.ok(rotated.body.rawSecret);
    assert.notEqual(rotated.body.rawSecret, issued.body.rawSecret);

    assert.equal(await server.identity.authenticateConsumer(issued.body.rawSecret), null, "the previous secret is revoked by the rotation");
    const newSecretAccepted = await server.identity.authenticateConsumer(rotated.body.rawSecret);
    assert.ok(newSecretAccepted, "the rotated secret authenticates");
    assert.equal(newSecretAccepted.consumerId, "cred-app");

    // 6. A rotation of an already-revoked credential is refused.
    const again = await jsonFetch(`${running.url}/manage/consumers/cred-app/credentials/${issued.body.credentialId}/rotate`, {
      method: "POST",
      headers,
      body: {}
    });
    assert.equal(again.status, 400);

    // 7. The rotation is audited.
    const audit = await server.store.auditEvents.list({ action: "credential.rotate", limit: 10 });
    assert.ok(audit.length >= 1, "the rotation writes an audit event");
  } finally {
    await server.close();
  }
});
