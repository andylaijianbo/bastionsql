"use strict";

// Single-run job coordination on PostgreSQL session advisory locks
// (ADR-0027, review-16 K01/K03/K04).
//
// runOnce(name, handler) takes a session-level advisory lock for that job name
// on a dedicated connection and holds it until the handler has finished *and*
// the outcome has been committed. A second instance either skips the job
// ("locked") or, if the previous holder died, takes the lock over: PostgreSQL
// releases a session lock when its connection goes away.
//
// Fencing: the job row carries `current_run_id`. Starting a run writes the new
// run id inside one transaction (run row + job row together), finishing writes
// run row + job row together, and the job row is only updated while it still
// points at this run. A superseded run therefore records its own history but
// can never overwrite the state of the run that took over.
//
// Cancellation: the handler receives an AbortSignal plus the fencing run id.
// The signal aborts as soon as the lock connection errors or ends, and when
// shutdown gives up waiting. Handlers must be idempotent and may only perform
// external writes that can be fenced by the run id; an external effect already
// sent cannot be revoked by a network failure, and that is stated rather than
// promised away.
//
// Bounded resources: acquiring a connection, every statement and the shutdown
// wait all have configurable timeouts, a concurrency slot is reserved before
// any asynchronous work, and cross-schema installs hash the schema into the
// lock key so same-named jobs in another schema never skip each other.

const crypto = require("node:crypto");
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
  sanitizeErrorText,
  timeoutMs,
  toIso,
  toNumberOrNull
} = require("./shared");

const JOB_NAME_REGEX = /^[A-Za-z0-9._:-]+$/;
const MAX_JOB_NAME_LENGTH = 128;
const MAX_CONCURRENT = 64;
const MAX_HISTORY_LIMIT = 500;
// Job history pruning is bounded, but the bound has to cover a realistic
// operational window: the janitor keeps a month of runs.
const MAX_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_HISTORY_LIMIT = 20;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

const JOBS_TABLE = "cluster_jobs";
const RUNS_TABLE = "cluster_job_runs";
const LOCK_NAMESPACE = 0x4a4f4253; // "JOBS"

function assertJobName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_JOB_NAME_LENGTH || !JOB_NAME_REGEX.test(name)) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `A job name must match ${JOB_NAME_REGEX} and be at most ${MAX_JOB_NAME_LENGTH} characters`
    );
  }
  return name;
}

function hash32(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash & 0x7fffffff;
}

/**
 * Advisory lock keys (namespace, key) for one job in one schema.
 *
 * The schema is part of the hash so two installations that share a PostgreSQL
 * server but use different schemas never block each other's same-named jobs
 * (review-16 K04).
 */
function jobLockKeys(schema, name) {
  const schemaName = assertSchemaName(schema);
  if (typeof name !== "string" || name.length === 0) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "A job name is required to derive advisory lock keys");
  }
  const key = hash32(`job:${schemaName}:${name}`) || 1;
  return [LOCK_NAMESPACE, key];
}

function mapJobRow(row) {
  return {
    name: row.name,
    lastStatus: row.last_status ?? null,
    lastStartedAt: toIso(row.last_started_at),
    lastFinishedAt: toIso(row.last_finished_at),
    lastError: row.last_error ?? null,
    lastDurationMs: toNumberOrNull(row.last_duration_ms),
    runCount: Number(row.run_count ?? 0),
    failureCount: Number(row.failure_count ?? 0),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    nextRunAt: toIso(row.next_run_at),
    updatedAt: toIso(row.updated_at)
  };
}

function mapRunRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    startedAt: toIso(row.started_at),
    finishedAt: toIso(row.finished_at),
    status: row.status,
    error: row.error ?? null,
    durationMs: toNumberOrNull(row.duration_ms)
  };
}

const ERROR_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/**
 * Reduce a handler failure to a stable classification plus a sanitized detail
 * (review-25 K07). Operators get "what kind of failure" first; the free text is
 * only kept after URLs, bearer tokens and quoted/bare credential pairs have
 * been removed, and it is length-capped.
 */
