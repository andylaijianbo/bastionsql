"use strict";

// Tamper-evident hash chain over the STORED audit rows (review-07 §2, ADR-0033).
//
// The typed event chain in audit-chain.js is built for its own event
// vocabulary. The store's audit rows are a different, free-form shape
// (`action`/`targetType`/`targetId`/`summary`/`details`), so this module links
// exactly those rows: every row carries `sequence`, `prevHash` and `hmac`,
// where `hmac` is the HMAC-SHA256 of the canonical JSON of
// `{ sequence, prevHash, row }`. `prevHash` is the previous row's `hmac`, so a
// changed, reordered or removed row breaks the chain from that point on.
//
// The same primitive is used for the field ordering the canonical serializer
// already defines, so two processes that serialise the same row always agree.

const crypto = require("node:crypto");
const { canonicalJson } = require("./audit-chain");
const { OperationsError, OPERATIONS_CODES } = require("./errors");

const GENESIS_HASH = "0".repeat(64);
const MAX_ROWS = 200000;

const CHAIN_FIELDS = Object.freeze([
  "id",
  "traceId",
  "actorId",
  "actorRoles",
  "actorTeam",
  "action",
  "targetType",
  "targetId",
  "summary",
  "details",
  "at"
]);

function normalizeKey(hmacKey) {
  if (Buffer.isBuffer(hmacKey)) return hmacKey;
  if (typeof hmacKey === "string" && hmacKey !== "") return Buffer.from(hmacKey, "utf8");
  throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "an audit chain HMAC key is required");
}

/**
 * Reduce a value to exactly what the stores persist. The SQL stores write
 * `JSON.stringify(details)`, so `undefined` members are dropped there; the
 * in-memory store must hash and keep the same reduced form or the same event
 * would chain differently per backend. Anything the canonical serializer would
 * refuse (undefined, functions, symbols, bigint) is removed here, once, instead
 * of failing an audit write deep inside the chain.
 */
function normalizeChainValue(value) {
  if (value === undefined) return null;
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return null;
    return JSON.parse(encoded);
  } catch {
    return null;
  }
}

/** The exact subset of a row that participates in the chain, with stable keys. */
function canonicalRow(row) {
  const out = {};
  for (const field of CHAIN_FIELDS) {
    const value = row === null || row === undefined ? undefined : row[field];
    if (field === "details" || field === "actorRoles") {
      out[field] = normalizeChainValue(value === undefined ? null : value);
      continue;
    }
    out[field] = value === undefined ? null : value;
  }
  return out;
}

function coreFor(sequence, prevHash, row) {
  return { sequence, prevHash, row: canonicalRow(row) };
}

/**
 * Normalise a list of pruned sequence ranges into sorted, non-overlapping,
 * inclusive `[from, to]` pairs. Retention removes whole rows; recording the
 * removed sequence intervals (signed with the chain key) is what lets the
 * remaining chain still verify without pretending a removed row is present.
 */
function normalizeRanges(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "pruned ranges must be an array");
  }
  const ranges = input
    .map((range) => {
      if (!Array.isArray(range) || range.length !== 2) {
        throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "each pruned range must be [from, to]");
      }
      const [from, to] = range;
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
        throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "a pruned range must be a positive integer interval");
      }
      return [from, to];
    })
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }
  return merged;
}

function sequenceIsPruned(sequence, ranges) {
  for (const [from, to] of ranges) {
    if (sequence >= from && sequence <= to) return true;
    if (sequence < from) break;
  }
  return false;
}

function linkHash(hmacKey, sequence, prevHash, row) {
  return crypto.createHmac("sha256", hmacKey).update(canonicalJson(coreFor(sequence, prevHash, row)), "utf8").digest("hex");
}

/**
 * Create the chain helper for one store instance. `hmacKey` is derived from the
 * instance secret and never stored in the audit table.
 */
