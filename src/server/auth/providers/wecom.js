"use strict";

// WeCom (WeChat Work) identity provider (review-05 §5, review-20, review-34).
//
// Endpoints and response keys follow the official WeCom documentation verified
// on 2026-10-04 (review-20):
//   * login      https://login.work.weixin.qq.com/wwlogin/sso/login (login_type=CorpApp)
//   * user info  GET /cgi-bin/auth/getuserinfo?access_token=&code=
//   * app token  GET /cgi-bin/gettoken?corpid=&corpsecret=
//   * member     GET /cgi-bin/user/get?access_token=&userid=
//
// The login code is single use and must never be retried: only the member read
// (which consumes nothing) is retried once after the cached access token is
// reported expired. Status 1 is active; 2 (disabled), 4 (not activated) and 5
// (exited) are not; anything else is unknown and never silently active.

const { ERROR_CODES, providerError } = require("./errors");
const {
  assertIdentityBinding,
  assertKnownKeys,
  assertHttpsUrl,
  classifyNetworkError,
  configError,
  createCachedTokenLoader,
  httpJson,
  normalizeGroupList,
  positiveInt,
  requireObject,
  requireString
} = require("./shared");

const DEFAULT_API_BASE = "https://qyapi.weixin.qq.com";
const DEFAULT_LOGIN_BASE = "https://login.work.weixin.qq.com";
const LOGIN_PATH = "/wwlogin/sso/login";
const TOKEN_PATH = "/cgi-bin/gettoken";
const USER_INFO_PATH = "/cgi-bin/auth/getuserinfo";
const MEMBER_PATH = "/cgi-bin/user/get";

const CONFIG_KEYS = new Set([
  "providerId",
  "type",
  "tenant",
  "corpId",
  "agentId",
  "corpSecret",
  "redirectUri",
  "apiBase",
  "loginBase",
  "groupSource",
  "timeouts",
  "fetch"
]);
const TIMEOUT_KEYS = new Set(["requestMs"]);

const TOKEN_EXPIRED_CODES = new Set([42001, 40014]);

const STATUS_VALUES = new Map([
  [1, "active"],
  [2, "disabled"],
  [4, "disabled"],
  [5, "disabled"]
]);

const PERMISSION_CODES = new Set([48002, 60011, 60020, 60021, 60111]);
const NOT_FOUND_CODES = new Set([46004, 40003]);
const CONFIG_CODES = new Set([40001, 40013, 50001]);

function requireSecret(value, name) {
  if (typeof value !== "string" || value === "") throw configError(name + " must be a non-empty string");
  return value;
}

function parseConfig(rawConfig, options = {}) {
  const config = requireObject(rawConfig, "identity provider config");
  assertKnownKeys(config, CONFIG_KEYS, "wecom provider config");
  const providerId = requireString(config.providerId, "providerId");
  const corpId = requireString(config.corpId, "corpId");
  const tenant = config.tenant === undefined ? corpId : requireString(config.tenant, "tenant");
  const agentId = requireString(config.agentId, "agentId");
  const corpSecret = requireSecret(config.corpSecret, "corpSecret");
  const redirectUri = assertHttpsUrl(config.redirectUri, "redirectUri").toString();
  const apiBase = assertHttpsUrl(config.apiBase === undefined ? DEFAULT_API_BASE : config.apiBase, "apiBase").origin;
  const loginBase = assertHttpsUrl(config.loginBase === undefined ? DEFAULT_LOGIN_BASE : config.loginBase, "loginBase").origin;
  const groupSource = config.groupSource === undefined ? "contact" : requireString(config.groupSource, "groupSource");
  if (groupSource !== "contact" && groupSource !== "none") throw configError("groupSource must be 'contact' or 'none'");
  const timeouts = config.timeouts === undefined ? {} : requireObject(config.timeouts, "timeouts");
  assertKnownKeys(timeouts, TIMEOUT_KEYS, "timeouts");
  const requestMs = positiveInt(timeouts.requestMs, "timeouts.requestMs", { fallback: 10_000 });
  const fetchImpl = options.fetch || config.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw configError("a fetch implementation is required");
  const now = options.now || (() => Date.now());

  return { providerId, tenant, corpId, agentId, corpSecret, redirectUri, apiBase, loginBase, groupSource, requestMs, fetchImpl, now };
}

function wecomError(code, message, options = {}) {
  return providerError(code, message, options);
}

