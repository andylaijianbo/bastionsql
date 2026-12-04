"use strict";

// Feishu (Lark) identity provider (review-05 §5, review-20, review-34).
//
// Endpoints and request bodies were taken from the official documentation and
// the official Lark client source on 2026-10-04 (see ADR-0028 for the exact
// URLs, versions and verified fields):
//   * authorize  https://accounts.feishu.cn/open-apis/authen/v1/authorize (GET)
//   * token      https://open.feishu.cn/open-apis/authen/v2/oauth/token (POST, JSON)
//   * user info  https://open.feishu.cn/open-apis/authen/v1/user_info (GET)
//   * app token  https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal (POST, JSON)
//   * contact    https://open.feishu.cn/open-apis/contact/v3/users/:user_id (GET)
//
// The v2 token endpoint accepts a JSON body with grant_type/client_id/
// client_secret/code and optional redirect_uri/code_verifier/scope; the official
// documentation warns that v2 does not reject a code_verifier when no
// code_challenge was used, so this provider only sends code_verifier when PKCE
// is enabled on the provider.

const {
  ERROR_CODES,
  providerError,
  toProviderError
} = require("./errors");
const {
  assertIdentityBinding,
  assertKnownKeys,
  assertHttpsUrl,
  classifyNetworkError,
  configError,
  createCachedTokenLoader,
  httpJson,
  normalizeGroupList,
  optionalBoolean,
  positiveInt,
  requireObject,
  requireString
} = require("./shared");

const DEFAULT_API_BASE = "https://open.feishu.cn";
const DEFAULT_AUTHORIZE_BASE = "https://accounts.feishu.cn";
const IDENTITY_FIELDS = ["union_id", "open_id", "user_id"];
const AUTHORIZE_PATH = "/open-apis/authen/v1/authorize";
const TOKEN_PATH = "/open-apis/authen/v2/oauth/token";
const USER_INFO_PATH = "/open-apis/authen/v1/user_info";
const APP_TOKEN_PATH = "/open-apis/auth/v3/tenant_access_token/internal";
const CONTACT_USER_PATH = "/open-apis/contact/v3/users/";

const CONFIG_KEYS = new Set([
  "providerId",
  "type",
  "tenant",
  "appId",
  "appSecret",
  "redirectUri",
  "apiBase",
  "authorizeBase",
  "identityAttribute",
  "groupSource",
  "departmentIdType",
  "scopes",
  "pkce",
  "timeouts",
  "fetch"
]);
const TIMEOUT_KEYS = new Set(["requestMs"]);

const TOKEN_ERROR_CODES = new Map([
  [20003, ERROR_CODES.CODE_REJECTED],
  [20065, ERROR_CODES.CODE_REJECTED],
  [20024, ERROR_CODES.CODE_REJECTED],
  [20004, ERROR_CODES.CODE_EXPIRED],
  [20002, ERROR_CODES.CONFIG_INVALID],
  [20048, ERROR_CODES.CONFIG_INVALID],
  [20001, ERROR_CODES.CONFIG_INVALID],
  [20063, ERROR_CODES.CONFIG_INVALID],
  [20071, ERROR_CODES.CONFIG_INVALID],
  [20036, ERROR_CODES.CONFIG_INVALID],
  [20069, ERROR_CODES.CONFIG_INVALID],
  [20049, ERROR_CODES.CONFIG_INVALID],
  [20010, ERROR_CODES.PERMISSION_DENIED],
  [20009, ERROR_CODES.PERMISSION_DENIED],
  [20008, ERROR_CODES.USER_NOT_FOUND],
  [20066, ERROR_CODES.IDENTITY_DISABLED],
  [20050, ERROR_CODES.UNAVAILABLE],
  [20072, ERROR_CODES.UNAVAILABLE]
]);

const USER_INFO_ERROR_CODES = new Map([
  [20001, ERROR_CODES.CONFIG_INVALID],
  [20005, ERROR_CODES.PROTOCOL_ERROR],
  [20008, ERROR_CODES.USER_NOT_FOUND],
  [20021, ERROR_CODES.IDENTITY_DISABLED]
]);

