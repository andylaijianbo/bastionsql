"use strict";

// One-time OAuth state and authorization-code replay guard (review-50 item 4,
// review-53 items 1-3).
//
// The module never calls an external platform. Handles are single-use, bound to
// the original browser/CLI flow, provider, tenant, fixed redirect and purpose,
// and stored only as digests. The PKCE verifier is sealed with an injected
// encryption interface and is returned only to the controlled code-exchange
// caller.

const crypto = require("node:crypto");
const { SESSION_ERROR_CODES, sessionError } = require("../session/errors");
const { DIGEST_DOMAINS, domainDigest, randomSecret, toKeyBuffer } = require("../session/secrets");
const { SESSION_KINDS, assertOneTimeStore } = require("../session/repository");
const { assertSealer } = require("../session/sealer");
const {
  configError,
  createDeadline,
  currentTime,
  isFiniteIsoTime,
  positiveInt,
  requireFunction,
  requireStringArray,
  requireText,
  rethrowStable,
  snapshot
} = require("../session/validate");

// How long an exchanged authorization code stays unusable. Authorization codes
// live for minutes at the provider; a day is comfortably beyond any provider's
// acceptance window and keeps the marker out of the capacity budget that the
// in-flight AUTH_CODE records use.
const CODE_REPLAY_RETENTION_MS = 24 * 60 * 60 * 1000;

const PURPOSES = new Set(["browser", "cli"]);
const OPTION_KEYS = new Set(["store", "clock", "key", "sealer", "config"]);
const CONFIG_KEYS = new Set([
  "stateTtlMs",
  "codeTtlMs",
  "maxCodesPerProvider",
  "maxCodesTotal",
  "maxPendingStates",
  "redirectUri",
  "allowInsecureLoopbackRedirect",
  "operationTimeoutMs"
]);
const BEGIN_KEYS = new Set(["providerId", "tenant", "clientBinding", "redirectUri", "purpose", "pkce"]);
const CONSUME_KEYS = new Set(["state", "providerId", "tenant", "redirectUri", "clientBinding", "purpose"]);
const CANCEL_KEYS = new Set(["state", "clientBinding"]);
const CLAIM_CODE_KEYS = new Set(["providerId", "tenant", "code"]);
const CLEANUP_KEYS = new Set(["limit"]);
const MAX_CODE_LENGTH = 2048;

function storeError(phase) {
  return sessionError(SESSION_ERROR_CODES.STORE_FAILURE, "the one-time flow store call failed", {
    retryable: true,
    details: { phase }
  });
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

// The redirect is fixed configuration. HTTPS is required; a plain-http address
// is accepted only as an explicit loopback development exception, never because
// of a request host or an unvalidated URL (review-65 item 2).
function requireAbsoluteRedirect(value, options = {}) {
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw configError("config.redirectUri must be a bounded string without control characters");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw configError("config.redirectUri must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw configError("config.redirectUri must use https (or an explicit loopback development exception)");
  }
  if (url.username !== "" || url.password !== "") throw configError("config.redirectUri must not contain userinfo");
  if (url.hash !== "") throw configError("config.redirectUri must not contain a fragment");
  if (url.protocol === "http:") {
    if (options.allowInsecureLoopback !== true) {
      throw configError("config.redirectUri must use https unless allowInsecureLoopbackRedirect is enabled");
    }
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
      throw configError("a plain-http redirect is only allowed for an explicit loopback host");
    }
  }
  return value;
}

