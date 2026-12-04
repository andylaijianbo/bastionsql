"use strict";

// In-memory Sessions and OneTimeStore namespaces (review-05 §2, review-50).
//
// These implement the exact method set and semantics documented in
// src/server/auth/session/REPOSITORY-CONTRACT.md. Every read-modify-write runs
// inside the store's single serialized `mutate`, so two
// concurrent callers can never both win a compare-and-set, a one-time consume
// or a bounded capacity reservation. The memory store is single-instance by
// definition, so there is no cross-process claim here.

const { CODES, KernelError } = require("../../kernel/errors");

const MAX_PRUNE_LIMIT = 5000;

function keyOf(kind, digest) {
  return kind + "\u0000" + digest;
}

// The contract passes epoch milliseconds for `now` and ISO-8601 strings for
// `at` and deadline fields, so both forms are accepted.
function parseMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isoOf(value) {
  if (typeof value === "string") return value;
  const ms = parseMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function cloneRecord(record) {
  return record === null || record === undefined ? record : structuredClone(record);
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

function isExpired(record, at) {
  return record.expiresAt !== undefined && at !== null && at >= Date.parse(record.expiresAt);
}

function isLive(record, at) {
  return Boolean(record) && !record.consumedAt && !isExpired(record, at);
}

function pruneLimit(value) {
  if (value === undefined || value === null) return 100;
  if (!Number.isInteger(value) || value <= 0 || value > MAX_PRUNE_LIMIT) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "prune limit must be an integer between 1 and " + MAX_PRUNE_LIMIT);
  }
  return value;
}

function seedOneTime(record) {
  return { status: "pending", attempts: 0, polls: 0, consumedAt: null, ...cloneRecord(record) };
}