const CONTACT_ERROR_CODES = new Map([
  [99991672, ERROR_CODES.PERMISSION_DENIED],
  [99991679, ERROR_CODES.PERMISSION_DENIED],
  [20008, ERROR_CODES.USER_NOT_FOUND],
  [20021, ERROR_CODES.IDENTITY_DISABLED]
]);

function requireSecret(value, name) {
  if (typeof value !== "string" || value === "") throw configError(name + " must be a non-empty string");
  return value;
}

function parseConfig(rawConfig, options = {}) {
  const config = requireObject(rawConfig, "identity provider config");
  assertKnownKeys(config, CONFIG_KEYS, "feishu provider config");
  const providerId = requireString(config.providerId, "providerId");
  const tenant = requireString(config.tenant, "tenant");
  const appId = requireString(config.appId, "appId");
  const appSecret = requireSecret(config.appSecret, "appSecret");
  const redirectUri = assertHttpsUrl(config.redirectUri, "redirectUri").toString();
  const apiBase = assertHttpsUrl(config.apiBase === undefined ? DEFAULT_API_BASE : config.apiBase, "apiBase").origin;
  const authorizeBase = assertHttpsUrl(
    config.authorizeBase === undefined ? DEFAULT_AUTHORIZE_BASE : config.authorizeBase,
    "authorizeBase"
  ).origin;

  const identityAttribute = config.identityAttribute === undefined ? "union_id" : requireString(config.identityAttribute, "identityAttribute");
  if (!IDENTITY_FIELDS.includes(identityAttribute)) {
    throw configError("identityAttribute must be one of " + IDENTITY_FIELDS.join(", "));
  }
  const groupSource = config.groupSource === undefined ? "contact" : requireString(config.groupSource, "groupSource");
  if (groupSource !== "contact" && groupSource !== "none") {
    throw configError("groupSource must be 'contact' or 'none'");
  }
  const departmentIdType = config.departmentIdType === undefined ? "open_department_id" : requireString(config.departmentIdType, "departmentIdType");
  if (departmentIdType !== "open_department_id" && departmentIdType !== "department_id") {
    throw configError("departmentIdType must be 'open_department_id' or 'department_id'");
  }
  const scopes = config.scopes === undefined ? [] : config.scopes;
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string" || scope.trim() === "")) {
    throw configError("scopes must be an array of non-empty strings");
  }
  const pkce = optionalBoolean(config.pkce, "pkce");
  const timeouts = config.timeouts === undefined ? {} : requireObject(config.timeouts, "timeouts");
  assertKnownKeys(timeouts, TIMEOUT_KEYS, "timeouts");
  const requestMs = positiveInt(timeouts.requestMs, "timeouts.requestMs", { fallback: 10_000 });
  const fetchImpl = options.fetch || config.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw configError("a fetch implementation is required");
  const now = options.now || (() => Date.now());

  return {
    providerId,
    tenant,
    appId,
    appSecret,
    redirectUri,
    apiBase,
    authorizeBase,
    identityAttribute,
    groupSource,
    departmentIdType,
    scopes: scopes.map((scope) => scope.trim()),
    pkce,
    requestMs,
    fetchImpl,
    now
  };
}

function feishuError(message, options = {}) {
  return providerError(options.code || ERROR_CODES.PROTOCOL_ERROR, message, options);
}

