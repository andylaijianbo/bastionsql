"use strict";

// Session cookie helpers (review-50 item 3).
//
// The insecure local exception is a construction-time decision: a cookie can
// only be built without `Secure` when the policy was explicitly created with
// `allowInsecureLoopback` and the host passed by the caller is one of the
// configured loopback hosts. No request header can influence the decision.

const { SESSION_ERROR_CODES, sessionError } = require("./errors");
const { snapshot, requireBoolean, requireStringArray, positiveInt } = require("./validate");

const COOKIE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const COOKIE_VALUE = /^[A-Za-z0-9._~-]{1,1024}$/;
const SAME_SITE_VALUES = new Set(["Strict", "Lax", "None"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function cookieError(message, details) {
  return sessionError(SESSION_ERROR_CODES.COOKIE_INVALID, message, { details });
}

function configError(message) {
  return sessionError(SESSION_ERROR_CODES.CONFIG_INVALID, message);
}

const POLICY_KEYS = new Set(["name", "path", "sameSite", "secure", "allowInsecureLoopback", "devLoopbackHosts", "maxHeaderBytes", "maxCookies"]);
const BUILD_KEYS = new Set(["value", "host", "maxAgeSeconds"]);
const CLEAR_KEYS = new Set(["host"]);

function createCookiePolicy(rawOptions = {}) {
  const options = snapshot(rawOptions, "cookie policy options", POLICY_KEYS);
  const name = options.name === undefined ? "dataapi_session" : options.name;
  if (typeof name !== "string" || !COOKIE_NAME.test(name)) throw configError("cookie name is invalid");
  const path = options.path === undefined ? "/" : options.path;
  if (typeof path !== "string" || !path.startsWith("/") || /[\u0000-\u001f\u007f;,]/.test(path)) {
    throw configError("cookie path is invalid");
  }
  const sameSite = options.sameSite === undefined ? "Lax" : options.sameSite;
  if (!SAME_SITE_VALUES.has(sameSite)) throw configError("sameSite must be Strict, Lax or None");
  const secure = requireBoolean(options.secure, "secure", true);
  const allowInsecureLoopback = options.allowInsecureLoopback === true;
  const devLoopbackHosts =
    options.devLoopbackHosts === undefined ? [] : requireStringArray(options.devLoopbackHosts, "devLoopbackHosts", { maxItems: 8, maxLength: 64 });
  if (devLoopbackHosts.some((host) => !LOOPBACK_HOSTS.has(host))) {
    throw configError("devLoopbackHosts must contain only loopback hosts");
  }
  if (secure === false && !allowInsecureLoopback) {
    throw configError("secure:false requires allowInsecureLoopback for an explicit local development setup");
  }
  const maxHeaderBytes = positiveInt(options.maxHeaderBytes, "maxHeaderBytes", { fallback: 4096, max: 65536 });
  const maxCookies = positiveInt(options.maxCookies, "maxCookies", { fallback: 20, max: 200 });

  function checkHostForInsecure(host) {
    if (secure) return;
    if (sameSite === "None") throw configError("SameSite=None requires Secure");
    if (typeof host !== "string" || !LOOPBACK_HOSTS.has(host) || !devLoopbackHosts.includes(host)) {
      throw configError("an insecure cookie is only allowed for a configured loopback host");
    }
  }

  function build(input = {}) {
    const fields = snapshot(input, "cookie build input", BUILD_KEYS);
    const value = fields.value;
    if (typeof value !== "string" || !COOKIE_VALUE.test(value)) {
      throw cookieError("cookie value is not a valid opaque token", { phase: "build" });
    }
    checkHostForInsecure(fields.host);
    const parts = [name + "=" + value, "Path=" + path, "HttpOnly"];
    if (secure) parts.push("Secure");
    if (sameSite === "None") parts.push("SameSite=None");
    else parts.push("SameSite=" + sameSite);
    const maxAgeSeconds = fields.maxAgeSeconds;
    if (maxAgeSeconds !== undefined) {
      if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0 || maxAgeSeconds > 31_536_000) {
        throw configError("maxAgeSeconds must be a bounded non-negative integer");
      }
      parts.push("Max-Age=" + maxAgeSeconds);
    }
    return parts.join("; ");
  }

  function clear(input = {}) {
    const fields = snapshot(input, "cookie clear input", CLEAR_KEYS);
    checkHostForInsecure(fields.host);
    const parts = [name + "=", "Path=" + path, "HttpOnly", "Max-Age=0"];
    if (secure) parts.push("Secure");
    parts.push("SameSite=" + sameSite);
    return parts.join("; ");
  }

  function parse(headerValue) {
    if (headerValue === undefined || headerValue === null || headerValue === "") return {};
    if (typeof headerValue !== "string") throw cookieError("cookie header must be a string", { phase: "parse" });
    if (Buffer.byteLength(headerValue, "utf8") > maxHeaderBytes) throw cookieError("cookie header is too large", { phase: "parse" });
    if (/[\u0000-\u001f\u007f]/.test(headerValue)) throw cookieError("cookie header contains a control character", { phase: "parse" });
    const out = {};
    const parts = headerValue.split(";");
    if (parts.length > maxCookies) throw cookieError("too many cookies in the header", { phase: "parse" });
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed === "") continue;
      const separator = trimmed.indexOf("=");
      if (separator <= 0) throw cookieError("cookie pair is malformed", { phase: "parse" });
      const key = trimmed.slice(0, separator).trim();
      const value = trimmed.slice(separator + 1).trim();
      if (!COOKIE_NAME.test(key) || !COOKIE_VALUE.test(value)) throw cookieError("cookie pair is malformed", { phase: "parse" });
      if (Object.prototype.hasOwnProperty.call(out, key)) throw cookieError("duplicate cookie name", { phase: "parse" });
      out[key] = value;
    }
    return out;
  }

  return {
    name,
    secure,
    sameSite,
    path,
    // The HTTP layer needs these two to decide whether a plaintext loopback
    // request is the explicit local exception this policy was built for. The
    // arrays are copies, like the decision itself, not a live view.
    allowInsecureLoopback,
    devLoopbackHosts: [...devLoopbackHosts],
    build,
    clear,
    parse
  };
}

module.exports = { COOKIE_NAME, COOKIE_VALUE, LOOPBACK_HOSTS, createCookiePolicy };
