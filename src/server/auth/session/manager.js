"use strict";

// Server-side session manager (review-50 items 1-2, review-53 items 5-7,
// review-63 items 1-2, review-71).
//
// Writes happen through an injected work unit: the session row and its audit
// event commit together or not at all. Every public call owns ONE absolute
// deadline that covers all reads, queue waits and audit steps; a TIMEOUT is a
// stable error and is never re-labelled as a store failure.

const { SESSION_ERROR_CODES, sessionError } = require("./errors");
const { DIGEST_DOMAINS, constantTimeEqualHex, domainDigest, randomId, randomSecret, toKeyBuffer } = require("./secrets");
const { assertSessionRepository, assertUnitOfWork } = require("./repository");
const {
  configError,
  createDeadline,
  currentTime,
  isFiniteIsoTime,
  positiveInt,
  requireFunction,
  requireText,
  rethrowAudit,
  rethrowStable,
  snapshot
} = require("./validate");

const MANAGER_OPTION_KEYS = new Set(["repository", "accounts", "clock", "unitOfWork", "key", "config"]);
const CONFIG_KEYS = new Set(["idleTtlMs", "absoluteTtlMs", "renewalTtlMs", "cleanupLimit", "operationTimeoutMs"]);
const ISSUE_KEYS = new Set(["accountId"]);
const RENEW_KEYS = new Set(["token"]);
const REVOKE_KEYS = new Set(["token", "sessionId"]);
const REVOKE_ACCOUNT_KEYS = new Set(["accountId"]);
const CLEANUP_KEYS = new Set(["limit"]);
const INSPECT_KEYS = new Set(["sessionId"]);
const CSRF_KEYS = new Set(["sessionId", "token"]);
const DEFAULT_CLEANUP_LIMIT = 100;
const MAX_CLEANUP_LIMIT = 1000;
const FOREIGN_CREDENTIAL = /^(dapi_|dpat_)/;

function recordInvalid() {
  return sessionError(SESSION_ERROR_CODES.RECORD_INVALID, "the stored session record is not valid");
}

