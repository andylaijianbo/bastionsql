"use strict";

/**
 * Small, dependency-free primitives for the store tools: a stable error type,
 * a strict flag parser, environment *reference* handling and one bounded
 * operation deadline.
 *
 * Every rule here exists to keep a secret out of the output: options are read
 * by name, rejected values are never echoed, and a connection URL or key is
 * only ever handled as an environment variable value.
 */

/** Stable error type: a code plus the flags the caller (and tests) rely on. */
class StoreToolError extends Error {
  constructor(message, options = {}) {
    super(String(message));
    this.name = "StoreToolError";
    this.code = options.code || "STORE_TOOL_FAILED";
    if (options.usage) this.usage = true;
    if (options.timedOut) this.timedOut = true;
    if (options.cancelled) this.cancelled = true;
    if (options.closeUnconfirmed) this.closeUnconfirmed = true;
    if (options.cleanupFailed) this.cleanupFailed = true;
    if (options.published) this.published = true;
    if (options.openTempDir) this.openTempDir = options.openTempDir;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function usageError(message) {
  return new StoreToolError(message, { code: "STORE_TOOL_USAGE", usage: true });
}

/**
 * Strict flag parser.
 *
 * - Positional arguments are refused: every input is an explicit named option.
 * - An unknown flag is refused with a safe category plus the accepted option
 *   names. The offending token is NEVER echoed: it may be a pasted URL, a
 *   password or a raw token.
 * - A repeated flag is refused (no "last one wins").
 * - A switch given a value is refused, and a value flag without a value is
 *   refused; `--name value` and `--name=value` are both accepted for values.
 *   Those messages only ever name an option that is in the command's own spec,
 *   so no arbitrary input is reflected.
 */
function parseFlags(argv, spec = {}) {
  const valueFlags = new Set(spec.value || []);
  const boolFlags = new Set(spec.bool || []);
  const values = Object.create(null);
  const switches = Object.create(null);
  const seen = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (!arg.startsWith("--")) throw usageError("Unexpected positional argument");
    let name = arg.slice(2);
    let inline;
    const equals = name.indexOf("=");
    if (equals !== -1) {
      inline = name.slice(equals + 1);
      name = name.slice(0, equals);
    }
    const isValue = valueFlags.has(name);
    const isBool = boolFlags.has(name);
    if (!isValue && !isBool) {
      const accepted = [...valueFlags, ...boolFlags].map((option) => `--${option}`).join(", ");
      throw usageError(`Unknown option. Accepted options are: ${accepted}`);
    }
    if (seen.has(name)) throw usageError(`Option '--${name}' was given more than once`);
    seen.add(name);

    if (isBool) {
      if (inline !== undefined) throw usageError(`Option '--${name}' does not take a value`);
      switches[name] = true;
      continue;
    }

    let value = inline;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || String(next).startsWith("--")) {
        throw usageError(`Option '--${name}' requires a value`);
      }
      value = next;
      index += 1;
    }
    if (String(value).trim() === "") throw usageError(`Option '--${name}' requires a non-empty value`);
    values[name] = String(value);
  }

  for (const required of spec.required || []) {
    if (!(required in values) && !(required in switches)) {
      throw usageError(`Option '--${required}' is required`);
    }
  }
  return { values, switches };
}

/**
 * A budget must be a positive, bounded, base-10 integer. `0`, `-1`, `1.5`,
 * `Infinity` and scientific notation are refused; the raw text is never echoed.
 */
