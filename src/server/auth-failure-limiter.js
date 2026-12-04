const DEFAULT_LIMIT_PER_MIN = 20;
const DEFAULT_MAX_BUCKETS = 1000;
const WINDOW_MS = 60000;
const MAX_BUCKETS = 1000000;
const MAX_LIMIT = 100000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_UNAVAILABLE_RETRY_SECONDS = 1;
const TABLE = "cluster_auth_failure_buckets";

// Bounded, single-process failure limiter. Keys are trusted-source identifiers
// (never raw tokens); the bucket map is capped and expired buckets are pruned.
function createAuthFailureLimiter({
  limitPerMin = DEFAULT_LIMIT_PER_MIN,
  maxBuckets = DEFAULT_MAX_BUCKETS,
  now = () => Date.now()
} = {}) {
  const buckets = new Map();
  const OVERFLOW_KEY = "__overflow__";

  function prune(nowMs) {
    for (const [key, bucket] of buckets) {
      if (nowMs - bucket.windowStart >= WINDOW_MS) buckets.delete(key);
    }
  }

  return {
    check(key) {
      const nowMs = now();
      prune(nowMs);
      let bucket = buckets.get(key);
      if (!bucket) {
        // The overflow bucket counts against the cap, so total capacity never
        // exceeds maxBuckets.
        if (buckets.size >= maxBuckets - 1) {
          // Rotating source identifiers must not reset accounting: once the
          // bucket cap is reached, new keys share one overflow bucket instead
          // of evicting existing counters.
          bucket = buckets.get(OVERFLOW_KEY);
          if (!bucket) {
            bucket = { windowStart: nowMs, count: 0, reported: false };
            buckets.set(OVERFLOW_KEY, bucket);
          }
        } else {
          bucket = { windowStart: nowMs, count: 0, reported: false };
          buckets.set(key, bucket);
        }
      }
      bucket.count += 1;
      const allowed = bucket.count <= limitPerMin;
      if (!allowed && !bucket.reported) bucket.reported = true;
      return {
        allowed,
        count: bucket.count,
        retryAfterSeconds: allowed
          ? 0
          : Math.max(1, Math.ceil((bucket.windowStart + WINDOW_MS - nowMs) / 1000)),
        firstDenied: !allowed && bucket.reported && bucket.count === limitPerMin + 1
      };
    },
    isOverflowKey(key) {
      return key === OVERFLOW_KEY;
    },
    bucketCount() {
      return buckets.size;
    },
    size() {
      return buckets.size;
    }
  };
}

function stableBucket(key, maxBuckets) {
  const normalized = String(key).normalize("NFKC").trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % maxBuckets) >>> 0;
}

/**
 * Shared authentication-failure limiter on PostgreSQL (review-182 item 3).
 *
 * Every instance counts the same failures. The trusted source identifier is
 * hashed into at most `maxBuckets` fixed buckets and never stored, so a rotating
 * identifier can neither create unbounded state nor reset a window. The counter
 * is a fixed window with the same first-denied semantics as the single-instance
 * limiter, and a database that cannot decide refuses the attempt (fail-closed)
 * instead of falling back to a per-process count that two instances would each
 * grant in full.
 */
