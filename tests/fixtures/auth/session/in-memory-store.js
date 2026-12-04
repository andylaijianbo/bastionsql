"use strict";

// In-memory fixtures for the session repository and the one-time flow store
// contract (review-50 item 2).
//
// Every method runs its read-modify-write in one synchronous critical section
// and only then resolves, which is the in-memory equivalent of a single
// database statement/transaction. Nothing here is a production store: the three
// real stores implement the same contract documented in
// src/server/auth/session/REPOSITORY-CONTRACT.md, and this package does not
// claim any cross-instance PostgreSQL behaviour.

function matches(record, conditions, now) {
  if (!conditions) return true;
  if (conditions.status !== undefined && record.status !== conditions.status) return false;
  if (conditions.notExpired === true && record.expiresAt !== undefined && now >= Date.parse(record.expiresAt)) return false;
  if (conditions.attemptsBelow !== undefined && Number(record.attempts || 0) >= conditions.attemptsBelow) return false;
  if (conditions.pollsBelow !== undefined && Number(record.polls || 0) >= conditions.pollsBelow) return false;
  if (conditions.pollReadyAt !== undefined && record.nextPollAt !== undefined && now < Date.parse(record.nextPollAt)) return false;
  if (conditions.bindingEquals !== undefined && record.clientBinding !== conditions.bindingEquals) return false;
  if (conditions.purposeEquals !== undefined && record.purpose !== conditions.purposeEquals) return false;
  return true;
}

function createFailSwitch() {
  let next = null;
  return {
    failNext(operation) {
      next = operation;
    },
    take(operation) {
      if (next === operation) {
        next = null;
        const error = new Error("injected store failure: " + operation);
        error.injected = true;
        throw error;
      }
    }
  };
}

function createInMemorySessionRepository(options = {}) {
  const byId = new Map();
  const byHash = new Map();
  // Condition evaluation uses the store's own clock at commit time, so a queued
  // transaction cannot extend or accept a session with a stale timestamp. When
  // no store clock is injected the caller-provided time is used, which keeps
  // simple fixtures deterministic.
  const storeClock = options.clock || null;
  const commitTime = (fallback) => (storeClock ? storeClock.now() : fallback);
  const fail = createFailSwitch();
  const stats = { create: 0, renew: 0, revoke: 0, consumeOnce: 0, pruneExpired: 0 };

  return {
    stats,
    failNext: fail.failNext,
    snapshot: () => [...byId.values()].map((record) => ({ ...record })),
    // Used by the work-unit fixture to roll a failed transaction back.
    __snapshotState: () => ({
      byId: [...byId.entries()].map(([key, value]) => [key, { ...value }]),
      byHash: [...byHash.entries()].map(([key, value]) => [key, { ...value }])
    }),
    __restoreState: (state) => {
      byId.clear();
      byHash.clear();
      for (const [key, value] of state.byId) byId.set(key, { ...value });
      for (const [key, value] of state.byHash) byHash.set(key, { ...value });
    },
    // Test-only corruption helper for "invalid stored record" cases.
    __patch: (id, patch) => {
      const record = byId.get(id);
      if (!record) return false;
      Object.assign(record, patch);
      return true;
    },

    async create(record) {
      fail.take("create");
      stats.create += 1;
      if (byId.has(record.id) || byHash.has(record.tokenHash)) {
        const error = new Error("session already exists");
        error.conflict = true;
        throw error;
      }
      const stored = { revision: 0, revokedAt: null, consumedAt: null, ...record };
      byId.set(stored.id, stored);
      byHash.set(stored.tokenHash, stored);
      return { ...stored };
    },

    async getByTokenHash(tokenHash) {
      const record = byHash.get(tokenHash);
      return record ? { ...record } : null;
    },

    async getById(id) {
      const record = byId.get(id);
      return record ? { ...record } : null;
    },

    async renew({ id, expectedRevision, idleExpiresAt, csrfTokenHash, now }) {
      fail.take("renew");
      stats.renew += 1;
      const commitNow = commitTime(now);
      const record = byId.get(id);
      if (!record) return null;
      if (record.revision !== expectedRevision) return null;
      if (record.revokedAt || record.consumedAt) return null;
      if (Date.parse(record.idleExpiresAt) <= commitNow) return null;
      if (Date.parse(record.absoluteExpiresAt) <= commitNow) return null;
      if (Date.parse(idleExpiresAt) > Date.parse(record.absoluteExpiresAt)) return null;
      record.idleExpiresAt = idleExpiresAt;
      record.revision += 1;
      if (csrfTokenHash !== undefined) record.csrfTokenHash = csrfTokenHash;
      return { ...record };
    },

    async revoke({ id, at }) {
      fail.take("revoke");
      stats.revoke += 1;
      const record = byId.get(id);
      if (!record || record.revokedAt) return false;
      record.revokedAt = at;
      record.revision += 1;
      return true;
    },

    async revokeByAccount({ accountId, at }) {
      fail.take("revokeByAccount");
      let count = 0;
      for (const record of byId.values()) {
        if (record.accountId === accountId && !record.revokedAt) {
          record.revokedAt = at;
          record.revision += 1;
          count += 1;
        }
      }
      return count;
    },

    async consumeOnce({ id, now }) {
      fail.take("consumeOnce");
      stats.consumeOnce += 1;
      const commitNow = commitTime(now);
      const record = byId.get(id);
      if (!record || record.consumedAt || record.revokedAt) return null;
      if (commitNow >= Date.parse(record.absoluteExpiresAt)) return null;
      record.consumedAt = new Date(commitNow).toISOString();
      record.revision += 1;
      return { ...record };
    },

    async pruneExpired({ now, limit }) {
      fail.take("pruneExpired");
      stats.pruneExpired += 1;
      let removed = 0;
      for (const [id, record] of byId) {
        if (removed >= limit) break;
        const absolute = Date.parse(record.absoluteExpiresAt);
        const idle = Date.parse(record.idleExpiresAt);
        if (now >= absolute || (record.revokedAt && now >= idle) || (record.consumedAt && now >= idle)) {
          byId.delete(id);
          byHash.delete(record.tokenHash);
          removed += 1;
        }
      }
      return removed;
    }
  };
}

