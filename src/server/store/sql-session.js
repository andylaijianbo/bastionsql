"use strict";

// SQL-backed Sessions and OneTimeStore namespaces, shared by the SQLite and
// PostgreSQL stores (review-05 §2, review-50). The two dialects differ only in
// placeholder style, the JSON parameter cast and the commit-clock expression;
// every rule below is otherwise identical, so the two real stores cannot drift
// apart. The method set and semantics match the contract documented in
// src/server/auth/session/REPOSITORY-CONTRACT.md.
//
// Condition evaluation and every read-modify-write run inside ONE database
// transaction and compare deadlines against the database clock at commit time,
// so a queued transaction can never renew, consume or approve something that
// expired while it waited.

const { CODES, KernelError } = require("../../kernel/errors");

const MAX_PRUNE_LIMIT = 5000;
const CLOCK_MS_ALIAS = "dataapi_clock_ms";

function pruneLimit(value) {
  if (value === undefined || value === null) return 100;
  if (!Number.isInteger(value) || value <= 0 || value > MAX_PRUNE_LIMIT) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "prune limit must be an integer between 1 and " + MAX_PRUNE_LIMIT);
  }
  return value;
}

function parseMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function finiteMs(value, field) {
  const ms = parseMs(value);
  if (ms === null) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, field + " must be a valid ISO-8601 timestamp");
  }
  return ms;
}

// The login-flow scope key is `providerId + "\u0000" + tenant`. A raw NUL byte
// is not a legal PostgreSQL text parameter, so the scope column stores the
// JSON-quoted form of the key. The mapping is deterministic and injective, and
// it is applied on both the write and the query side so equality is preserved.
function encodeScope(value) {
  if (value === undefined || value === null) return null;
  return JSON.stringify(String(value));
}

function conditionsHold(record, conditions, at) {
  if (!conditions) return true;
  if (conditions.status !== undefined && record.status !== conditions.status) return false;
  if (conditions.notExpired === true && record.expiresAt !== undefined && at >= Date.parse(record.expiresAt)) return false;
  if (conditions.attemptsBelow !== undefined && Number(record.attempts || 0) >= conditions.attemptsBelow) return false;
  if (conditions.pollsBelow !== undefined && Number(record.polls || 0) >= conditions.pollsBelow) return false;
  if (conditions.pollReadyAt !== undefined && record.nextPollAt !== undefined && at < Date.parse(record.nextPollAt)) return false;
  if (conditions.bindingEquals !== undefined && record.clientBinding !== conditions.bindingEquals) return false;
  if (conditions.purposeEquals !== undefined && record.purpose !== conditions.purposeEquals) return false;
  return true;
}

/**
 * @param {object} options
 * @param {(fn: Function) => Promise<any>} options.tx  Run fn inside a transaction (nested-aware).
 * @param {(sql: string, params: any[]) => Promise<any[]>} options.query  Run one statement, returning rows.
 * @param {(index: number) => string} options.ph  Placeholder for the 1-based parameter index.
 * @param {(index: number) => string} options.jsonParam  Placeholder that casts to the JSON column type.
 * @param {string} options.clock  SQL expression evaluating to epoch milliseconds.
 * @param {(value: any) => any} options.parseJson  Decode the stored JSON payload.
 * @param {(name: string) => string} options.table  Qualify a table for the store's schema.
 * @param {string} options.clockText  SQL expression evaluating to the current timestamp in the same text/typed form as the session deadline columns.
 */
