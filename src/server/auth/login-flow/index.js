"use strict";

// Public entry for the independent login-flow foundation (review-50 items 4-6).
// These modules do not call an external platform and are not wired into HTTP or
// the CLI yet.

const { AuthSessionError, LOGIN_FLOW_CODES, SESSION_ERROR_CODES, sessionError } = require("../session/errors");
const { assertOneTimeStore, assertSessionReader } = require("../session/repository");
const { SESSION_KINDS: OAUTH_KINDS, createOAuthStateFlow, requireAbsoluteRedirect } = require("./oauth-state");
const { USER_CODE_ALPHABET, createCliConfirmationFlow, randomUserCode } = require("./cli-confirm");
const { SESSION_KINDS: CLI_KINDS } = require("./cli-confirm");

module.exports = {
  AuthSessionError,
  LOGIN_FLOW_CODES,
  SESSION_ERROR_CODES,
  SESSION_KINDS: { ...OAUTH_KINDS, ...CLI_KINDS },
  USER_CODE_ALPHABET,
  assertOneTimeStore,
  assertSessionReader,
  createCliConfirmationFlow,
  createOAuthStateFlow,
  randomUserCode,
  requireAbsoluteRedirect,
  sessionError
};
