"use strict";

import type { ExecutionOutcome } from "../../data-plane/executors/types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

interface SqlAnalysis {
  isValid?: boolean;
  isMultiple?: boolean;
  statementType?: string;
  hasSideEffectFunctions?: boolean;
  sideEffectFunctions?: string[];
  error?: string;
}

interface ParamBinding {
  name: string;
}

const ALLOWED_WRITE_STATEMENTS = new Set(["INSERT", "UPDATE", "DELETE"]);
const FORBIDDEN_DDL_PREFIX = /^\s*(DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|SET|BEGIN|COMMIT|ROLLBACK)\b/i;

const crypto = require("node:crypto") as typeof import("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};
const { analyzeSql, scanSql } = require("../../kernel/sql") as {
  analyzeSql: (sql: string, options?: { dialect?: string; operation?: string }) => SqlAnalysis;
  scanSql: (sql: string, dialect?: string) => Array<{ type: string; value: string }>;
};

/**
 * Strip at most one trailing semicolon outside string literals or comments
 * and validate that the SQL contains a single valid DML statement.
 */
function stripTrailingSemicolon(sql: string, dialect = "postgresql"): string {
  const raw = String(sql || "").trim();
  if (!raw) return "";
  const segments = scanSql(raw, dialect);
  let idx = segments.length - 1;
  while (idx >= 0 && (segments[idx].type === "comment" || (segments[idx].type === "code" && !segments[idx].value.trim()))) {
    idx--;
  }
  if (idx >= 0 && segments[idx].type === "code") {
    const updated = segments[idx].value.replace(/;\s*$/, "");
    if (updated !== segments[idx].value) {
      segments[idx] = { ...segments[idx], value: updated };
    }
  }
  return segments.map((s) => s.value).join("").trim();
}

/**
 * Validate a single INSERT/UPDATE/DELETE statement for controlled write
 * execution and EXPLAIN row estimation.
 */
function validateSingleWriteSql(sql: unknown, dialect = "postgresql"): { sql: string; statementType: string } {
  if (typeof sql !== "string" || sql.trim() === "") {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "SQL statement text is required", { retry: false });
  }

  const trimmed = sql.trim();
  if (FORBIDDEN_DDL_PREFIX.test(trimmed)) {
    throw new KernelError(CODES.SQLAPI_SQL_REJECTED, "Only single INSERT, UPDATE, or DELETE statements are permitted for write execution", {
      retry: false
    });
  }

  const normalizedSql = stripTrailingSemicolon(trimmed, dialect);
  const analysis = analyzeSql(normalizedSql, { dialect });
  if (!analysis || analysis.isValid !== true) {
    throw new KernelError(
      CODES.SQLAPI_SQL_REJECTED,
      analysis?.error || "SQL statement could not be parsed for write execution",
      { retry: false }
    );
  }
  if (analysis.isMultiple) {
    throw new KernelError(CODES.SQLAPI_SQL_REJECTED, "Multiple statements are not permitted in write execution", {
      retry: false
    });
  }
  if (analysis.hasSideEffectFunctions) {
    throw new KernelError(
      CODES.SQLAPI_SQL_REJECTED,
      `Side-effect functions (${(analysis.sideEffectFunctions || []).join(", ")}) are not permitted`,
      { retry: false }
    );
  }

  const statementType = String(analysis.statementType || "").toUpperCase();
  if (!ALLOWED_WRITE_STATEMENTS.has(statementType)) {
    throw new KernelError(
      CODES.SQLAPI_SQL_REJECTED,
      `Statement type '${statementType || "UNKNOWN"}' is not permitted for write execution`,
      { retry: false }
    );
  }

  return { sql: normalizedSql, statementType };
}

/**
 * Bind ordered driver parameter values while failing closed on undefined values.
 */
function bindWriteParams(paramMap: ParamBinding[], params: Record<string, unknown> = {}): unknown[] {
  const values: unknown[] = [];
  for (const item of paramMap) {
    const value = params[item.name];
    if (value === undefined) {
      throw new KernelError(CODES.SQLAPI_PARAM_INVALID, `Missing value for parameter '${item.name}'`, {
        field: item.name,
        retry: false
      });
    }
    values.push(value);
  }
  return values;
}

/**
 * Extract estimated row count from PostgreSQL `EXPLAIN (FORMAT JSON)` rows.
 */