function classifyBusinessCode(errcode, context) {
  const details = { upstreamCode: errcode };
  if (CONFIG_CODES.has(errcode)) {
    return wecomError(ERROR_CODES.CONFIG_INVALID, "the wecom application credentials or callback domain are not accepted", {
      ...context,
      details
    });
  }
  if (PERMISSION_CODES.has(errcode)) {
    return wecomError(ERROR_CODES.PERMISSION_DENIED, "wecom denied the call; check the application directory permission and trusted IP", {
      ...context,
      details
    });
  }
  if (NOT_FOUND_CODES.has(errcode)) {
    return wecomError(ERROR_CODES.USER_NOT_FOUND, "the wecom member was not found", { ...context, details });
  }
  if (errcode === -1) {
    return wecomError(ERROR_CODES.UNAVAILABLE, "wecom is temporarily unavailable", { ...context, details, retryable: true });
  }
  return wecomError(ERROR_CODES.PROTOCOL_ERROR, "unexpected wecom response", { ...context, details });
}

function statusOfMember(member) {
  const status = member ? member.status : undefined;
  if (typeof status !== "number" || !Number.isInteger(status)) return "unknown";
  return STATUS_VALUES.get(status) || "unknown";
}

function departmentsOfMember(member) {
  const departments = member ? member.department : undefined;
  if (!Array.isArray(departments)) return [];
  return normalizeGroupList(departments.map((value) => String(value)));
}