function createSqlSessionNamespaces(options) {
  const { tx, query, ph, jsonParam, clock, clockText, parseJson, table } = options;
  const S = table("sessions");
  const O = table("one_time_records");

  async function dbNowMs() {
    const rows = await query(`SELECT ${clock} AS ${CLOCK_MS_ALIAS}`, []);
    const value = rows && rows.length > 0 ? rows[0][CLOCK_MS_ALIAS] : null;
    const ms = Number(value);
    return Number.isFinite(ms) ? ms : Date.now();
  }

  function toParam(record) {
    return {
      scope: encodeScope(record.scope),
      purpose: record.purpose === undefined ? null : record.purpose,
      status: record.status === undefined ? null : record.status,
      binding: record.clientBinding === undefined ? null : record.clientBinding,
      expiresAtMs: finiteMs(record.expiresAt, "record.expiresAt"),
      polls: Number(record.polls || 0),
      attempts: Number(record.attempts || 0),
      nextPollAtMs: record.nextPollAt === undefined || record.nextPollAt === null ? null : finiteMs(record.nextPollAt, "record.nextPollAt"),
      consumedAtMs: record.consumedAt ? finiteMs(record.consumedAt, "record.consumedAt") : null
    };
  }

  function decodeRecord(row) {
    const record = parseJson(row.data);
    if (row.consumed_at_ms !== null && row.consumed_at_ms !== undefined) {
      record.consumedAt = new Date(Number(row.consumed_at_ms)).toISOString();
    }
    return record;
  }

  // ----- sessions -----

  const sessions = {
    async create(record) {
      return tx(async () => {
        const rows = await query(
          `INSERT INTO ${S} (id, token_hash, csrf_token_hash, account_id, issued_at, idle_expires_at, absolute_expires_at, revoked_at, consumed_at, revision)
           VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)}, ${ph(10)})
           RETURNING *`,
          [
            record.id,
            record.tokenHash,
            record.csrfTokenHash,
            record.accountId,
            record.issuedAt,
            record.idleExpiresAt,
            record.absoluteExpiresAt,
            record.revokedAt === undefined ? null : record.revokedAt,
            record.consumedAt === undefined ? null : record.consumedAt,
            Number.isInteger(record.revision) ? record.revision : 0
          ]
        );
        return toSession(rows[0]);
      });
    },

    async getByTokenHash(tokenHash) {
      const rows = await query(`SELECT * FROM ${S} WHERE token_hash = ${ph(1)}`, [tokenHash]);
      return rows.length > 0 ? toSession(rows[0]) : null;
    },

    async getById(id) {
      const rows = await query(`SELECT * FROM ${S} WHERE id = ${ph(1)}`, [id]);
      return rows.length > 0 ? toSession(rows[0]) : null;
    },

    async renew({ id, expectedRevision, idleExpiresAt, csrfTokenHash, now }) {
      return tx(async () => {
        if (parseMs(now) === null) return null;
        const rows = await query(
          `UPDATE ${S}
             SET idle_expires_at = ${ph(1)},
                 csrf_token_hash = COALESCE(${ph(2)}, csrf_token_hash),
                 revision = revision + 1
           WHERE id = ${ph(3)}
             AND revision = ${ph(4)}
             AND revoked_at IS NULL
             AND consumed_at IS NULL
             AND idle_expires_at > ${clockText}
             AND absolute_expires_at > ${clockText}
             AND ${ph(5)} <= absolute_expires_at
           RETURNING *`,
          [idleExpiresAt, csrfTokenHash === undefined ? null : csrfTokenHash, id, expectedRevision, idleExpiresAt]
        );
        return rows.length > 0 ? toSession(rows[0]) : null;
      });
    },

    async revoke({ id, at }) {
      const rows = await query(
        `UPDATE ${S} SET revoked_at = ${ph(1)}, revision = revision + 1 WHERE id = ${ph(2)} AND revoked_at IS NULL RETURNING id`,
        [at, id]
      );
      return rows.length > 0;
    },

    async revokeByAccount({ accountId, at }) {
      const rows = await query(
        `UPDATE ${S} SET revoked_at = ${ph(1)}, revision = revision + 1 WHERE account_id = ${ph(2)} AND revoked_at IS NULL RETURNING id`,
        [at, accountId]
      );
      return rows.length;
    },

    async consumeOnce({ id, now }) {
      return tx(async () => {
        const at = parseMs(now);
        if (at === null) return null;
        const rows = await query(
          `UPDATE ${S}
             SET consumed_at = ${ph(1)}, revision = revision + 1
           WHERE id = ${ph(2)} AND consumed_at IS NULL AND revoked_at IS NULL AND absolute_expires_at > ${clockText}
           RETURNING *`,
          [new Date(at).toISOString(), id]
        );
        return rows.length > 0 ? toSession(rows[0]) : null;
      });
    },

    async pruneExpired({ now, limit }) {
      const max = pruneLimit(limit);
      return tx(async () => {
        void now;
        const rows = await query(
          `SELECT id FROM ${S}
            WHERE absolute_expires_at <= ${clockText}
               OR (revoked_at IS NOT NULL AND idle_expires_at <= ${clockText})
               OR (consumed_at IS NOT NULL AND idle_expires_at <= ${clockText})
            LIMIT ${ph(1)}`,
          [max]
        );
        for (const row of rows) {
          await query(`DELETE FROM ${S} WHERE id = ${ph(1)}`, [row.id]);
        }
        return rows.length;
      });
    }
  };

  function toSession(row) {
    return {
      id: row.id,
      tokenHash: row.token_hash,
      csrfTokenHash: row.csrf_token_hash,
      accountId: row.account_id,
      issuedAt: isoOf(row.issued_at),
      idleExpiresAt: isoOf(row.idle_expires_at),
      absoluteExpiresAt: isoOf(row.absolute_expires_at),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : isoOf(row.revoked_at),
      consumedAt: row.consumed_at === null || row.consumed_at === undefined ? null : isoOf(row.consumed_at),
      revision: Number(row.revision)
    };
  }

  function isoOf(value) {
    if (value === null || value === undefined) return value;
    if (value instanceof Date) return value.toISOString();
    const ms = parseMs(value);
    return ms === null ? String(value) : new Date(ms).toISOString();
  }

  // ----- one-time flow records -----

  const ONE_TIME_COLUMNS = "kind, digest, scope, purpose, status, binding, expires_at_ms, consumed_at_ms, polls, attempts, next_poll_at_ms, data, created_at_ms";

  async function insertOneTime(kind, digest, record, createdAtMs) {
    const p = toParam(record);
    const rows = await query(
      `INSERT INTO ${O} (${ONE_TIME_COLUMNS})
       VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)}, ${ph(8)}, ${ph(9)}, ${ph(10)}, ${ph(11)}, ${jsonParam(12)}, ${ph(13)})
       RETURNING kind`,
      [
        kind,
        digest,
        p.scope,
        p.purpose,
        p.status,
        p.binding,
        p.expiresAtMs,
        p.consumedAtMs,
        p.polls,
        p.attempts,
        p.nextPollAtMs,
        JSON.stringify(record),
        createdAtMs
      ]
    );
    return rows.length > 0;
  }

  async function writeOneTime(kind, digest, record, scope, createdAtMs) {
    const p = toParam(record);
    await query(
      `UPDATE ${O}
          SET scope = ${ph(1)}, purpose = ${ph(2)}, status = ${ph(3)}, binding = ${ph(4)},
              expires_at_ms = ${ph(5)}, consumed_at_ms = ${ph(6)}, polls = ${ph(7)}, attempts = ${ph(8)},
              next_poll_at_ms = ${ph(9)}, data = ${jsonParam(10)}
        WHERE kind = ${ph(11)} AND digest = ${ph(12)}`,
      [
        scope === undefined ? null : scope,
        p.purpose,
        p.status,
        p.binding,
        p.expiresAtMs,
        p.consumedAtMs,
        p.polls,
        p.attempts,
        p.nextPollAtMs,
        JSON.stringify(record),
        kind,
        digest
      ]
    );
    void createdAtMs;
  }

  async function countLive(kind, scope, atMs) {
    const params = [kind, atMs];
    let sql = `SELECT COUNT(*) AS count FROM ${O} WHERE kind = ${ph(1)} AND consumed_at_ms IS NULL AND expires_at_ms > ${ph(2)}`;
    if (scope !== undefined && scope !== null) {
      sql += ` AND scope = ${ph(3)}`;
      params.push(encodeScope(scope));
    }
    const rows = await query(sql, params);
    return Number(rows[0].count);
  }

  const oneTime = {
    async put({ kind, digest, record, now, overwriteExpired }) {
      return tx(async () => {
        const commitMs = await dbNowMs();
        void now;
        const stored = { status: "pending", attempts: 0, polls: 0, consumedAt: null, ...record };
        const existing = await query(`SELECT * FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
        if (existing.length > 0) {
          const expired = Number(existing[0].expires_at_ms) <= commitMs;
          if (!(overwriteExpired === true && expired)) return { created: false };
          await query(`DELETE FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
        }
        const created = await insertOneTime(kind, digest, stored, commitMs);
        return { created };
      });
    },

    async putBounded({ kind, digest, record, now, scope, maxLive, maxTotal }) {
      return tx(async () => {
        const commitMs = await dbNowMs();
        void now;
        const existing = await query(`SELECT expires_at_ms FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
        if (existing.length > 0) {
          if (Number(existing[0].expires_at_ms) > commitMs) return { created: false, reason: "exists" };
          await query(`DELETE FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
        }
        if (maxLive !== undefined && maxLive !== null) {
          const live = await countLive(kind, scope, commitMs);
          if (live >= maxLive) return { created: false, reason: scope ? "scope-capacity" : "capacity" };
        }
        if (maxTotal !== undefined && maxTotal !== null) {
          const total = await countLive(kind, undefined, commitMs);
          if (total >= maxTotal) return { created: false, reason: "total-capacity" };
        }
        const stored = { status: "pending", attempts: 0, polls: 0, consumedAt: null, ...record };
        const created = await insertOneTime(kind, digest, stored, commitMs);
        if (created && scope !== undefined && scope !== null) {
          await query(`UPDATE ${O} SET scope = ${ph(1)} WHERE kind = ${ph(2)} AND digest = ${ph(3)}`, [
            encodeScope(scope),
            kind,
            digest
          ]);
        }
        return { created };
      });
    },

    async putBatch({ entries }) {
      return tx(async () => {
        const commitMs = await dbNowMs();
        const prepared = [];
        for (const [index, entry] of entries.entries()) {
          const existing = await query(`SELECT expires_at_ms FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [
            entry.kind,
            entry.digest
          ]);
          if (existing.length > 0 && Number(existing[0].expires_at_ms) > commitMs) {
            return { created: false, reason: "exists", index };
          }
          if (existing.length > 0) {
            await query(`DELETE FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [entry.kind, entry.digest]);
          }
          if (entry.maxLive !== undefined && entry.maxLive !== null) {
            const live = await countLive(entry.kind, entry.scope, commitMs);
            if (live >= entry.maxLive) {
              return { created: false, reason: entry.scope ? "scope-capacity" : "capacity", index };
            }
          }
          if (entry.maxTotal !== undefined && entry.maxTotal !== null) {
            const total = await countLive(entry.kind, undefined, commitMs);
            if (total >= entry.maxTotal) return { created: false, reason: "total-capacity", index };
          }
          prepared.push(entry);
        }
        for (const entry of prepared) {
          const stored = { status: "pending", attempts: 0, polls: 0, consumedAt: null, ...entry.record };
          await insertOneTime(entry.kind, entry.digest, stored, commitMs);
          if (entry.scope !== undefined && entry.scope !== null) {
            await query(`UPDATE ${O} SET scope = ${ph(1)} WHERE kind = ${ph(2)} AND digest = ${ph(3)}`, [
              encodeScope(entry.scope),
              entry.kind,
              entry.digest
            ]);
          }
        }
        return { created: true };
      });
    },

    async get({ kind, digest }) {
      const rows = await query(`SELECT data, consumed_at_ms FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
      return rows.length > 0 ? decodeRecord(rows[0]) : null;
    },

    async update({ kind, digest, now, conditions, patch }) {
      return tx(async () => {
        const rows = await query(`SELECT * FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
        if (rows.length === 0) return null;
        const at = await dbNowMs();
        void now;
        const record = decodeRecord(rows[0]);
        if (!conditionsHold(record, conditions, at)) return null;
        const updated = { ...record, ...(patch || {}) };
        await writeOneTime(kind, digest, updated, rows[0].scope, at);
        return updated;
      });
    },

    async consume({ kind, digest, now, conditions }) {
      return tx(async () => {
        const rows = await query(`SELECT * FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
        if (rows.length === 0) return null;
        const record = decodeRecord(rows[0]);
        if (record.consumedAt) return null;
        const at = await dbNowMs();
        void now;
        if (!conditionsHold(record, conditions, at)) return null;
        const updated = { ...record, consumedAt: new Date(at).toISOString() };
        await writeOneTime(kind, digest, updated, rows[0].scope, at);
        return updated;
      });
    },

    async bump({ kind, digest, now, ttlMs, max, maxBuckets, patch }) {
      return tx(async () => {
        const at = await dbNowMs();
        void now;
        const rows = await query(`SELECT * FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
        let record = rows.length > 0 ? decodeRecord(rows[0]) : null;
        let scope = rows.length > 0 ? rows[0].scope : null;
        if (record && Number(rows[0].expires_at_ms) <= at) {
          await query(`DELETE FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
          record = null;
        }
        if (!record) {
          if (maxBuckets !== undefined && maxBuckets !== null) {
            const live = await countLive(kind, undefined, at);
            if (live >= maxBuckets) return { count: 0, allowed: false, reason: "bucket-capacity" };
          }
          const created = {
            kind,
            digest,
            status: "active",
            attempts: 1,
            polls: 0,
            consumedAt: null,
            expiresAt: new Date(at + ttlMs).toISOString(),
            ...(patch || {})
          };
          await query(`DELETE FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [kind, digest]);
          await insertOneTime(kind, digest, created, at);
          return { count: created.attempts, allowed: true, record: created };
        }
        if (Number(record.attempts || 0) >= max) {
          return { count: Number(record.attempts || 0), allowed: false, record };
        }
        const updated = { ...record, attempts: Number(record.attempts || 0) + 1 };
        await writeOneTime(kind, digest, updated, scope, at);
        return { count: updated.attempts, allowed: true, record: updated };
      });
    },

    async count({ kind, now }) {
      return tx(async () => {
        const at = await dbNowMs();
        void now;
        return countLive(kind, undefined, at);
      });
    },

    async prune({ kind, now, limit }) {
      const max = pruneLimit(limit);
      return tx(async () => {
        void now;
        // Placeholders are numbered in the order they appear in the SQL text:
        // SQLite's `?` binds positionally, so the predicate must be built
        // before the trailing LIMIT placeholder is assigned.
        const params = [];
        let predicate = `expires_at_ms <= ${clock} OR consumed_at_ms IS NOT NULL`;
        if (kind !== undefined && kind !== null) {
          predicate += ` AND kind = ${ph(params.length + 1)}`;
          params.push(kind);
        }
        const limitPlaceholder = ph(params.length + 1);
        params.push(max);
        const rows = await query(`SELECT kind, digest FROM ${O} WHERE ${predicate} LIMIT ${limitPlaceholder}`, params);
        for (const row of rows) {
          await query(`DELETE FROM ${O} WHERE kind = ${ph(1)} AND digest = ${ph(2)}`, [row.kind, row.digest]);
        }
        return rows.length;
      });
    }
  };

  return { sessions, oneTime };
}

module.exports = { createSqlSessionNamespaces };
