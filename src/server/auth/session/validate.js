"use strict";

// Strict input/option validation shared by the session and login-flow modules
// (review-53 item 7).
//
// `snapshot` copies only own enumerable *data* properties: an accessor is
// refused before it can run, and an unknown field is refused instead of being
// silently ignored. Callers must use the returned copy, so a later mutation of
// the original object cannot change behaviour.

const { SESSION_ERROR_CODES, sessionError } = require("./errors");

function configError(message) {
  return sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, message);
}

function snapshot(input, name, allowed) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw configError(name + " must be an object");
  const out = {};
  for (const key of Object.keys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || typeof descriptor.get === "function" || typeof descriptor.set === "function") {
      throw configError(name + " must not use accessors");
    }
    if (!allowed.has(key)) throw configError(name + " has unknown field '" + key + "'");
    out[key] = descriptor.value;
  }
  return out;
}

function requireText(value, name, max = 200) {
  if (typeof value !== "string") throw configError(name + " must be a string");
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > max) throw configError(name + " must be a non-empty, bounded string");
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw configError(name + " must not contain control characters");
  return trimmed;
}

function optionalText(value, name, max = 200) {
  if (value === undefined || value === null) return null;
  return requireText(value, name, max);
}

function positiveInt(value, name, options = {}) {
  const resolved = value === undefined || value === null ? options.fallback : value;
  const min = options.min === undefined ? 1 : options.min;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < min ||
    (options.max !== undefined && resolved > options.max)
  ) {
    throw configError(
      name +
        " must be an integer between " +
        min +
        " and " +
        (options.max === undefined ? "unbounded" : options.max)
    );
  }
  return resolved;
}

function requireBoolean(value, name, fallback) {
  if (value === undefined) return fallback === true;
  if (typeof value !== "boolean") throw configError(name + " must be a boolean");
  return value;
}

function requireStringArray(value, name, options = {}) {
  if (!Array.isArray(value)) throw configError(name + " must be an array of strings");
  if (options.maxItems !== undefined && value.length > options.maxItems) throw configError(name + " has too many entries");
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "" || item.length > (options.maxLength === undefined ? 200 : options.maxLength)) {
      throw configError(name + " must contain bounded non-empty strings");
    }
    out.push(item.trim());
  }
  return out;
}

function requireFunction(value, name) {
  if (!value || typeof value !== "object" || typeof value[name] !== "function") {
    throw configError("an injected dependency implementing " + name + "() is required");
  }
  return value;
}

// A clock that returns a non-finite or negative value is refused rather than
// producing a session with a nonsense deadline.
function currentTime(clock) {
  const value = clock.now();
  if (!Number.isFinite(value) || value < 0) throw configError("the clock returned a non-finite time");
  return value;
}

function finiteTime(value, name) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) throw configError(name + " must be a finite ISO-8601 time");
  return parsed;
}

function isFiniteIsoTime(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

// Every flow has a bounded wait. A stalled injected dependency must surface as
// a stable AUTH_SESSION_TIMEOUT instead of hanging the caller (review-63 item 4).
function withDeadline(promise, timeoutMs, onTimeout) {
  if (!timeoutMs) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (typeof onTimeout === "function") {
        try {
          onTimeout();
        } catch {
          // Best-effort cancellation only.
        }
      }
      reject(sessionError(SESSION_ERROR_CODES.TIMEOUT, "the operation exceeded its deadline", { retryable: true, details: { phase: "deadline" } }));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function isSessionError(value) {
  return Boolean(value) && value.name === "AuthSessionError";
}

// A dependency failure that is not already a stable session error becomes a
// STORE_FAILURE; a TIMEOUT (or any other stable error) is never swallowed and
// re-labelled (review-71).
function rethrowStable(error, phase) {
  if (isSessionError(error)) return error;
  return sessionError(SESSION_ERROR_CODES.STORE_FAILURE, "the session store call failed", {
    retryable: true,
    details: { phase }
  });
}

// Audit failures have their own stable code so a broken audit backend is never
// reported as a generic store failure.
function rethrowAudit(error) {
  if (isSessionError(error)) return error;
  return sessionError(SESSION_ERROR_CODES.AUDIT_FAILURE, "the audit transaction failed");
}

// One public call owns one absolute deadline. Every dependency call, queue wait,
// retry and audit step consumes that same budget through `bound`, so a sequence
// of short calls can never multiply the configured timeout. Concurrent
// operations create independent deadlines.
function createDeadline(timeoutMs, label) {
  const startedAt = Date.now();
  const expiresAt = startedAt + timeoutMs;
  const remainingMs = () => expiresAt - Date.now();
  const expired = () => Date.now() >= expiresAt;
  const timeoutError = (phase) =>
    sessionError(SESSION_ERROR_CODES.TIMEOUT, "the operation exceeded its deadline", {
      retryable: true,
      details: { phase: phase || label || "operation" }
    });
  return {
    label: label || "operation",
    startedAt,
    expiresAt,
    remainingMs,
    expired,
    timeoutError,
    check(phase) {
      if (expired()) throw timeoutError(phase);
    },
    bound(promise, phase) {
      if (expired()) return Promise.reject(timeoutError(phase));
      return withDeadline(promise, Math.max(1, remainingMs()), undefined, phase);
    },
    run(work, phase) {
      return withDeadline(Promise.resolve().then(() => work(this)), Math.max(1, remainingMs()), undefined, phase);
    }
  };
}

module.exports = {
  configError,
  createDeadline,
  currentTime,
  finiteTime,
  isFiniteIsoTime,
  isSessionError,
  optionalText,
  positiveInt,
  rethrowAudit,
  rethrowStable,
  requireBoolean,
  requireFunction,
  requireStringArray,
  requireText,
  snapshot,
  withDeadline
};
