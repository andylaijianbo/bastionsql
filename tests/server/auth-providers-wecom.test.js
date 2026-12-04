"use strict";

/**
 * Contract tests for src/server/auth/providers/wecom.js.
 *
 * Endpoints, response keys, status values and error codes follow the official
 * WeCom documentation verified on 2026-10-04 (review-20):
 *   - login:       https://login.work.weixin.qq.com/wwlogin/sso/login (login_type=CorpApp)
 *   - user info:   GET /cgi-bin/auth/getuserinfo (userid lower-case member key)
 *   - access token: GET /cgi-bin/gettoken (expires_in)
 *   - member:      GET /cgi-bin/user/get (department ids, status 1/2/4/5)
 * A real corporate app still has to be verified; these are simulated tests.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createIdentityProvider, AuthProviderError, ERROR_CODES } = require("../../src/server/auth/providers");
const { createScriptedFetch, jsonResponse } = require("../fixtures/auth/harness");

const CORP_ID = "ww_corp_id";
const AGENT_ID = "1000002";
const CORP_SECRET = "corp-secret-value";
const REDIRECT = "https://studio.example/auth/wecom/callback";
const ACCESS_TOKEN = "access-token-value";

function baseConfig(overrides = {}) {
  return {
    providerId: "wecom",
    type: "wecom",
    corpId: CORP_ID,
    agentId: AGENT_ID,
    corpSecret: CORP_SECRET,
    redirectUri: REDIRECT,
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

function tokenOk(expiresIn = 7200) {
  return jsonResponse(200, { errcode: 0, errmsg: "ok", access_token: ACCESS_TOKEN, expires_in: expiresIn });
}

function loginOk(userid = "zhangsan") {
  return jsonResponse(200, { errcode: 0, errmsg: "ok", userid });
}

function memberOk(overrides = {}) {
  return jsonResponse(200, {
    errcode: 0,
    errmsg: "ok",
    userid: "zhangsan",
    name: "张三",
    department: [2, 1],
    status: 1,
    ...overrides
  });
}

function fullFetch(overrides = {}) {
  return createScriptedFetch(async (call) => {
    if (call.url.includes("/cgi-bin/gettoken")) return overrides.token ? overrides.token(call) : tokenOk();
    if (call.url.includes("/cgi-bin/auth/getuserinfo")) return overrides.login ? overrides.login(call) : loginOk();
    if (call.url.includes("/cgi-bin/user/get")) return overrides.member ? overrides.member(call) : memberOk();
    throw new Error(`unexpected call ${call.method} ${call.url}`);
  });
}

describe("wecom configuration and login url", () => {
  test("unknown fields are rejected", () => {
    assert.throws(() => createIdentityProvider(baseConfig({ corpSecretFile: "/run/secret" })), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider(baseConfig({ timeouts: { requestMs: 1000, retries: 2 } })), assertCode(ERROR_CODES.CONFIG_INVALID));
  });

  test("non-HTTPS api base is refused", () => {
    assert.throws(
      () => createIdentityProvider(baseConfig({ apiBase: "http://qyapi.weixin.qq.com" })),
      assertCode(ERROR_CODES.CONFIG_INVALID)
    );
  });

  test("login url matches the documented CorpApp form", () => {
    const provider = createIdentityProvider(baseConfig(), { fetch: fullFetch() });
    const url = new URL(provider.buildAuthorizeUrl({ state: "state-9" }));
    assert.equal(url.origin, "https://login.work.weixin.qq.com");
    assert.equal(url.pathname, "/wwlogin/sso/login");
    assert.equal(url.searchParams.get("login_type"), "CorpApp");
    assert.equal(url.searchParams.get("appid"), CORP_ID);
    assert.equal(url.searchParams.get("agentid"), AGENT_ID);
    assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
    assert.equal(url.searchParams.get("state"), "state-9");
    assert.equal(url.searchParams.has("response_type"), false);
  });
});

describe("wecom authentication", () => {
  test("exchanges the code and verifies the member through the directory", async () => {
    const fetchImpl = fullFetch();
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    const identity = await provider.authenticate({ code: "code-1" });

    assert.equal(fetchImpl.calls[0].url, `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${CORP_ID}&corpsecret=${CORP_SECRET}`);
    assert.ok(fetchImpl.calls[1].url.startsWith("https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?"));
    assert.ok(fetchImpl.calls[1].url.includes(`access_token=${ACCESS_TOKEN}`));
    assert.ok(fetchImpl.calls[1].url.includes("code=code-1"));
    assert.ok(fetchImpl.calls[2].url.includes("/cgi-bin/user/get?"));
    assert.ok(fetchImpl.calls[2].url.includes("userid=zhangsan"));

    assert.deepEqual(identity, {
      providerId: "wecom",
      providerType: "wecom",
      tenant: CORP_ID,
      externalId: "zhangsan",
      externalIdType: "userid",
      displayName: "张三",
      email: null,
      groups: ["1", "2"],
      status: "active"
    });
  });

  test("userid comparison is case-insensitive and uses the directory value", async () => {
    const fetchImpl = fullFetch({
      login: () => loginOk("ZhangSan"),
      member: () => memberOk({ userid: "ZHANGSAN" })
    });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    const identity = await provider.authenticate({ code: "code-1" });
    assert.equal(identity.externalId, "ZHANGSAN");
  });

  test("a directory mismatch is a protocol failure, not a silent account switch", async () => {
    const fetchImpl = fullFetch({ member: () => memberOk({ userid: "someone-else" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.PROTOCOL_ERROR));
  });

  test("an external contact openid never creates an internal employee identity", async () => {
    const fetchImpl = fullFetch({
      login: () => jsonResponse(200, { errcode: 0, errmsg: "ok", openid: "open-id-1", external_userid: "ext-1" })
    });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.NOT_INTERNAL_MEMBER));
    assert.equal(fetchImpl.calls.some((c) => c.url.includes("/cgi-bin/user/get")), false);
  });

  test("an invalid code is refused without replay", async () => {
    const fetchImpl = fullFetch({ login: () => jsonResponse(200, { errcode: 40029, errmsg: "invalid code" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "bad" }), assertCode(ERROR_CODES.CODE_REJECTED));
    assert.equal(fetchImpl.calls.filter((c) => c.url.includes("getuserinfo")).length, 1);
  });

  test("an expired code is distinguished from an invalid one", async () => {
    const fetchImpl = fullFetch({ login: () => jsonResponse(200, { errcode: 42003, errmsg: "code expired" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "old" }), assertCode(ERROR_CODES.CODE_EXPIRED));
  });

  test("the corporate secret never appears in a failure", async () => {
    const fetchImpl = fullFetch({
      token: () => jsonResponse(200, { errcode: 40001, errmsg: `invalid secret: ${CORP_SECRET}` })
    });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), (error) => {
      assert.ok(error instanceof AuthProviderError);
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes(CORP_SECRET), false);
      return true;
    });
  });
});

describe("wecom status, groups and token cache", () => {
  test("an identity object from another provider, tenant or id type is refused", async () => {
    const provider = createIdentityProvider(baseConfig(), { fetch: fullFetch() });
    await assert.rejects(
      provider.fetchGroups({ externalId: "zhangsan", tenant: "other-corp" }),
      assertCode(ERROR_CODES.IDENTITY_MISMATCH)
    );
    await assert.rejects(
      provider.isActive({ externalId: "zhangsan", providerType: "feishu" }),
      assertCode(ERROR_CODES.IDENTITY_MISMATCH)
    );
    await assert.rejects(
      provider.refreshIdentity({ externalId: "zhangsan", externalIdType: "union_id" }),
      assertCode(ERROR_CODES.IDENTITY_TYPE_MISMATCH)
    );
  });

  test("status values 2 and 5 are disabled and a missing status is unknown", async () => {
    const disabled = createIdentityProvider(baseConfig(), { fetch: fullFetch({ member: () => memberOk({ status: 2 }) }) });
    await assert.rejects(disabled.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.IDENTITY_DISABLED));

    const exited = createIdentityProvider(baseConfig(), { fetch: fullFetch({ member: () => memberOk({ status: 5 }) }) });
    await assert.rejects(exited.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.IDENTITY_DISABLED));

    const unknown = createIdentityProvider(baseConfig(), { fetch: fullFetch({ member: () => memberOk({ status: undefined }) }) });
    await assert.rejects(unknown.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.IDENTITY_UNKNOWN));
  });

  test("permission failure while reading the member is not an empty group list", async () => {
    const fetchImpl = fullFetch({ member: () => jsonResponse(200, { errcode: 60011, errmsg: "no privilege" }) });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await assert.rejects(provider.authenticate({ code: "code-1" }), assertCode(ERROR_CODES.PERMISSION_DENIED));
    await assert.rejects(provider.fetchGroups({ externalId: "zhangsan" }), assertCode(ERROR_CODES.PERMISSION_DENIED));
  });

  test("group source can be declared unavailable instead of guessed", async () => {
    const fetchImpl = fullFetch();
    const provider = createIdentityProvider(baseConfig({ groupSource: "none" }), { fetch: fetchImpl });
    const identity = await provider.authenticate({ code: "code-1" });
    assert.deepEqual(identity.groups, []);
    assert.equal(identity.status, "unknown");
    assert.equal(provider.capabilities.groups, false);
    assert.equal(fetchImpl.calls.some((c) => c.url.includes("/cgi-bin/user/get")), false);
  });

  test("access token is cached and refreshed after an expiry error", async () => {
    let tokens = 0;
    const fetchImpl = fullFetch({
      token: () => {
        tokens += 1;
        return tokenOk();
      },
      member: () => (tokens === 1 ? memberOk() : memberOk())
    });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await provider.fetchGroups({ externalId: "zhangsan" });
    await provider.fetchGroups({ externalId: "zhangsan" });
    assert.equal(tokens, 1);

    const expiring = createScriptedFetch(async (call) => {
      if (call.url.includes("/cgi-bin/gettoken")) return tokenOk();
      if (call.url.includes("/cgi-bin/user/get")) {
        const first = expiring.calls.filter((c) => c.url.includes("/cgi-bin/user/get")).length === 1;
        return first ? jsonResponse(200, { errcode: 42001, errmsg: "access_token expired" }) : memberOk();
      }
      throw new Error("unexpected");
    });
    const recovering = createIdentityProvider(baseConfig(), { fetch: expiring });
    const groups = await recovering.fetchGroups({ externalId: "zhangsan" });
    assert.deepEqual(groups, ["1", "2"]);
    assert.equal(expiring.calls.filter((c) => c.url.includes("/cgi-bin/gettoken")).length, 2);
  });

  test("concurrent lookups share one access token request", async () => {
    let tokens = 0;
    const fetchImpl = fullFetch({
      token: () => {
        tokens += 1;
        return tokenOk();
      }
    });
    const provider = createIdentityProvider(baseConfig(), { fetch: fetchImpl });
    await Promise.all([
      provider.fetchGroups({ externalId: "zhangsan" }),
      provider.fetchGroups({ externalId: "zhangsan" })
    ]);
    assert.equal(tokens, 1);
  });
});
