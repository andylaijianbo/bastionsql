"use strict";

// LDAP / Active Directory identity provider (review-05 §4, review-12 B,
// review-27, review-34 I03).
//
// Design decisions that cannot be configured away:
//   * the login username and the immutable identity attribute are separate
//     configuration values; a username can be renamed or reassigned, so it is
//     never used as externalId and there is no fallback to it;
//   * the connection is LDAPS or LDAP upgraded with StartTLS before any bind,
//     and certificate verification cannot be disabled;
//   * a status that cannot be determined is an error, never "active";
//   * group expansion is bounded in depth and count with a visited set.
//
// The ldapts Client is injected through `options.createClient` so the protocol
// logic can be tested without a directory; production uses the real ldapts
// Client. There is no simulated identity path in this module.

const { Client, EqualityFilter, Filter } = require("ldapts");
const { AuthProviderError, ERROR_CODES, providerError, toProviderError } = require("./errors");
const {
  assertIdentityBinding,
  assertKnownKeys,
  attributeValues,
  configError,
  normalizeGroupList,
  optionalAttributeName,
  optionalString,
  positiveInt,
  requireAttributeName,
  requireBoolean,
  requireObject,
  requireString,
  requireStringArray,
  withTimeout
} = require("./shared");

const ENCODINGS = {
  STRING: "string",
  GUID_HEX: "guid-hex",
  HEX: "hex",
  BASE64: "base64"
};
const ENCODING_VALUES = Object.values(ENCODINGS);
const BINARY_ENCODINGS = new Set([ENCODINGS.GUID_HEX, ENCODINGS.HEX, ENCODINGS.BASE64]);

const STATUS_MODES = { AD_UAC: "ad-user-account-control", ATTRIBUTE: "attribute" };
const GROUP_MODES = { DN_ATTRIBUTE: "dn-attribute", SEARCH: "search" };

const CONFIG_KEYS = new Set([
  "providerId",
  "type",
  "tenant",
  "url",
  "tls",
  "searchBase",
  "usernameAttribute",
  "identityAttribute",
  "identityEncoding",
  "displayNameAttribute",
  "emailAttribute",
  "bindDn",
  "bindPassword",
  "status",
  "groups",
  "timeouts"
]);
const TLS_KEYS = new Set(["startTLS", "rejectUnauthorized", "ca", "minVersion"]);
const STATUS_KEYS = new Set(["mode", "attribute", "disabledValues", "enabledValues"]);
const AD_STATUS_KEYS = new Set(["mode"]);
const GROUPS_KEYS = new Set(["mode", "attribute", "searchBase", "memberAttribute", "groupIdentifierAttribute", "recursion", "limits"]);
const RECURSION_KEYS = new Set(["attribute", "maxDepth", "maxGroups"]);
const LIMIT_KEYS = new Set(["maxGroups", "maxEntries", "maxQueue", "maxBytes"]);
const TIMEOUT_KEYS = new Set(["operationMs", "connectMs", "totalMs", "cleanupMs"]);
const TLS_VERSIONS = new Set(["TLSv1.2", "TLSv1.3"]);

// Every group mode is bounded, including the simple dn-attribute mode and the
// search mode without recursion (review-41 item 1). The local limits are
// enforced on deduplicated identifiers, on white-space-trimmed byte length, and
// on the number of directory entries / queued nodes visited, so a directory
// entry without an identifier cannot make the walk unbounded.
const DEFAULT_GROUP_LIMITS = Object.freeze({
  maxGroups: 1000,
  maxEntries: 2000,
  maxQueue: 1000,
  maxBytes: 65536
});

const TLS_FAILURE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_UNSUPPORTED_PROTOCOL"
]);

function requireSecret(value, name) {
  if (typeof value !== "string" || value === "") {
    throw configError(name + " must be a non-empty string");
  }
  return value;
}

function guidFromBuffer(buffer) {
  const d1 = buffer.readUInt32LE(0).toString(16).padStart(8, "0");
  const d2 = buffer.readUInt16LE(4).toString(16).padStart(4, "0");
  const d3 = buffer.readUInt16LE(6).toString(16).padStart(4, "0");
  const rest = buffer.subarray(8, 16).toString("hex");
  return d1 + "-" + d2 + "-" + d3 + "-" + rest.slice(0, 4) + "-" + rest.slice(4);
}

function bufferFromGuid(guid) {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(String(guid).trim());
  if (!match) return null;
  const buffer = Buffer.alloc(16);
  buffer.writeUInt32LE(parseInt(match[1], 16), 0);
  buffer.writeUInt16LE(parseInt(match[2], 16), 4);
  buffer.writeUInt16LE(parseInt(match[3], 16), 6);
  buffer.write(match[4] + match[5], 8, 8, "hex");
  return buffer;
}