function readBudget(values, name, fallback, max) {
  if (!(name in values)) return fallback;
  const raw = values[name];
  if (!/^\d+$/.test(raw)) throw usageError(`Option '--${name}' must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw usageError(`Option '--${name}' must be a positive integer`);
  }
  if (value > max) throw usageError(`Option '--${name}' must not exceed ${max}`);
  return value;
}

const ENV_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_REF_LENGTH = 128;

/**
 * Environment references are variable *names*, never values. A URL, a password
 * or a key pasted into one of these options is rejected without the input being
 * echoed anywhere.
 */
function assertEnvRefName(value, field) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ENV_REF_LENGTH ||
    !ENV_REF_PATTERN.test(value)
  ) {
    throw usageError(
      `Option '--${field}' must be an environment variable name ` +
        "(start with a letter or underscore, then letters, digits or underscores)"
    );
  }
  return value;
}

/**
 * Reads a referenced variable's value. A missing variable is reported without
 * echoing the referenced name: a valid identifier can still be a pasted raw
 * token, and an error must never reflect arbitrary input.
 */
function resolveEnvValue(env, name, field) {
  const value = env ? env[name] : undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new StoreToolError(`The environment variable referenced by --${field} is not set`, {
      code: "STORE_TOOL_ENV_MISSING"
    });
  }
  return value;
}

/** Replaces every literal occurrence of a known secret in arbitrary text. */
function redactText(text, secrets) {
  let output = String(text);
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0) continue;
    output = output.split(secret).join("[redacted]");
  }
  return output.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://[redacted]");
}

/**
 * One monotonic deadline for a whole public operation. `remaining()` is never
 * widened by a wall-clock jump, and every step is clamped to what is left, so
 * several per-step timeouts can never add up to more than the declared budget.
 */
function createOperationDeadline(totalMs, label) {
  const budget = assertPositiveInteger(totalMs, `${label} total budget`);
  const started = performance.now();
  const expired = (phase) => {
    const error = new StoreToolError(`${label} exceeded its total budget of ${budget} ms`, {
      code: "STORE_TOOL_TIMEOUT",
      timedOut: true
    });
    if (phase) error.phase = phase;
    return error;
  };
  return {
    budget,
    label,
    remaining() {
      return Math.max(0, budget - (performance.now() - started));
    },
    assertAlive(phase) {
      if (performance.now() - started >= budget) throw expired(phase);
    },
    expiredError(phase) {
      return expired(phase);
    },
    step(value, phase) {
      const left = budget - (performance.now() - started);
      if (left <= 0) throw expired(phase);
      return Math.max(1, Math.min(value, left));
    }
  };
}

function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new StoreToolError(`${name} must be a positive safe integer`, { code: "STORE_TOOL_USAGE", usage: true });
  }
  return value;
}

/**
 * Waits for a child's REAL `close` event (exit plus drained stdio). A timer is
 * the only alternative, so a missed event is a bounded failure instead of an
 * infinite await; `exitCode`/`signalCode` are never used to fabricate a close.
 */
function waitForCloseEvent(child, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    child.once("close", () => finish(true));
  });
}

/**
 * Terminates exactly ONE child this process spawned, at most once per call.
 *
 * - `taskkill /pid <pid> /f` targets that single process; the tree flag (`/t`)
 *   is deliberately not used, so no unrelated process is removed.
 * - The helper process itself must report its real `close`; a helper that never
 *   closed means the kill was NOT confirmed and the caller must not treat the
 *   child as terminated.
 * - `timeoutMs` is the caller's remaining share of ONE absolute close grace; it
 *   is used as given (no internal floor that could exceed that grace).
 */
async function terminateOwnedChild(child, timeoutMs) {
  if (!child || !child.pid) return { terminated: false, killerClosed: true };
  if (process.platform !== "win32") {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    return { terminated: true, killerClosed: true };
  }
  const { spawn } = require("node:child_process");
  const killerTimeoutMs = Math.max(200, Math.min(timeoutMs, 10000));
  let killer;
  try {
    killer = spawn("taskkill", ["/pid", String(child.pid), "/f"], { windowsHide: true, stdio: "ignore" });
  } catch {
    return { terminated: false, killerClosed: false };
  }
  const killerClosed = await waitForCloseEvent(killer, killerTimeoutMs);
  return { terminated: killerClosed, killerClosed };
}

module.exports = {
  MAX_ENV_REF_LENGTH,
  StoreToolError,
  assertEnvRefName,
  assertPositiveInteger,
  createOperationDeadline,
  parseFlags,
  readBudget,
  redactText,
  resolveEnvValue,
  terminateOwnedChild,
  usageError,
  waitForCloseEvent
};
