"use strict";

// CLI one-time confirmation foundation (review-50 item 5, review-53 item 4).
//
// The CLI keeps a high-entropy request secret; a human approves a short code
// while authenticated. The approver is resolved through an injected trusted
// session reader, never from a client-supplied accountId, and both approval and
// claim re-check that the approving session and its account are still valid.
//
// Claiming returns the approved account only; issuing the real session is a
// later, separate step whose single-use claim and issuance must commit
// atomically. This module does not pretend a session was issued.

const crypto = require("node:crypto");
const { SESSION_ERROR_CODES, sessionError } = require("../session/errors");
const { DIGEST_DOMAINS, domainDigest, randomId, randomSecret, toKeyBuffer } = require("../session/secrets");
const { assertOneTimeStore, assertSessionReader } = require("../session/repository");
const {
  configError,
  createDeadline,
  currentTime,
  positiveInt,
  requireFunction,
  requireText,
  rethrowStable,
  snapshot
} = require("../session/validate");

const SESSION_KINDS = {
  CLI_REQUEST: "cli-request",
  CLI_USER_CODE: "cli-user-code",
  APPROVE_ATTEMPTS: "cli-approve-attempts"
};

// Unambiguous alphabet: no O/0 and no I/1.
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const OPTION_KEYS = new Set(["store", "clock", "key", "sessions", "accounts", "config"]);
const CONFIG_KEYS = new Set([
  "requestTtlMs",
  "userCodeLength",
  "maxAttempts",
  "attemptWindowMs",
  "pollIntervalMs",
  "maxPolls",
  "maxPendingRequests",
  "maxAttemptBuckets",
  "operationTimeoutMs",
  "userCodeRetries"
]);
const START_KEYS = new Set(["clientBinding"]);
const APPROVE_KEYS = new Set(["userCode", "sessionToken"]);
const POLL_KEYS = new Set(["requestSecret", "clientBinding"]);
const CLAIM_KEYS = new Set(["requestSecret", "clientBinding"]);
const CANCEL_KEYS = new Set(["requestSecret", "clientBinding"]);
const CLEANUP_KEYS = new Set(["limit"]);

function storeError(phase) {
  return sessionError(SESSION_ERROR_CODES.STORE_FAILURE, "the one-time flow store call failed", {
    retryable: true,
    details: { phase }
  });
}

function randomUserCode(length) {
  let code = "";
  for (let index = 0; index < length; index += 1) {
    code += USER_CODE_ALPHABET[crypto.randomInt(0, USER_CODE_ALPHABET.length)];
  }
  return code;
}