function encodeIdentityValue(raw, encoding) {
  if (encoding === ENCODINGS.STRING) {
    if (typeof raw !== "string" || raw.trim() === "") return null;
    return raw.trim();
  }
  if (!Buffer.isBuffer(raw)) return null;
  if (encoding === ENCODINGS.GUID_HEX) {
    if (raw.length !== 16) return null;
    return guidFromBuffer(raw);
  }
  if (encoding === ENCODINGS.HEX) {
    if (raw.length === 0) return null;
    return raw.toString("hex");
  }
  if (encoding === ENCODINGS.BASE64) {
    if (raw.length === 0) return null;
    return raw.toString("base64");
  }
  return null;
}

function decodeIdentityValue(externalId, encoding) {
  if (typeof externalId !== "string" || externalId.trim() === "") return null;
  const value = externalId.trim();
  if (encoding === ENCODINGS.STRING) return { value, binary: false };
  if (encoding === ENCODINGS.GUID_HEX) {
    const buffer = bufferFromGuid(value);
    return buffer ? { value: buffer, binary: true } : null;
  }
  if (encoding === ENCODINGS.HEX) {
    if (!/^[0-9a-f]+$/i.test(value) || value.length % 2 !== 0) return null;
    return { value: Buffer.from(value, "hex"), binary: true };
  }
  if (encoding === ENCODINGS.BASE64) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
    const buffer = Buffer.from(value, "base64");
    return buffer.toString("base64") === value ? { value: buffer, binary: true } : null;
  }
  return null;
}

function buildFilter(attribute, value, binary) {
  if (binary) return new EqualityFilter({ attribute, value });
  return "(" + attribute + "=" + Filter.escape(String(value)) + ")";
}

function parseStatusConfig(raw) {
  const status = requireObject(raw, "status");
  const mode = requireString(status.mode, "status.mode");
  if (mode === STATUS_MODES.AD_UAC) {
    assertKnownKeys(status, AD_STATUS_KEYS, "status");
    return Object.freeze({ mode, attribute: "userAccountControl", disableBit: 0x2 });
  }
  if (mode === STATUS_MODES.ATTRIBUTE) {
    assertKnownKeys(status, STATUS_KEYS, "status");
    const attribute = requireAttributeName(status.attribute, "status.attribute");
    const disabledValues = requireStringArray(status.disabledValues, "status.disabledValues").map((v) => v.toLowerCase());
    // An attribute mode without an explicit healthy-value list cannot tell
    // "healthy" from "unknown", so an unknown value would be taken for active.
    // The healthy values are required instead (review-41 item 2).
    const enabledValues = requireStringArray(status.enabledValues, "status.enabledValues").map((v) => v.toLowerCase());
    const overlap = enabledValues.filter((value) => disabledValues.includes(value));
    if (overlap.length > 0) {
      throw configError("status.enabledValues and status.disabledValues overlap on: " + overlap.join(", "));
    }
    return Object.freeze({ mode, attribute, disabledValues, enabledValues });
  }
  assertKnownKeys(status, STATUS_KEYS, "status");
  throw configError("status.mode must be '" + STATUS_MODES.AD_UAC + "' or '" + STATUS_MODES.ATTRIBUTE + "'");
}

function parseGroupsConfig(raw) {
  const groups = requireObject(raw, "groups");
  const mode = requireString(groups.mode, "groups.mode");
  const limits = groups.limits === undefined ? {} : requireObject(groups.limits, "groups.limits");
  assertKnownKeys(limits, LIMIT_KEYS, "groups.limits");
  const resolvedLimits = Object.freeze({
    maxGroups: positiveInt(limits.maxGroups, "groups.limits.maxGroups", { fallback: DEFAULT_GROUP_LIMITS.maxGroups, max: 10000 }),
    maxEntries: positiveInt(limits.maxEntries, "groups.limits.maxEntries", { fallback: DEFAULT_GROUP_LIMITS.maxEntries, max: 20000 }),
    maxQueue: positiveInt(limits.maxQueue, "groups.limits.maxQueue", { fallback: DEFAULT_GROUP_LIMITS.maxQueue, max: 10000 }),
    maxBytes: positiveInt(limits.maxBytes, "groups.limits.maxBytes", { fallback: DEFAULT_GROUP_LIMITS.maxBytes, max: 4_194_304 })
  });
  if (mode === GROUP_MODES.DN_ATTRIBUTE) {
    assertKnownKeys(groups, GROUPS_KEYS, "groups");
    const attribute = requireAttributeName(groups.attribute, "groups.attribute");
    return Object.freeze({ mode, attribute, limits: resolvedLimits });
  }
  if (mode === GROUP_MODES.SEARCH) {
    assertKnownKeys(groups, GROUPS_KEYS, "groups");
    const searchBase = requireString(groups.searchBase, "groups.searchBase");
    const memberAttribute = requireAttributeName(groups.memberAttribute, "groups.memberAttribute");
    const groupIdentifierAttribute = requireAttributeName(groups.groupIdentifierAttribute, "groups.groupIdentifierAttribute");
    let recursion = null;
    if (groups.recursion !== undefined && groups.recursion !== null) {
      const rawRecursion = requireObject(groups.recursion, "groups.recursion");
      assertKnownKeys(rawRecursion, RECURSION_KEYS, "groups.recursion");
      recursion = Object.freeze({
        attribute: requireAttributeName(rawRecursion.attribute, "groups.recursion.attribute"),
        maxDepth: positiveInt(rawRecursion.maxDepth, "groups.recursion.maxDepth", { fallback: 3, max: 10 }),
        maxGroups: positiveInt(rawRecursion.maxGroups, "groups.recursion.maxGroups", { fallback: 100, max: 1000 })
      });
    }
    return Object.freeze({ mode, searchBase, memberAttribute, groupIdentifierAttribute, recursion, limits: resolvedLimits });
  }
  assertKnownKeys(groups, GROUPS_KEYS, "groups");
  throw configError("groups.mode must be '" + GROUP_MODES.DN_ATTRIBUTE + "' or '" + GROUP_MODES.SEARCH + "'");
}

