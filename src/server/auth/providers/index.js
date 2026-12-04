"use strict";

// Independent identity provider entry point (review-05, review-12 B,
// review-20, review-27, review-34).
//
// This module is NOT wired into the server, HTTP layer, CLI or store. It
// exposes the three providers (LDAP/AD, Feishu, WeCom) plus the shared error
// model, and it never substitutes a simulated identity: an unknown provider
// type is refused, and every provider is created from explicit configuration.

const {
  AuthProviderError,
  DEFAULT_CATEGORIES,
  ERROR_CODES,
  providerError,
  redactSecrets,
  toProviderError
} = require("./errors");
const shared = require("./shared");
const { createLdapProvider } = require("./ldap");
const { createFeishuProvider } = require("./feishu");
const { createWecomProvider } = require("./wecom");

const PROVIDER_TYPES = Object.freeze({ LDAP: "ldap", FEISHU: "feishu", WECOM: "wecom" });

const PROVIDER_DESCRIPTIONS = Object.freeze({
  ldap: {
    capabilities: { authenticate: true, groups: true, statusSync: true, protocol: "ldap" },
    protocolEvidence: {
      primary: [
        "https://learn.microsoft.com/en-us/windows/win32/ad/object-names-and-identities",
        "https://datatracker.ietf.org/doc/html/rfc4530",
        "https://github.com/ldapts/ldapts/releases/tag/v9.0.0"
      ]
    },
    simulated: true,
    liveVerification: "pending",
    defaultRoles: []
  },
  feishu: {
    capabilities: { authenticate: true, groups: true, statusSync: true, protocol: "oauth2-authorization-code" },
    protocolEvidence: {
      primary: [
        "https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code",
        "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token",
        "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/authen-v1/user_info/get",
        "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/contact-v3/user/get"
      ]
    },
    simulated: true,
    liveVerification: "pending",
    defaultRoles: []
  },
  wecom: {
    capabilities: { authenticate: true, groups: true, statusSync: true, protocol: "oauth2-authorization-code" },
    protocolEvidence: {
      primary: [
        "https://developer.work.weixin.qq.com/document/path/98152",
        "https://developer.work.weixin.qq.com/document/path/98176",
        "https://developer.work.weixin.qq.com/document/path/91039",
        "https://developer.work.weixin.qq.com/document/path/90196"
      ]
    },
    simulated: true,
    liveVerification: "pending",
    defaultRoles: []
  }
});

function createIdentityProvider(config, options = {}) {
  const type = config && typeof config.type === "string" ? config.type.trim() : "";
  if (type === PROVIDER_TYPES.LDAP) return createLdapProvider(config, options);
  if (type === PROVIDER_TYPES.FEISHU) return createFeishuProvider(config, options);
  if (type === PROVIDER_TYPES.WECOM) return createWecomProvider(config, options);
  throw providerError(
    ERROR_CODES.CONFIG_INVALID,
    'unknown identity provider type ' + JSON.stringify(config ? config.type : undefined) + "; expected one of " + Object.values(PROVIDER_TYPES).join(", "),
    { providerType: type || "unknown" }
  );
}

function describeProvider(type) {
  const description = PROVIDER_DESCRIPTIONS[type];
  if (!description) {
    throw providerError(ERROR_CODES.CONFIG_INVALID, "unknown identity provider type " + JSON.stringify(type), { providerType: String(type) });
  }
  return {
    type,
    capabilities: { ...description.capabilities },
    protocolEvidence: { primary: [...description.protocolEvidence.primary] },
    simulated: description.simulated,
    liveVerification: description.liveVerification,
    defaultRoles: [...description.defaultRoles]
  };
}

/**
 * The stable key an internal account is bound to: provider + tenant + the
 * directory's immutable user identifier. Two tenants or two providers that
 * happen to use the same identifier value never share an account, and a
 * display name or email is never part of the key.
 */
function identityKey(identity) {
  const value = shared.requireObject(identity, "identity");
  const providerId = shared.requireString(value.providerId, "identity.providerId");
  const tenant = shared.requireString(value.tenant, "identity.tenant");
  if (typeof value.externalId !== "string" || value.externalId.trim() === "") {
    throw providerError(ERROR_CODES.IDENTITY_ATTRIBUTE_MISSING, "identity has no immutable externalId", {
      providerId,
      providerType: value.providerType
    });
  }
  return providerId + "\u0000" + tenant + "\u0000" + value.externalId.trim();
}

module.exports = {
  AuthProviderError,
  DEFAULT_CATEGORIES,
  ERROR_CODES,
  PROVIDER_DESCRIPTIONS,
  PROVIDER_TYPES,
  createIdentityProvider,
  describeProvider,
  identityKey,
  providerError,
  redactSecrets,
  toProviderError,
  ...shared
};