function createCliConfirmationFlow(rawOptions = {}) {
  const options = snapshot(rawOptions, "cli flow options", OPTION_KEYS);
  const store = assertOneTimeStore(options.store);
  const clock = requireFunction(options.clock, "now");
  const sessions = assertSessionReader(options.sessions);
  const accounts = requireFunction(options.accounts, "get");
  const keyBuffer = toKeyBuffer(options.key);
  const config = snapshot(options.config === undefined ? {} : options.config, "config", CONFIG_KEYS);
  const requestTtlMs = positiveInt(config.requestTtlMs, "config.requestTtlMs", { max: 3600_000 });
  // A human confirmation code must carry at least ~40 bits: the alphabet has 32
  // symbols, so 8 characters is the enforced minimum and 12 the maximum
  // (review-65 item 1).
  const userCodeLength = positiveInt(config.userCodeLength, "config.userCodeLength", { fallback: 8, min: 8, max: 12 });
  const maxAttempts = positiveInt(config.maxAttempts, "config.maxAttempts", { fallback: 5, max: 10 });
  const attemptWindowMs = positiveInt(config.attemptWindowMs, "config.attemptWindowMs", { fallback: 300_000, max: 3600_000 });
  const pollIntervalMs = positiveInt(config.pollIntervalMs, "config.pollIntervalMs", { fallback: 1000, max: 60_000 });
  const maxPolls = positiveInt(config.maxPolls, "config.maxPolls", { fallback: 60, max: 600 });
  const maxPendingRequests = positiveInt(config.maxPendingRequests, "config.maxPendingRequests", { fallback: 10_000, max: 1_000_000 });
  const maxAttemptBuckets = positiveInt(config.maxAttemptBuckets, "config.maxAttemptBuckets", { fallback: 10_000, max: 1_000_000 });
  const operationTimeoutMs = positiveInt(config.operationTimeoutMs === undefined ? 15_000 : config.operationTimeoutMs, "config.operationTimeoutMs", {
    max: 120_000
  });
  const userCodeRetries = positiveInt(config.userCodeRetries === undefined ? 5 : config.userCodeRetries, "config.userCodeRetries", { max: 20 });

  const iso = (ms) => new Date(ms).toISOString();
  const now = () => currentTime(clock);

  // One deadline per public call, shared by every dependency call, queue wait
  // and retry inside it (review-71).
  async function runOperation(name, work) {
    const deadline = createDeadline(operationTimeoutMs, name);
    const bounded = (promise, phase) => deadline.bound(promise, phase || name);
    try {
      return await deadline.run(() => work(bounded), name);
    } catch (error) {
      throw rethrowStable(error, name);
    }
  }
  const requestDigest = (secret) => domainDigest(keyBuffer, DIGEST_DOMAINS.LOGIN_REQUEST, secret);
  const userCodeDigest = (code) => domainDigest(keyBuffer, DIGEST_DOMAINS.LOGIN_USER_CODE, code);
  const attemptsDigest = (accountId) => domainDigest(keyBuffer, DIGEST_DOMAINS.APPROVE_ATTEMPTS, accountId);

  function approverInvalid() {
    return sessionError(SESSION_ERROR_CODES.APPROVER_INVALID, "approval requires an active authenticated session", {
      category: "authorization"
    });
  }

  // Resolve the session through the trusted reader, then re-read the account.
  // A snapshot supplied by the caller (even one carrying sessionId/accountId
  // strings) is never treated as proof of authentication.
    async function resolveActiveApprover(bounded, sessionToken) {
    if (typeof sessionToken !== "string" || sessionToken === "") throw approverInvalid();
    let actor;
    try {
      actor = await bounded(sessions.resolve(sessionToken));
    } catch (error) {
      throw rethrowStable(error, "sessions.resolve");
    }
    if (!actor || typeof actor.sessionId !== "string" || actor.sessionId === "" || typeof actor.accountId !== "string" || actor.accountId === "") {
      throw approverInvalid();
    }
    let account;
    try {
      account = await bounded(accounts.get(actor.accountId));
    } catch (error) {
      throw rethrowStable(error, "accounts.get");
    }
    if (!account || account.status !== "active") throw approverInvalid();
    return { sessionId: actor.sessionId, accountId: actor.accountId };
  }

  return {
    async start(rawInput = {}) {
      return runOperation("cli.start", async (bounded) => {
      const input = snapshot(rawInput, "start input", START_KEYS);
      const clientBinding = requireText(input.clientBinding, "clientBinding");
      const at = now();
      const expiresAt = iso(at + requestTtlMs);
      // The request and its user-code index are created in one atomic batch:
      // there is no separate insert followed by a best-effort compensation, so
      // a failure leaves neither an orphan request nor reserved capacity. A
      // short-code collision is retried a bounded number of times and never
      // overwrites another flow's pointer (review-63 item 3).
      let lastReason = null;
      for (let attempt = 0; attempt <= userCodeRetries; attempt += 1) {
        const requestSecret = randomSecret(32);
        const userCode = randomUserCode(userCodeLength);
        const digest = requestDigest(requestSecret);
        let batch;
        try {
          batch = await bounded(
            store.putBatch({
              entries: [
                {
                  kind: SESSION_KINDS.CLI_REQUEST,
                  digest,
                  now: at,
                  maxLive: maxPendingRequests,
                  record: {
                    clientBinding,
                    status: "pending",
                    expiresAt,
                    polls: 0,
                    nextPollAt: iso(at + pollIntervalMs),
                    approvedBy: null,
                    approverSessionId: null,
                    approvedAt: null
                  }
                },
                {
                  kind: SESSION_KINDS.CLI_USER_CODE,
                  digest: userCodeDigest(userCode),
                  now: at,
                  record: { requestDigest: digest, expiresAt }
                }
              ]
            })
          );
        } catch (error) {
          throw rethrowStable(error, "putBatch");
        }
        if (batch && batch.created === true) {
          return { requestSecret, userCode, userCodeLength, expiresAt, intervalMs: pollIntervalMs, maxPolls };
        }
        lastReason = batch ? batch.reason : null;
        if (lastReason === "capacity" || lastReason === "total-capacity") {
          throw sessionError(SESSION_ERROR_CODES.REQUEST_LIMIT, "too many confirmation requests are pending");
        }
        if (lastReason !== "exists") throw storeError("putBatch");
      }
      throw sessionError(SESSION_ERROR_CODES.USER_CODE_COLLISION, "could not allocate an unused confirmation code");
      });
    },

    async approve(rawInput = {}) {
      return runOperation("cli.approve", async (bounded) => {
      const input = snapshot(rawInput, "approve input", APPROVE_KEYS);
      const approver = await resolveActiveApprover(bounded, input.sessionToken);
      const userCode = requireText(input.userCode, "userCode", 32).toUpperCase();
      // Fresh clock after the session/account awaits.
      const at = now();
      let bump;
      try {
        bump = await bounded(
          store.bump({
            kind: SESSION_KINDS.APPROVE_ATTEMPTS,
            digest: attemptsDigest(approver.accountId),
            now: at,
            ttlMs: attemptWindowMs,
            max: maxAttempts,
            maxBuckets: maxAttemptBuckets,
            patch: {}
          })
        );
      } catch (error) {
        throw rethrowStable(error, "bump");
      }
      if (!bump || bump.allowed === false) {
        throw sessionError(SESSION_ERROR_CODES.ATTEMPTS_EXCEEDED, "too many approval attempts; try again later", {
          category: "rate-limit"
        });
      }
      let pointer;
      try {
        pointer = await bounded(store.get({ kind: SESSION_KINDS.CLI_USER_CODE, digest: userCodeDigest(userCode) }));
      } catch (error) {
        throw rethrowStable(error, "get");
      }
      if (!pointer) throw sessionError(SESSION_ERROR_CODES.REQUEST_INVALID, "the confirmation code is unknown");
      let request;
      try {
        request = await bounded(store.get({ kind: SESSION_KINDS.CLI_REQUEST, digest: pointer.requestDigest }));
      } catch (error) {
        throw rethrowStable(error, "get");
      }
      // Fresh clock after the last read: a request that expired while the store
      // was answering must not be approved with a pre-await timestamp.
      const checkedAt = now();
      if (!request || typeof request.expiresAt !== "string" || !Number.isFinite(Date.parse(request.expiresAt))) {
        throw sessionError(SESSION_ERROR_CODES.REQUEST_INVALID, "the confirmation request is unknown");
      }
      if (checkedAt >= Date.parse(request.expiresAt) || checkedAt >= Date.parse(pointer.expiresAt)) {
        throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the confirmation request expired");
      }
      let updated;
      try {
        updated = await bounded(
          store.update({
            kind: SESSION_KINDS.CLI_REQUEST,
            digest: pointer.requestDigest,
            now: checkedAt,
            conditions: { status: "pending", notExpired: true },
            patch: {
              status: "approved",
              approvedBy: approver.accountId,
              approverSessionId: approver.sessionId,
              approvedAt: iso(checkedAt)
            }
          })
        );
      } catch (error) {
        throw rethrowStable(error, "update");
      }
      if (!updated) throw sessionError(SESSION_ERROR_CODES.REQUEST_INVALID, "the confirmation request is no longer pending");
      return { requestId: pointer.requestDigest, accountId: approver.accountId, approvedAt: updated.approvedAt };
      });
    },

    async poll(rawInput = {}) {
      return runOperation("cli.poll", async (bounded) => {
      const input = snapshot(rawInput, "poll input", POLL_KEYS);
      const requestSecret = requireText(input.requestSecret, "requestSecret", 512);
      const clientBinding = requireText(input.clientBinding, "clientBinding");
      const digest = requestDigest(requestSecret);
      let record;
      try {
        record = await bounded(store.get({ kind: SESSION_KINDS.CLI_REQUEST, digest }));
      } catch (error) {
        throw rethrowStable(error, "get");
      }
      // Fresh clock after the read (review-63 item 1).
      const at = now();
      if (!record || record.clientBinding !== clientBinding) {
        throw sessionError(SESSION_ERROR_CODES.REQUEST_INVALID, "the confirmation request is unknown");
      }
      if (typeof record.expiresAt !== "string" || !Number.isFinite(Date.parse(record.expiresAt))) {
        throw sessionError(SESSION_ERROR_CODES.REQUEST_INVALID, "the confirmation request is unknown");
      }
      if (at >= Date.parse(record.expiresAt)) throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the confirmation request expired");
      const remainingPolls = Math.max(0, maxPolls - Number(record.polls || 0));
      if (record.status === "cancelled") {
        return { status: "cancelled", intervalMs: pollIntervalMs, remainingPolls, expiresAt: record.expiresAt };
      }
      if (record.status === "approved") {
        return { status: "approved", intervalMs: pollIntervalMs, remainingPolls, expiresAt: record.expiresAt };
      }
      if (record.nextPollAt !== undefined && at < Date.parse(record.nextPollAt)) {
        throw sessionError(SESSION_ERROR_CODES.POLL_TOO_FAST, "polling faster than the configured interval", { category: "rate-limit" });
      }
      if (remainingPolls <= 0) {
        throw sessionError(SESSION_ERROR_CODES.POLL_LIMIT, "the confirmation request reached its polling limit", { category: "rate-limit" });
      }
      let updated;
      try {
        updated = await bounded(
          store.update({
            kind: SESSION_KINDS.CLI_REQUEST,
            digest,
            now: at,
            conditions: { status: "pending", pollsBelow: maxPolls, pollReadyAt: at, notExpired: true, bindingEquals: clientBinding },
            patch: { polls: Number(record.polls || 0) + 1, nextPollAt: iso(at + pollIntervalMs) }
          })
        );
      } catch (error) {
        throw rethrowStable(error, "update");
      }
      if (!updated) {
        throw sessionError(SESSION_ERROR_CODES.POLL_LIMIT, "the confirmation request reached its polling limit", { category: "rate-limit" });
      }
      if (now() >= Date.parse(updated.expiresAt)) throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the confirmation request expired");
      return {
        status: "pending",
        intervalMs: pollIntervalMs,
        remainingPolls: Math.max(0, maxPolls - Number(updated.polls || 0)),
        expiresAt: updated.expiresAt
      };
      });
    },

    async claim(rawInput = {}) {
      return runOperation("cli.claim", async (bounded) => {
      const input = snapshot(rawInput, "claim input", CLAIM_KEYS);
      const requestSecret = requireText(input.requestSecret, "requestSecret", 512);
      const clientBinding = requireText(input.clientBinding, "clientBinding");
      const digest = requestDigest(requestSecret);
      let record;
      try {
        record = await bounded(store.get({ kind: SESSION_KINDS.CLI_REQUEST, digest }));
      } catch (error) {
        throw rethrowStable(error, "get");
      }
      // Fresh clock after the read.
      const at = now();
      if (!record || record.clientBinding !== clientBinding) {
        throw sessionError(SESSION_ERROR_CODES.REQUEST_INVALID, "the confirmation request is unknown");
      }
      if (typeof record.expiresAt !== "string" || !Number.isFinite(Date.parse(record.expiresAt))) {
        throw sessionError(SESSION_ERROR_CODES.REQUEST_INVALID, "the confirmation request is unknown");
      }
      if (record.consumedAt) throw sessionError(SESSION_ERROR_CODES.REQUEST_ALREADY_CLAIMED, "the confirmation result was already claimed");
      if (at >= Date.parse(record.expiresAt)) throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the confirmation request expired");
      if (record.status === "cancelled") throw sessionError(SESSION_ERROR_CODES.CANCELLED, "the confirmation request was cancelled");
      if (record.status !== "approved") {
        throw sessionError(SESSION_ERROR_CODES.REQUEST_NOT_APPROVED, "the confirmation request was not approved");
      }
      // The approving session must still be valid right now, otherwise the
      // approval is void even though it was recorded earlier.
      let actor;
      try {
        actor = await bounded(sessions.getActive(record.approverSessionId));
      } catch (error) {
        throw rethrowStable(error, "sessions.getActive");
      }
      if (!actor || actor.accountId !== record.approvedBy) throw approverInvalid();
      let account;
      try {
        account = await bounded(accounts.get(record.approvedBy));
      } catch (error) {
        throw rethrowStable(error, "accounts.get");
      }
      if (!account || account.status !== "active") throw approverInvalid();
      let consumed;
      try {
        consumed = await bounded(
          store.consume({
            kind: SESSION_KINDS.CLI_REQUEST,
            digest,
            now: at,
            conditions: { status: "approved", notExpired: true, bindingEquals: clientBinding }
          })
        );
      } catch (error) {
        throw rethrowStable(error, "consume");
      }
      if (!consumed) {
        // Classify against the current record instead of always claiming a
        // double-claim: it may have expired or been cancelled meanwhile.
        let latest = null;
        try {
          latest = await bounded(store.get({ kind: SESSION_KINDS.CLI_REQUEST, digest }));
        } catch (error) {
          throw rethrowStable(error, "get");
        }
        if (latest && latest.consumedAt) {
          throw sessionError(SESSION_ERROR_CODES.REQUEST_ALREADY_CLAIMED, "the confirmation result was already claimed");
        }
        if (latest && typeof latest.expiresAt === "string" && Number.isFinite(Date.parse(latest.expiresAt)) && now() >= Date.parse(latest.expiresAt)) {
          throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the confirmation request expired");
        }
        if (latest && latest.status === "cancelled") {
          throw sessionError(SESSION_ERROR_CODES.CANCELLED, "the confirmation request was cancelled");
        }
        if (latest && latest.status !== "approved") {
          throw sessionError(SESSION_ERROR_CODES.REQUEST_NOT_APPROVED, "the confirmation request was not approved");
        }
        throw sessionError(SESSION_ERROR_CODES.REQUEST_ALREADY_CLAIMED, "the confirmation result was already claimed");
      }
      // The last await is behind us: the request must still be live now.
      if (now() >= Date.parse(consumed.expiresAt)) throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the confirmation request expired");
      // Issuing the real session is a later step; the single-use claim above is
      // the contract that step must consume atomically.
      return { accountId: consumed.approvedBy, approvedAt: consumed.approvedAt, approverSessionId: consumed.approverSessionId };
      });
    },

    async cancel(rawInput = {}) {
      return runOperation("cli.cancel", async (bounded) => {
      const input = snapshot(rawInput, "cancel input", CANCEL_KEYS);
      const requestSecret = requireText(input.requestSecret, "requestSecret", 512);
      const clientBinding = requireText(input.clientBinding, "clientBinding");
      const digest = requestDigest(requestSecret);
      let record;
      try {
        record = await bounded(store.get({ kind: SESSION_KINDS.CLI_REQUEST, digest }));
      } catch (error) {
        throw rethrowStable(error, "get");
      }
      // Fresh clock after the read.
      const at = now();
      if (!record || record.clientBinding !== clientBinding) return false;
      if (typeof record.expiresAt !== "string" || !Number.isFinite(Date.parse(record.expiresAt))) return false;
      if (at >= Date.parse(record.expiresAt) || record.status !== "pending") return false;
      let updated;
      try {
        updated = await bounded(
          store.update({
            kind: SESSION_KINDS.CLI_REQUEST,
            digest,
            now: at,
            conditions: { status: "pending", notExpired: true, bindingEquals: clientBinding },
            patch: { status: "cancelled" }
          })
        );
      } catch (error) {
        throw rethrowStable(error, "update");
      }
      return Boolean(updated);
      });
    },

    async cleanup(rawInput = {}) {
      return runOperation("cli.cleanup", async (bounded) => {
      const input = snapshot(rawInput, "cleanup input", CLEANUP_KEYS);
      const limit = input.limit === undefined ? 100 : positiveInt(input.limit, "limit", { max: 1000 });
      const at = now();
      try {
        const removed = await bounded(store.prune({ kind: SESSION_KINDS.CLI_REQUEST, now: at, limit }));
        await bounded(store.prune({ kind: SESSION_KINDS.CLI_USER_CODE, now: at, limit }));
        await bounded(store.prune({ kind: SESSION_KINDS.APPROVE_ATTEMPTS, now: at, limit }));
        return removed;
      } catch (error) {
        throw rethrowStable(error, "prune");
      }
      });
    }
  };
}

module.exports = { SESSION_KINDS, USER_CODE_ALPHABET, createCliConfirmationFlow, randomUserCode };