function createSharedAuthFailureLimiter(options = {}) {
  const {
    assertSchemaName,
    connectBounded,
    destroyQuietly,
    isUntrusted,
    positiveInt,
    qualify,
    queryBounded,
    releaseQuietly,
    requirePool,
    timeoutMs
  } = require("./cluster/shared");

  const pool = requirePool(options.pool, "shared auth failure limiter");
  const schema = assertSchemaName(options.schema === undefined ? "public" : options.schema);
  const table = qualify(schema, TABLE);
  const limitPerMin =
    options.limitPerMin === undefined
      ? DEFAULT_LIMIT_PER_MIN
      : positiveInt(options.limitPerMin, "limitPerMin", MAX_LIMIT);
  const maxBuckets =
    options.maxBuckets === undefined
      ? DEFAULT_MAX_BUCKETS
      : positiveInt(options.maxBuckets, "maxBuckets", MAX_BUCKETS);
  const statementTimeoutMs = timeoutMs(
    options.statementTimeoutMs,
    "statementTimeoutMs",
    DEFAULT_STATEMENT_TIMEOUT_MS
  );
  const lockTimeoutMs = timeoutMs(options.lockTimeoutMs, "lockTimeoutMs", DEFAULT_LOCK_TIMEOUT_MS);
  const connectTimeoutMs = timeoutMs(options.connectTimeoutMs, "connectTimeoutMs", DEFAULT_CONNECT_TIMEOUT_MS);

  const seedSql = `INSERT INTO ${table} (bucket, window_start, count, reported, expires_at)
    VALUES ($1, clock_timestamp(), 0, false, clock_timestamp() + make_interval(secs => $2::double precision / 1000))
    ON CONFLICT (bucket) DO NOTHING`;
  const lockSql = `SELECT bucket, count, reported,
      (extract(epoch FROM window_start) * 1000)::bigint AS window_start_ms,
      (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms
    FROM ${table} WHERE bucket = $1 FOR UPDATE`;
  const storeSql = `UPDATE ${table}
    SET window_start = to_timestamp($2::double precision / 1000),
        count = $3,
        reported = $4,
        expires_at = to_timestamp($5::double precision / 1000),
        updated_at = clock_timestamp()
    WHERE bucket = $1`;

  async function decide(client, bucket) {
    const exec = (text, params) => queryBounded(client, text, params, statementTimeoutMs);
    await exec("BEGIN");
    await exec(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
    await exec(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
    await exec(seedSql, [bucket, WINDOW_MS]);
    const locked = await exec(lockSql, [bucket]);
    if (!locked.rows[0]) {
      await exec("ROLLBACK");
      throw new Error("shared auth failure limiter could not lock its bucket");
    }
    const row = locked.rows[0];
    const nowMs = Number(row.now_ms);
    let windowStartMs = Number(row.window_start_ms);
    let count = Number(row.count);
    let reported = row.reported === true;
    if (!Number.isFinite(nowMs) || !Number.isFinite(windowStartMs) || !Number.isFinite(count)) {
      await exec("ROLLBACK");
      throw new Error("shared auth failure limiter could not read its bucket");
    }
    if (nowMs - windowStartMs >= WINDOW_MS || nowMs < windowStartMs) {
      windowStartMs = nowMs;
      count = 0;
      reported = false;
    }
    count += 1;
    const allowed = count <= limitPerMin;
    const firstDenied = !allowed && !reported;
    if (!allowed) reported = true;
    await exec(storeSql, [bucket, windowStartMs, count, reported, windowStartMs + WINDOW_MS]);
    await exec("COMMIT");
    return {
      allowed,
      count,
      remaining: Math.max(0, limitPerMin - count),
      firstDenied,
      bucket,
      shared: true,
      retryAfterSeconds: allowed
        ? 0
        : Math.max(1, Math.ceil((windowStartMs + WINDOW_MS - nowMs) / 1000))
    };
  }

  function unavailable() {
    return {
      allowed: false,
      count: 0,
      remaining: 0,
      firstDenied: false,
      shared: true,
      unavailable: true,
      failClosed: true,
      retryAfterSeconds: DEFAULT_UNAVAILABLE_RETRY_SECONDS
    };
  }

  return {
    async check(key) {
      const bucket = stableBucket(key === undefined || key === null ? "unknown" : key, maxBuckets);
      let client;
      try {
        client = await connectBounded(pool, connectTimeoutMs);
      } catch {
        return unavailable();
      }
      try {
        const decision = await decide(client, bucket);
        releaseQuietly(client);
        return decision;
      } catch (error) {
        if (isUntrusted(error)) {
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
        return unavailable();
      }
    },

    /**
     * Remove buckets whose window really expired. Only a bucket that can no
     * longer deny anything is deleted, so pruning can never reset a live limit.
     */
    async pruneIdle(graceMs = 0) {
      const grace = Number.isSafeInteger(graceMs) && graceMs >= 0 ? graceMs : 0;
      let client;
      try {
        client = await connectBounded(pool, connectTimeoutMs);
      } catch {
        return { deleted: 0, unavailable: true };
      }
      try {
        await queryBounded(client, `SET statement_timeout = ${statementTimeoutMs}`, undefined, statementTimeoutMs);
        const result = await queryBounded(
          client,
          `DELETE FROM ${table}
           WHERE expires_at <= clock_timestamp() - make_interval(secs => $1::double precision / 1000)`,
          [grace],
          statementTimeoutMs
        );
        releaseQuietly(client);
        return { deleted: result.rowCount || 0 };
      } catch (error) {
        if (isUntrusted(error)) destroyQuietly(client);
        else releaseQuietly(client);
        return { deleted: 0, unavailable: true };
      }
    },

    async bucketCount() {
      let client;
      try {
        client = await connectBounded(pool, connectTimeoutMs);
      } catch {
        return null;
      }
      try {
        const result = await queryBounded(client, `SELECT count(*)::int AS total FROM ${table}`, undefined, statementTimeoutMs);
        releaseQuietly(client);
        return Number(result.rows[0] && result.rows[0].total) || 0;
      } catch (error) {
        if (isUntrusted(error)) destroyQuietly(client);
        else releaseQuietly(client);
        return null;
      }
    },

    maxBuckets,
    limitPerMin,
    schema,
    shared: true,
    table: TABLE
  };
}

module.exports = {
  createAuthFailureLimiter,
  createSharedAuthFailureLimiter,
  stableBucket,
  DEFAULT_LIMIT_PER_MIN,
  DEFAULT_MAX_BUCKETS,
  WINDOW_MS
};