function parseConfig(rawConfig) {
  const config = requireObject(rawConfig, "identity provider config");
  assertKnownKeys(config, CONFIG_KEYS, "ldap provider config");
  const providerId = requireString(config.providerId, "providerId");
  const tenant = config.tenant === undefined ? providerId : requireString(config.tenant, "tenant");

  const url = requireString(config.url, "url");
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw configError("url must be a valid LDAP URL");
  }
  if (parsedUrl.protocol !== "ldaps:" && parsedUrl.protocol !== "ldap:") {
    throw configError("url must use ldaps:// or ldap://");
  }
  if (parsedUrl.username !== "" || parsedUrl.password !== "") {
    throw configError("url must not embed credentials");
  }

  const tls = requireObject(config.tls === undefined ? {} : config.tls, "tls");
  assertKnownKeys(tls, TLS_KEYS, "tls");
  if (tls.rejectUnauthorized === false) throw configError("tls.rejectUnauthorized=false is not allowed");
  if (tls.rejectUnauthorized !== undefined && tls.rejectUnauthorized !== true) {
    throw configError("tls.rejectUnauthorized must be true when provided");
  }
  const startTLS = tls.startTLS === undefined ? false : requireBoolean(tls.startTLS, "tls.startTLS");
  if (parsedUrl.protocol === "ldap:" && !startTLS) {
    throw providerError(ERROR_CODES.TLS_REQUIRED, "ldap:// requires tls.startTLS:true so no bind is ever sent in plaintext", {
      providerId
    });
  }
  if (parsedUrl.protocol === "ldaps:" && tls.startTLS === true) {
    throw configError("tls.startTLS applies to ldap:// only; ldaps:// is already encrypted");
  }
  let ca;
  if (tls.ca !== undefined) {
    if (typeof tls.ca === "string") {
      if (tls.ca.trim() === "") throw configError("tls.ca must be a non-empty PEM string");
      ca = tls.ca;
    } else if (Array.isArray(tls.ca)) {
      if (tls.ca.length === 0) throw configError("tls.ca array must not be empty");
      for (const entry of tls.ca) {
        if (typeof entry !== "string" || entry.trim() === "") {
          throw configError("tls.ca must contain only non-empty PEM strings");
        }
      }
      ca = tls.ca.slice();
    } else {
      throw configError("tls.ca must be a PEM string or an array of PEM strings");
    }
  }
  const minVersion = optionalString(tls.minVersion, "tls.minVersion") || "TLSv1.2";
  if (!TLS_VERSIONS.has(minVersion)) {
    throw configError("tls.minVersion must be TLSv1.2 or TLSv1.3; older protocol versions are not allowed");
  }

  const searchBase = requireString(config.searchBase, "searchBase");
  const usernameAttribute = requireAttributeName(config.usernameAttribute, "usernameAttribute");
  const identityAttribute = requireAttributeName(config.identityAttribute, "identityAttribute");
  if (identityAttribute.toLowerCase() === usernameAttribute.toLowerCase()) {
    throw configError(
      "identityAttribute must differ from usernameAttribute: a username can be renamed or reassigned and is not an immutable identity"
    );
  }
  const identityEncoding = requireString(config.identityEncoding, "identityEncoding");
  if (!ENCODING_VALUES.includes(identityEncoding)) {
    throw configError("identityEncoding must be one of " + ENCODING_VALUES.join(", "));
  }
  const displayNameAttribute = optionalAttributeName(config.displayNameAttribute, "displayNameAttribute") || identityAttribute;
  const emailAttribute = optionalAttributeName(config.emailAttribute, "emailAttribute");

  const bindDn = requireString(config.bindDn, "bindDn");
  const bindPassword = requireSecret(config.bindPassword, "bindPassword");

  const status = parseStatusConfig(config.status);
  const groups = parseGroupsConfig(config.groups);

  const timeouts = config.timeouts === undefined ? {} : requireObject(config.timeouts, "timeouts");
  assertKnownKeys(timeouts, TIMEOUT_KEYS, "timeouts");
  const operationMs = positiveInt(timeouts.operationMs, "timeouts.operationMs", { fallback: 10_000 });
  const connectMs = positiveInt(timeouts.connectMs, "timeouts.connectMs", { fallback: 5_000 });
  // One sign-in or sync is a sequence of directory calls; the per-call timeout
  // alone does not bound the whole flow (review-41 item 1). The two deadlines
  // are independent: a total deadline below the per-call timeout is valid and
  // simply bounds the sequence more tightly than any single call.
  const totalMs = positiveInt(timeouts.totalMs, "timeouts.totalMs", { fallback: Math.min(operationMs * 4, 120_000), max: 600_000 });
  // Connection cleanup is bounded as well: an unbind that never returns must
  // not keep a flow (or its socket) alive.
  const cleanupMs = positiveInt(timeouts.cleanupMs, "timeouts.cleanupMs", { fallback: Math.min(operationMs, 2000), max: 30_000 });

  const requestedAttributes = [usernameAttribute, identityAttribute, displayNameAttribute, status.attribute];
  if (emailAttribute) requestedAttributes.push(emailAttribute);
  if (groups.mode === GROUP_MODES.DN_ATTRIBUTE) requestedAttributes.push(groups.attribute);

  return {
    providerId,
    tenant,
    url,
    protocol: parsedUrl.protocol,
    startTLS,
    minVersion,
    ca,
    searchBase,
    usernameAttribute,
    identityAttribute,
    identityEncoding,
    binaryIdentity: BINARY_ENCODINGS.has(identityEncoding),
    displayNameAttribute,
    emailAttribute,
    bindDn,
    bindPassword,
    status,
    groups,
    operationMs,
    connectMs,
    totalMs,
    cleanupMs,
    requestedAttributes: [...new Set(requestedAttributes)]
  };
}