function createMemorySessionNamespaces({ getState, mutate }) {
  const sessionsMap = () => {
    const state = getState();
    return state.sessions || (state.sessions = new Map());
  };
  const oneTimeMap = () => {
    const state = getState();
    return state.oneTime || (state.oneTime = new Map());
  };

  const sessions = {
    async create(record) {
      return mutate((state) => {
        const map = state.sessions || (state.sessions = new Map());
        for (const existing of map.values()) {
          if (existing.tokenHash === record.tokenHash) {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Session token already exists");
          }
        }
        if (map.has(record.id)) {
          throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Session '" + record.id + "' already exists");
        }
        const stored = { revision: 0, revokedAt: null, consumedAt: null, ...cloneRecord(record) };
        map.set(stored.id, stored);
        return cloneRecord(stored);
      });
    },

    async getByTokenHash(tokenHash) {
      for (const record of sessionsMap().values()) {
        if (record.tokenHash === tokenHash) return cloneRecord(record);
      }
      return null;
    },

    async getById(id) {
      return cloneRecord(sessionsMap().get(id) || null);
    },

    async renew({ id, expectedRevision, idleExpiresAt, csrfTokenHash, now }) {
      return mutate((state) => {
        const map = state.sessions || (state.sessions = new Map());
        const at = parseMs(now);
        const record = map.get(id);
        if (!record || at === null) return null;
        if (record.revision !== expectedRevision) return null;
        if (record.revokedAt || record.consumedAt) return null;
        if (Date.parse(record.idleExpiresAt) <= at || Date.parse(record.absoluteExpiresAt) <= at) return null;
        if (Date.parse(idleExpiresAt) > Date.parse(record.absoluteExpiresAt)) return null;
        const updated = {
          ...record,
          idleExpiresAt,
          revision: record.revision + 1,
          csrfTokenHash: csrfTokenHash === undefined ? record.csrfTokenHash : csrfTokenHash
        };
        map.set(id, updated);
        return cloneRecord(updated);
      });
    },

    async revoke({ id, at }) {
      return mutate((state) => {
        const map = state.sessions || (state.sessions = new Map());
        const record = map.get(id);
        if (!record || record.revokedAt) return false;
        map.set(id, { ...record, revokedAt: at, revision: record.revision + 1 });
        return true;
      });
    },

    async revokeByAccount({ accountId, at }) {
      return mutate((state) => {
        const map = state.sessions || (state.sessions = new Map());
        let count = 0;
        for (const [id, record] of map) {
          if (record.accountId !== accountId || record.revokedAt) continue;
          map.set(id, { ...record, revokedAt: at, revision: record.revision + 1 });
          count += 1;
        }
        return count;
      });
    },

    async consumeOnce({ id, now }) {
      return mutate((state) => {
        const map = state.sessions || (state.sessions = new Map());
        const at = parseMs(now);
        const record = map.get(id);
        if (!record || record.consumedAt || record.revokedAt || at === null) return null;
        if (at >= Date.parse(record.absoluteExpiresAt)) return null;
        const updated = { ...record, consumedAt: new Date(at).toISOString(), revision: record.revision + 1 };
        map.set(id, updated);
        return cloneRecord(updated);
      });
    },

    async pruneExpired({ now, limit }) {
      const max = pruneLimit(limit);
      const at = parseMs(now);
      return mutate((state) => {
        const map = state.sessions || (state.sessions = new Map());
        let removed = 0;
        for (const [id, record] of map) {
          if (removed >= max) break;
          if (at === null) continue;
          const absolute = Date.parse(record.absoluteExpiresAt);
          const idle = Date.parse(record.idleExpiresAt);
          const dead = at >= absolute || (record.revokedAt && at >= idle) || (record.consumedAt && at >= idle);
          if (dead) {
            map.delete(id);
            removed += 1;
          }
        }
        return removed;
      });
    }
  };

  function liveStats(map, kind, scope, at) {
    let scoped = 0;
    let total = 0;
    for (const record of map.values()) {
      if (record.kind !== kind) continue;
      if (!isLive(record, at)) continue;
      total += 1;
      if (scope !== undefined && record.scope === scope) scoped += 1;
    }
    return { scoped, total };
  }

  function capacityDecision(map, entry, at) {
    if (entry.maxLive === undefined && entry.maxTotal === undefined) return null;
    const { scoped, total } = liveStats(map, entry.kind, entry.scope, at);
    if (entry.maxLive !== undefined && entry.scope !== undefined && scoped >= entry.maxLive) return "scope-capacity";
    if (entry.maxLive !== undefined && entry.scope === undefined && total >= entry.maxLive) return "capacity";
    if (entry.maxTotal !== undefined && total >= entry.maxTotal) return "total-capacity";
    return null;
  }

  const oneTime = {
    async put({ kind, digest, record, now, overwriteExpired }) {
      return mutate((state) => {
        const map = state.oneTime || (state.oneTime = new Map());
        const key = keyOf(kind, digest);
        const at = parseMs(now);
        const existing = map.get(key);
        if (existing) {
          const expired = overwriteExpired === true && isExpired(existing.record, at);
          if (!expired) return { created: false };
        }
        map.set(key, { kind, digest, scope: null, record: seedOneTime(record) });
        return { created: true };
      });
    },

    async putBounded({ kind, digest, record, now, scope, maxLive, maxTotal }) {
      return mutate((state) => {
        const map = state.oneTime || (state.oneTime = new Map());
        const key = keyOf(kind, digest);
        const at = parseMs(now);
        const existing = map.get(key);
        if (existing) {
          if (!isExpired(existing.record, at)) return { created: false, reason: "exists" };
          map.delete(key);
        }
        const reason = capacityDecision(map, { kind, scope, maxLive, maxTotal }, at);
        if (reason) return { created: false, reason };
        map.set(key, { kind, digest, scope: scope === undefined ? null : scope, record: seedOneTime(record) });
        return { created: true };
      });
    },

    async putBatch({ entries }) {
      return mutate((state) => {
        const map = state.oneTime || (state.oneTime = new Map());
        const at = parseMs(entries.length > 0 ? entries[0].now : undefined);
        const prepared = [];
        for (const [index, entry] of entries.entries()) {
          const key = keyOf(entry.kind, entry.digest);
          const existing = map.get(key);
          if (existing && !isExpired(existing.record, at)) return { created: false, reason: "exists", index };
          const reason = capacityDecision(map, entry, at);
          if (reason) return { created: false, reason, index };
          prepared.push([key, entry]);
        }
        for (const [key, entry] of prepared) {
          map.set(key, {
            kind: entry.kind,
            digest: entry.digest,
            scope: entry.scope === undefined ? null : entry.scope,
            record: seedOneTime(entry.record)
          });
        }
        return { created: true };
      });
    },

    async get({ kind, digest }) {
      const entry = oneTimeMap().get(keyOf(kind, digest));
      return entry ? cloneRecord(entry.record) : null;
    },

    async update({ kind, digest, now, conditions, patch }) {
      return mutate((state) => {
        const map = state.oneTime || (state.oneTime = new Map());
        const key = keyOf(kind, digest);
        const entry = map.get(key);
        const at = parseMs(now);
        if (!entry || !conditionsHold(entry.record, conditions, at)) return null;
        const updated = { ...cloneRecord(entry.record), ...cloneRecord(patch || {}) };
        map.set(key, { ...entry, record: updated });
        return cloneRecord(updated);
      });
    },

    async consume({ kind, digest, now, conditions }) {
      return mutate((state) => {
        const map = state.oneTime || (state.oneTime = new Map());
        const key = keyOf(kind, digest);
        const entry = map.get(key);
        const at = parseMs(now);
        if (!entry || entry.record.consumedAt) return null;
        if (!conditionsHold(entry.record, conditions, at)) return null;
        const updated = { ...cloneRecord(entry.record), consumedAt: isoOf(now) };
        map.set(key, { ...entry, record: updated });
        return cloneRecord(updated);
      });
    },

    async bump({ kind, digest, now, ttlMs, max, maxBuckets, patch }) {
      return mutate((state) => {
        const map = state.oneTime || (state.oneTime = new Map());
        const key = keyOf(kind, digest);
        const at = parseMs(now);
        let entry = map.get(key);
        if (entry && isExpired(entry.record, at)) {
          map.delete(key);
          entry = undefined;
        }
        if (!entry) {
          if (maxBuckets !== undefined) {
            let live = 0;
            for (const candidate of map.values()) {
              if (candidate.kind !== kind) continue;
              if (!isLive(candidate.record, at)) continue;
              live += 1;
            }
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
            ...cloneRecord(patch || {})
          };
          map.set(key, { kind, digest, scope: null, record: created });
          return { count: created.attempts, allowed: true, record: cloneRecord(created) };
        }
        if (Number(entry.record.attempts || 0) >= max) {
          return { count: Number(entry.record.attempts || 0), allowed: false, record: cloneRecord(entry.record) };
        }
        const updated = { ...cloneRecord(entry.record), attempts: Number(entry.record.attempts || 0) + 1 };
        map.set(key, { ...entry, record: updated });
        return { count: updated.attempts, allowed: true, record: cloneRecord(updated) };
      });
    },

    async count({ kind, now }) {
      const at = parseMs(now);
      let count = 0;
      for (const entry of oneTimeMap().values()) {
        if (entry.kind !== kind) continue;
        if (isLive(entry.record, at)) count += 1;
      }
      return count;
    },

    async prune({ kind, now, limit }) {
      const max = pruneLimit(limit);
      const at = parseMs(now);
      return mutate((state) => {
        const map = state.oneTime || (state.oneTime = new Map());
        let removed = 0;
        for (const [key, entry] of map) {
          if (removed >= max) break;
          if (kind !== undefined && kind !== null && entry.kind !== kind) continue;
          const expired = isExpired(entry.record, at);
          const consumed = entry.record.consumedAt !== null && entry.record.consumedAt !== undefined;
          if (expired || consumed) {
            map.delete(key);
            removed += 1;
          }
        }
        return removed;
      });
    }
  };

  // Snapshot every caller-owned argument now, before the operation is queued,
  // so a caller cannot mutate nested input while it waits for its turn.
  const namespaces = { sessions, oneTime };
  for (const namespace of Object.values(namespaces)) {
    for (const methodName of Object.keys(namespace)) {
      const original = namespace[methodName];
      namespace[methodName] = function wrapped(...args) {
        return original.apply(namespace, args.map((value) => cloneRecord(value)));
      };
    }
  }
  return namespaces;
}

module.exports = { createMemorySessionNamespaces };
