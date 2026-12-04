"use strict";

// Shared, PostgreSQL-backed rate limiting (ADR-0027, review-16 K01/K02/K04).
//
// One window lives in the database for one key, so every server instance and
// every worker process draws from the same quota. The window is an exact
// sliding log: each admitted call stores the timestamp the database reports
// *after* the row lock was taken, expired timestamps are dropped, and a call is
// refused when the number of live timestamps has reached the limit. Parallel
// calls for the same key serialize on a row lock, so the limit is never
// exceeded, and the stored state stays bounded by the limit itself.
//
// Each row records the moment it expires (`expires_at`), so the idle janitor
// can only remove windows that really expired - a short window can never reset
// a longer one. Every wait is bounded: the caller can configure how long the
// pool may take to hand out a connection, how long a statement may run and how
// long a row lock may be waited for. A limiter that cannot decide refuses the
// request; it never falls back to "no limit", never creates tables while
// serving, and never exposes the driver's error text.

const { CODES, KernelError } = require("../../kernel/errors");
const {
  assertSchemaName,
  connectBounded,
  destroyQuietly,
  failClosed,
  isUntrusted,
  nonNegativeInt,
  positiveInt,
  qualify,
  queryBounded,
  releaseQuietly,
  requirePool,
  timeoutMs
} = require("./shared");

const TABLE = "cluster_rate_limit_windows";
const MAX_LIMIT = 100_000;
const MAX_WINDOW_MS = 86_400_000;
const MAX_KEY_LENGTH = 512;
const MAX_LABEL_LENGTH = 128;
const LABEL_REGEX = /^[A-Za-z0-9._:@+=-]+$/;
const DEFAULT_UNAVAILABLE_RETRY_MS = 1000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

function assertKey(key) {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `A rate limit key must be a non-empty string of at most ${MAX_KEY_LENGTH} characters`
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "A rate limit key must not contain control characters");
  }
  return key;
}

function assertLabel(value, name) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LABEL_LENGTH || !LABEL_REGEX.test(value)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `${name} must be a non-empty identifier of at most ${MAX_LABEL_LENGTH} characters`
    );
  }
  return value;
}

/**
 * Build the shared key for one execution binding in one environment.
 *
 * The helper accepts identifiers only: credentials, tokens and other secrets
 * are never part of the key, so a leaked key cannot leak a credential.
 */
function rateLimitKey(parts = {}) {
  const bindingId = assertLabel(parts.bindingId, "bindingId");
  const environment = assertLabel(parts.environment, "environment");
  const segments = [`binding:${bindingId}`, `env:${environment}`];
  if (parts.subject !== undefined) {
    segments.push(`subject:${assertLabel(parts.subject, "subject")}`);
  }
  return segments.join("|");
}