function createWecomProvider(rawConfig, options = {}) {
  const config = parseConfig(rawConfig, options);
  const contactEnabled = config.groupSource === "contact";

  const tokenLoader = createCachedTokenLoader({
    now: config.now,
    skewMs: 60_000,
    load: async () => {
      const url =
        config.apiBase +
        TOKEN_PATH +
        "?corpid=" +
        encodeURIComponent(config.corpId) +
        "&corpsecret=" +
        encodeURIComponent(config.corpSecret);
      let result;
      try {
        result = await httpJson(config.fetchImpl, url, { method: "GET", timeoutMs: config.requestMs });
      } catch (error) {
        throw classifyNetworkError(error, { providerId: config.providerId, providerType: "wecom" });
      }
      if (!result.ok || !result.json) {
        throw wecomError(ERROR_CODES.UNAVAILABLE, "wecom token endpoint is unavailable", {
          providerId: config.providerId,
          providerType: "wecom",
          retryable: true,
          details: { httpStatus: result.status }
        });
      }
      if (result.json.errcode !== 0) throw classifyBusinessCode(result.json.errcode, { providerId: config.providerId, providerType: "wecom" });
      const token = result.json.access_token;
      const expiresIn = Number(result.json.expires_in);
      if (typeof token !== "string" || token === "" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw wecomError(ERROR_CODES.PROTOCOL_ERROR, "wecom token response was malformed", {
          providerId: config.providerId,
          providerType: "wecom"
        });
      }
      return { token, expiresAtMs: config.now() + expiresIn * 1000 };
    }
  });

  async function callWithToken(path, params, options_ = {}) {
    const build = (token) => {
      const search = new URLSearchParams({ access_token: token });
      for (const [key, value] of Object.entries(params)) search.set(key, String(value));
      return config.apiBase + path + "?" + search.toString();
    };
    const attempt = async (token) => {
      let result;
      try {
        result = await httpJson(config.fetchImpl, build(token), { method: "GET", timeoutMs: config.requestMs });
      } catch (error) {
        throw classifyNetworkError(error, { providerId: config.providerId, providerType: "wecom" });
      }
      if (!result.ok || !result.json) {
        throw wecomError(ERROR_CODES.UNAVAILABLE, "wecom is unavailable", {
          providerId: config.providerId,
          providerType: "wecom",
          retryable: true,
          details: { httpStatus: result.status }
        });
      }
      return result.json;
    };
    let body = await attempt(await tokenLoader.get());
    if (TOKEN_EXPIRED_CODES.has(body.errcode) && options_.retryOnExpiry !== false) {
      tokenLoader.invalidate();
      body = await attempt(await tokenLoader.get());
    }
    return body;
  }

  function memberContext() {
    return { providerId: config.providerId, providerType: "wecom" };
  }

  async function readMember(userid) {
    const body = await callWithToken(MEMBER_PATH, { userid });
    if (body.errcode !== 0) throw classifyBusinessCode(body.errcode, memberContext());
    const returned = typeof body.userid === "string" ? body.userid : "";
    if (returned === "" || returned.toLowerCase() !== userid.toLowerCase()) {
      throw wecomError(ERROR_CODES.PROTOCOL_ERROR, "wecom returned a member that does not match the requested userid", memberContext());
    }
    return body;
  }

  function capabilityError(operation) {
    return wecomError(
      ERROR_CODES.CAPABILITY_UNAVAILABLE,
      "the wecom provider is configured without directory access, so " + operation + " is unavailable; configure groupSource:'contact' and the member read permission",
      memberContext()
    );
  }

  function expectedIdentityBoundary() {
    return { providerId: config.providerId, providerType: "wecom", tenant: config.tenant, externalIdType: "userid" };
  }

  return {
    id: config.providerId,
    type: "wecom",
    tenant: config.tenant,
    externalIdType: "userid",
    capabilities: Object.freeze({
      authenticate: true,
      groups: contactEnabled,
      statusSync: contactEnabled,
      protocol: "oauth2-authorization-code"
    }),
    verification: Object.freeze({
      protocolEvidence: {
        primary: [
          "https://developer.work.weixin.qq.com/document/path/98152",
          "https://developer.work.weixin.qq.com/document/path/98176",
          "https://developer.work.weixin.qq.com/document/path/91039",
          "https://developer.work.weixin.qq.com/document/path/90196",
          "https://developer.work.weixin.qq.com/document/path/90313"
        ]
      },
      simulated: true,
      liveVerification: "pending"
    }),

    buildAuthorizeUrl(input = {}) {
      const state = requireString(input.state, "state");
      const params = new URLSearchParams({
        login_type: "CorpApp",
        appid: config.corpId,
        agentid: config.agentId,
        redirect_uri: config.redirectUri,
        state
      });
      return config.loginBase + LOGIN_PATH + "?" + params.toString();
    },

    async authenticate(input = {}) {
      const code = typeof input.code === "string" ? input.code.trim() : "";
      if (code === "") {
        throw wecomError(ERROR_CODES.CODE_REJECTED, "an authorization code is required", memberContext());
      }
      // The login code is single use: this call is never retried.
      const body = await callWithToken(USER_INFO_PATH, { code }, { retryOnExpiry: false });
      if (body.errcode === 40029) throw wecomError(ERROR_CODES.CODE_REJECTED, "the wecom login code was rejected", memberContext());
      if (body.errcode === 42003) throw wecomError(ERROR_CODES.CODE_EXPIRED, "the wecom login code expired", memberContext());
      if (body.errcode !== 0) throw classifyBusinessCode(body.errcode, memberContext());
      const userid = typeof body.userid === "string" ? body.userid.trim() : "";
      if (userid === "") {
        if (typeof body.openid === "string" || typeof body.external_userid === "string") {
          throw wecomError(
            ERROR_CODES.NOT_INTERNAL_MEMBER,
            "the wecom login belongs to an external contact, not an internal member; no account is created",
            memberContext()
          );
        }
        throw wecomError(ERROR_CODES.PROTOCOL_ERROR, "wecom login response had no userid", memberContext());
      }

      if (!contactEnabled) {
        return {
          providerId: config.providerId,
          providerType: "wecom",
          tenant: config.tenant,
          externalId: userid,
          externalIdType: "userid",
          displayName: null,
          email: null,
          groups: [],
          status: "unknown"
        };
      }

      const member = await readMember(userid);
      const status = statusOfMember(member);
      if (status === "disabled") {
        throw wecomError(ERROR_CODES.IDENTITY_DISABLED, "the wecom member is disabled, not activated or has left the enterprise", memberContext());
      }
      if (status !== "active") {
        throw wecomError(ERROR_CODES.IDENTITY_UNKNOWN, "the wecom member activation status could not be confirmed", memberContext());
      }
      return {
        providerId: config.providerId,
        providerType: "wecom",
        tenant: config.tenant,
        externalId: member.userid,
        externalIdType: "userid",
        displayName: typeof member.name === "string" && member.name.trim() !== "" ? member.name.trim() : null,
        email: null,
        groups: departmentsOfMember(member),
        status: "active"
      };
    },

    async fetchGroups(input = {}) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      if (!contactEnabled) throw capabilityError("fetchGroups");
      const userid = requireString(input.externalId, "identity.externalId");
      const member = await readMember(userid);
      return departmentsOfMember(member);
    },

    async isActive(input = {}) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      if (!contactEnabled) throw capabilityError("isActive");
      const userid = requireString(input.externalId, "identity.externalId");
      const member = await readMember(userid);
      const status = statusOfMember(member);
      if (status === "active") return true;
      if (status === "disabled") return false;
      throw wecomError(ERROR_CODES.IDENTITY_UNKNOWN, "the wecom member activation status could not be confirmed", memberContext());
    },

    async refreshIdentity(input = {}) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      if (!contactEnabled) throw capabilityError("refreshIdentity");
      const userid = requireString(input.externalId, "identity.externalId");
      const member = await readMember(userid);
      return {
        providerId: config.providerId,
        providerType: "wecom",
        tenant: config.tenant,
        externalId: member.userid,
        externalIdType: "userid",
        displayName: typeof member.name === "string" && member.name.trim() !== "" ? member.name.trim() : null,
        email: null,
        groups: departmentsOfMember(member),
        status: statusOfMember(member)
      };
    }
  };
}

module.exports = {
  DEFAULT_API_BASE,
  DEFAULT_LOGIN_BASE,
  LOGIN_PATH,
  MEMBER_PATH,
  STATUS_VALUES,
  TOKEN_PATH,
  USER_INFO_PATH,
  createWecomProvider,
  parseConfig,
  statusOfMember
};