function extractPgExplainRows(explainResult: unknown): number {
  const rows = Array.isArray(explainResult) ? explainResult : [];
  const first = rows[0] as Record<string, unknown> | undefined;
  const rawPlan = first ? first["QUERY PLAN"] ?? first["query plan"] : undefined;
  let parsedPlan: unknown = rawPlan;
  if (typeof rawPlan === "string") {
    try {
      parsedPlan = JSON.parse(rawPlan);
    } catch {
      return 1;
    }
  }
  const topNode = Array.isArray(parsedPlan) ? (parsedPlan[0] as Record<string, unknown> | undefined) : undefined;
  const planObj = topNode && typeof topNode === "object" ? (topNode.Plan as Record<string, unknown> | undefined) : undefined;
  const planRows = planObj ? Number(planObj["Plan Rows"]) : Number.NaN;
  if (Number.isFinite(planRows) && planRows >= 0) {
    return Math.max(0, Math.round(planRows));
  }
  return 1;
}

function findMysqlRowsEstimate(node: unknown): number | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    let total = 0;
    let found = false;
    for (const item of node) {
      const sub = findMysqlRowsEstimate(item);
      if (sub !== null) {
        total += sub;
        found = true;
      }
    }
    return found ? total : null;
  }

  const record = node as Record<string, unknown>;
  if (record.table && typeof record.table === "object") {
    const tbl = record.table as Record<string, unknown>;
    const candidate = Number(tbl.rows_examined_per_scan ?? tbl.rows_produced_per_join ?? tbl.rows);
    if (Number.isFinite(candidate) && candidate >= 0) {
      return Math.max(0, Math.round(candidate));
    }
  }

  if (Array.isArray(record.nested_loop)) {
    return findMysqlRowsEstimate(record.nested_loop);
  }

  if (record.query_block && typeof record.query_block === "object") {
    const qb = findMysqlRowsEstimate(record.query_block);
    if (qb !== null) return qb;
  }

  for (const [key, value] of Object.entries(record)) {
    if (key === "query_block" || key === "table" || key === "nested_loop") continue;
    if (value && typeof value === "object") {
      const nested = findMysqlRowsEstimate(value);
      if (nested !== null) return nested;
    }
  }
  return null;
}

/**
 * Extract estimated row count from MySQL `EXPLAIN FORMAT=JSON` rows.
 */
function extractMysqlExplainRows(explainResult: unknown): number {
  const rows = Array.isArray(explainResult) ? explainResult : [];
  const first = rows[0] as Record<string, unknown> | undefined;
  const raw = first ? first.EXPLAIN ?? first.explain : undefined;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 1;
    }
  }
  const found = findMysqlRowsEstimate(parsed);
  if (found !== null && Number.isFinite(found) && found >= 0) {
    return Math.max(0, Math.round(found));
  }
  return 1;
}

interface IdempotencyEntry {
  expiresAt: number;
  fingerprint: string | null;
  outcome: ExecutionOutcome;
}

export interface WriteIdempotencyStorePort {
  meta?: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<unknown>;
  };
}

export interface WriteIdempotencyCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
  store?: WriteIdempotencyStorePort | null;
  maxPersistedBytes?: number;
}

export interface WriteIdempotencyCache {
  get: (dsId: string, key: string, fingerprint?: string) => ExecutionOutcome | null;
  set: (dsId: string, key: string, outcome: ExecutionOutcome, fingerprint?: string) => void;
  getAsync: (dsId: string, key: string, fingerprint?: string) => Promise<ExecutionOutcome | null>;
  setAsync: (dsId: string, key: string, outcome: ExecutionOutcome, fingerprint?: string) => Promise<void>;
  size: () => number;
  clear: () => void;
}

const WRITE_IDEM_META_PREFIX = "write.idem.";

function buildPersistedMetaKey(dsId: string, key: string): string {
  const digest = crypto.createHash("sha256").update(key).digest("hex");
  return `${WRITE_IDEM_META_PREFIX}${dsId}.${digest}`;
}

function cloneOutcomeForReplay(outcome: ExecutionOutcome, replayed: boolean): ExecutionOutcome {
  const clonedRows = Array.isArray(outcome.rows) ? outcome.rows.map((r) => ({ ...r })) : [];
  return {
    ...outcome,
    rows: clonedRows,
    metadata: {
      ...(outcome.metadata || {}),
      replayed
    }
  };
}

/**
 * Bounded in-memory write idempotency replay cache backed by optional durable
 * `store.meta` persistence for restarts and multi-instance deployments.
 */
