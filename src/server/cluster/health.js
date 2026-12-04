"use strict";

// Persisted data-source health state for the scheduled health job
// (ADR-0027, review-182 item 5, review-168, review-185).
//
// The probe itself is the datasource registry's existing, already-hardened
// `testConnection` path; this module owns the durable result and the guarantee
// that a stale probe can never be presented - or written - as the health of a
// different connection.
//
// A single `INSERT ... SELECT` is NOT enough for that guarantee: its read of
// the data source row comes from the statement snapshot taken at statement
// start, so it can still accept the old version after waiting on the health row
// lock (review-185 reproduced exactly that). The write path here therefore is
// an explicit transaction with one lock order:
//
//   1. `SELECT ... FROM <datasources> WHERE id = $1 FOR SHARE` - the source row
//      first. A concurrent management update either committed before this lock
//      is granted (the re-read then shows the new fingerprint and the write is
//      refused) or it waits until this transaction ends.
//   2. compare the locked fingerprint with the one the probe used,
//   3. upsert the health row, fenced by the job run id and by the job row still
//      pointing at that run.
//
// The read path (`get`/`list`) joins the live data source row, so a stored
// result whose connection has since changed, been disabled or deleted is
// reported as stale/deleted/disabled instead of as current health.

const { CODES, KernelError } = require("../../kernel/errors");
const {
  DEADLINE_CODE,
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
  timeoutMs,
  toIso,
  toNumberOrNull
} = require("./shared");

const TABLE = "cluster_datasource_health";
const JOBS_TABLE = "cluster_jobs";
const DEFAULT_DATASOURCES_TABLE = "datasources";
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
// PostgreSQL cancels a statement whose server-side `statement_timeout` expired.
const PG_STATEMENT_CANCELLED = "57014";
const MAX_DATASOURCE_ID_LENGTH = 200;
const MAX_CATEGORY_LENGTH = 32;
const CATEGORY_REGEX = /^[a-z][a-z0-9_]*$/;

const HEALTH_STATUSES = new Set(["healthy", "unhealthy", "unconfigured", "unknown"]);
// A data source in one of these states is not expected to serve traffic, so a
// stored "healthy" result must never be presented as its current health.
const DISABLED_DATASOURCE_STATUSES = new Set(["disabled", "inactive"]);

const DEFAULT_CANDIDATE_LIMIT = 20;
const MAX_CANDIDATE_LIMIT = 1000;

// A monotonic clock: a wall-clock jump (including a backwards one) can never
// extend or shorten a round.
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/**
 * One round deadline shared by every step of a health round (candidate read,
 * version read, probe, result write). `remaining()` never goes negative and a
 * caller can only shorten the module's own statement budget, never extend it.
 */
function createHealthRoundDeadline(totalMs, options = {}) {
  if (!Number.isSafeInteger(totalMs) || totalMs < 1) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "health round deadline must be a positive integer");
  }
  const signal = options.signal || null;
  const label = options.label || "data source health round";
  const started = monotonicMs();
  const elapsed = () => monotonicMs() - started;
  const cancelError = (phase) =>
    new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `${label} was cancelled (${phase})`, { retry: true });
  const expiredError = (phase) =>
    new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, `${label} exceeded its round deadline (${phase})`, {
      retry: true
    });
  return {
    budget: totalMs,
    remaining() {
      return Math.max(0, totalMs - elapsed());
    },
    cancelled() {
      return Boolean(signal && signal.aborted);
    },
    expired() {
      return elapsed() >= totalMs;
    },
    cancelError,
    expiredError,
    assertAlive(phase) {
      if (signal && signal.aborted) throw cancelError(phase);
      if (elapsed() >= totalMs) throw expiredError(phase);
    }
  };
}

/**
 * Re-check cancellation and the remaining budget after every await boundary.
 * There is no fallback to a large default when the remainder is illegal: an
 * exhausted round is refused.
 */