function createAuditStoreChain({ hmacKey }) {
  const key = normalizeKey(hmacKey);

  return {
    genesisHash: GENESIS_HASH,

    /** Link the row that follows `previous` (the current head row, or null). */
    link(previous, row) {
      const previousSequence = previous && Number.isInteger(previous.sequence) ? previous.sequence : 0;
      const sequence = previousSequence + 1;
      const prevHash = previous && typeof previous.hmac === "string" ? previous.hmac : GENESIS_HASH;
      return { sequence, prevHash, hmac: linkHash(key, sequence, prevHash, row) };
    },

    /**
     * Verify rows in ascending sequence order. `start` anchors the chain when
     * the head of the stored chain was pruned by a controlled retention run:
     * `{ sequence, prevHash }` must match the first row exactly.
     */
    verify(rows, { start = null } = {}) {
      if (!Array.isArray(rows)) {
        throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "audit chain verification requires an array of rows");
      }
      if (rows.length > MAX_ROWS) {
        throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "audit chain verification is bounded to " + MAX_ROWS + " rows");
      }
      // A controlled retention run removes whole rows. Their sequence
      // intervals are recorded in the signed boundary, so every gap in the
      // remaining chain must be explained by one of those ranges; an
      // unexplained gap is still a hole.
      const prunedRanges = start && start.prunedRanges ? normalizeRanges(start.prunedRanges) : [];
      let expectedSequence = start && Number.isInteger(start.sequence) ? start.sequence : 1;
      let expectedPrev = start && typeof start.prevHash === "string" ? start.prevHash : GENESIS_HASH;
      let expectedPrevKnown = true;
      let checked = 0;
      let head = null;
      for (const row of rows) {
        if (!row || !Number.isInteger(row.sequence)) return { valid: false, reason: "shape", checked, head };
        if (row.sequence < expectedSequence) {
          // A smaller sequence is a duplicate or a rewrite.
          return { valid: false, reason: "reordered", checked, head };
        }
        if (row.sequence > expectedSequence) {
          // A gap is only acceptable when every missing sequence is recorded as
          // pruned by the signed boundary.
          for (let missing = expectedSequence; missing < row.sequence; missing += 1) {
            if (!sequenceIsPruned(missing, prunedRanges)) {
              return { valid: false, reason: "hole", checked, head };
            }
          }
          expectedPrevKnown = false;
          expectedSequence = row.sequence;
        }
        if (expectedPrevKnown && row.prevHash !== expectedPrev) return { valid: false, reason: "prev-hash", checked, head };
        if (typeof row.hmac !== "string" || row.hmac.length !== 64) return { valid: false, reason: "shape", checked, head };
        const expectedHmac = linkHash(key, row.sequence, row.prevHash, row);
        if (expectedHmac !== row.hmac) return { valid: false, reason: "hmac", checked, head };
        expectedSequence += 1;
        expectedPrev = row.hmac;
        expectedPrevKnown = true;
        checked += 1;
        head = { sequence: row.sequence, hash: row.hmac, at: row.at || null };
      }
      return { valid: true, reason: null, checked, head, nextSequence: expectedSequence, nextPrevHash: expectedPrev };
    },

    /**
     * A signed retention boundary: the sequence intervals that a controlled
     * purge removed. The signature makes the deletion itself tamper-evident —
     * without the chain key nobody can widen a gap in the stored chain.
     */
    boundary({ prunedRanges, head = null, at = null } = {}) {
      const ranges = normalizeRanges(prunedRanges);
      const core = {
        version: 1,
        prunedRanges: ranges,
        head: head && Number.isInteger(head.sequence) ? { sequence: head.sequence, hash: head.hash || null } : null,
        at: at || new Date().toISOString()
      };
      const hmac = crypto.createHmac("sha256", key).update(canonicalJson(core), "utf8").digest("hex");
      return { ...core, hmac, algorithm: "hmac-sha256" };
    },

    /** Verify a retention boundary produced by `boundary()`. */
    verifyBoundary(boundary) {
      if (!boundary || boundary.version !== 1 || !Array.isArray(boundary.prunedRanges)) {
        return { valid: false, reason: "shape" };
      }
      const { hmac, algorithm, ...core } = boundary;
      let normalized;
      try {
        normalized = normalizeRanges(boundary.prunedRanges);
      } catch {
        return { valid: false, reason: "shape" };
      }
      if (canonicalJson(normalized) !== canonicalJson(core.prunedRanges)) {
        return { valid: false, reason: "ranges" };
      }
      const expected = crypto.createHmac("sha256", key).update(canonicalJson(core), "utf8").digest("hex");
      return { valid: hmac === expected, reason: hmac === expected ? null : "hmac" };
    },

    /**
     * Plan a controlled retention purge. `rows` are every surviving chained
     * row in ascending sequence order; the rows whose `at` is older than
     * `cutoffMs` are removed and their sequence intervals are merged into the
     * signed boundary, so the remaining chain still verifies. A boundary that
     * does not verify is refused: an unexplained/forged gap must never be
     * widened by retention.
     */
    planPurge({ rows, boundary = null, cutoffMs, at = null } = {}) {
      if (!Array.isArray(rows)) {
        throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "retention purge requires the stored chain rows");
      }
      if (!Number.isFinite(cutoffMs)) {
        throw new OperationsError(OPERATIONS_CODES.AUDIT_EVENT_INVALID, "retention purge requires a numeric cutoff");
      }
      let ranges = [];
      if (boundary) {
        const verified = this.verifyBoundary(boundary);
        if (!verified.valid) {
          throw new OperationsError(
            OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID,
            `the stored audit retention boundary does not verify (${verified.reason})`
          );
        }
        ranges = normalizeRanges(boundary.prunedRanges);
      }
      const expired = rows.filter((row) => Number.isInteger(row.sequence) && Date.parse(row.at) < cutoffMs);
      if (expired.length === 0) {
        return { prunedIds: [], prunedSequences: [], boundary };
      }
      const additions = expired.map((row) => [row.sequence, row.sequence]);
      const nextRanges = normalizeRanges([...ranges, ...additions]);
      const head = expired.reduce(
        (acc, row) => (!acc || row.sequence > acc.sequence ? { sequence: row.sequence, hash: row.hmac } : acc),
        null
      );
      return {
        prunedIds: expired.map((row) => row.id),
        prunedSequences: expired.map((row) => row.sequence),
        boundary: this.boundary({ prunedRanges: nextRanges, head, at })
      };
    },

    /**
     * A signed retention boundary: the last verified row of a segment that is
     * about to be pruned. The caller stores it OUTSIDE the audit database.
     */
    checkpoint(rows, { start = null, at = null } = {}) {
      const verification = this.verify(rows, { start });
      if (!verification.valid) {
        throw new OperationsError(OPERATIONS_CODES.AUDIT_CHECKPOINT_INVALID, "cannot checkpoint a chain that does not verify: " + verification.reason);
      }
      const head = verification.head || { sequence: start && start.sequence ? start.sequence - 1 : 0, hash: GENESIS_HASH, at: null };
      const core = { sequence: head.sequence, hash: head.hash, count: verification.checked, at: at || new Date().toISOString() };
      const hmac = crypto.createHmac("sha256", key).update(canonicalJson(core), "utf8").digest("hex");
      return { ...core, hmac, algorithm: "hmac-sha256" };
    },

    /** Verify a checkpoint produced by `checkpoint()`. */
    verifyCheckpoint(checkpoint) {
      if (!checkpoint || !Number.isInteger(checkpoint.sequence) || typeof checkpoint.hash !== "string" || !Number.isInteger(checkpoint.count)) {
        return { valid: false, reason: "shape" };
      }
      const { hmac, algorithm, ...core } = checkpoint;
      const expected = crypto.createHmac("sha256", key).update(canonicalJson(core), "utf8").digest("hex");
      return { valid: hmac === expected, reason: hmac === expected ? null : "hmac" };
    }
  };
}

/**
 * Domain-separate the audit chain key from the instance secret, so the audit
 * HMAC key is not the same material that protects data source credentials.
 */
function deriveAuditChainKey(instanceKey) {
  const base = Buffer.isBuffer(instanceKey) ? instanceKey : Buffer.from(String(instanceKey), "utf8");
  return crypto.createHash("sha256").update(Buffer.concat([Buffer.from("dataapi-audit-row-v1\u0000", "utf8"), base])).digest();
}

module.exports = {
  CHAIN_FIELDS,
  GENESIS_HASH,
  canonicalRow,
  createAuditStoreChain,
  deriveAuditChainKey,
  normalizeChainValue,
  normalizeRanges,
  sequenceIsPruned
};
