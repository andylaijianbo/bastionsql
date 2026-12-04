"use strict";

// Repository contract validation (review-50 item 2). The contract itself is
// documented in REPOSITORY-CONTRACT.md; this module only refuses an incomplete
// implementation and lists the exact method set, so a missing atomic operation
// fails at construction instead of at the first login.

const { SESSION_ERROR_CODES, sessionError } = require("./errors");

const SESSION_REPOSITORY_METHODS = ["create", "getByTokenHash", "getById", "renew", "revoke", "revokeByAccount", "consumeOnce", "pruneExpired"];
const ONE_TIME_STORE_METHODS = ["put", "putBounded", "putBatch", "get", "update", "consume", "bump", "count", "prune"];

const SESSION_KINDS = {
  OAUTH_STATE: "oauth-state",
  AUTH_CODE: "auth-code",
  // A consumed-code marker that outlives the code's own TTL: the provider
  // would otherwise accept the same code again once the in-flight record has
  // expired and been pruned.
  AUTH_CODE_REPLAY: "auth-code-replay",
  CLI_REQUEST: "cli-request",
  CLI_USER_CODE: "cli-user-code",
  APPROVE_ATTEMPTS: "cli-approve-attempts"
};

function requireMethods(target, methods, name) {
  if (!target || typeof target !== "object") {
    throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, name + " must be an injected object");
  }
  for (const method of methods) {
    if (typeof target[method] !== "function") {
      throw sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, name + " must implement " + method + "()");
    }
  }
  return target;
}

function assertSessionRepository(repository) {
  return requireMethods(repository, SESSION_REPOSITORY_METHODS, "the session repository");
}

function assertOneTimeStore(store) {
  return requireMethods(store, ONE_TIME_STORE_METHODS, "the one-time flow store");
}

function assertUnitOfWork(unitOfWork) {
  return requireMethods(unitOfWork, ["run"], "the session work unit");
}

function assertSessionReader(reader) {
  return requireMethods(reader, ["resolve", "getActive"], "the trusted session reader");
}

module.exports = {
  ONE_TIME_STORE_METHODS,
  SESSION_KINDS,
  SESSION_REPOSITORY_METHODS,
  assertOneTimeStore,
  assertSessionReader,
  assertSessionRepository,
  assertUnitOfWork
};