function classifyLdapError(error, context = {}) {
  if (error && error.code && String(error.code).startsWith("AUTH_")) return error;
  const name = error && error.name ? String(error.name) : "";
  const code = error && typeof error.code === "number" ? error.code : null;
  const hints = { providerId: context.providerId, providerType: "ldap" };

  const rawCode = String(error && error.code);
  // OpenSSL reports a rejected certificate through different codes depending on
  // the failure (self-signed, unknown issuer, expired, wrong host, malformed
  // field), so any certificate/TLS/SSL code is one stable class.
  if (TLS_FAILURE_CODES.has(rawCode) || /cert|ssl|tls/i.test(rawCode)) {
    return toProviderError(error, {
      ...hints,
      code: ERROR_CODES.TLS_ERROR,
      message: "directory TLS negotiation failed; the server certificate was not accepted",
      category: "network",
      retryable: false
    });
  }
  if (name === "InvalidCredentialsError" || code === 49) {
    return toProviderError(error, { ...hints, code: ERROR_CODES.CREDENTIALS_INVALID, message: "directory rejected the credentials", category: "credentials" });
  }
  if (name === "NoSuchObjectError" || code === 32) {
    return toProviderError(error, { ...hints, code: ERROR_CODES.USER_NOT_FOUND, message: "directory entry was not found" });
  }
  if (/InsufficientAccess/i.test(name) || code === 50) {
    return toProviderError(error, { ...hints, code: ERROR_CODES.PERMISSION_DENIED, message: "the service account lacks the required directory permission" });
  }
  if ((error && error.timeout === true) || name === "TimeoutError" || code === 3 || /time.?d?\s*out/i.test(String(error && error.message))) {
    return toProviderError(error, { ...hints, code: ERROR_CODES.TIMEOUT, message: "directory call timed out", retryable: true });
  }
  if (name === "UnavailableError" || name === "BusyError" || code === 51 || code === 52) {
    return toProviderError(error, { ...hints, code: ERROR_CODES.UNAVAILABLE, message: "directory is unavailable", retryable: true });
  }
  if (name === "SizeLimitExceededError" || code === 4) {
    return toProviderError(error, { ...hints, code: ERROR_CODES.PROTOCOL_ERROR, message: "directory result exceeded the requested size limit" });
  }
  return toProviderError(error, { ...hints, code: ERROR_CODES.PROTOCOL_ERROR, message: "directory call failed" });
}

function extractIdentity(entry, config) {
  const values = attributeValues(entry, config.identityAttribute);
  if (values.length === 0) {
    throw providerError(
      ERROR_CODES.IDENTITY_ATTRIBUTE_MISSING,
      "directory entry has no " + config.identityAttribute + "; refusing to fall back to a mutable attribute",
      { providerId: config.providerId, providerType: "ldap" }
    );
  }
  if (values.length > 1) {
    throw providerError(ERROR_CODES.IDENTITY_ATTRIBUTE_AMBIGUOUS, "directory entry has more than one " + config.identityAttribute + " value", {
      providerId: config.providerId,
      providerType: "ldap"
    });
  }
  const encoded = encodeIdentityValue(values[0], config.identityEncoding);
  if (encoded === null) {
    throw providerError(
      ERROR_CODES.IDENTITY_ATTRIBUTE_INVALID,
      "directory entry " + config.identityAttribute + " is not a valid " + config.identityEncoding + " value",
      { providerId: config.providerId, providerType: "ldap" }
    );
  }
  return { externalId: encoded, externalIdType: config.identityAttribute };
}

