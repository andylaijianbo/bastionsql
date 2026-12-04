"use strict";

/**
 * Contract tests for src/server/auth/providers/feishu.js.
 *
 * Endpoints, request bodies and error codes follow the official Feishu
 * documentation verified on 2026-10-04 (see ADR-0028 and
 * docs/issues/2026-10-04-productization-review-20-provider-protocol-evidence.md):
 *   - authorize: https://accounts.feishu.cn/open-apis/authen/v1/authorize (GET)
 *   - token:     https://open.feishu.cn/open-apis/authen/v2/oauth/token (POST, JSON)
 *   - user info: https://open.feishu.cn/open-apis/authen/v1/user_info (GET)
 *   - contact:   https://open.feishu.cn/open-apis/contact/v3/users/:user_id (GET)
 * A real tenant still has to be verified; these are simulated-round-trip tests.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createIdentityProvider, AuthProviderError, ERROR_CODES } = require("../../src/server/auth/providers");
const { createScriptedFetch, header, jsonResponse, parseBody } = require("../fixtures/auth/harness");

const APP_ID = "cli_test_app";
const APP_SECRET = "app-secret-value";
const TENANT = "tenant-abc";
const REDIRECT = "https://studio.example/auth/feishu/callback";
const USER_TOKEN = "u-token-value";
const TENANT_TOKEN = "t-token-value";

function baseConfig(overrides = {}) {
  return {
    providerId: "feishu",
    type: "feishu",
    appId: APP_ID,
    appSecret: APP_SECRET,
    tenant: TENANT,
    redirectUri: REDIRECT,
    scopes: ["contact:user.base:readonly", "contact:contact.base:readonly"],
    ...overrides
  };
}

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthProviderError, `expected AuthProviderError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

function tokenOk() {
  return jsonResponse(200, { code: 0, access_token: USER_TOKEN, expires_in: 7200, token_type: "Bearer", scope: "contact:user.base:readonly" });
}

function userInfoOk(overrides = {}) {
  return jsonResponse(200, {
    code: 0,
    msg: "success",
    data: {
      open_id: "ou_alice",
      union_id: "on_alice",
      tenant_key: TENANT,
      name: "Alice Chen",
      en_name: "Alice",
      email: "alice@example.com",
      user_id: "uid-alice",
      ...overrides
    }
  });
}

function tenantTokenOk() {
  return jsonResponse(200, { code: 0, msg: "ok", tenant_access_token: TENANT_TOKEN, expire: 7200 });
}

function contactUserOk(overrides = {}) {
  return jsonResponse(200, {
    code: 0,
    msg: "success",
    data: {
      user: {
        open_id: "ou_alice",
        union_id: "on_alice",
        name: "Alice Chen",
        status: { is_activated: true, is_resigned: false, is_exited: false, is_frozen: false, is_unjoin: false },
        department_ids: ["od-2", "od-1"],
        ...overrides
      }
    }
  });
}

function fullFetch(overrides = {}) {
  return createScriptedFetch(async (call) => {
    if (call.url.endsWith("/open-apis/authen/v2/oauth/token")) return overrides.token ? overrides.token(call) : tokenOk();
    if (call.url.endsWith("/open-apis/authen/v1/user_info")) return overrides.userInfo ? overrides.userInfo(call) : userInfoOk();
    if (call.url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
      return overrides.tenantToken ? overrides.tenantToken(call) : tenantTokenOk();
    }
    if (call.url.includes("/open-apis/contact/v3/users/")) return overrides.contact ? overrides.contact(call) : contactUserOk();
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });
}

describe("feishu configuration and authorize url", () => {
  test("unknown fields and non-boolean pkce are rejected", () => {
    assert.throws(() => createIdentityProvider(baseConfig({ appSecretFile: "/run/secret" })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ pkce: "true" })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ timeouts: { requestMs: 1000, retries: 2 } })), assertCode(ERROR_CODES.CONFIG_INVALID));
  });

  test("non-HTTPS api base is refused", () => {
    assert.throws(
      () => createIdentityProvider(baseConfig({ apiBase: "http://open.feishu.cn" })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
  });

  test("authorize url matches the documented host, path and parameters", () => {
    const provider = createIdentityProvider(baseConfig(), { fetch: fullFetch() });
    const url = new URL(provider.buildAuthorizeUrl({ state: "state-123" }));
    assert.equal(url.origin, "https://accounts.feishu.cn");
    assert.equal(url.pathname, "/open-apis/authen/v1/authorize");
    assert.equal(url.searchParams.get("client_id"), APP_ID);
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
    assert.equal(url.searchParams.get("state"), "state-123");
    assert.equal(url.searchParams.get("scope"), "contact:user.base:readonly contact:contact.base:readonly");
    assert.equal(url.searchParams.get("code_challenge"), null);
  });

  test("PKCE challenge is only present when the provider is configured for PKCE", () => {
    const provider = createIdentityProvider(baseConfig({ pkce: true }), { fetch: fullFetch() });
    const url = new URL(provider.buildAuthorizeUrl({ state: "s", codeChallenge: "challenge-value" }));
    assert.equal(url.searchParams.get("code_challenge"), "challenge-value");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  });
});

describe("feishu authentication", () => {
  test("exchanges the code server-side with the documented JSON body", async () => {
    const fetchImpl = fullFetch();
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    const identity = await provider.authenticate({ code: "code-1" });

    const tokenCall = fetchImpl.calls[0];
    assert.equal(tokenCall.method, "POST");
    assert.equal(tokenCall.url, "https://open.feishu.cn/open-apis/authen/v2/oauth/token");
    assert.equal(header(tokenCall, "content-type"), "application/json; charset=utf-8");
    const body = parseBody(tokenCall);
    assert.deepEqual(body, {
      grant_type: "authorization_code",
      client_id: APP_ID,
      client_secret: APP_SECRET,
      code: "code-1",
      redirect_uri: REDIRECT
    });
    assert.equal(Object.prototype.hasOwnProperty.call(body, "code_verifier"), false);

    const infoCall = fetchImpl.calls[1];
    assert.equal(infoCall.url, "https://open.feishu.cn/open-apis/authen/v1/user_info");
    assert.equal(header(infoCall, "authorization"), `Bearer ${USER_TOKEN}`);

    assert.deepEqual(identity, {
      providerId: "feishu",
      providerType: "feishu",
      tenant: TENANT,
      externalId: "on_alice",
      externalIdType: "union_id",
      displayName: "Alice Chen",
      email: "alice@example.com",
      groups: ["od-1", "od-2"],
      status: "active"
    });
  });

  test("sends code_verifier only when the caller supplies it", async () => {
    const fetchImpl = fullFetch();
    const provider = createIdentityProvider(baseConfig({ pkce: true }), { fetch: fetchImpl });
    await provider.authenticate({ code: "code-1", codeVerifier: "verifier-value" });
    assert.equal(parseBody(fetchImpl.calls[0]).code_verifier, "verifier-value");
  });

  test("a rejected authorization code is a stable error and is never retried", async () => {
    const fetchImpl = fullFetch({ token: () => jsonResponse(400, { code: 20065, error: "invalid_grant", error_description: "code used" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "used-code" }), assertCode(ERROR_CODES.CODE_REJECTED));
    assert.equal(fetchImpl.calls.length, 1);
  });

  test("an expired authorization code is distinguished from an invalid one", async () => {
    const fetchImpl = fullFetch({ token: () => jsonResponse(400, { code: 20004, error: "invalid_grant" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "old-code" }), assertCode(ERROR_CODES.CODE_EXPIRED));
  });

  test("identity from another tenant is refused", async () => {
    const fetchImpl = fullFetch({ userInfo: () => userInfoOk({ tenant_key: "other-tenant" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.TENANT_MISMATCH));
  });

  test("a resigned employee is refused from the identity endpoint", async () => {
    const fetchImpl = fullFetch({ userInfo: () => jsonResponse(200, { code: 20021, msg: "User resigned" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.IDENTITY_DISABLED));
  });

  test("app secret never appears in a failure", async () => {
    const fetchImpl = fullFetch({
      token: () => jsonResponse(500, `upstream exploded with client_secret=${APP_SECRET}&app_secret=${APP_SECRET}`)
    });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), (error) => {
      assert.ok(error instanceof AuthProviderError);
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes(APP_SECRET), false);
      return true;
    });
  });
});

describe("feishu groups and status", () => {
  test("a contact response for a different or unnamed user is refused", async () => {
    const otherUser = createIdentityProvider(
      baseConfig(),
      { fetch: fullFetch({ contact: () => contactUserOk({ union_id: "on_someone_else" }) }) }
    );
    await assert.rejects(otherUser.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.IDENTITY_MISMATCH));

    const missingId = createIdentityProvider(
      baseConfig(),
      { fetch: fullFetch({ contact: () => contactUserOk({ union_id: undefined }) }) }
    );
    await assert.rejects(missingId.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.IDENTITY_MISMATCH));
  });

  test("an identity object from another provider, tenant or id type is refused", async () => {
    const provider = createIdentityProvider(baseConfig(), { fetch: fullFetch() });
    await assert.rejects(
      provider.fetchGroups({ externalId: "on_alice", providerId: "other-feishu" }),
      assertCode(ERROR_CODES.IDENTITY_MISMATCH)
    );
    await assert.rejects(provider.isActive({ externalId: "on_alice", tenant: "other" }), assertCode(ERROR_CODES.IDENTITY_MISMATCH));
    await assert.rejects(
      provider.refreshIdentity({ externalId: "on_alice", externalIdType: "open_id" }),
      assertCode(ERROR_CODES.IDENTITY_TYPE_MISMATCH)
    );
  });

  test("missing contact permission is a permission error, not an empty group list", async () => {
    const fetchImpl = fullFetch({
      contact: () => jsonResponse(403, { code: 99991679, msg: "Unauthorized", error: { log_id: "x" } })
    });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.PERMISSION_DENIED));
    await assert.rejects(provider.fetchGroups({ externalId: "on_alice" }), assertCode(ERROR_CODES.PERMISSION_DENIED));
  });

  test("groups are not silently dropped when capabilities are declared unavailable", async () => {
    const fetchImpl = fullFetch();
    const provider = createIdentityProvider(baseConfig({ groupSource: "none" }), { fetch: fetchImpl });
    const identity = await provider.authenticate({ code: "code-1" });
    assert.deepEqual(identity.groups, []);
    assert.equal(identity.status, "unknown");
    assert.equal(provider.capabilities.groups, false);
    assert.equal(fetchImpl.calls.some((c) => c.url.includes("/contact/v3/users/")), false);
  });

  test("isActive requires explicit activation flags and treats missing flags as unknown", async () => {
    const active = createIdentityProvider(baseConfig(), { fetch: fullFetch() });
    assert.equal(await active.isActive({ externalId: "on_alice" }), true);

    const partial = createIdentityProvider(
      baseConfig(),
      { fetch: fullFetch({ contact: () => contactUserOk({ status: { is_resigned: false } }) }) }
    );
    await assert.rejects(partial.isActive({ externalId: "on_alice" }), assertCode(ERROR_CODES.IDENTITY_UNKNOWN));

    const resigned = createIdentityProvider(
      baseConfig(),
      { fetch: fullFetch({ contact: () => contactUserOk({ status: { is_activated: true, is_resigned: true } }) }) }
    );
    assert.equal(await resigned.isActive({ externalId: "on_alice" }), false);
  });

  test("tenant access token is cached across contact lookups", async () => {
    const fetchImpl = fullFetch();
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await provider.fetchGroups({ externalId: "on_alice" });
    await provider.fetchGroups({ externalId: "on_alice" });
    const tokenCalls = fetchImpl.calls.filter((c) => c.url.endsWith("/auth/v3/tenant_access_token/internal"));
    assert.equal(tokenCalls.length, 1);
    assert.equal(header(tokenCalls[0], "content-type"), "application/json; charset=utf-8");
    assert.deepEqual(parseBody(tokenCalls[0]), { app_id: APP_ID, app_secret: APP_SECRET });
  });
});