function createSessionManager(rawOptions = {}) {
  const options = snapshot(rawOptions, "session manager options", MANAGER_OPTION_KEYS);
  const repository = assertSessionRepository(options.repository);
  const accounts = requireFunction(options.accounts, "get");
  const clock = requireFunction(options.clock, "now");
  const unitOfWork = assertUnitOfWork(options.unitOfWork);
  const keyBuffer = toKeyBuffer(options.key);
  const config = snapshot(options.config === undefined ? {} : options.config, "config", CONFIG_KEYS);
  const idleTtlMs = positiveInt(config.idleTtlMs, "config.idleTtlMs");
  const absoluteTtlMs = positiveInt(config.absoluteTtlMs, "config.absoluteTtlMs");
  if (idleTtlMs > absoluteTtlMs) throw configError("config.idleTtlMs must not exceed config.absoluteTtlMs");
  const renewalTtlMs = positiveInt(config.renewalTtlMs === undefined ? idleTtlMs : config.renewalTtlMs, "config.renewalTtlMs");
  if (renewalTtlMs > idleTtlMs) throw configError("config.renewalTtlMs must not exceed config.idleTtlMs");
  const cleanupLimit = positiveInt(config.cleanupLimit === undefined ? DEFAULT_CLEANUP_LIMIT : config.cleanupLimit, "config.cleanupLimit", {
    max: MAX_CLEANUP_LIMIT
  });
  const operationTimeoutMs = positiveInt(config.operationTimeoutMs === undefined ? 15_000 : config.operationTimeoutMs, "config.operationTimeoutMs", {
    max: 120_000
  });

  const iso = (ms) => new Date(ms).toISOString();
  const digest = (domain, value) => domainDigest(keyBuffer, domain, value);
  const now = () => currentTime(clock);

  // One deadline per public call. A stalled dependency fails with TIMEOUT, which
  // is rethrown unchanged instead of being turned into a store failure.
  async function runOperation(name, work) {
    const deadline = createDeadline(operationTimeoutMs, name);
    try {
      return await deadline.run(() => work(deadline), name);
    } catch (error) {
      throw rethrowStable(error, name);
    }
  }

  async function readAccount(deadline, accountId) {
    try {
      return await deadline.bound(accounts.get(accountId), "accounts.get");
    } catch (error) {
      throw rethrowStable(error, "accounts.get");
    }
  }

  async function readById(deadline, sessionId) {
    try {
      return await deadline.bound(repository.getById(sessionId), "getById");
    } catch (error) {
      throw rethrowStable(error, "getById");
    }
  }

  async function readByTokenHash(deadline, tokenHash) {
    try {
      return await deadline.bound(repository.getByTokenHash(tokenHash), "getByTokenHash");
    } catch (error) {
      throw rethrowStable(error, "getByTokenHash");
    }
  }

  function assertRecordSane(record) {
    if (
      !record ||
      typeof record.id !== "string" ||
      typeof record.accountId !== "string" ||
      !isFiniteIsoTime(record.issuedAt) ||
      !isFiniteIsoTime(record.idleExpiresAt) ||
      !isFiniteIsoTime(record.absoluteExpiresAt)
    ) {
      throw recordInvalid();
    }
    return record;
  }

  function checkLifecycle(record, at) {
    if (record.revokedAt) throw sessionError(SESSION_ERROR_CODES.REVOKED, "the session was revoked");
    if (record.consumedAt) throw sessionError(SESSION_ERROR_CODES.CONSUMED, "the session was already consumed");
    if (at >= Date.parse(record.idleExpiresAt) || at >= Date.parse(record.absoluteExpiresAt)) {
      throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the session expired");
    }
  }

  return {
    async issue(rawInput = {}) {
      const input = snapshot(rawInput, "issue input", ISSUE_KEYS);
      const accountId = requireText(input.accountId, "accountId");
      return runOperation("issue", async (deadline) => {
        const account = await readAccount(deadline, accountId);
        if (!account) throw sessionError(SESSION_ERROR_CODES.ACCOUNT_UNKNOWN, "the account does not exist");
        if (account.status !== "active") throw sessionError(SESSION_ERROR_CODES.ACCOUNT_DISABLED, "the account is not active");

        const issuedAt = now();
        const sessionId = randomId(16);
        const token = randomSecret(32);
        const csrfToken = randomSecret(32);
        const record = {
          id: sessionId,
          tokenHash: digest(DIGEST_DOMAINS.SESSION_TOKEN, token),
          csrfTokenHash: digest(DIGEST_DOMAINS.SESSION_CSRF, csrfToken),
          accountId,
          issuedAt: iso(issuedAt),
          idleExpiresAt: iso(issuedAt + idleTtlMs),
          absoluteExpiresAt: iso(issuedAt + absoluteTtlMs),
          revokedAt: null,
          consumedAt: null
        };
        await deadline.bound(
          unitOfWork.run(async (tx) => {
            try {
              await tx.repository.create(record);
            } catch (error) {
              throw rethrowStable(error, "create");
            }
            deadline.check("commit");
            try {
              await tx.audit.record({ action: "session.issue", accountId, sessionId, at: iso(issuedAt) });
            } catch (error) {
              throw rethrowAudit(error);
            }
          }),
          "unitOfWork"
        );
        return {
          sessionId,
          token,
          csrfToken,
          accountId,
          roles: Array.isArray(account.roles) ? [...account.roles] : [],
          team: account.team === undefined ? null : account.team,
          issuedAt: record.issuedAt,
          idleExpiresAt: record.idleExpiresAt,
          absoluteExpiresAt: record.absoluteExpiresAt
        };
      });
    },

    async authenticate(rawInput = {}) {
      const input = snapshot(rawInput, "authenticate input", new Set(["token"]));
      const token = input.token;
      if (typeof token !== "string" || token === "" || token.length > 512) return null;
      if (FOREIGN_CREDENTIAL.test(token)) {
        throw sessionError(SESSION_ERROR_CODES.WRONG_CREDENTIAL_KIND, "that credential is not a person session", { category: "credentials" });
      }
      return runOperation("authenticate", async (deadline) => {
        const record = await readByTokenHash(deadline, digest(DIGEST_DOMAINS.SESSION_TOKEN, token));
        if (!record) return null;
        assertRecordSane(record);
        checkLifecycle(record, now());

        const account = await readAccount(deadline, record.accountId);
        const current = assertRecordSane(await readById(deadline, record.id));
        if (!current) throw recordInvalid();
        // Fresh clock after the final await (review-63 item 1).
        checkLifecycle(current, now());
        deadline.check("authorize");
        if (!account || account.status !== "active") {
          await this.revoke({ sessionId: current.id });
          return null;
        }
        return {
          id: account.id,
          sessionId: current.id,
          accountId: current.accountId,
          roles: Array.isArray(account.roles) ? [...account.roles] : [],
          team: account.team === undefined ? null : account.team,
          status: "active",
          issuedAt: current.issuedAt,
          idleExpiresAt: current.idleExpiresAt,
          absoluteExpiresAt: current.absoluteExpiresAt
        };
      });
    },

    async renew(rawInput = {}) {
      const input = snapshot(rawInput, "renew input", RENEW_KEYS);
      const token = input.token;
      if (typeof token !== "string" || token === "") return null;
      return runOperation("renew", async (deadline) => {
        const record = await readByTokenHash(deadline, digest(DIGEST_DOMAINS.SESSION_TOKEN, token));
        if (!record) return null;
        assertRecordSane(record);
        checkLifecycle(record, now());

        const account = await readAccount(deadline, record.accountId);
        const current = assertRecordSane(await readById(deadline, record.id));
        if (!current) throw recordInvalid();
        const after = now();
        checkLifecycle(current, after);
        if (!account || account.status !== "active") {
          await this.revoke({ sessionId: current.id });
          throw sessionError(SESSION_ERROR_CODES.ACCOUNT_DISABLED, "the account is not active");
        }
        const absoluteMs = Date.parse(current.absoluteExpiresAt);
        const idleExpiresAt = iso(Math.min(after + renewalTtlMs, absoluteMs));
        await deadline.bound(
          unitOfWork.run(async (tx) => {
            deadline.check("commit");
            const commitAt = now();
            let updated;
            try {
              updated = await tx.repository.renew({
                id: current.id,
                expectedRevision: current.revision,
                idleExpiresAt,
                csrfTokenHash: current.csrfTokenHash,
                now: commitAt
              });
            } catch (error) {
              throw rethrowStable(error, "renew");
            }
            if (!updated) {
              const lost = await tx.repository.getById(current.id);
              if (!lost || lost.revokedAt) throw sessionError(SESSION_ERROR_CODES.REVOKED, "the session was revoked");
              if (lost.consumedAt) throw sessionError(SESSION_ERROR_CODES.CONSUMED, "the session was already consumed");
              if (now() >= Date.parse(lost.idleExpiresAt) || now() >= Date.parse(lost.absoluteExpiresAt)) {
                throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the session expired");
              }
              throw sessionError(SESSION_ERROR_CODES.RENEW_CONFLICT, "the session changed before the renewal could be applied");
            }
            if (now() >= Date.parse(updated.idleExpiresAt) || now() >= Date.parse(updated.absoluteExpiresAt)) {
              throw sessionError(SESSION_ERROR_CODES.EXPIRED, "the session expired");
            }
            try {
              await tx.audit.record({ action: "session.renew", sessionId: current.id, accountId: current.accountId, at: iso(after) });
            } catch (error) {
              throw rethrowAudit(error);
            }
          }),
          "unitOfWork"
        );
        return { sessionId: current.id, idleExpiresAt, absoluteExpiresAt: current.absoluteExpiresAt, renewedAt: iso(after) };
      });
    },

    async revoke(rawInput = {}) {
      const input = snapshot(rawInput, "revoke input", REVOKE_KEYS);
      return runOperation("revoke", async (deadline) => {
        const at = now();
        let id = typeof input.sessionId === "string" ? input.sessionId : null;
        if (!id && typeof input.token === "string" && input.token !== "") {
          const record = await readByTokenHash(deadline, digest(DIGEST_DOMAINS.SESSION_TOKEN, input.token));
          id = record ? record.id : null;
        }
        if (!id) return false;
        return deadline.bound(
          unitOfWork.run(async (tx) => {
            let revoked;
            try {
              revoked = await tx.repository.revoke({ id, at: iso(at) });
            } catch (error) {
              throw rethrowStable(error, "revoke");
            }
            if (revoked) {
              deadline.check("audit");
              try {
                await tx.audit.record({ action: "session.revoke", sessionId: id, at: iso(at) });
              } catch (error) {
                throw rethrowAudit(error);
              }
            }
            return revoked;
          }),
          "unitOfWork"
        );
      });
    },

    async revokeByAccount(rawInput = {}) {
      const input = snapshot(rawInput, "revokeByAccount input", REVOKE_ACCOUNT_KEYS);
      const accountId = requireText(input.accountId, "accountId");
      return runOperation("revokeByAccount", async (deadline) => {
        const at = now();
        return deadline.bound(
          unitOfWork.run(async (tx) => {
            let count;
            try {
              count = await tx.repository.revokeByAccount({ accountId, at: iso(at) });
            } catch (error) {
              throw rethrowStable(error, "revokeByAccount");
            }
            if (count > 0) {
              deadline.check("audit");
              try {
                await tx.audit.record({ action: "session.revokeAccount", accountId, count, at: iso(at) });
              } catch (error) {
                throw rethrowAudit(error);
              }
            }
            return count;
          }),
          "unitOfWork"
        );
      });
    },

    async cleanup(rawInput = {}) {
      const input = snapshot(rawInput, "cleanup input", CLEANUP_KEYS);
      const limit = input.limit === undefined ? cleanupLimit : positiveInt(input.limit, "limit", { max: MAX_CLEANUP_LIMIT });
      return runOperation("cleanup", async (deadline) => {
        try {
          return await deadline.bound(repository.pruneExpired({ now: now(), limit }), "pruneExpired");
        } catch (error) {
          throw rethrowStable(error, "pruneExpired");
        }
      });
    },

    async inspect(rawInput = {}) {
      const input = snapshot(rawInput, "inspect input", INSPECT_KEYS);
      if (typeof input.sessionId !== "string" || input.sessionId === "") return null;
      return runOperation("inspect", async (deadline) => {
        const record = await readById(deadline, input.sessionId);
        if (!record) return null;
        assertRecordSane(record);
        return {
          sessionId: record.id,
          accountId: record.accountId,
          issuedAt: record.issuedAt,
          idleExpiresAt: record.idleExpiresAt,
          absoluteExpiresAt: record.absoluteExpiresAt,
          revokedAt: record.revokedAt,
          consumedAt: record.consumedAt,
          revision: record.revision,
          hasCsrfToken: typeof record.csrfTokenHash === "string" && record.csrfTokenHash !== ""
        };
      });
    },

    async verifyCsrf(rawInput = {}) {
      const input = snapshot(rawInput, "verifyCsrf input", CSRF_KEYS);
      const sessionId = input.sessionId;
      const token = input.token;
      if (typeof sessionId !== "string" || sessionId === "" || typeof token !== "string" || token === "" || token.length > 512) {
        return false;
      }
      return runOperation("verifyCsrf", async (deadline) => {
        const record = await readById(deadline, sessionId);
        if (!record || typeof record.csrfTokenHash !== "string" || record.csrfTokenHash === "") return false;
        const account = await readAccount(deadline, record.accountId);
        if (!account || account.status !== "active") return false;
        const current = await readById(deadline, sessionId);
        if (!current) return false;
        try {
          assertRecordSane(current);
          checkLifecycle(current, now());
        } catch {
          return false;
        }
        return constantTimeEqualHex(digest(DIGEST_DOMAINS.SESSION_CSRF, token), current.csrfTokenHash);
      });
    },

    describeConfig() {
      return { idleTtlMs, absoluteTtlMs, renewalTtlMs, cleanupLimit, operationTimeoutMs };
    }
  };
}

module.exports = { CONFIG_KEYS, DEFAULT_CLEANUP_LIMIT, MANAGER_OPTION_KEYS, MAX_CLEANUP_LIMIT, createSessionManager };