function evaluateStatus(entry, status) {
  const values = attributeValues(entry, status.attribute);
  if (values.length !== 1) return "unknown";
  const raw = values[0];
  if (status.mode === STATUS_MODES.AD_UAC) {
    // Number("") is 0 and Number(" 512 ") is 512, so only a clean decimal
    // string or an actual integer is accepted (review-41 item 2).
    let numeric;
    if (typeof raw === "number") numeric = raw;
    else if (typeof raw === "string" && /^[0-9]+$/.test(raw.trim())) numeric = Number(raw.trim());
    else return "unknown";
    if (!Number.isSafeInteger(numeric) || numeric < 0) return "unknown";
    return (numeric & status.disableBit) !== 0 ? "disabled" : "active";
  }
  const normalized = String(raw).trim().toLowerCase();
  if (status.disabledValues.includes(normalized)) return "disabled";
  return status.enabledValues.includes(normalized) ? "active" : "unknown";
}

function readIdentityInput(input) {
  if (typeof input === "string") return { externalId: input, externalIdType: undefined };
  const object = requireObject(input, "identity");
  const externalId = requireString(object.externalId, "identity.externalId");
  const externalIdType = object.externalIdType === undefined ? undefined : requireString(object.externalIdType, "identity.externalIdType");
  return { externalId, externalIdType };
}