function classifyHttpFailure(result, mapping, context) {
  const code = result.json && typeof result.json.code === "number" ? result.json.code : null;
  if (code !== null && mapping.has(code)) {
    return feishuError("feishu platform rejected the request", {
      code: mapping.get(code),
      providerId: context.providerId,
      providerType: "feishu",
      details: { upstreamCode: code, httpStatus: result.status }
    });
  }
  if (result.status === 401 || result.status === 403) {
    return feishuError("feishu platform denied access; check the app scopes and directory permissions", {
      code: ERROR_CODES.PERMISSION_DENIED,
      providerId: context.providerId,
      providerType: "feishu",
      details: { upstreamCode: code, httpStatus: result.status }
    });
  }
  if (result.status === 429 || result.status >= 500) {
    return feishuError("feishu platform is unavailable", {
      code: ERROR_CODES.UNAVAILABLE,
      providerId: context.providerId,
      providerType: "feishu",
      retryable: true,
      details: { upstreamCode: code, httpStatus: result.status }
    });
  }
  return feishuError("unexpected feishu platform response", {
    code: ERROR_CODES.PROTOCOL_ERROR,
    providerId: context.providerId,
    providerType: "feishu",
    details: { upstreamCode: code, httpStatus: result.status }
  });
}

function statusOf(user) {
  const status = user && user.status ? user.status : null;
  if (!status || typeof status !== "object") return "unknown";
  if (status.is_resigned === true || status.is_exited === true || status.is_frozen === true || status.is_unjoin === true) {
    return "disabled";
  }
  if (status.is_activated === true) return "active";
  return "unknown";
}