function parseEvents(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function unavailableResult(limit, options) {
  const retryAfterMs =
    options.retryAfterMs === undefined
      ? DEFAULT_UNAVAILABLE_RETRY_MS
      : positiveInt(options.retryAfterMs, "retryAfterMs", MAX_WINDOW_MS);
  return { allowed: false, retryAfterMs, remaining: 0, limit, unavailable: true, failClosed: true };
}

function createPgRateLimiter(options = {}) {
  const pool = requirePool(options.pool, "cluster rate limiter");
  const schema = assertSchemaName(options.schema === undefined ? "public" : options.schema);
  const table = qualify(schema, TABLE);
  const statementTimeoutMs = timeoutMs(
    options.statementTimeoutMs,
    "statementTimeoutMs",
    DEFAULT_STATEMENT_TIMEOUT_MS
  );
  const lockTimeoutMs = timeoutMs(options.lockTimeoutMs, "lockTimeoutMs", DEFAULT_LOCK_TIMEOUT_MS);
  const connectTimeoutMs = timeoutMs(options.connectTimeoutMs, "connectTimeoutMs", DEFAULT_CONNECT_TIMEOUT_MS);

  const seedSql = `INSERT INTO ${table} (key, events)
    VALUES ($1, '[]'::jsonb)
    ON CONFLICT (key) DO NOTHING`;
  const lockSql = `SELECT COALESCE(events, '[]'::jsonb) AS events
    FROM ${table}
    WHERE key = $1
    FOR UPDATE`;
  const clockSql = "SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms";
  const storeSql = `UPDATE ${table}
    SET events = $2::jsonb, expires_at = to_timestamp($3::double precision / 1000), updated_at = clock_timestamp()
    WHERE key = $1`;

  async function runConsume(client, key, limit, windowMs) {
    const exec = (text, params) => queryBounded(client, text, params, statementTimeoutMs);
    await exec("BEGIN");
    await exec(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
    await exec(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
    await exec(seedSql, [key]);

    let locked = await exec(lockSql, [key]);
    if (!locked.rows[0]) {
      // The row can be removed by the idle janitor between the seed and the
      // lock. Re-seed once and lock again; never continue without a row.
      await exec(seedSql, [key]);
      locked = await exec(lockSql, [key]);
      if (!locked.rows[0]) {
        throw new Error("cluster rate limiter could not lock the window row");
      }
    }

    // Read the clock only now: the row lock is held, so the timestamp cannot
    // predate a concurrent commit that released quota (review-16 K02).
    const clock = await exec(clockSql);
    const nowMs = Number(clock.rows[0].now_ms);
    if (!Number.isFinite(nowMs)) {
      throw new Error("cluster rate limiter could not read the database clock");
    }

    const cutoff = nowMs - windowMs;
    let live = parseEvents(locked.rows[0].events)
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > cutoff)
      .sort((a, b) => a - b);
    // A lowered limit must also shrink the stored window, keeping state bounded.
    if (live.length > limit) live = live.slice(live.length - limit);

    if (live.length >= limit) {
      const retryAfterMs = Math.max(1, Math.ceil(live[0] + windowMs - nowMs));
      await exec(storeSql, [key, JSON.stringify(live), live[live.length - 1] + windowMs]);
      await exec("COMMIT");
      return { allowed: false, retryAfterMs, remaining: 0, limit };
    }

    const next = [...live, nowMs];
    await exec(storeSql, [key, JSON.stringify(next), nowMs + windowMs]);
    await exec("COMMIT");
    return { allowed: true, retryAfterMs: 0, remaining: limit - next.length, limit };
  }

  async function consume(args = {}, consumeOptions = {}) {
    const key = assertKey(args.key);
    const limit = positiveInt(args.limit, "limit", MAX_LIMIT);
    const windowMs = positiveInt(args.windowMs, "windowMs", MAX_WINDOW_MS);
    const denyInsteadOfThrow = consumeOptions.onUnavailable === "deny";

    let client;
    try {
      client = await connectBounded(pool, connectTimeoutMs);
    } catch {
      if (denyInsteadOfThrow) return unavailableResult(limit, consumeOptions);
      throw failClosed("Cluster rate limiter is unavailable; refusing the request", {
        category: "rate-limiter-connect",
        phase: "connect"
      });
    }

    try {
      const result = await runConsume(client, key, limit, windowMs);
      releaseQuietly(client);
      return result;
    } catch (error) {
      if (isUntrusted(error)) {
        // The statement may still be running: never hand this connection back.
        destroyQuietly(client);
      } else {
        let rolledBack = true;
        try {
          await queryBounded(client, "ROLLBACK", undefined, statementTimeoutMs);
        } catch {
          rolledBack = false;
        }
        if (rolledBack) releaseQuietly(client);
        else destroyQuietly(client);
      }
      if (denyInsteadOfThrow) return unavailableResult(limit, consumeOptions);
      throw failClosed("Cluster rate limiter failed and refused the request", {
        category: "rate-limiter-decision",
        phase: "consume"
      });
    }
  }

  /**
   * Remove windows that actually expired. `graceMs` only delays deletion of an
   * already-expired row; it can never shorten a longer window (review-16 K02).
   */
  async function pruneIdle(pruneOptions = {}) {
    const graceMs = nonNegativeInt(pruneOptions.graceMs === undefined ? 0 : pruneOptions.graceMs, "graceMs", MAX_WINDOW_MS);
    let client;
    try {
      client = await connectBounded(pool, connectTimeoutMs);
    } catch {
      throw failClosed("Cluster rate limiter could not prune expired windows", {
        category: "rate-limiter-prune",
        phase: "prune-connect"
      });
    }
    try {
      await queryBounded(client, `SET statement_timeout = ${statementTimeoutMs}`, undefined, statementTimeoutMs);
      const result = await queryBounded(
        client,
        `DELETE FROM ${table}
         WHERE expires_at <= clock_timestamp() - make_interval(secs => $1::double precision / 1000)`,
        [graceMs],
        statementTimeoutMs
      );
      releaseQuietly(client);
      return { deleted: result.rowCount || 0 };
    } catch (error) {
      if (isUntrusted(error)) destroyQuietly(client);
      else releaseQuietly(client);
      throw failClosed("Cluster rate limiter could not prune expired windows", {
        category: "rate-limiter-prune",
        phase: "prune"
      });
    }
  }

  return {
    consume,
    pruneIdle,
    schema,
    table: TABLE,
    timeouts: { connectTimeoutMs, lockTimeoutMs, statementTimeoutMs }
  };
}

module.exports = {
  TABLE,
  createPgRateLimiter,
  rateLimitKey
};