function createLdapProvider(rawConfig, options = {}) {
  const config = parseConfig(rawConfig);
  const createClient = options.createClient || ((clientOptions) => new Client(clientOptions));

  const tlsOptions = {
    rejectUnauthorized: true,
    minVersion: config.minVersion,
    ...(config.ca === undefined ? {} : { ca: config.ca })
  };
  const clientOptions = {
    url: config.url,
    timeout: config.operationMs,
    connectTimeout: config.connectMs,
    strictDN: true,
    ...(config.protocol === "ldaps:" ? { tlsOptions } : {})
  };

  // Every public call creates its own flow. A flow owns the clients it opened,
  // its absolute deadline and its termination state: a timeout can only destroy
  // that flow's connections and can never disturb another concurrent login or
  // sync on the same provider instance (review-46 items 1 and 2).
  function destroyQuietly(client) {
    if (!client) return;
    try {
      if (client.socket && typeof client.socket.destroy === "function") {
        client.socket.destroy();
        return;
      }
      if (typeof client._destroySocket === "function") client._destroySocket(client.socket);
    } catch {
      // Best-effort release only.
    }
  }

  function flowCancelledError(phase) {
    return providerError(ERROR_CODES.TIMEOUT, "the directory flow was cancelled or exceeded its deadline", {
      providerId: config.providerId,
      providerType: "ldap",
      retryable: true,
      details: { phase }
    });
  }

  function createFlow() {
    const clients = new Set();
    const flow = {
      terminated: false,
      deadlineAt: Date.now() + config.totalMs,
      // A resource created after termination is released immediately instead of
      // being added to a dead flow.
      track(client) {
        if (flow.terminated) {
          destroyQuietly(client);
          throw flowCancelledError("late-resource");
        }
        clients.add(client);
      },
      release(client) {
        clients.delete(client);
      },
      assertActive(phase) {
        if (flow.terminated || Date.now() >= flow.deadlineAt) throw flowCancelledError(phase);
      },
      destroyAll() {
        for (const client of clients) destroyQuietly(client);
        clients.clear();
      },
      ownedCount() {
        return clients.size;
      }
    };
    return flow;
  }

  async function runInFlow(work) {
    const flow = createFlow();
    // The absolute deadline both releases the flow's connections and ends the
    // call, so work that never settles cannot keep a caller waiting.
    let timer;
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        flow.terminated = true;
        flow.destroyAll();
        reject(flowCancelledError("deadline"));
      }, config.totalMs);
    });
    try {
      return await Promise.race([work(flow), deadline]);
    } catch (error) {
      if (error instanceof AuthProviderError) throw error;
      if (flow.terminated) throw flowCancelledError("cancelled");
      throw classifyLdapError(error, { providerId: config.providerId });
    } finally {
      clearTimeout(timer);
      // Any resource that arrives after this point must not survive the call.
      flow.terminated = true;
      flow.destroyAll();
    }
  }

  function expectedIdentityBoundary() {
    return { providerId: config.providerId, providerType: "ldap", tenant: config.tenant, externalIdType: config.identityAttribute };
  }

  function groupLimitError(message) {
    return providerError(ERROR_CODES.GROUP_LIMIT_EXCEEDED, message, { providerId: config.providerId, providerType: "ldap" });
  }

  function decodeExternalId(externalId, expectedType) {
    if (expectedType !== undefined && expectedType !== config.identityAttribute) {
      throw providerError(ERROR_CODES.IDENTITY_TYPE_MISMATCH, "this provider identifies users by " + config.identityAttribute + ", not " + expectedType, {
        providerId: config.providerId,
        providerType: "ldap"
      });
    }
    const decoded = decodeIdentityValue(externalId, config.identityEncoding);
    if (decoded === null) {
      throw providerError(
        ERROR_CODES.IDENTITY_ATTRIBUTE_INVALID,
        "externalId is not a valid " + config.identityEncoding + " value for " + config.identityAttribute,
        { providerId: config.providerId, providerType: "ldap" }
      );
    }
    return decoded;
  }

  function searchOptions(filter, extra = {}) {
    return {
      // `??` and not `||`: a numeric base scope is 0, which is falsy, and
      // falling back to "sub" would silently widen a one-entry lookup into a
      // subtree search.
      scope: extra.scope ?? "sub",
      filter,
      attributes: extra.attributes || config.requestedAttributes,
      sizeLimit: extra.sizeLimit || 0,
      explicitBufferAttributes: config.binaryIdentity ? [config.identityAttribute] : []
    };
  }

  // The filter travels inside `options` (see searchOptions); taking it twice
  // invited a call site to pass a filter that the search never used.
  async function lookupSingle(flow, client, base, options) {
    const result = await step(flow, "search", () => client.search(base, options));
    const entries = (result && result.searchEntries) || [];
    if (entries.length === 0) {
      throw providerError(ERROR_CODES.USER_NOT_FOUND, "no directory entry matched", { providerId: config.providerId, providerType: "ldap" });
    }
    if (entries.length > 1) {
      throw providerError(ERROR_CODES.AMBIGUOUS_USER, "more than one directory entry matched", {
        providerId: config.providerId,
        providerType: "ldap"
      });
    }
    return entries[0];
  }

  // A cancelled flow must not issue another directory call, and a late result of
  // one must not be used as if the flow had succeeded, so every step checks the
  // cancellation state both before the call and after it (review-46 item 2).
  async function step(flow, phase, call) {
    flow.assertActive(phase);
    const value = await call();
    flow.assertActive(phase);
    return value;
  }

  // The client stays owned by the flow until its cleanup has finished or the
  // cleanup deadline forced the socket closed, so a stalled unbind can still be
  // released by the flow deadline (review-46 item 2). An unbind that rejects is
  // treated as a failed cleanup too: the socket is destroyed instead of being
  // dropped from the flow as if it had been released.
  async function releaseClient(flow, client) {
    if (!client) return null;
    let outcome = "released";
    const remaining = flow.deadlineAt - Date.now();
    const bound = Math.max(1, Math.min(config.cleanupMs, remaining));
    try {
      await withTimeout(
        Promise.resolve().then(() => (typeof client.unbind === "function" ? client.unbind() : undefined)),
        bound,
        () => {
          outcome = "timeout";
          destroyQuietly(client);
        }
      );
    } catch (error) {
      outcome = error && error.timeout === true ? "timeout" : "unbind-error";
      destroyQuietly(client);
    } finally {
      flow.release(client);
    }
    if (outcome === "released") return null;
    if (outcome === "timeout") {
      return providerError(ERROR_CODES.TIMEOUT, "directory connection cleanup exceeded its deadline", {
        providerId: config.providerId,
        providerType: "ldap",
        retryable: true,
        details: { phase: "cleanup" }
      });
    }
    return providerError(ERROR_CODES.PROTOCOL_ERROR, "directory connection cleanup failed", {
      providerId: config.providerId,
      providerType: "ldap",
      details: { phase: "cleanup" }
    });
  }

  // Runs one directory client for the flow: track, bind, use, then release. A
  // primary failure keeps its own classification; a cleanup failure only
  // surfaces when the work itself succeeded.
  async function runClient(flow, bind, work) {
    const client = createClient(clientOptions);
    flow.track(client);
    let primaryError = null;
    let value;
    try {
      if (config.startTLS) await step(flow, "startTLS", () => client.startTLS(tlsOptions));
      await bind(client);
      value = await work(client);
    } catch (error) {
      primaryError = error;
    }
    const cleanupError = await releaseClient(flow, client);
    if (primaryError) {
      throw primaryError instanceof AuthProviderError ? primaryError : classifyLdapError(primaryError, { providerId: config.providerId });
    }
    if (cleanupError) throw cleanupError;
    return value;
  }

  async function withServiceClient(flow, work) {
    return runClient(flow, (client) => step(flow, "bind", () => client.bind(config.bindDn, config.bindPassword)), work);
  }

  async function bindAsUser(flow, dn, password) {
    return runClient(flow, (client) => step(flow, "user-bind", () => client.bind(dn, password)), () => undefined);
  }

  async function resolveGroups(flow, client, userDn) {
    const limits = config.groups.limits;
    const budget = createGroupBudget(limits);
    const recursion = config.groups.recursion;
    const recursionAttribute = recursion ? recursion.attribute : null;
    const groupAttributes = [config.groups.groupIdentifierAttribute, ...(recursionAttribute ? [recursionAttribute] : [])];
    const directFilter = buildFilter(config.groups.memberAttribute, userDn, false);
    const visited = new Set();
    const frontier = [];

    const direct = await step(
      flow,
      "groups",
      () =>
        client.search(
          config.groups.searchBase,
          searchOptions(directFilter, { attributes: groupAttributes, sizeLimit: limits.maxEntries + 1 })
        )
    );
    const directEntries = (direct && direct.searchEntries) || [];
    if (directEntries.length > limits.maxEntries) throw groupLimitError("group read exceeded the entry limit");
    budget.chargeEntries(directEntries.length);
    for (const entry of directEntries) {
      budget.addValues(attributeValues(entry, config.groups.groupIdentifierAttribute));
      // A direct group's own entry has already been read, so a nested path that
      // leads back to it must not trigger another directory look-up.
      visited.add(String(entry.dn).toLowerCase());
      enqueueParents(frontier, entry, recursionAttribute, 1, budget, limits);
    }

    while (frontier.length > 0) {
      flow.assertActive("groups");
      budget.chargeQueue(frontier.length);
      const next = frontier.shift();
      const key = next.dn.toLowerCase();
      if (visited.has(key)) continue;
      visited.add(key);
      budget.chargeEntries(1);
      if (recursion && next.depth > recursion.maxDepth) throw groupLimitError("nested group depth limit exceeded");
      const nested = await step(
        flow,
        "groups",
        () =>
          client.search(
            next.dn,
            searchOptions("(objectClass=*)", { scope: "base", attributes: groupAttributes, sizeLimit: 1 })
          )
      );
      const nestedEntries = (nested && nested.searchEntries) || [];
      budget.chargeEntries(nestedEntries.length);
      for (const entry of nestedEntries) {
        budget.addValues(attributeValues(entry, config.groups.groupIdentifierAttribute));
        enqueueParents(frontier, entry, recursionAttribute, next.depth + 1, budget, limits);
      }
    }

    return budget.result();
  }

  function enqueueParents(frontier, entry, recursionAttribute, depth, budget, limits) {
    if (!recursionAttribute) return;
    for (const parent of attributeValues(entry, recursionAttribute)) {
      if (typeof parent !== "string" || parent.trim() === "") continue;
      frontier.push({ dn: parent, depth });
      budget.chargeQueue(frontier.length);
    }
  }

  // Bounded collection shared by every group mode. `rawValues` counts the
  // values a directory actually returned (deny an unbounded attribute),
  // `entries` counts visited directory entries (deny identifier-less floods),
  // `queue` bounds the pending frontier, and the deduplicated identifiers are
  // capped by count and byte length.
  function createGroupBudget(limits) {
    const state = { entries: 0, rawValues: 0, bytes: 0 };
    const identifiers = new Map();
    return {
      chargeEntries(count) {
        state.entries += count;
        if (state.entries > limits.maxEntries) throw groupLimitError("group read exceeded the entry limit");
      },
      chargeQueue(length) {
        if (length > limits.maxQueue) throw groupLimitError("nested group queue exceeded the limit");
      },
      addValues(values) {
        for (const value of values) {
          if (typeof value !== "string") continue;
          const trimmed = value.trim();
          if (trimmed === "") continue;
          state.rawValues += 1;
          if (state.rawValues > limits.maxEntries) throw groupLimitError("group read exceeded the value limit");
          state.bytes += Buffer.byteLength(trimmed, "utf8");
          if (state.bytes > limits.maxBytes) throw groupLimitError("group identifiers exceeded the byte limit");
          const key = trimmed.toLowerCase();
          if (!identifiers.has(key)) {
            identifiers.set(key, trimmed);
            if (identifiers.size > limits.maxGroups) throw groupLimitError("group count limit exceeded");
          }
        }
      },
      result() {
        return normalizeGroupList([...identifiers.values()]);
      }
    };
  }

  function groupsFromAttributes(entry) {
    const budget = createGroupBudget(config.groups.limits);
    budget.chargeEntries(1);
    budget.addValues(attributeValues(entry, config.groups.attribute));
    return budget.result();
  }

  // The status and group reads run inside a caller-provided flow so that
  // refreshIdentity can share one deadline across both (review-46 item 3).
  async function fetchGroupsInFlow(flow, decoded) {
    return withServiceClient(flow, async (client) => {
      const filter = buildFilter(config.identityAttribute, decoded.value, decoded.binary);
      const entry = await lookupSingle(flow, client, config.searchBase, searchOptions(filter, { sizeLimit: 2 }));
      return config.groups.mode === GROUP_MODES.SEARCH ? resolveGroups(flow, client, entry.dn) : groupsFromAttributes(entry);
    });
  }

  async function isActiveInFlow(flow, decoded) {
    const status = await withServiceClient(flow, async (client) => {
      const filter = buildFilter(config.identityAttribute, decoded.value, decoded.binary);
      const entry = await lookupSingle(flow, client, config.searchBase, searchOptions(filter, { sizeLimit: 2 }));
      return evaluateStatus(entry, config.status);
    });
    if (status === "active") return true;
    if (status === "disabled") return false;
    throw providerError(ERROR_CODES.IDENTITY_UNKNOWN, "the directory account status could not be confirmed", {
      providerId: config.providerId,
      providerType: "ldap"
    });
  }

  function displayName(entry) {
    const value = attributeValues(entry, config.displayNameAttribute)[0];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  }

  function email(entry) {
    if (!config.emailAttribute) return null;
    const value = attributeValues(entry, config.emailAttribute)[0];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  }

  function toIdentity(entry, identity, groups, status) {
    return {
      providerId: config.providerId,
      providerType: "ldap",
      tenant: config.tenant,
      externalId: identity.externalId,
      externalIdType: identity.externalIdType,
      displayName: displayName(entry),
      email: email(entry),
      groups,
      status
    };
  }

  return {
    id: config.providerId,
    type: "ldap",
    tenant: config.tenant,
    externalIdType: config.identityAttribute,
    capabilities: Object.freeze({ authenticate: true, groups: true, statusSync: true, protocol: "ldap" }),
    verification: Object.freeze({
      protocolEvidence: {
        primary: [
          "https://learn.microsoft.com/en-us/windows/win32/ad/object-names-and-identities",
          "https://datatracker.ietf.org/doc/html/rfc4530",
          "https://github.com/ldapts/ldapts/releases/tag/v9.0.0"
        ]
      },
      simulated: true,
      liveVerification: "pending"
    }),

    async authenticate(input = {}) {
      const username = typeof input.username === "string" ? input.username.trim() : "";
      if (username === "" || typeof input.password !== "string" || input.password === "") {
        throw providerError(ERROR_CODES.CREDENTIALS_INVALID, "username and password are required", {
          providerId: config.providerId,
          providerType: "ldap"
        });
      }
      return runInFlow((flow) =>
        withServiceClient(flow, async (client) => {
          const searchFilter = buildFilter(config.usernameAttribute, username, false);
          const entry = await lookupSingle(flow, client, config.searchBase, searchOptions(searchFilter, { sizeLimit: 2 }));
          const identity = extractIdentity(entry, config);
          const status = evaluateStatus(entry, config.status);
          if (status === "disabled") {
            throw providerError(ERROR_CODES.IDENTITY_DISABLED, "the directory account is disabled", {
              providerId: config.providerId,
              providerType: "ldap"
            });
          }
          if (status !== "active") {
            throw providerError(ERROR_CODES.IDENTITY_UNKNOWN, "the directory account status could not be confirmed", {
              providerId: config.providerId,
              providerType: "ldap"
            });
          }
          await bindAsUser(flow, entry.dn, input.password);
          const groups = config.groups.mode === GROUP_MODES.SEARCH ? await resolveGroups(flow, client, entry.dn) : groupsFromAttributes(entry);
          return toIdentity(entry, identity, groups, "active");
        })
      );
    },

    async fetchGroups(input) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      const identity = readIdentityInput(input);
      const decoded = decodeExternalId(identity.externalId, identity.externalIdType);
      return runInFlow((flow) => fetchGroupsInFlow(flow, decoded));
    },

    async isActive(input) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      const identity = readIdentityInput(input);
      const decoded = decodeExternalId(identity.externalId, identity.externalIdType);
      return runInFlow((flow) => isActiveInFlow(flow, decoded));
    },

    async refreshIdentity(input) {
      assertIdentityBinding(input, expectedIdentityBoundary());
      const identity = readIdentityInput(input);
      const existing = input && typeof input === "object" ? input : {};
      const decoded = decodeExternalId(identity.externalId, identity.externalIdType);
      // Both halves share one flow, so the whole refresh is bounded by a single
      // total deadline instead of two sequential ones (review-46 item 3).
      return runInFlow(async (flow) => {
        const active = await isActiveInFlow(flow, decoded);
        const groups = await fetchGroupsInFlow(flow, decoded);
        return {
          providerId: config.providerId,
          providerType: "ldap",
          tenant: config.tenant,
          externalId: identity.externalId,
          externalIdType: config.identityAttribute,
          displayName: typeof existing.displayName === "string" ? existing.displayName : null,
          email: typeof existing.email === "string" ? existing.email : null,
          groups,
          status: active ? "active" : "disabled"
        };
      });
    }
  };
}

module.exports = {
  ENCODINGS,
  ENCODING_VALUES,
  GROUP_MODES,
  STATUS_MODES,
  bufferFromGuid,
  createLdapProvider,
  encodeIdentityValue,
  guidFromBuffer,
  parseConfig
};