function createFeishuProvider(rawConfig, options = {}) {
  const config = parseConfig(rawConfig, options);
  const contactEnabled = config.groupSource === "contact";

  const appTokenLoader = createCachedTokenLoader({
    now: config.now,
    skewMs: 60_000,
    load: async () => {
      let result;
      try {
        result = await httpJson(config.fetchImpl, config.apiBase + APP_TOKEN_PATH, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
          timeoutMs: config.requestMs
        });
      } catch (error) {
        throw classifyNetworkError(error, { providerId: config.providerId, providerType: "feishu" });
      }
      if (!result.ok || !result.json || result.json.code !== 0) {
        throw classifyHttpFailure(result, new Map([[99991679, ERROR_CODES.PERMISSION_DENIED], [99991672, ERROR_CODES.PERMISSION_DENIED]]), config);
      }
      const token = result.json.tenant_access_token;
      const expire = Number(result.json.expire);
      if (typeof token !== "string" || token === "" || !Number.isFinite(expire) || expire <= 0) {
        throw feishuError("feishu app token response was malformed", {
          code: ERROR_CODES.PROTOCOL_ERROR,
          providerId: config.providerId,
          providerType: "feishu"
        });
      }
      return { token, expiresAtMs: config.now() + expire * 1000 };
    }
  });

  async function readContactUser(externalId) {
    const token = await appTokenLoader.get();
    let result;
    try {
      result = await httpJson(
        config.fetchImpl,
        config.apiBase +
          CONTACT_USER_PATH +
          encodeURIComponent(externalId) +
          "?user_id_type=" +
          encodeURIComponent(config.identityAttribute) +
          "&department_id_type=" +
          encodeURIComponent(config.departmentIdType),
        {
          method: "GET",
          headers: { authorization: "Bearer " + token },
          timeoutMs: config.requestMs
        }
      );
    } catch (error) {
      throw classifyNetworkError(error, { providerId: config.providerId, providerType: "feishu" });
    }
    if (!result.ok || !result.json || result.json.code !== 0) {
      throw classifyHttpFailure(result, CONTACT_ERROR_CODES, config);
    }
    const user = result.json.data && result.json.data.user;
    if (!user || typeof user !== "object") {
      throw feishuError("feishu contact response was malformed", {
        code: ERROR_CODES.PROTOCOL_ERROR,
        providerId: config.providerId,
        providerType: "feishu"
      });
    }
    // The contact response must be the user we asked about, otherwise another
    // person's departments and activation status would be attached to this
    // sign-in (review-41 item 3). No mutable fallback (name/e-mail) is used.
    const returned = user[config.identityAttribute];
    if (typeof returned !== "string" || returned !== externalId) {
      throw feishuError("feishu contact response does not match the requested identity", {
        code: ERROR_CODES.IDENTITY_MISMATCH,
        providerId: config.providerId,
        providerType: "feishu"
      });
    }
    return user;
  }

  function departmentsOf(user) {
    const departments = user.department_ids;
    if (!Array.isArray(departments)) return [];
    return normalizeGroupList(departments);
  }

  function capabilityError(operation) {
    return providerError(
      ERROR_CODES.CAPABILITY_UNAVAILABLE,
      "the feishu provider is configured without directory access, so " + operation + " is unavailable; configure groupSource:'contact' and the contact scopes",
      { providerId: config.providerId, providerType: "feishu" }
    );
  }

  function requireIdentityField(data) {
    const value = data ? data[config.identityAttribute] : undefined;
    if (typeof value !== "string" || value.trim() === "") {
      throw providerError(
        ERROR_CODES.IDENTITY_ATTRIBUTE_MISSING,
        "feishu user info has no " + config.identityAttribute + "; refusing to fall back to a display name or email",
        { providerId: config.providerId, providerType: "feishu" }
      );
    }
    return value.trim();
  }

  function expectedIdentityBoundary() {
    return { providerId: config.providerId, providerType: "feishu", tenant: config.tenant, externalIdType: config.identityAttribute };
  }

  return {
    id: config.providerId,
    type: "feishu",
    tenant: config.tenant,
    externalIdType: config.identityAttribute,
    capabilities: Object.freeze({
      authenticate: true,
      groups: contactEnabled,
      statusSync: contactEnabled,
      protocol: "oauth2-authorization-code"
    }),
    verification: Object.freeze({
      protocolEvidence: {
        primary: [
          "https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code",
          "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token",
          "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/authen-v1/user_info/get",
          "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/contact-v3/user/get"
        ]
      },
      simulated: true,
      liveVerification: "pending"
    }),

    buildAuthorizeUrl(input = {}) {
      const state = requireString(input.state, "state");
      const params = new URLSearchParams({
        client_id: config.appId,
        response_type: "code",
        redirect_uri: config.redirectUri,
        state
      });
      if (config.scopes.length > 0) params.set("scope", config.scopes.join(" "));
      if (config.pkce) {
        if (typeof input.codeChallenge !== "string" || input.codeChallenge.trim() === "") {
          throw configError("pkce is enabled, so buildAuthorizeUrl requires codeChallenge");
        }
        params.set("code_challenge", input.codeChallenge.trim());
        params.set("code_challenge_method", "S256");
      }
      if (input.prompt !== undefined) params.set("prompt", requireString(input.prompt, "prompt"));
      return config.authorizeBase + AUTHORIZE_PATH + "?" + params.toString();
    },

    async authenticate(input = {}) {
      const code = typeof input.code === "string" ? input.code.trim() : "";
      if (code === "") {
        throw feishuError("an authorization code is required", {
          code: ERROR_CODES.CODE_REJECTED,
          providerId: config.providerId,
          providerType: "feishu"
        });
      }
      const tokenBody = {
        grant_type: "authorization_code",
        client_id: config.appId,
        client_secret: config.appSecret,
        code,
        redirect_uri: config.redirectUri
      };
      if (config.pkce) {
        if (typeof input.codeVerifier !== "string" || input.codeVerifier.trim() === "") {
          throw configError("pkce is enabled, so authenticate requires codeVerifier");
        }
        tokenBody.code_verifier = input.codeVerifier;
      }

      let tokenResult;
      try {
        tokenResult = await httpJson(config.fetchImpl, config.apiBase + TOKEN_PATH, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(tokenBody),
          timeoutMs: config.requestMs
        });
      } catch (error) {
        throw classifyNetworkError(error, { providerId: config.providerId, providerType: "feishu" });
      }
      if (!tokenResult.ok || !tokenResult.json || tokenResult.json.code !== 0) {
        throw classifyHttpFailure(tokenResult, TOKEN_ERROR_CODES, config);
      }
      const accessToken = tokenResult.json.access_token;
      if (typeof accessToken !== "string" || accessToken === "") {
        throw feishuError("feishu token response had no access_token", {
          code: ERROR_CODES.PROTOCOL_ERROR,
          providerId: config.providerId,
          providerType: "feishu"
        });
      }

      let infoResult;
      try {
        infoResult = await httpJson(config.fetchImpl, config.apiBase + USER_INFO_PATH, {
          method: "GET",
          headers: { authorization: "Bearer " + accessToken },
          timeoutMs: config.requestMs
        });
      } catch (error) {
        throw classifyNetworkError(error, { providerId: config.providerId, providerType: "feishu" });
      }
      if (!infoResult.ok || !infoResult.json || infoResult.json.code !== 0) {
        throw classifyHttpFailure(infoResult, USER_INFO_ERROR_CODES, config);
      }
      const data = infoResult.json.data;
      if (!data || typeof data !== "object") {
        throw feishuError("feishu user info response was malformed", {
          code: ERROR_CODES.PROTOCOL_ERROR,
          providerId: config.providerId,
          providerType: "feishu"
        });
      }
      if (data.tenant_key !== config.tenant) {
        throw providerError(ERROR_CODES.TENANT_MISMATCH, "feishu user info belongs to another tenant", {
          providerId: config.providerId,
          providerType: "feishu"
        });
      }
      const externalId = requireIdentityField(data);
      const displayName = typeof data.name === "string" && data.name.trim() !== "" ? data.name.trim() : null;
      const email = typeof data.email === "string" && data.email.trim() !== "" ? data.email.trim() : null;

      if (!contactEnabled) {
        return {
          providerId: config.providerId,
          providerType: "feishu",
          tenant: config.tenant,
          externalId,
          externalIdType: config.identityAttribute,
          displayName,
          email,
          groups: [],
          status: "unknown"
        };
      }

      const user = await readContactUser(externalId);
      const status = statusOf(user);
      if (status === "disabled") {
        throw providerError(ERROR_CODES.IDENTITY_DISABLED, "the feishu account is deactivated, frozen, resigned or has exited", {
          providerId: config.providerId,
          providerType: "feishu"
        });
      }
      if (status !== "active") {
        throw providerError(ERROR_CODES.IDENTITY_UNKNOWN, "the feishu account activation state could not be confirmed", {
          providerId: config.providerId,
          providerType: "feishu"
        });
      }
      return {
        providerId: config.providerId,
        providerType: "feishu",
        tenant: config.tenant,
        externalId,
        externalIdType: config.identityAttribute,
        displayName,
        email,
        groups: departmentsOf(user),
        status: "active"
      };
    },

    async fetchGroups(input = {}) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      if (!contactEnabled) throw capabilityError("fetchGroups");
      const externalId = requireString(input.externalId, "identity.externalId");
      const user = await readContactUser(externalId);
      return departmentsOf(user);
    },

    async isActive(input = {}) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      if (!contactEnabled) throw capabilityError("isActive");
      const externalId = requireString(input.externalId, "identity.externalId");
      const user = await readContactUser(externalId);
      const status = statusOf(user);
      if (status === "active") return true;
      if (status === "disabled") return false;
      throw providerError(ERROR_CODES.IDENTITY_UNKNOWN, "the feishu account activation state could not be confirmed", {
        providerId: config.providerId,
        providerType: "feishu"
      });
    },

    async refreshIdentity(input = {}) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      const externalId = requireString(input.externalId, "identity.externalId");
      if (!contactEnabled) throw capabilityError("refreshIdentity");
      const user = await readContactUser(externalId);
      const status = statusOf(user);
      return {
        providerId: config.providerId,
        providerType: "feishu",
        tenant: config.tenant,
        externalId,
        externalIdType: config.identityAttribute,
        displayName: typeof input.displayName === "string" ? input.displayName : null,
        email: typeof input.email === "string" ? input.email : null,
        groups: departmentsOf(user),
        status
      };
    }
  };
}

module.exports = {
  AUTHORIZE_PATH,
  CONTACT_USER_PATH,
  DEFAULT_API_BASE,
  DEFAULT_AUTHORIZE_BASE,
  IDENTITY_FIELDS,
  TOKEN_PATH,
  USER_INFO_PATH,
  createFeishuProvider,
  parseConfig,
  statusOf
};
