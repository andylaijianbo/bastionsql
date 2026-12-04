"use strict";

// Public entry for the session foundation (review-50 items 1-3).

const { AuthSessionError, SESSION_ERROR_CODES, safeDetails, sessionError } = require("./errors");
const { DIGEST_DOMAINS, MIN_KEY_BYTES, SECRET_BYTES, constantTimeEqualHex, domainDigest, randomSecret, toKeyBuffer } = require("./secrets");
const { createCookiePolicy } = require("./cookie");
const { createOriginPolicy, normalizeOrigin } = require("./origin");
const {
  ONE_TIME_STORE_METHODS,
  SESSION_KINDS,
  SESSION_REPOSITORY_METHODS,
  assertOneTimeStore,
  assertSessionReader,
  assertSessionRepository,
  assertUnitOfWork
} = require("./repository");
const { SEAL_VERSION, assertSealer, createAesGcmSealer } = require("./sealer");
const { createSessionManager } = require("./manager");
const validate = require("./validate");

module.exports = {
  AuthSessionError,
  DIGEST_DOMAINS,
  MIN_KEY_BYTES,
  ONE_TIME_STORE_METHODS,
  SECRET_BYTES,
  SESSION_ERROR_CODES,
  SESSION_KINDS,
  SESSION_REPOSITORY_METHODS,
  SEAL_VERSION,
  assertOneTimeStore,
  assertSealer,
  assertSessionReader,
  assertSessionRepository,
  assertUnitOfWork,
  constantTimeEqualHex,
  createCookiePolicy,
  createAesGcmSealer,
  createOriginPolicy,
  createSessionManager,
  domainDigest,
  normalizeOrigin,
  randomSecret,
  safeDetails,
  sessionError,
  toKeyBuffer,
  validate
};