function createWriteIdempotencyCache(options: WriteIdempotencyCacheOptions = {}): WriteIdempotencyCache {
  const maxEntries = Math.max(1, options.maxEntries ?? 1000);
  const ttlMs = Math.max(1, options.ttlMs ?? 300_000);
  const now = options.now ?? (() => Date.now());
  const metaStore = options.store && options.store.meta && typeof options.store.meta.get === "function" ? options.store.meta : null;
  const maxPersistedBytes = Math.max(2048, options.maxPersistedBytes ?? 48 * 1024);
  const entries = new Map<string, IdempotencyEntry>();
  let writesSincePrune = 0;

  function cacheKey(dsId: string, key: string): string {
    return `${dsId}\u0000${key}`;
  }

  function pruneExpired(currentTime: number): void {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= currentTime) {
        entries.delete(key);
      }
    }
  }

  function putMemoryEntry(dsId: string, k: string, expiresAt: number, outcome: ExecutionOutcome, fingerprint?: string): void {
    const currentTime = now();
    writesSincePrune += 1;
    if (entries.size >= maxEntries || writesSincePrune >= 128) {
      writesSincePrune = 0;
      pruneExpired(currentTime);
    }
    const fullKey = cacheKey(dsId, k);
    if (entries.has(fullKey)) {
      entries.delete(fullKey);
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    entries.set(fullKey, {
      expiresAt,
      fingerprint: fingerprint ?? null,
      outcome: cloneOutcomeForReplay(outcome, false)
    });
  }

  const syncGet = (dsId: string, key: string, fingerprint?: string): ExecutionOutcome | null => {
    const k = String(key || "").trim();
    if (!k) return null;
    const fullKey = cacheKey(dsId, k);
    const entry = entries.get(fullKey);
    if (!entry) return null;
    const currentTime = now();
    if (entry.expiresAt <= currentTime) {
      entries.delete(fullKey);
      return null;
    }
    if (fingerprint !== undefined && entry.fingerprint !== null && entry.fingerprint !== fingerprint) {
      throw new KernelError(
        CODES.SQLAPI_VALIDATION_FAILED,
        "Idempotency-Key reuse with different SQL or parameters is not permitted",
        { retry: false }
      );
    }
    // Refresh LRU insertion order.
    entries.delete(fullKey);
    entries.set(fullKey, entry);
    return cloneOutcomeForReplay(entry.outcome, true);
  };

  const syncSet = (dsId: string, key: string, outcome: ExecutionOutcome, fingerprint?: string): void => {
    const k = String(key || "").trim();
    if (!k) return;
    putMemoryEntry(dsId, k, now() + ttlMs, outcome, fingerprint);
  };

  return {
    get: syncGet,
    set: syncSet,

    async getAsync(dsId: string, key: string, fingerprint?: string): Promise<ExecutionOutcome | null> {
      const memHit = syncGet(dsId, key, fingerprint);
      if (memHit) return memHit;
      const k = String(key || "").trim();
      if (!k || !metaStore) return null;
      const metaKey = buildPersistedMetaKey(dsId, k);
      const raw = (await metaStore.get(metaKey)) as IdempotencyEntry | null;
      if (!raw || typeof raw !== "object") return null;
      const currentTime = now();
      if (typeof raw.expiresAt !== "number" || raw.expiresAt <= currentTime) {
        if (typeof metaStore.delete === "function") {
          await metaStore.delete(metaKey).catch(() => {});
        }
        return null;
      }
      if (fingerprint !== undefined && raw.fingerprint !== null && raw.fingerprint !== fingerprint) {
        throw new KernelError(
          CODES.SQLAPI_VALIDATION_FAILED,
          "Idempotency-Key reuse with different SQL or parameters is not permitted",
          { retry: false }
        );
      }
      putMemoryEntry(dsId, k, raw.expiresAt, raw.outcome, raw.fingerprint ?? undefined);
      return cloneOutcomeForReplay(raw.outcome, true);
    },

    async setAsync(dsId: string, key: string, outcome: ExecutionOutcome, fingerprint?: string): Promise<void> {
      const k = String(key || "").trim();
      if (!k) return;
      const expiresAt = now() + ttlMs;
      putMemoryEntry(dsId, k, expiresAt, outcome, fingerprint);
      if (!metaStore) return;
      const metaKey = buildPersistedMetaKey(dsId, k);
      let persistedOutcome = cloneOutcomeForReplay(outcome, false);
      let payload: IdempotencyEntry = {
        expiresAt,
        fingerprint: fingerprint ?? null,
        outcome: persistedOutcome
      };
      if (Buffer.byteLength(JSON.stringify(payload), "utf8") > maxPersistedBytes) {
        persistedOutcome = {
          rows: [],
          rowCount: typeof outcome.rowCount === "number" ? outcome.rowCount : 0,
          truncated: true,
          metadata: {
            ...(outcome.metadata || {}),
            replayed: false,
            replayRowsOmitted: true
          }
        };
        payload = {
          expiresAt,
          fingerprint: fingerprint ?? null,
          outcome: persistedOutcome
        };
      }
      await metaStore.set(metaKey, payload);
    },

    size(): number {
      pruneExpired(now());
      return entries.size;
    },

    clear(): void {
      entries.clear();
    }
  };
}

module.exports = {
  validateSingleWriteSql,
  bindWriteParams,
  extractPgExplainRows,
  extractMysqlExplainRows,
  createWriteIdempotencyCache
};