function assertLive(options, phase) {
  const signal = options && options.signal ? options.signal : null;
  if (signal && signal.aborted) {
    throw new KernelError(
      CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
      `Data source health ${phase} was cancelled`,
      { retry: true }
    );
  }
  if (options && options.deadline) {
    options.deadline.assertAlive(phase);
  }
}

function budgetWithin(options, cap) {
  if (!options || !options.deadline) return cap;
  const left = options.deadline.remaining();
  return left > 0 ? Math.min(cap, left) : 0;
}

function assertDatasourceId(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_DATASOURCE_ID_LENGTH) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `A data source id must be a non-empty string of at most ${MAX_DATASOURCE_ID_LENGTH} characters`
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "A data source id must not contain control characters");
  }
  return value;
}

function assertStatus(value) {
  if (typeof value !== "string" || !HEALTH_STATUSES.has(value)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Health status must be one of: ${[...HEALTH_STATUSES].join(", ")}`
    );
  }
  return value;
}

function assertCategory(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CATEGORY_LENGTH || !CATEGORY_REGEX.test(value)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `Health error category must be a stable lower-case identifier of at most ${MAX_CATEGORY_LENGTH} characters`
    );
  }
  return value;
}

function assertFenceJob(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(value)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "fenceJob must be a job name");
  }
  return value;
}

/**
 * The public view of one health row. `status` is the *effective* status for the
 * data source as it exists right now: a stored result whose connection has
 * changed is `stale`, a deleted source is `deleted`, a disabled one is
 * `disabled`. The raw recorded status stays available for history.
 */
function mapHealthView(row, datasourceId) {
  const exists = row.live_id !== null && row.live_id !== undefined;
  const enabled = exists && !DISABLED_DATASOURCE_STATUSES.has(row.live_status);
  const matches = exists && row.recorded_fingerprint === row.live_fingerprint;
  const stale = !exists || !enabled || !matches;
  const status = !exists ? "deleted" : !enabled ? "disabled" : !matches ? "stale" : row.recorded_status;
  return {
    datasourceId: datasourceId === undefined ? row.datasource_id : datasourceId,
    status,
    recordedStatus: row.recorded_status,
    stale,
    current: { exists, enabled, matches },
    errorCategory: row.error_category ?? null,
    consecutiveFailures: toNumberOrNull(row.consecutive_failures) ?? 0,
    runId: toNumberOrNull(row.run_id),
    checkedAt: toIso(row.checked_at),
    checkedBy: row.checked_by ?? null,
    updatedAt: toIso(row.updated_at)
  };
}

function mapHealthRow(row) {
  return {
    datasourceId: row.datasource_id,
    fingerprint: row.fingerprint,
    status: row.status,
    errorCategory: row.error_category ?? null,
    consecutiveFailures: toNumberOrNull(row.consecutive_failures) ?? 0,
    runId: toNumberOrNull(row.run_id),
    checkedAt: toIso(row.checked_at),
    checkedBy: row.checked_by ?? null,
    updatedAt: toIso(row.updated_at)
  };
}

/**
 * Store-run-fenced, version-guarded health state.
 *
 * `runId` comes from the job coordinator. When `fenceJob` is given the write
 * also requires the job row to still point at that run, so a superseded run
 * cannot record a result even if its async work finishes after the lock was
 * taken over. Without a run (a direct call), pass neither and the write is only
 * ordered against the data source version.
 */
function createDatasourceHealthStore(options = {}) {
  const pool = requirePool(options.pool, "cluster data source health store");
  const schema = assertSchemaName(options.schema === undefined ? "public" : options.schema);
  const datasourcesSchema = assertSchemaName(
    options.datasourcesSchema === undefined ? schema : options.datasourcesSchema
  );
  const datasourcesTable = options.datasourcesTable === undefined ? DEFAULT_DATASOURCES_TABLE : options.datasourcesTable;
  if (typeof datasourcesTable !== "string" || !/^[a-z_][a-z0-9_]*$/.test(datasourcesTable)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "datasourcesTable must be a plain lower-case table name");
  }
  const health = qualify(schema, TABLE);
  const jobs = qualify(schema, JOBS_TABLE);
  const datasources = qualify(datasourcesSchema, datasourcesTable);
  const statementTimeoutMs = timeoutMs(
    options.statementTimeoutMs,
    "statementTimeoutMs",
    DEFAULT_STATEMENT_TIMEOUT_MS
  );
  const connectTimeoutMs = timeoutMs(options.connectTimeoutMs, "connectTimeoutMs", DEFAULT_CONNECT_TIMEOUT_MS);

  // The version of the connection row a probe ran against. `connection_enc`
  // changes whenever the connection is replaced and `status` changes whenever
  // the data source is disabled or marked unavailable, so the pair is a real
  // version rather than a timestamp this module would have to keep in step.
  const fingerprintOf = (alias) =>
    `md5(coalesce(${alias}connection_enc, '') || '|' || coalesce(${alias}status, ''))`;

  const readFingerprintSql = `SELECT ${fingerprintOf("")} AS fingerprint, status AS datasource_status
    FROM ${datasources} WHERE id = $1`;
  // Step 1 of the write: lock the source row first, in the same transaction as
  // the health write. A concurrent update either committed before this lock was
  // granted - and then the re-read below returns the new fingerprint - or it
  // waits until this transaction ends.
  const lockSourceSql = `SELECT ${fingerprintOf("")} AS fingerprint, status AS datasource_status
    FROM ${datasources} WHERE id = $1 FOR SHARE`;
  // Step 2: lock the job row and read its real state. `EXISTS` inside the write
  // statement is not enough: that condition is evaluated from the statement's
  // own snapshot, so a takeover that committed while the write waited on the
  // health row lock would still be invisible (review-186). Holding the row lock
  // makes the check a real linearization point: a takeover that has not yet
  // committed waits here, and one that already committed is read fresh.
  const lockJobSql = `SELECT current_run_id, last_status FROM ${jobs} WHERE name = $1 FOR SHARE`;
  const recordSql = `INSERT INTO ${health}
      (datasource_id, fingerprint, status, error_category, consecutive_failures, run_id, checked_at, checked_by)
    SELECT $1, $2, $3, $4,
      CASE WHEN $3 = 'healthy' THEN 0 ELSE 1 END,
      $5, clock_timestamp(), $6
    ON CONFLICT (datasource_id) DO UPDATE SET
      fingerprint = EXCLUDED.fingerprint,
      status = EXCLUDED.status,
      error_category = EXCLUDED.error_category,
      consecutive_failures = CASE
        WHEN EXCLUDED.status = 'healthy' THEN 0
        WHEN ${health}.status = 'healthy' OR ${health}.fingerprint <> EXCLUDED.fingerprint THEN 1
        ELSE ${health}.consecutive_failures + 1
      END,
      run_id = EXCLUDED.run_id,
      checked_at = EXCLUDED.checked_at,
      checked_by = EXCLUDED.checked_by,
      updated_at = clock_timestamp()
    WHERE ${health}.run_id <= EXCLUDED.run_id
    RETURNING datasource_id, fingerprint, status, error_category, consecutive_failures, run_id, checked_at, checked_by, updated_at`;

  const selectViewColumns = `h.datasource_id, h.fingerprint AS recorded_fingerprint, h.status AS recorded_status,
      h.error_category, h.consecutive_failures, h.run_id, h.checked_at, h.checked_by, h.updated_at,
      d.id AS live_id, ${fingerprintOf("d.")} AS live_fingerprint, d.status AS live_status`;
  const listSql = `SELECT ${selectViewColumns}
    FROM ${health} h LEFT JOIN ${datasources} d ON d.id = h.datasource_id
    ORDER BY h.datasource_id`;
  const getSql = `SELECT ${selectViewColumns}
    FROM ${health} h LEFT JOIN ${datasources} d ON d.id = h.datasource_id
    WHERE h.datasource_id = $1`;
  // Fair, bounded candidate page (review-187): the database returns at most
  // `limit + 1` rows, least-recently-checked first (never checked first), so a
  // large fleet is never read into memory and every data source rotates into a
  // later round instead of the first N being checked forever. Disabled sources
  // are not probe candidates at all.
  const candidatesSql = `SELECT d.id, d.dialect, d.status
    FROM ${datasources} d
    LEFT JOIN ${health} h ON h.datasource_id = d.id
    WHERE coalesce(d.status, '') NOT IN ('disabled', 'inactive')
    ORDER BY h.checked_at ASC NULLS FIRST, d.id ASC
    LIMIT $1`;

  /**
   * Acquire a pooled connection inside the round's remaining budget. Waiting
   * for the connection counts against the same deadline; a connection that
   * arrives after cancellation or exhaustion is handed straight back and the
   * caller is refused instead of starting a query it cannot finish.
   */
  async function checkout(options = {}) {
    assertLive(options, "connect");
    const waitMs = options.deadline ? Math.max(1, Math.min(connectTimeoutMs, options.deadline.remaining())) : connectTimeoutMs;
    let client;
    try {
      client = await connectBounded(pool, waitMs);
    } catch {
      throw failClosed("Cluster data source health store is unavailable", {
        category: "health-connect",
        phase: "connect"
      });
    }
    if (options.deadline) {
      try {
        assertLive(options, "connect");
      } catch (error) {
        // The borrow is real but the round is gone: hand it back and refuse.
        releaseQuietly(client);
        throw error;
      }
    }
    return client;
  }

  function mapQueryError(error, liveOptions, phase) {
    if (error instanceof KernelError) return error;
    // A deadline that fired mid-statement is a budget failure, not an
    // unexplained outage: report it as what it is.
    const roundGone = Boolean(
      liveOptions &&
        liveOptions.deadline &&
        typeof liveOptions.deadline.remaining === "function" &&
        !(liveOptions.deadline.remaining() > 0)
    );
    const exhausted =
      isUntrusted(error) ||
      (error && (error.deadlineLabel || error.name === "StageTimeoutError" || error.code === DEADLINE_CODE)) ||
      // The database cancelled the statement because of the budget armed for
      // this round; only a genuinely spent round is reported as its deadline.
      (error && error.code === PG_STATEMENT_CANCELLED && roundGone);
    if (exhausted || (liveOptions && liveOptions.deadlineAt && Date.now() >= liveOptions.deadlineAt)) {
      return new KernelError(
        CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
        `Data source health ${phase} exceeded its round deadline`,
        { retry: true }
      );
    }
    return failClosed("Cluster data source health store is unavailable", {
      category: "health-query",
      phase: "query"
    });
  }

  /**
   * The current version of one data source row, or `exists: false` when the row
   * is gone. Read before a probe so a later write can be refused when the
   * connection changed while the probe ran; the write re-checks under its own
   * row lock regardless.
   */
  async function readFingerprint(datasourceId, options = {}) {
    const id = assertDatasourceId(datasourceId);
    assertLive(options, "version read");
    const client = await checkout(options);
    try {
      // Re-check after the connection wait: the round may have ended while the
      // borrow was pending.
      assertLive(options, "version read");
      const budget = budgetWithin(options, statementTimeoutMs);
      if (budget <= 0) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          "Data source health version read exceeded its round deadline",
          { retry: true }
        );
      }
      const result = await queryBounded(client, readFingerprintSql, [id], budget);
      releaseQuietly(client);
      if (result.rows.length === 0) return { exists: false, fingerprint: null, datasourceStatus: null };
      return {
        exists: true,
        fingerprint: result.rows[0].fingerprint,
        datasourceStatus: result.rows[0].datasource_status ?? null
      };
    } catch (error) {
      if (isUntrusted(error)) destroyQuietly(client);
      else releaseQuietly(client);
      throw mapQueryError(error, options, "version read");
    }
  }

  /**
   * The next bounded page of probe candidates, ordered least-recently-checked
   * first. `hasMore` is derived from a real extra row, never from a guessed
   * total, and the caller's deadline/cancellation is honoured before the read.
   */
  async function nextCandidates(options = {}) {
    assertLive(options, "candidate read");
    const limit =
      options.limit === undefined
        ? DEFAULT_CANDIDATE_LIMIT
        : positiveInt(options.limit, "limit", MAX_CANDIDATE_LIMIT);
    const client = await checkout(options);
    try {
      assertLive(options, "candidate read");
      const budget = budgetWithin(options, statementTimeoutMs);
      if (budget <= 0) {
        throw new KernelError(
          CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
          "Data source health candidate read exceeded its round deadline",
          { retry: true }
        );
      }
      const result = await queryBounded(client, candidatesSql, [limit + 1], budget);
      releaseQuietly(client);
      const hasMore = result.rows.length > limit;
      const rows = (hasMore ? result.rows.slice(0, limit) : result.rows).map((row) => ({
        id: row.id,
        dialect: row.dialect ?? null,
        status: row.status ?? null
      }));
      return { rows, hasMore, limit };
    } catch (error) {
      if (isUntrusted(error)) destroyQuietly(client);
      else releaseQuietly(client);
      throw mapQueryError(error, options, "candidate read");
    }
  }

  /**
   * Record one probe result. Refused (`recorded: false`) when the data source
   * was changed, disabled or deleted before the write could take its row lock,
   * or when this run is no longer the current run of its job.
   */
  async function record(entry = {}, options = {}) {
    const datasourceId = assertDatasourceId(entry.datasourceId);
    const fingerprint = entry.fingerprint;
    if (typeof fingerprint !== "string" || fingerprint.length === 0) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "A health result requires the probe fingerprint");
    }
    const status = assertStatus(entry.status);
    const errorCategory = assertCategory(entry.errorCategory);
    const fenceJob = assertFenceJob(entry.fenceJob);
    const hasRunId = entry.runId !== undefined && entry.runId !== null;
    const runId = hasRunId
      ? nonNegativeInt(Number(entry.runId), "runId", Number.MAX_SAFE_INTEGER)
      : 0;
    if (fenceJob && !hasRunId) {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "A fenced health write requires the job run id");
    }
    const checkedBy =
      entry.checkedBy === undefined || entry.checkedBy === null ? null : String(entry.checkedBy).slice(0, 120);
    // The write shares the round's total budget and cancellation: a result that
    // can no longer be committed in time is refused rather than written late.
    assertLive(options, "result write");

    const client = await checkout(options);
    const deadlineError = () =>
      new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Data source health result write exceeded its round deadline", {
        retry: true
      });
    /**
     * One statement of the write transaction, always from the same monotonic
     * remainder.
     *
     * The client-side race alone cannot stop a statement that is blocked inside
     * PostgreSQL, and destroying the socket does not end it either: the
     * database keeps running it, and a ROLLBACK queued behind it would wait for
     * the ordinary statement timeout (review-199). So the session's
     * `statement_timeout` is armed transaction-locally - `set_config(..., true)`
     * - from that same remainder before each statement runs, which makes the
     * database cancel the blocked statement at the round deadline. Being local,
     * the budget is undone by COMMIT/ROLLBACK and never leaks into a later
     * coordination query on this pooled connection.
     */
    const exec = async (text, params) => {
      const left = budgetWithin(options, statementTimeoutMs);
      if (left <= 0) throw deadlineError();
      await queryBounded(
        client,
        "SELECT set_config('statement_timeout', $1, true)",
        [String(Math.max(1, Math.floor(left)))],
        left
      );
      return queryBounded(client, text, params, left);
    };
    // BEGIN is the one statement that cannot carry a transaction-local budget.
    const begin = () => {
      const left = budgetWithin(options, statementTimeoutMs);
      if (left <= 0) throw deadlineError();
      return queryBounded(client, "BEGIN", undefined, left);
    };
    try {
      assertLive(options, "result write");
      await begin();
    } catch (error) {
      // Nothing was written yet; the connection state is unknown after a
      // deadline, so it is destroyed rather than returned to the pool.
      destroyQuietly(client);
      throw mapQueryError(error, options, "result write");
    }

    try {
      assertLive(options, "result write");
      const locked = await exec(lockSourceSql, [datasourceId]);
      if (locked.rows.length === 0) {
        await exec("ROLLBACK", undefined);
        releaseQuietly(client);
        return { recorded: false, reason: "missing", datasourceId, status, runId };
      }
      if (locked.rows[0].fingerprint !== fingerprint) {
        await exec("ROLLBACK", undefined);
        releaseQuietly(client);
        return { recorded: false, reason: "changed", datasourceId, status, runId };
      }
      if (fenceJob) {
        assertLive(options, "result write");
        const job = await exec(lockJobSql, [fenceJob]);
        const jobRow = job.rows[0];
        const currentRunId = jobRow && jobRow.current_run_id !== null ? Number(jobRow.current_run_id) : null;
        // The write is only allowed while this exact run is still the current,
        // still-running run of the job. A finished, failed, superseded or
        // missing run is refused instead of being treated as a live lease.
        if (!jobRow || currentRunId !== runId || jobRow.last_status !== "running") {
          await exec("ROLLBACK", undefined);
          releaseQuietly(client);
          return { recorded: false, reason: "fenced", datasourceId, status, runId };
        }
      }
      // Re-check after every await: a cancelled or expired round must not write
      // even though its probe already finished.
      assertLive(options, "result write");
      const inserted = await exec(recordSql, [
        datasourceId,
        fingerprint,
        status,
        errorCategory,
        runId,
        checkedBy
      ]);
      if (inserted.rows.length === 0) {
        await exec("ROLLBACK", undefined);
        releaseQuietly(client);
        return { recorded: false, reason: "fenced", datasourceId, status, runId };
      }
      // The row is staged but not committed: if the round was cancelled or its
      // budget expired while the INSERT waited on a lock, it is withdrawn here
      // instead of being committed (review-188).
      assertLive(options, "commit");
      await exec("COMMIT", undefined);
      releaseQuietly(client);
      return { recorded: true, ...mapHealthRow(inserted.rows[0]) };
    } catch (error) {
      if (!isUntrusted(error)) {
        // A statement error left this transaction open; unwind it inside the
        // round's own remainder, never the ordinary statement budget.
        const rollbackBudget = budgetWithin(options, statementTimeoutMs);
        if (rollbackBudget > 0) {
          try {
            await queryBounded(client, "ROLLBACK", undefined, rollbackBudget);
          } catch {
            // The original failure is what matters.
          }
        }
      }
      // A connection whose statement exceeded the client-side deadline is still
      // executing server-side; the budget armed above makes the database cancel
      // it, and its transaction state is never reused.
      destroyQuietly(client);
      throw mapQueryError(error, options, "result write");
    }
  }

  async function get(datasourceId) {
    const id = assertDatasourceId(datasourceId);
    const client = await checkout();
    try {
      const result = await queryBounded(client, getSql, [id], statementTimeoutMs);
      releaseQuietly(client);
      return result.rows.length === 0 ? null : mapHealthView(result.rows[0], id);
    } catch (error) {
      if (isUntrusted(error)) destroyQuietly(client);
      else releaseQuietly(client);
      throw mapQueryError(error);
    }
  }

  async function list() {
    const client = await checkout();
    try {
      const result = await queryBounded(client, listSql, undefined, statementTimeoutMs);
      releaseQuietly(client);
      return result.rows.map((row) => mapHealthView(row));
    } catch (error) {
      if (isUntrusted(error)) destroyQuietly(client);
      else releaseQuietly(client);
      throw mapQueryError(error);
    }
  }

  return {
    get,
    list,
    nextCandidates,
    readFingerprint,
    record,
    schema,
    table: TABLE,
    timeouts: { connectTimeoutMs, statementTimeoutMs }
  };
}

module.exports = {
  TABLE,
  HEALTH_STATUSES,
  DISABLED_DATASOURCE_STATUSES,
  createHealthRoundDeadline,
  createDatasourceHealthStore
};