function describeHandlerError(error, traceId) {
  const name =
    error && typeof error.name === "string" && ERROR_NAME_REGEX.test(error.name) ? error.name : "Error";
  const detail = sanitizeErrorText(error && error.message !== undefined ? error.message : error).trim();
  return {
    category: "handler-error",
    text: (detail
      ? `handler-error(${name}) trace=${traceId}: ${detail}`
      : `handler-error(${name}) trace=${traceId}`
    ).slice(0, 300)
  };
}

function createPgJobCoordinator(options = {}) {
  const pool = requirePool(options.pool, "cluster job coordinator");
  const schema = assertSchemaName(options.schema === undefined ? "public" : options.schema);
  const jobs = qualify(schema, JOBS_TABLE);
  const runs = qualify(schema, RUNS_TABLE);

  const statementTimeoutMs = timeoutMs(
    options.statementTimeoutMs,
    "statementTimeoutMs",
    DEFAULT_STATEMENT_TIMEOUT_MS
  );
  const connectTimeoutMs = timeoutMs(options.connectTimeoutMs, "connectTimeoutMs", DEFAULT_CONNECT_TIMEOUT_MS);
  const closeTimeoutMs = timeoutMs(options.closeTimeoutMs, "closeTimeoutMs", DEFAULT_CLOSE_TIMEOUT_MS);

  const configuredPoolMax =
    options.poolMax !== undefined
      ? positiveInt(options.poolMax, "poolMax", 10_000)
      : pool.options && Number.isInteger(pool.options.max)
        ? pool.options.max
        : null;
  const maxConcurrent =
    options.maxConcurrent === undefined ? 1 : positiveInt(options.maxConcurrent, "maxConcurrent", MAX_CONCURRENT);
  if (configuredPoolMax !== null && maxConcurrent > configuredPoolMax - 1) {
    throw new KernelError(
      CODES.SQLAPI_VALIDATION_FAILED,
      `maxConcurrent (${maxConcurrent}) must leave at least one connection of the pool (${configuredPoolMax}) for request traffic`
    );
  }

  // A pg Pool emits "error" for an idle client that fails; without a listener
  // that becomes an unhandled exception. Attach a no-op only when the caller
  // has none, so integrators can still install their own handler (review-16 K03).
  if (typeof pool.on === "function" && typeof pool.listenerCount === "function" && pool.listenerCount("error") === 0) {
    pool.on("error", () => {});
  }

  const startRunSql = `INSERT INTO ${runs} (name, started_at, status)
    VALUES ($1, clock_timestamp(), 'running')
    RETURNING id, started_at`;
  const startJobSql = `INSERT INTO ${jobs} (name, last_status, last_started_at, run_count, current_run_id, updated_at)
    VALUES ($1, 'running', clock_timestamp(), 1, $2, clock_timestamp())
    ON CONFLICT (name) DO UPDATE SET
      last_status = 'running',
      last_started_at = clock_timestamp(),
      run_count = ${jobs}.run_count + 1,
      current_run_id = $2,
      updated_at = clock_timestamp()
    RETURNING last_started_at, run_count, current_run_id`;
  const finishRunSql = `UPDATE ${runs}
    SET status = $2, finished_at = clock_timestamp(),
        duration_ms = (extract(epoch FROM (clock_timestamp() - started_at)) * 1000)::bigint,
        error = $3
    WHERE id = $1
    RETURNING started_at, finished_at, duration_ms`;
  const finishJobSql = `UPDATE ${jobs} SET
      last_status = $2,
      last_finished_at = clock_timestamp(),
      last_error = $3,
      last_duration_ms = (extract(epoch FROM (clock_timestamp() - last_started_at)) * 1000)::bigint,
      failure_count = CASE WHEN $2 = 'ok' THEN failure_count ELSE failure_count + 1 END,
      consecutive_failures = CASE WHEN $2 = 'ok' THEN 0 ELSE consecutive_failures + 1 END,
      next_run_at = CASE WHEN $5 THEN $4::timestamptz ELSE next_run_at END,
      current_run_id = NULL,
      updated_at = clock_timestamp()
    WHERE name = $1 AND current_run_id = $6`;

  const active = new Set();
  let shuttingDown = false;
  let closed = false;
  let lastAborted = false;
  let inFlightClose = null;

  async function withPoolClient(run) {
    const client = await connectBounded(pool, connectTimeoutMs);
    const query = (text, params) => queryBounded(client, text, params, statementTimeoutMs);
    let settled = false;
    try {
      await query(`SET statement_timeout = ${statementTimeoutMs}`);
      const result = await run({ client, query });
      releaseQuietly(client);
      settled = true;
      return result;
    } catch (error) {
      if (isUntrusted(error)) destroyQuietly(client);
      else releaseQuietly(client);
      settled = true;
      throw error;
    } finally {
      if (!settled) destroyQuietly(client);
    }
  }

  function detachListeners(record) {
    if (!record.listeners) return;
    const { client, onLockFailure } = record.listeners;
    try {
      client.removeListener("error", onLockFailure);
      client.removeListener("end", onLockFailure);
    } catch {
      // The connection is already gone; the server released the lock.
    }
    record.listeners = null;
  }

  function retire(record, resolveFinished, releaseArg) {
    detachListeners(record);
    const client = record.lockClient;
    record.lockClient = null;
    if (client) {
      if (releaseArg === undefined) releaseQuietly(client);
      else destroyQuietly(client);
    }
    active.delete(record);
    resolveFinished();
  }

  async function startRunOn(lockClient, jobName) {
    const exec = (text, params) => queryBounded(lockClient, text, params, statementTimeoutMs);
    await exec("BEGIN");
    try {
      await exec(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
      const run = await exec(startRunSql, [jobName]);
      const runId = Number(run.rows[0].id);
      await exec(startJobSql, [jobName, runId]);
      await exec("COMMIT");
      return { runId, startedAt: toIso(run.rows[0].started_at) };
    } catch (error) {
      try {
        await queryBounded(lockClient, "ROLLBACK", undefined, statementTimeoutMs);
      } catch {
        // The original failure is what matters.
      }
      throw error;
    }
  }

  async function commitOutcome(jobName, runId, status, message, runOptions) {
    const hasNextRunAt = runOptions.nextRunAt !== undefined;
    const nextRunAt = hasNextRunAt && runOptions.nextRunAt !== null ? toIso(runOptions.nextRunAt) : null;
    return withPoolClient(async ({ query }) => {
      await query("BEGIN");
      try {
        const finished = await query(finishRunSql, [runId, status, message]);
        const job = await query(finishJobSql, [jobName, status, message, nextRunAt, hasNextRunAt, runId]);
        await query("COMMIT");
        return {
          startedAt: toIso(finished.rows[0] && finished.rows[0].started_at),
          finishedAt: toIso(finished.rows[0] && finished.rows[0].finished_at),
          durationMs: toNumberOrNull(finished.rows[0] && finished.rows[0].duration_ms),
          superseded: job.rowCount === 0
        };
      } catch (error) {
        try {
          await query("ROLLBACK");
        } catch {
          // The original failure is what matters.
        }
        throw error;
      }
    });
  }

  /**
   * Best-effort correction for the narrow window in which the lock connection
   * died between committing the outcome and releasing the lock: the outcome is
   * downgraded to failed while the job row still points at this run. Failures
   * here are ignored on purpose - the primary result stays authoritative.
   */
  async function downgradeToLockLoss(jobName, runId) {
    const message = "job lock connection was lost before the run could be finalized";
    try {
      await withPoolClient(async ({ query }) => {
        await query("BEGIN");
        try {
          await query(
            `UPDATE ${runs} SET status = 'failed', error = $2, finished_at = COALESCE(finished_at, clock_timestamp())
             WHERE id = $1 AND status = 'ok'`,
            [runId, message]
          );
          await query(
            `UPDATE ${jobs} SET last_status = 'failed', last_error = $2, updated_at = clock_timestamp()
             WHERE name = $1 AND current_run_id = $3`,
            [jobName, message, runId]
          );
          await query("COMMIT");
        } catch (error) {
          await query("ROLLBACK").catch(() => {});
          throw error;
        }
      });
    } catch {
      // Best effort only.
    }
  }

  async function releaseLockSession(record, keys) {
    const client = record.lockClient;
    detachListeners(record);
    record.lockClient = null;
    if (!client) {
      // Shutdown already released (and destroyed) this connection.
      return { lockLost: true, lockError: null };
    }
    try {
      const result = await queryBounded(
        client,
        "SELECT pg_advisory_unlock($1, $2) AS unlocked",
        keys,
        statementTimeoutMs
      );
      const unlocked = Boolean(result.rows[0] && result.rows[0].unlocked === true);
      if (unlocked) {
        releaseQuietly(client);
        return { lockLost: record.lockLost, lockError: null };
      }
      const error = new Error("session advisory lock was not held at the end of the run");
      destroyQuietly(client);
      return { lockLost: true, lockError: error };
    } catch (error) {
      destroyQuietly(client);
      return { lockLost: true, lockError: error };
    }
  }

  async function executeRun(record, handler, runOptions, keys, resolveFinished) {
    const jobName = record.name;
    if (!record.lockClient || record.aborted) {
      // Shutdown or a lost connection retired this run before it could start.
      active.delete(record);
      resolveFinished();
      return {
        name: jobName,
        status: "failed",
        lockLost: true,
        cancelled: true,
        error: "run was cancelled before it started"
      };
    }
    let started;
    try {
      started = await startRunOn(record.lockClient, jobName);
      record.runId = started.runId;
    } catch {
      retire(record, resolveFinished, new Error("cluster job coordinator could not start the run"));
      throw failClosed(`Cluster job coordinator could not start job '${jobName}'`, {
        category: "job-start",
        phase: "start"
      });
    }

    // The start transaction can commit after close() already returned: the
    // promise resolves later, so cancellation is re-checked after this
    // asynchronous boundary before any handler runs (review-19 K05). The run is
    // recorded as failed so it is never left permanently "running".
    if (record.aborted || record.lockLost) {
      const message = `cancelled trace=${record.traceId}: run was cancelled before the handler started`;
      let committed = null;
      try {
        committed = await commitOutcome(jobName, started.runId, "failed", message, {});
      } catch {
        committed = null;
      }
      const unlock = await releaseLockSession(record, keys);
      active.delete(record);
      resolveFinished();
      return {
        name: jobName,
        runId: started.runId,
        status: "failed",
        cancelled: true,
        lockLost: Boolean(record.lockLost || unlock.lockLost),
        traceId: record.traceId,
        errorCategory: "cancelled",
        error: message,
        ...(committed
          ? {
              startedAt: committed.startedAt,
              finishedAt: committed.finishedAt,
              durationMs: committed.durationMs
            }
          : {})
      };
    }

    let handlerError = null;
    let result;
    try {
      result = await handler({
        name: jobName,
        runId: started.runId,
        keys,
        signal: record.controller.signal
      });
    } catch (error) {
      handlerError = error;
    }

    const cancelledBeforeCommit = Boolean(record.aborted || record.lockLost);
    const status = cancelledBeforeCommit || handlerError ? "failed" : "ok";
    const described = handlerError ? describeHandlerError(handlerError, record.traceId) : null;
    const message = record.lockLost
      ? `lock-lost trace=${record.traceId}: job lock connection was lost before the run could be finalized`
      : record.aborted
        ? `cancelled trace=${record.traceId}: run was cancelled while the coordinator was shutting down`
        : described
          ? described.text
          : null;
    const errorCategory = record.lockLost
      ? "lock-lost"
      : record.aborted
        ? "cancelled"
        : described
          ? described.category
          : null;

    let committed;
    try {
      // The outcome is committed while the session lock is still held, so no
      // newer run can be interleaved between the decision and the write.
      committed = await commitOutcome(jobName, started.runId, status, message, runOptions);
    } catch {
      retire(record, resolveFinished, new Error("cluster job coordinator could not persist the run"));
      throw failClosed(`Cluster job coordinator could not persist the result of job '${jobName}'`, {
        category: "job-finalize",
        phase: "finalize"
      });
    }

    const unlock = await releaseLockSession(record, keys);
    const lockLost = cancelledBeforeCommit || unlock.lockLost;
    let finalStatus = status;
    if (lockLost && status === "ok") {
      await downgradeToLockLoss(jobName, started.runId);
      finalStatus = "failed";
    }

    active.delete(record);
    resolveFinished();

    const outcome = {
      name: jobName,
      runId: started.runId,
      status: finalStatus === "ok" ? "ran" : "failed",
      lockLost,
      cancelled: Boolean(record.aborted),
      errorCategory,
      traceId: record.traceId,
      superseded: committed.superseded,
      startedAt: committed.startedAt,
      finishedAt: committed.finishedAt,
      durationMs: committed.durationMs
    };
    if (finalStatus === "ok") outcome.result = result;
    else
      outcome.error = lockLost
        ? `lock-lost trace=${record.traceId}: job lock connection was lost before the run could be finalized`
        : message;

    if (runOptions.throwOnError === true && handlerError) throw handlerError;
    return outcome;
  }

  async function runOnce(name, handler, runOptions = {}) {
    const jobName = assertJobName(name);
    if (typeof handler !== "function") {
      throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "runOnce requires a handler function");
    }
    if (shuttingDown) return { status: "skipped", reason: "shutdown", name: jobName };
    if (active.size >= maxConcurrent) return { status: "skipped", reason: "budget", name: jobName };

    const record = {
      name: jobName,
      lockClient: null,
      lockLost: false,
      listeners: null,
      traceId: crypto.randomBytes(4).toString("hex"),
      controller: new AbortController()
    };
    let resolveFinished;
    record.finished = new Promise((resolve) => {
      resolveFinished = resolve;
    });
    // Reservation happens before any await so same-tick callers share the budget.
    active.add(record);

    let client;
    try {
      client = await connectBounded(pool, connectTimeoutMs);
    } catch {
      active.delete(record);
      resolveFinished();
      throw failClosed(`Cluster job coordinator is unavailable; refusing to run job '${jobName}'`, {
        category: "job-connect",
        phase: "connect"
      });
    }
    // Re-check after the asynchronous boundary: a close that already returned
    // must never let this late connection take the lock or run the handler
    // (review-19 K05). The connection is destroyed, never returned idle.
    if (shuttingDown || record.aborted) {
      destroyQuietly(client);
      active.delete(record);
      resolveFinished();
      return { status: "skipped", reason: "shutdown", name: jobName };
    }
    record.lockClient = client;

    const onLockFailure = () => {
      record.lockLost = true;
      if (!record.controller.signal.aborted) {
        record.controller.abort(new Error("job lock connection lost"));
      }
    };
    const keys = jobLockKeys(schema, jobName);

    try {
      client.on("error", onLockFailure);
      client.on("end", onLockFailure);
      record.listeners = { client, onLockFailure };
      await queryBounded(client, `SET statement_timeout = ${statementTimeoutMs}`, undefined, statementTimeoutMs);
      const lock = await queryBounded(
        client,
        "SELECT pg_try_advisory_lock($1, $2) AS acquired, pg_backend_pid() AS pid",
        keys,
        statementTimeoutMs
      );
      if (!lock.rows[0] || lock.rows[0].acquired !== true) {
        retire(record, resolveFinished, undefined);
        return { status: "skipped", reason: "locked", name: jobName };
      }
    } catch {
      retire(record, resolveFinished, new Error("cluster job coordinator could not take the job lock"));
      throw failClosed(`Cluster job coordinator is unavailable; refusing to run job '${jobName}'`, {
        category: "job-lock",
        phase: "lock"
      });
    }

    return executeRun(record, handler, runOptions, keys, resolveFinished);
  }

  async function status(name) {
    try {
      if (name !== undefined) {
        const jobName = assertJobName(name);
        const rows = await withPoolClient((client) => client.query(`SELECT * FROM ${jobs} WHERE name = $1`, [jobName]));
        return rows.rows.length === 0 ? null : mapJobRow(rows.rows[0]);
      }
      const rows = await withPoolClient((client) => client.query(`SELECT * FROM ${jobs} ORDER BY name`));
      return rows.rows.map(mapJobRow);
    } catch (error) {
      if (error instanceof KernelError && error.code === CODES.SQLAPI_VALIDATION_FAILED) throw error;
      throw failClosed("Cluster job status is unavailable", { category: "job-status", phase: "status" });
    }
  }

  async function history(name, historyOptions = {}) {
    const jobName = assertJobName(name);
    const limit =
      historyOptions.limit === undefined
        ? DEFAULT_HISTORY_LIMIT
        : positiveInt(historyOptions.limit, "limit", MAX_HISTORY_LIMIT);
    try {
      const rows = await withPoolClient((client) =>
        client.query(
          `SELECT id, name, started_at, finished_at, status, error, duration_ms
           FROM ${runs} WHERE name = $1 ORDER BY id DESC LIMIT $2`,
          [jobName, limit]
        )
      );
      return rows.rows.map(mapRunRow);
    } catch {
      throw failClosed("Cluster job history is unavailable", { category: "job-history", phase: "history" });
    }
  }

  async function pruneHistory(pruneOptions = {}) {
    const olderThanMs = positiveInt(pruneOptions.olderThanMs, "olderThanMs", MAX_HISTORY_RETENTION_MS);
    try {
      const result = await withPoolClient((client) =>
        client.query(
          `DELETE FROM ${runs}
           WHERE finished_at IS NOT NULL
             AND finished_at < clock_timestamp() - make_interval(secs => $1::double precision / 1000)`,
          [olderThanMs]
        )
      );
      return { deleted: result.rowCount || 0 };
    } catch {
      throw failClosed("Cluster job history could not be pruned", { category: "job-prune", phase: "prune" });
    }
  }

  /**
   * Stop taking new work, wait for in-flight runs, then cancel and release the
   * runs that could not finish in time. Concurrent callers share one
   * completion and no connection is abandoned (review-16 K04).
   */
  async function close(closeOptions = {}) {
    if (inFlightClose) return inFlightClose;
    if (closed) return { closed: true, aborted: lastAborted, remaining: active.size };
    shuttingDown = true;
    const timeoutMsValue =
      closeOptions.timeoutMs === undefined
        ? closeTimeoutMs
        : nonNegativeInt(closeOptions.timeoutMs, "timeoutMs", 600_000);

    inFlightClose = (async () => {
      const waiters = [...active].map((record) => record.finished);
      if (waiters.length > 0) {
        let timer = null;
        const timedOut = await Promise.race([
          Promise.all(waiters).then(() => false),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(true), timeoutMsValue);
          })
        ]);
        clearTimeout(timer);
        if (timedOut) {
          lastAborted = true;
          for (const record of active) {
            record.aborted = true;
            if (!record.controller.signal.aborted) {
              record.controller.abort(new Error("cluster job coordinator is shutting down"));
            }
            const client = record.lockClient;
            record.lockClient = null;
            if (client) {
              try {
                client.release(true);
              } catch {
                // The server already released the advisory lock.
              }
            }
          }
        }
      }
      closed = true;
      return { closed: true, aborted: lastAborted, remaining: active.size };
    })();
    return inFlightClose.finally(() => {
      inFlightClose = null;
    });
  }

  function budget() {
    return {
      poolMax: configuredPoolMax,
      maxConcurrent,
      active: active.size,
      available: Math.max(0, maxConcurrent - active.size)
    };
  }

  return {
    budget,
    close,
    history,
    pruneHistory,
    runOnce,
    schema,
    status,
    timeouts: { connectTimeoutMs, statementTimeoutMs, closeTimeoutMs }
  };
}

module.exports = {
  JOBS_TABLE,
  RUNS_TABLE,
  createPgJobCoordinator,
  jobLockKeys
};
