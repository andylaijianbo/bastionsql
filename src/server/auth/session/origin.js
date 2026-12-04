"use strict";

// Write-request Origin policy (review-50 item 3).
//
// The allow-list is exact: an origin is normalised to scheme://host[:port] and
// compared for equality. There is no wildcard, suffix or substring match, so a
// host such as studio.example.evil can never pass.

const { SESSION_ERROR_CODES, sessionError } = require("./errors");
const { snapshot, requireStringArray } = require("./validate");

const MAX_ORIGIN_LENGTH = 2048;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function originError(message) {
  return sessionError(SESSION_ERROR_CODES.ORIGIN_REJECTED, message, { category: "request", details: { phase: "origin" } });
}

function configError(message) {
  return sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, message);
}

function normalizeOrigin(value) {
  if (typeof value !== "string") return null;
  // Control characters are rejected on the raw value: trimming first would
  // silently accept "https://studio.example\n".
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > MAX_ORIGIN_LENGTH) return null;
  if (trimmed === "null") return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;
  return url.protocol + "//" + url.host;
}

const ALLOWED_INPUT_KEYS = new Set(["origin", "method"]);

function createOriginPolicy(rawOptions = {}) {
  const options = snapshot(rawOptions, "origin policy options", new Set(["allowedOrigins"]));
  const allowedOrigins = options.allowedOrigins;
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) {
    throw configError("allowedOrigins must be a non-empty array of absolute origins");
  }
  if (allowedOrigins.length > 20) throw configError("allowedOrigins has too many entries");
  requireStringArray(allowedOrigins, "allowedOrigins", { maxItems: 20, maxLength: MAX_ORIGIN_LENGTH });
  const allowed = new Set();
  for (const origin of allowedOrigins) {
    if (typeof origin !== "string" || origin.includes("*")) throw configError("an allowed origin must be an exact absolute origin");
    const normalized = normalizeOrigin(origin);
    if (!normalized || normalized !== origin) throw configError("an allowed origin must be an exact absolute origin without a path");
    allowed.add(normalized);
  }

  function assertAllowed(input = {}) {
    const fields = snapshot(input, "origin check input", ALLOWED_INPUT_KEYS);
    const method = typeof fields.method === "string" ? fields.method.toUpperCase() : "GET";
    if (SAFE_METHODS.has(method)) return true;
    const normalized = normalizeOrigin(fields.origin);
    if (!normalized) throw originError("the request Origin is missing or malformed for a write request");
    if (!allowed.has(normalized)) throw originError("the request Origin is not allowed for a write request");
    return true;
  }

  function isAllowed(input = {}) {
    try {
      assertAllowed(input);
      return true;
    } catch {
      return false;
    }
  }

  return { allowedOrigins: [...allowed], assertAllowed, isAllowed };
}

module.exports = { MAX_ORIGIN_LENGTH, SAFE_METHODS, createOriginPolicy, normalizeOrigin };
