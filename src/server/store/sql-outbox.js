"use strict";

// SQL-backed notification outbox, shared by the SQLite and PostgreSQL stores
// (review-06 §3). The outbox is a durable queue with an idempotency key, bounded
// attempts, exponential back-off and an explicit dead-letter state. Delivery is
// attempted by exactly one instance at a time (the job coordinator holds the
// lock), so no row needs to be claimed atomically.

const { CODES, KernelError } = require("../../kernel/errors");

const MAX_LIST_LIMIT = 500;
const MAX_DUE_LIMIT = 200;

function boundedLimit(value, fallback, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `limit must be an integer between 1 and ${max}`);
  }
  return value;
}

function rowToRecord(row, parseJson) {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    kind: row.kind,
    channel: row.channel,
    destination: row.destination,
    payload: parseJson(row.payload),
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAtMs: Number(row.next_attempt_at_ms),
    lastError: row.last_error === undefined ? null : row.last_error,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    deliveredAtMs: row.delivered_at_ms === null || row.delivered_at_ms === undefined ? null : Number(row.delivered_at_ms)
  };
}

/**
 * @param {object} options
 * @param {(sql: string, params: any[]) => Promise<any[]>} options.query
 * @param {(index: number) => string} options.ph
 * @param {(value: any) => any} options.parseJson
 * @param {(fn: Function) => Promise<any>} options.tx
 * @param {(name: string) => string} options.table
 */
function createSqlOutbox(options) {
  const { query, ph, parseJson, table } = options;
  const N = table("notifications");

  return {
    async enqueue(record) {
      const rows = await query(
        `INSERT INTO ${N} (id, idempotency_key, kind, channel, destination, payload, status, attempts, max_attempts, next_attempt_at_ms, last_error, created_at_ms, updated_at_ms, delivered_at_ms)
         VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)}, ${ph(10)}, ${ph(11)}, ${ph(12)}, ${ph(13)}, ${ph(14)})
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [
          record.id,
          record.idempotencyKey,
          record.kind,
          record.channel,
          record.destination === undefined ? null : record.destination,
          JSON.stringify(record.payload === undefined ? null : record.payload),
          record.status || "pending",
          Number(record.attempts || 0),
          Number(record.maxAttempts),
          Number(record.nextAttemptAtMs),
          record.lastError === undefined ? null : record.lastError,
          Number(record.createdAtMs),
          Number(record.createdAtMs),
          null
        ]
      );
      return { created: rows.length > 0, id: rows.length > 0 ? rows[0].id : null };
    },

    async due({ nowMs, limit } = {}) {
      const max = boundedLimit(limit, 50, MAX_DUE_LIMIT);
      const rows = await query(
        `SELECT * FROM ${N} WHERE status = ${ph(1)} AND next_attempt_at_ms <= ${ph(2)} ORDER BY next_attempt_at_ms ASC LIMIT ${ph(3)}`,
        ["pending", Number(nowMs), max]
      );
      return rows.map((row) => rowToRecord(row, parseJson));
    },

    async markDelivered({ id, atMs }) {
      const rows = await query(
        `UPDATE ${N} SET status = ${ph(1)}, delivered_at_ms = ${ph(2)}, updated_at_ms = ${ph(3)} WHERE id = ${ph(4)} RETURNING *`,
        ["delivered", Number(atMs), Number(atMs), id]
      );
      return rows.length > 0 ? rowToRecord(rows[0], parseJson) : null;
    },

    async markFailed({ id, atMs, errorCode, nextAttemptAtMs, attempts, maxAttempts }) {
      const dead = Number(attempts) >= Number(maxAttempts);
      const rows = await query(
        `UPDATE ${N} SET status = ${ph(1)}, attempts = ${ph(2)}, next_attempt_at_ms = ${ph(3)}, last_error = ${ph(4)}, updated_at_ms = ${ph(5)} WHERE id = ${ph(6)} RETURNING *`,
        [dead ? "dead" : "pending", Number(attempts), Number(nextAttemptAtMs), errorCode || "error", Number(atMs), id]
      );
      return rows.length > 0 ? rowToRecord(rows[0], parseJson) : null;
    },

    async list(filter = {}) {
      const max = boundedLimit(filter.limit, 50, MAX_LIST_LIMIT);
      const params = [];
      let where = "";
      if (filter.status) {
        where = ` WHERE status = ${ph(params.length + 1)}`;
        params.push(filter.status);
      }
      const limitPlaceholder = ph(params.length + 1);
      params.push(max);
      const rows = await query(`SELECT * FROM ${N}${where} ORDER BY created_at_ms DESC, id DESC LIMIT ${limitPlaceholder}`, params);
      return rows.map((row) => rowToRecord(row, parseJson));
    },

    async stats() {
      const rows = await query(`SELECT status, COUNT(*) AS count FROM ${N} GROUP BY status`);
      const byStatus = {};
      for (const row of rows) byStatus[row.status] = Number(row.count);
      return { byStatus, total: Object.values(byStatus).reduce((sum, value) => sum + value, 0) };
    }
  };
}

module.exports = { createSqlOutbox, MAX_LIST_LIMIT, MAX_DUE_LIMIT };