function createInMemoryOneTimeStore(options = {}) {
  const records = new Map(); // key = kind + "\u0000" + digest
  const storeClock = options.clock || null;
  const commitTime = (fallback) => (storeClock ? storeClock.now() : fallback);
  const fail = createFailSwitch();
  const stats = { put: 0, putBounded: 0, putBatch: 0, update: 0, consume: 0, bump: 0, prune: 0 };
  const keyOf = (kind, digest) => kind + "\u0000" + digest;

  return {
    stats,
    failNext: fail.failNext,
    snapshot: () => [...records.values()].map((record) => ({ ...record })),

    async put({ kind, digest, record, now, overwriteExpired }) {
      fail.take("put");
      stats.put += 1;
      const key = keyOf(kind, digest);
      const existing = records.get(key);
      if (existing) {
        const expired = overwriteExpired === true && existing.expiresAt !== undefined && now !== undefined && now >= Date.parse(existing.expiresAt);
        if (!expired) return { created: false };
      }
      records.set(key, { kind, digest, status: "pending", attempts: 0, polls: 0, consumedAt: null, ...record });
      return { created: true };
    },

    // Atomic "reserve a slot and insert": the live count for the scope (and in
    // total) is checked in the same critical section as the insert, so two
    // concurrent callers with a capacity of one cannot both succeed.
    async putBounded({ kind, digest, record, now, scope, maxLive, maxTotal }) {
      fail.take("putBounded");
      stats.putBounded += 1;
      const key = keyOf(kind, digest);
      const existing = records.get(key);
      if (existing) {
        const expired = existing.expiresAt !== undefined && now !== undefined && now >= Date.parse(existing.expiresAt);
        if (!expired) return { created: false, reason: "exists" };
        records.delete(key);
      }
      let scopedLive = 0;
      let totalLive = 0;
      for (const candidate of records.values()) {
        if (candidate.kind !== kind) continue;
        if (candidate.consumedAt) continue;
        if (candidate.expiresAt !== undefined && now >= Date.parse(candidate.expiresAt)) continue;
        totalLive += 1;
        if (scope !== undefined && candidate.scope === scope) scopedLive += 1;
      }
      if (maxLive !== undefined && scope !== undefined && scopedLive >= maxLive) {
        return { created: false, reason: "scope-capacity" };
      }
      if (maxLive !== undefined && scope === undefined && totalLive >= maxLive) {
        return { created: false, reason: "capacity" };
      }
      if (maxTotal !== undefined && totalLive >= maxTotal) {
        return { created: false, reason: "total-capacity" };
      }
      records.set(key, { kind, digest, status: "pending", attempts: 0, polls: 0, consumedAt: null, ...record });
      return { created: true };
    },

    async get({ kind, digest }) {
      const record = records.get(keyOf(kind, digest));
      return record ? { ...record } : null;
    },

    async update({ kind, digest, now, conditions, patch }) {
      fail.take("update");
      stats.update += 1;
      const commitNow = commitTime(now);
      const record = records.get(keyOf(kind, digest));
      if (!record) return null;
      if (!matches(record, conditions, commitNow)) return null;
      Object.assign(record, patch);
      return { ...record };
    },

    async consume({ kind, digest, now, conditions }) {
      fail.take("consume");
      stats.consume += 1;
      const commitNow = commitTime(now);
      const record = records.get(keyOf(kind, digest));
      if (!record) return null;
      if (record.consumedAt) return null;
      if (!matches(record, conditions, commitNow)) return null;
      record.consumedAt = new Date(commitNow).toISOString();
      return { ...record };
    },

    // Atomic creation of associated records: either every entry is inserted or
    // nothing is. Capacity and existence are checked for all entries before the
    // first insert, so a failed batch leaves no orphan request and no reserved
    // capacity (review-63 item 3).
    async putBatch({ entries }) {
      fail.take("putBatch");
      stats.putBatch += 1;
      const commitNow = commitTime(entries.length > 0 ? entries[0].now : undefined);
      const prepared = [];
      for (const [index, entry] of entries.entries()) {
        const key = keyOf(entry.kind, entry.digest);
        const existing = records.get(key);
        if (existing) {
          const expired = existing.expiresAt !== undefined && commitNow >= Date.parse(existing.expiresAt);
          if (!expired) return { created: false, reason: "exists", index };
          records.delete(key);
        }
        if (entry.maxLive !== undefined || entry.maxTotal !== undefined) {
          let scopedLive = 0;
          let totalLive = 0;
          for (const candidate of records.values()) {
            if (candidate.kind !== entry.kind) continue;
            if (candidate.consumedAt) continue;
            if (candidate.expiresAt !== undefined && commitNow >= Date.parse(candidate.expiresAt)) continue;
            totalLive += 1;
            if (entry.scope !== undefined && candidate.scope === entry.scope) scopedLive += 1;
          }
          if (entry.maxLive !== undefined && entry.scope !== undefined && scopedLive >= entry.maxLive) {
            return { created: false, reason: "scope-capacity", index };
          }
          if (entry.maxLive !== undefined && entry.scope === undefined && totalLive >= entry.maxLive) {
            return { created: false, reason: "capacity", index };
          }
          if (entry.maxTotal !== undefined && totalLive >= entry.maxTotal) return { created: false, reason: "total-capacity", index };
        }
        prepared.push([key, entry]);
      }
      for (const [key, entry] of prepared) {
        records.set(key, { kind: entry.kind, digest: entry.digest, status: "pending", attempts: 0, polls: 0, consumedAt: null, ...entry.record });
      }
      return { created: true };
    },

    async bump({ kind, digest, now, ttlMs, max, maxBuckets, patch }) {
      fail.take("bump");
      stats.bump += 1;
      const key = keyOf(kind, digest);
      let record = records.get(key);
      if (record && record.expiresAt !== undefined && now >= Date.parse(record.expiresAt)) {
        records.delete(key);
        record = undefined;
      }
      if (!record) {
        if (maxBuckets !== undefined) {
          let live = 0;
          for (const candidate of records.values()) {
            if (candidate.kind !== kind) continue;
            if (candidate.expiresAt !== undefined && now >= Date.parse(candidate.expiresAt)) continue;
            live += 1;
          }
          if (live >= maxBuckets) return { count: 0, allowed: false, reason: "bucket-capacity" };
        }
        // Creating the counter counts the first attempt.
        record = {
          kind,
          digest,
          status: "active",
          attempts: 1,
          polls: 0,
          consumedAt: null,
          expiresAt: new Date(now + ttlMs).toISOString(),
          ...patch
        };
        records.set(key, record);
        return { count: Number(record.attempts || 0), allowed: true, record: { ...record } };
      }
      if (Number(record.attempts || 0) >= max) {
        return { count: Number(record.attempts || 0), allowed: false, record: { ...record } };
      }
      record.attempts = Number(record.attempts || 0) + 1;
      return { count: record.attempts, allowed: true, record: { ...record } };
    },

    async count({ kind, now }) {
      let count = 0;
      for (const record of records.values()) {
        if (record.kind !== kind) continue;
        if (record.consumedAt) continue;
        if (record.expiresAt !== undefined && now >= Date.parse(record.expiresAt)) continue;
        count += 1;
      }
      return count;
    },

    async prune({ now, limit }) {
      fail.take("prune");
      stats.prune += 1;
      let removed = 0;
      for (const [key, record] of records) {
        if (removed >= limit) break;
        const expired = record.expiresAt !== undefined && now >= Date.parse(record.expiresAt);
        const consumedLongAgo = record.consumedAt !== null && now >= Date.parse(record.consumedAt);
        if (expired || consumedLongAgo) {
          records.delete(key);
          removed += 1;
        }
      }
      return removed;
    }
  };
}

// Work-unit fixture: work runs against the live repository and the audit
// collector, and a throw restores both the repository state and the collected
// audit events, which is the in-memory equivalent of a rolled-back transaction.
function createInMemoryUnitOfWork(options = {}) {
  const repository = options.repository;
  if (!repository || typeof repository.__snapshotState !== "function") {
    throw new Error("createInMemoryUnitOfWork requires a repository fixture");
  }
  const events = [];
  const collector =
    options.audit ||
    {
      async record(event) {
        events.push(event);
      }
    };
  return {
    events,
    // `onRun` can queue the transaction while the clock advances, which models
    // a transaction waiting for a connection before it commits.
    async run(work) {
      const state = repository.__snapshotState();
      const eventCount = events.length;
      try {
        if (typeof options.onRun === "function") await options.onRun();
        return await work({ repository, audit: collector });
      } catch (error) {
        repository.__restoreState(state);
        events.length = eventCount;
        throw error;
      }
    }
  };
}

module.exports = { createInMemoryOneTimeStore, createInMemorySessionRepository, createInMemoryUnitOfWork };
