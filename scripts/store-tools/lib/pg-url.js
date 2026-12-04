"use strict";

/**
 * Strict production connection-URL parsing (review-152).
 *
 * The test harness helper only flips `ssl=require` into a boolean, so an
 * explicit `sslmode=verify-full` (or any CA/client-certificate setting) used to
 * be dropped before pg_dump/pg_restore ever saw it. This parser is the正式
 * entry's own: it validates every connection parameter, preserves the standard
 * libpq SSL policy, refuses anything it does not understand, and never echoes a
 * URL, a password or a parameter value.
 */

const { StoreToolError } = require("./support");

const SSL_MODES = Object.freeze(["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]);
/** libpq keywords this tool can carry to the client; anything else is refused. */
const SSL_PARAM_KEYS = Object.freeze(["sslmode", "sslrootcert", "sslcert", "sslkey"]);
const PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function fail(message, { usage = false, code = "STORE_TOOL_ENV_INVALID" } = {}) {
  throw new StoreToolError(message, { code, usage });
}

/**
 * Parses a PostgreSQL URL from an environment variable reference.
 *
 * Returns the connection parts plus the preserved SSL policy. The returned
 * `connectionString` has the SSL query parameters removed, because the client
 * receives that policy explicitly instead (so node-pg's own connection-string
 * parsing can never reinterpret or drop it).
 */
function parseTargetUrl(raw, field) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    fail(`the value referenced by --${field} is not a valid PostgreSQL URL`);
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    fail(`the value referenced by --${field} must be a postgresql:// URL`);
  }
  if (url.hash) {
    fail(`the value referenced by --${field} must not carry a URL fragment`, {
      usage: true,
      code: "STORE_TOOL_USAGE"
    });
  }

  const counts = new Map();
  for (const [key] of url.searchParams) counts.set(key, (counts.get(key) || 0) + 1);
  for (const [key, count] of counts) {
    if (count > 1) {
      // The parameter name is arbitrary input and is NEVER echoed (it can be a
      // pasted secret marker).
      fail(`--${field} repeats a connection parameter`, { usage: true, code: "STORE_TOOL_USAGE" });
    }
  }
  const keys = [...counts.keys()];
  for (const key of keys) {
    if (key === "ssl") continue;
    if (!SSL_PARAM_KEYS.includes(key)) {
      fail("the connection URL carries an unsupported parameter; only sslmode, ssl, sslrootcert, sslcert and sslkey are accepted", {
        usage: true,
        code: "STORE_TOOL_USAGE"
      });
    }
  }
  if (keys.includes("ssl") && keys.includes("sslmode")) {
    fail(`--${field} sets both 'ssl' and 'sslmode'; give exactly one SSL policy`, {
      usage: true,
      code: "STORE_TOOL_USAGE"
    });
  }

  let sslmode = null;
  if (keys.includes("sslmode")) {
    const value = url.searchParams.get("sslmode");
    if (value === null || value === "" || !SSL_MODES.includes(value)) {
      fail(`--${field} 'sslmode' must be one of: ${SSL_MODES.join(", ")}`, {
        usage: true,
        code: "STORE_TOOL_USAGE"
      });
    }
    sslmode = value;
  } else if (keys.includes("ssl")) {
    const value = url.searchParams.get("ssl");
    if (value !== "true" && value !== "require") {
      fail(`--${field} 'ssl' may only be 'true' or 'require'; use 'sslmode' for a specific policy`, {
        usage: true,
        code: "STORE_TOOL_USAGE"
      });
    }
    sslmode = "require";
  }

  const sslrootcert = url.searchParams.get("sslrootcert");
  const sslcert = url.searchParams.get("sslcert");
  const sslkey = url.searchParams.get("sslkey");
  for (const [value, name] of [
    [sslrootcert, "sslrootcert"],
    [sslcert, "sslcert"],
    [sslkey, "sslkey"]
  ]) {
    if (value !== null && value.trim() === "") {
      fail(`--${field} '${name}' must not be empty`, { usage: true, code: "STORE_TOOL_USAGE" });
    }
  }
  if ((sslrootcert || sslcert || sslkey) && sslmode === null) {
    fail(`--${field} sets an SSL certificate parameter without an explicit 'sslmode'`, {
      usage: true,
      code: "STORE_TOOL_USAGE"
    });
  }
  if (sslmode !== null && (sslmode === "verify-ca" || sslmode === "verify-full") && !sslrootcert) {
    fail(`--${field} 'sslmode=${sslmode}' requires 'sslrootcert' so the certificate is really verified`, {
      usage: true,
      code: "STORE_TOOL_USAGE"
    });
  }
  if (sslmode === "disable" && (sslrootcert || sslcert || sslkey)) {
    fail(`--${field} 'sslmode=disable' cannot carry certificate parameters`, {
      usage: true,
      code: "STORE_TOOL_USAGE"
    });
  }

  for (const key of keys) url.searchParams.delete(key);

  let database;
  let user;
  let password;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    // Malformed percent-encoding is refused without echoing the raw value.
    fail(`the value referenced by --${field} carries invalid percent-encoding`);
  }
  const host = url.hostname;
  if (!host || !database || !user) {
    fail(`the value referenced by --${field} is missing host, database or user`);
  }
  const port = url.port ? Number.parseInt(url.port, 10) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`the value referenced by --${field} carries an invalid port`);
  }

  return {
    field,
    connectionString: url.toString(),
    host,
    port,
    database,
    user,
    password,
    sslmode,
    sslrootcert,
    sslcert,
    sslkey,
    sslDeclared: sslmode !== null
  };
}

module.exports = { SSL_MODES, SSL_PARAM_KEYS, parseTargetUrl };
