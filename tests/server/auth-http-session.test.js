"use strict";

// HTTP identity integration (review-05 §2): session cookie login over the real
// store, the CLI device-code flow, logout/renew, and the read-only auditor role.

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
  const res = await fetch(url, { ...options, headers, body, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, body: json, text };
}

function cookieOf(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("set-cookie")];
  const first = (raw || []).find(Boolean);
  return first ? first.split(";")[0] : null;
}

test("HTTP identity: providers listing, device-code login, session renew/logout, auditor read-only", async () => {
  // The browser-cookie portion of this test runs over plain loopback HTTP. That
  // is the explicit local-development exception: the cookie policy must be
  // built with secure:false + allowInsecureLoopback, and the request must come
  // from a loopback peer with a loopback Host. The default is to refuse it.
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: {
      session: {
        secure: false,
        allowInsecureLoopback: true,
        devLoopbackHosts: ["127.0.0.1", "localhost"]
      }
    }
  });
  const running = await server.listen(0);
  const baseUrl = running.url;

  try {
    await server.identity.createAccount({
      id: "admin-user",
      name: "Admin User",
      roles: [ROLES.PLATFORM_ADMIN]
    });
    const author = await server.identity.issueAuthorToken({ accountId: "admin-user" });
    const authorHeaders = { Authorization: `Bearer ${author.rawToken}` };

    // A provider list is public and never leaks a secret.
    const providers = await jsonFetch(`${baseUrl}/auth/providers`);
    assert.equal(providers.status, 200);
    assert.deepEqual(providers.body.providers, []);

    // Device-code login: start (public), approve (authenticated), claim.
    const started = await jsonFetch(`${baseUrl}/auth/device/start`, {
      method: "POST",
      body: { clientBinding: "cli-test" }
    });
    assert.equal(started.status, 200);
    assert.match(started.body.userCode, /^[A-Z2-9]{8}$/);

    // Polling before approval reports "pending" rather than an error.
    const early = await jsonFetch(`${baseUrl}/auth/device/token`, {
      method: "POST",
      body: { requestSecret: started.body.requestSecret, clientBinding: "cli-test" }
    });
    assert.equal(early.status, 200);
    assert.equal(early.body.status, "pending");

    const approve = await jsonFetch(`${baseUrl}/auth/device/approve`, {
      method: "POST",
      headers: authorHeaders,
      body: { userCode: started.body.userCode }
    });
    assert.equal(approve.status, 200);
    assert.equal(approve.body.approved, true);
    assert.equal(approve.body.accountId, "admin-user");

    const claimed = await jsonFetch(`${baseUrl}/auth/device/token`, {
      method: "POST",
      body: { requestSecret: started.body.requestSecret, clientBinding: "cli-test" }
    });
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.status, "approved");
    assert.ok(claimed.body.token);
    assert.ok(claimed.body.csrfToken);
    assert.deepEqual(claimed.body.roles, [ROLES.PLATFORM_ADMIN]);

    // A second claim of the same request is refused: the single-use claim is
    // consumed atomically.
    const reclaim = await jsonFetch(`${baseUrl}/auth/device/token`, {
      method: "POST",
      body: { requestSecret: started.body.requestSecret, clientBinding: "cli-test" }
    });
    assert.equal(reclaim.status, 409);

    // The CLI token is a person session; it authenticates /manage.
    const whoami = await jsonFetch(`${baseUrl}/manage/auth/session`, {
      headers: { Authorization: `Bearer ${claimed.body.token}` }
    });
    assert.equal(whoami.status, 200);
    assert.equal(whoami.body.id, "admin-user");
    assert.ok(Array.isArray(whoami.body.providers));

    // A browser session works through the HttpOnly cookie, and a write without
    // the CSRF token is refused while the correct one is accepted.
    const browserLogin = await jsonFetch(`${baseUrl}/auth/device/start`, { method: "POST", body: { clientBinding: "browser" } });
    await jsonFetch(`${baseUrl}/auth/device/approve`, {
      method: "POST",
      headers: authorHeaders,
      body: { userCode: browserLogin.body.userCode }
    });
    const browserClaim = await jsonFetch(`${baseUrl}/auth/device/token`, {
      method: "POST",
      body: { requestSecret: browserLogin.body.requestSecret, clientBinding: "browser" }
    });

    // Issue a real cookie session for the browser by logging in through the
    // device flow is CLI-shaped; use the session manager directly to model the
    // browser cookie, then prove the cookie + CSRF gates.
    const issued = await server.auth.sessionManager.issue({ accountId: "admin-user" });
    const cookie = `dataapi_session=${issued.token}`;
    const sessionRead = await jsonFetch(`${baseUrl}/manage/auth/session`, { headers: { Cookie: cookie } });
    assert.equal(sessionRead.status, 200);
    assert.equal(sessionRead.body.id, "admin-user");

    const withoutCsrf = await jsonFetch(`${baseUrl}/manage/apis/does-not-exist/candidates`, {
      method: "POST",
      headers: { Cookie: cookie },
      body: { definition: {} }
    });
    assert.equal(withoutCsrf.status, 403);

    const renewed = await jsonFetch(`${baseUrl}/manage/auth/renew`, {
      method: "POST",
      headers: { Cookie: cookie, "x-csrf-token": issued.csrfToken }
    });
    assert.equal(renewed.status, 200);
    assert.equal(renewed.body.renewed, true);

    const logout = await jsonFetch(`${baseUrl}/manage/auth/logout`, {
      method: "POST",
      headers: { Cookie: cookie, "x-csrf-token": issued.csrfToken }
    });
    assert.equal(logout.status, 200);
    const afterLogout = await jsonFetch(`${baseUrl}/manage/auth/session`, { headers: { Cookie: cookie } });
    assert.equal(afterLogout.status, 401);

    // auditor: read-only access to audit/jobs/health/settings and nothing else.
    await server.identity.createAccount({ id: "auditor-user", name: "Auditor", roles: [ROLES.AUDITOR] });
    const auditor = await server.identity.issueAuthorToken({ accountId: "auditor-user" });
    const auditorHeaders = { Authorization: `Bearer ${auditor.rawToken}` };
    assert.equal((await jsonFetch(`${baseUrl}/manage/audit`, { headers: auditorHeaders })).status, 200);
    assert.equal((await jsonFetch(`${baseUrl}/manage/settings`, { headers: auditorHeaders })).status, 200);
    assert.equal((await jsonFetch(`${baseUrl}/manage/system/jobs`, { headers: auditorHeaders })).status, 200);
    assert.equal((await jsonFetch(`${baseUrl}/manage/system/health`, { headers: auditorHeaders })).status, 200);
    // ...but not a management write.
    assert.equal((await jsonFetch(`${baseUrl}/manage/accounts`, { headers: auditorHeaders })).status, 403);
    assert.equal((await jsonFetch(`${baseUrl}/manage/datasources`, { headers: auditorHeaders })).status, 403);
  } finally {
    await server.close();
  }
});