function createOAuthStateFlow(rawOptions = {}) {
  const options = snapshot(rawOptions, "oauth flow options", OPTION_KEYS);
  const store = assertOneTimeStore(options.store);
  const clock = requireFunction(options.clock, "now");
  const keyBuffer = toKeyBuffer(options.key);
  const sealer = options.sealer === undefined || options.sealer === null ? null : assertSealer(options.sealer);
  const config = snapshot(options.config === undefined ? {} : options.config, "config", CONFIG_KEYS);
  const stateTtlMs = positiveInt(config.stateTtlMs, "config.stateTtlMs", { max: 3600_000 });
  const codeTtlMs = positiveInt(config.codeTtlMs, "config.codeTtlMs", { max: 3600_000 });
  const maxCodesPerProvider = positiveInt(config.maxCodesPerProvider, "config.maxCodesPerProvider", { fallback: 1000, max: 100_000 });
  const maxCodesTotal = positiveInt(config.maxCodesTotal, "config.maxCodesTotal", { fallback: maxCodesPerProvider * 10, max: 1_000_000 });
  const maxPendingStates = positiveInt(config.maxPendingStates, "config.maxPendingStates", { fallback: 100_000, max: 1_000_000 });
  const allowInsecureLoopbackRedirect = config.allowInsecureLoopbackRedirect === true;
  const redirectUri = requireAbsoluteRedirect(config.redirectUri, { allowInsecureLoopback: allowInsecureLoopbackRedirect });
  const operationTimeoutMs = positiveInt(config.operationTimeoutMs === undefined ? 15_000 : config.operationTimeoutMs, "config.operationTimeoutMs", {
    max: 120_000
  });

  const iso = (ms) => new Date(ms).toISOString();
  const now = () => currentTime(clock);

  // One deadline per public call: every dependency call inside the operation
  // consumes the same remaining budget, so a sequence of short calls can never
  // multiply the configured timeout (review-71).
  async function runOperation(name, work) {
    const deadline = createDeadline(operationTimeoutMs, name);
    const bounded = (promise, phase) => deadline.bound(promise, phase || name);
    try {
      return await deadline.run(() => work(bounded), name);
    } catch (error) {
      throw rethrowStable(error, name);
    }
  }
  const stateDigest = (state) => domainDigest(keyBuffer, DIGEST_DOMAINS.LOGIN_STATE, state);
  const codeDigest = (providerId, tenant, code) =>
    domainDigest(keyBuffer, DIGEST_DOMAINS.LOGIN_CODE, providerId + "\u0000" + tenant + "\u0000" + code);

  function stateInvalid() {
    return sessionError(SESSION_ERROR_CODES.STATE_INVALID, "the login state is unknown, expired or already used");
  }

  function recordIsSane(record) {
    return (
      record &&
      typeof record.providerId === "string" &&
      typeof record.tenant === "string" &&
      typeof record.redirectUri === "string" &&
      typeof record.clientBinding === "string" &&
      isFiniteIsoTime(record.expiresAt)
    );
  }

  return {
    async begin(rawInput = {}) {
      return runOperation("oauth.begin", async (bounded) => {
      const input = snapshot(rawInput, "begin input", BEGIN_KEYS);
      const providerId = requireText(input.providerId, "providerId");
      const tenant = requireText(input.tenant, "tenant");
      const clientBinding = requireText(input.clientBinding, "clientBinding");
      const purpose = input.purpose === undefined ? "browser" : requireText(input.purpose, "purpose");
      if (!PURPOSES.has(purpose)) throw configError("purpose must be 'browser' or 'cli'");
      if (input.redirectUri !== undefined && input.redirectUri !== redirectUri) {
        throw configError("redirectUri must be the configured, pre-registered address");
      }
      const pkce = input.pkce === true;
      if (pkce && !sealer) {
        // No downgrade: without a reversible sealer the verifier cannot be
        // recovered at exchange time, so PKCE is refused outright.
        throw configError("PKCE requires an injected sealer; refusing to run without one");
      }
      const at = now();
      const state = randomSecret(32);
      let sealed = null;
      let challenge = null;
      if (pkce) {
        const verifier = randomSecret(32);
        sealed = sealer.seal(verifier);
        challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
      }
      const expiresAt = iso(at + stateTtlMs);
      try {
        const created = await bounded(store.putBounded({
          kind: SESSION_KINDS.OAUTH_STATE,
          digest: stateDigest(state),
          now: at,
          maxLive: maxPendingStates,
          record: {
            providerId,
            tenant,
            redirectUri,
            clientBinding,
            purpose,
            expiresAt,
            pkceSealed: sealed,
            pkceChallenge: challenge
          }
        }));
        if (!created || created.created === false) {
          if (created && (created.reason === "capacity" || created.reason === "total-capacity")) {
            throw sessionError(SESSION_ERROR_CODES.STATE_LIMIT, "too many login states are pending");
          }
          throw storeError("putBounded");
        }
      } catch (error) {
        if (error instanceof Error && error.name === "AuthSessionError") throw error;
        throw storeError("putBounded");
      }
      return { state, expiresAt, ...(challenge ? { codeChallenge: challenge, codeChallengeMethod: "S256" } : {}) };
      });
    },

    async consume(rawInput = {}) {
      return runOperation("oauth.consume", async (bounded) => {
      const input = snapshot(rawInput, "consume input", CONSUME_KEYS);
      const state = requireText(input.state, "state", 512);
      const providerId = requireText(input.providerId, "providerId");
      const tenant = requireText(input.tenant, "tenant");
      const clientBinding = requireText(input.clientBinding, "clientBinding");
      const expectedRedirect = input.redirectUri === undefined ? redirectUri : requireText(input.redirectUri, "redirectUri", 2048);
      const digest = stateDigest(state);
      let record;
      try {
        record = await bounded(store.get({ kind: SESSION_KINDS.OAUTH_STATE, digest }));
      } catch (error) {
        throw rethrowStable(error, "get");
      }
      // Fresh clock after the read: the pre-await time must not decide validity.
      const at = now();
      if (!record || !recordIsSane(record) || at >= Date.parse(record.expiresAt)) throw stateInvalid();
      if (record.status === "cancelled") throw sessionError(SESSION_ERROR_CODES.CANCELLED, "the login state was cancelled");
      if (record.status !== "pending") throw stateInvalid();
      if (
        record.providerId !== providerId ||
        record.tenant !== tenant ||
        record.redirectUri !== expectedRedirect ||
        record.clientBinding !== clientBinding
      ) {
        throw sessionError(SESSION_ERROR_CODES.STATE_MISMATCH, "the login state does not belong to this provider, tenant, redirect or client");
      }
      const purpose = input.purpose === undefined ? record.purpose : requireText(input.purpose, "purpose");
      if (!PURPOSES.has(purpose)) throw configError("purpose must be 'browser' or 'cli'");
      if (purpose !== record.purpose) {
        throw sessionError(SESSION_ERROR_CODES.STATE_MISMATCH, "the login state does not belong to this flow purpose");
      }
      let consumed;
      try {
        consumed = await bounded(store.consume({
          kind: SESSION_KINDS.OAUTH_STATE,
          digest,
          now: at,
          conditions: {
            status: "pending",
            notExpired: true,
            bindingEquals: clientBinding,
            purposeEquals: purpose
          }
        }));
      } catch (error) {
        throw rethrowStable(error, "consume");
      }
      if (!consumed) {
        // Classify the failure against the current record so an expired or
        // cancelled state is reported accurately rather than as a generic miss.
        let latest = null;
        try {
          latest = await bounded(store.get({ kind: SESSION_KINDS.OAUTH_STATE, digest }));
        } catch (error) {
          throw rethrowStable(error, "get");
        }
        if (latest && latest.status === "cancelled") {
          throw sessionError(SESSION_ERROR_CODES.CANCELLED, "the login state was cancelled");
        }
        if (latest && recordIsSane(latest) && now() >= Date.parse(latest.expiresAt)) throw stateInvalid();
        throw stateInvalid();
      }
      // The atomic consume is behind us: validate with a *fresh* clock so a
      // state that expired while the store was waiting is never accepted.
      if (!recordIsSane(consumed) || now() >= Date.parse(consumed.expiresAt)) throw stateInvalid();
      let codeVerifier;
      if (consumed.pkceSealed) {
        try {
          codeVerifier = sealer.open(consumed.pkceSealed);
        } catch {
          throw stateInvalid();
        }
      }
      return {
        providerId: consumed.providerId,
        tenant: consumed.tenant,
        purpose: consumed.purpose,
        expiresAt: consumed.expiresAt,
        ...(codeVerifier ? { codeVerifier } : {})
      };
      });
    },

    async cancel(rawInput = {}) {
      return runOperation("oauth.cancel", async (bounded) => {
      const input = snapshot(rawInput, "cancel input", CANCEL_KEYS);
      const state = requireText(input.state, "state", 512);
      const clientBinding = requireText(input.clientBinding, "clientBinding");
      const digest = stateDigest(state);
      let record;
      try {
        record = await bounded(store.get({ kind: SESSION_KINDS.OAUTH_STATE, digest }));
      } catch (error) {
        throw rethrowStable(error, "get");
      }
      const at = now();
      if (!record || !recordIsSane(record) || at >= Date.parse(record.expiresAt) || record.clientBinding !== clientBinding) return false;
      const updated = await bounded(store.update({
        kind: SESSION_KINDS.OAUTH_STATE,
        digest,
        now: at,
        conditions: { status: "pending", notExpired: true, bindingEquals: clientBinding },
        patch: { status: "cancelled" }
      }));
      return Boolean(updated);
      });
    },

    async claimCode(rawInput = {}) {
      return runOperation("oauth.claimCode", async (bounded) => {
      const input = snapshot(rawInput, "claimCode input", CLAIM_CODE_KEYS);
      const providerId = requireText(input.providerId, "providerId");
      const tenant = requireText(input.tenant, "tenant");
      const code = requireText(input.code, "code", MAX_CODE_LENGTH);
      const digest = codeDigest(providerId, tenant, code);
      const at = now();
      const scope = providerId + "\u0000" + tenant;
      // The consumed-code marker is the durable half of the replay guard: the
      // in-flight AUTH_CODE record only covers the local TTL, after which the
      // provider would validate the same code again and mint a new session.
      // Both are reserved in ONE transaction, because a code claimed without
      // its marker becomes replayable as soon as the short record expires. The
      // marker is checked first so a replay is reported as such even when the
      // capacity is also exhausted.
      let created;
      try {
        created = await bounded(store.putBatch({
          entries: [
            {
              kind: SESSION_KINDS.AUTH_CODE_REPLAY,
              digest,
              now: at,
              record: { providerId, tenant, expiresAt: iso(at + CODE_REPLAY_RETENTION_MS) }
            },
            {
              kind: SESSION_KINDS.AUTH_CODE,
              digest,
              now: at,
              scope,
              maxLive: maxCodesPerProvider,
              maxTotal: maxCodesTotal,
              record: { providerId, tenant, scope, expiresAt: iso(at + codeTtlMs) }
            }
          ]
        }));
      } catch (error) {
        throw rethrowStable(error, "putBatch");
      }
      if (!created || created.created === false) {
        if (created && (created.reason === "scope-capacity" || created.reason === "capacity" || created.reason === "total-capacity")) {
          throw sessionError(SESSION_ERROR_CODES.CODE_LIMIT, "too many authorization codes are pending exchange");
        }
        throw sessionError(SESSION_ERROR_CODES.CODE_REPLAYED, "that authorization code was already exchanged");
      }
      return { expiresAt: iso(at + codeTtlMs) };
      });
    },

    async cleanup(rawInput = {}) {
      return runOperation("oauth.cleanup", async (bounded) => {
      const input = snapshot(rawInput, "cleanup input", CLEANUP_KEYS);
      const limit = input.limit === undefined ? 100 : positiveInt(input.limit, "limit", { max: 1000 });
      try {
        return await bounded(store.prune({ now: now(), limit }));
      } catch (error) {
        throw rethrowStable(error, "prune");
      }
      });
    }
  };
}

module.exports = {
  BEGIN_KEYS,
  CONFIG_KEYS,
  PURPOSES,
  SESSION_KINDS,
  createOAuthStateFlow,
  requireAbsoluteRedirect,
  requireFunction,
  requireStringArray,
  requireText
};
