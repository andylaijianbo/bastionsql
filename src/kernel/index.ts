import type {
  ApiBundle,
  ApiDefinition,
  ApiDefinitionMeta,
  ApiField,
  ApiLock,
  ApiParam,
  ApiReview,
  AuditEvent
} from "./bundle.ts";
import type { ErrorCatalogEntry, PackageEntry, PolicyEntry } from "./governance.ts";

const fs = require("node:fs") as typeof import("node:fs");
const path = require("node:path") as typeof import("node:path");
const yaml = require("yaml") as { parse: (text: string) => unknown };
const bundle = require("./bundle") as {
  appendAudit: (workspacePath: string, id: string, event: AuditEvent) => void;
  bundleDir: (workspacePath: string, id: string) => string;
  deleteLock: (workspacePath: string, id: string) => void;
  listIds: (workspacePath: string) => string[];
  listSnapshots: (workspacePath: string, id: string) => number[];
  readAudit: (workspacePath: string, id: string) => AuditEvent[];
  readBundle: (workspacePath: string, id: string) => ApiBundle;
  readDefinition: (workspacePath: string, id: string) => ApiDefinition;
  readHead: (workspacePath: string, id: string) => { definitionHash: string; [key: string]: unknown };
  readLock: (workspacePath: string, id: string) => ApiLock | null;
  readReview: (workspacePath: string, id: string) => ApiReview | null;
  readSnapshot: (workspacePath: string, id: string, n: number) => ApiDefinition | null;
  requireExists: (workspacePath: string, id: string) => void;
  writeDefinition: (workspacePath: string, id: string, def: Partial<ApiDefinition>) => void;
  writeHead: (workspacePath: string, id: string, head: { definitionHash: string; [key: string]: unknown }) => void;
  writeLock: (workspacePath: string, id: string, lock: ApiLock) => void;
  writeReview: (workspacePath: string, id: string, review: ApiReview) => void;
  writeSnapshot: (workspacePath: string, id: string, n: number, def: ApiDefinition) => void;
};
const { CODES, KernelError } = require("./errors") as {
  CODES: Record<string, string>;
  KernelError: new (
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) => Error & { code: string; traceId: string; details: Record<string, unknown> };
};
const { validateParamDefinitions } = require("./param-schema") as {
  validateParamDefinitions: (params: unknown) => string[];
};
const { definitionHash } = require("./hash") as {
  definitionHash: (bundleDir: string) => string;
};
const governance = require("./governance") as {
  listPackages: () => PackageEntry[];
  listPolicies: () => PolicyEntry[];
  listErrorCodes: () => ErrorCatalogEntry[];
};
const { allocateId } = require("./slug") as {
  allocateId: (input: { id?: string; name?: string; used: string[] }) => string;
};
const sql = require("./sql") as {
  analyzeSql: (sqlText: string, options?: { dialect?: string; operation?: string }) => Record<string, unknown>;
  [key: string]: unknown;
};
const risk = require("./risk") as typeof import("./risk.ts");

export interface ActorInput {
  id: string;
  source?: string;
}

export type Actor = string | ActorInput;

export interface KernelOptions {
  now?: () => Date;
  lockTtlMinutes?: number;
  actor?: Actor | null;
}

export interface CreateApiInput {
  id?: string;
  name?: string;
  method?: string;
  operation?: string;
  path?: string;
  owner?: string;
  group?: string;
  source?: string;
  schema?: string;
  security?: string;
  cache?: string;
  sql?: string;
  params?: ApiParam[];
  fields?: ApiField[];
}

export type RiskLevel = "Low" | "Medium" | "High";

const DEFAULT_SQL = "SELECT id, name FROM example_table WHERE id = :id";
const DEFAULT_PARAMS: ApiParam[] = [
  { name: "id", type: "UUID", source: "Query", example: "example-id", required: true }
];
const DEFAULT_FIELDS: ApiField[] = [
  { name: "id", type: "UUID", permission: "Allowed" },
  { name: "name", type: "TEXT", permission: "Allowed" }
];

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT");
}

function loadStudio(workspacePath: string): { lockTtlMinutes?: number; actor?: Actor } {
  const filePath = path.join(workspacePath, "studio.yaml");
  try {
    return (yaml.parse(fs.readFileSync(filePath, "utf8")) as { lockTtlMinutes?: number; actor?: Actor } | null) || {};
  } catch (err) {
    if (isEnoent(err)) return {};
    throw err;
  }
}

function normalizeActor(actor: Actor | null | undefined): { id: string; source: string } | null {
  if (!actor) return null;
  if (typeof actor === "string") return { id: actor, source: "cli" };
  return { id: actor.id, source: actor.source || "cli" };
}

function createKernel(workspacePath: string, options: KernelOptions = {}) {
  const studio = loadStudio(workspacePath);
  const now = options.now || (() => new Date());
  const lockTtlMinutes = options.lockTtlMinutes ?? studio.lockTtlMinutes ?? 30;
  const defaultActor = normalizeActor(options.actor ?? studio.actor) || { id: "local-dev", source: "cli" };

  function createApi(input: CreateApiInput = {}, actor?: Actor): { id: string } {
    const holder = normalizeActor(actor) || defaultActor;
    const id = allocateId({ id: input.id, name: input.name, used: bundle.listIds(workspacePath) });
    const api: ApiDefinitionMeta = {
      id,
      name: input.name,
      method: input.method || "GET",
      operation: input.operation || "SELECT",
      path: input.path,
      owner: input.owner || "数据平台",
      group: input.group || "草稿",
      source: input.source || "PostgreSQL Payments",
      schema: input.schema || "public",
      security: input.security || "OAuth 2.0",
      cache: input.cache || "No cache"
    };
    const sqlText = input.sql ?? DEFAULT_SQL;
    const params = input.params ?? DEFAULT_PARAMS;
    const fields = input.fields ?? DEFAULT_FIELDS;
    bundle.writeDefinition(workspacePath, id, { api, sql: sqlText, params, fields });
    const t = now();
    bundle.writeHead(workspacePath, id, { definitionHash: definitionHash(bundle.bundleDir(workspacePath, id)) });
    bundle.writeReview(workspacePath, id, {
      status: "Draft",
      version: 1,
      approved: false,
      changesRequested: false,
      scheduled: false,
      publishedAt: null
    });
    issueLock(id, holder, t);
    return { id };
  }

  function listApis({ query, status }: { query?: string; status?: string } = {}) {
    const needle = (query || "").trim().toLowerCase();
    return bundle.listIds(workspacePath).flatMap((id) => {
      const { api, fields } = bundle.readDefinition(workspacePath, id);
      const review = bundle.readReview(workspacePath, id) || {};
      if (status && review.status !== status) return [];
      const haystack = `${api.name ?? ""} ${api.path ?? ""} ${api.group ?? ""} ${api.owner ?? ""}`.toLowerCase();
      if (needle && !haystack.includes(needle)) return [];
      return [{
        id,
        name: api.name,
        path: api.path,
        method: api.method,
        operation: api.operation,
        owner: api.owner,
        group: api.group,
        source: api.source,
        status: review.status,
        version: review.version,
        approved: Boolean(review.approved),
        changesRequested: Boolean(review.changesRequested),
        publishedAt: review.publishedAt ?? null,
        risk: computeRisk({ ...api, fields }),
        lock: bundle.readLock(workspacePath, id)
      }];
    });
  }

  function loadApi(id: string) {
    const loaded = bundle.readBundle(workspacePath, id);
    let sqlAnalysis: Record<string, unknown> | null = null;
    try {
      sqlAnalysis = sql.analyzeSql(loaded.sql, {
        dialect: loaded.api.dataSource || loaded.api.source || "postgresql",
        operation: loaded.api.operation
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sqlAnalysis = {
        isValid: false,
        error: `SQL analysis error: ${message}`,
        diagnostics: [{ level: "error", message }]
      };
    }
    return {
      id,
      ...loaded,
      analysis: sqlAnalysis,
      risk: computeRisk({ ...loaded.api, fields: loaded.fields }),
      audit: bundle.readAudit(workspacePath, id)
    };
  }

  function listRecentAudit({ limit = 20 }: { limit?: number } = {}) {
    const rows = bundle.listIds(workspacePath).flatMap((id) => {
      const { api } = bundle.readDefinition(workspacePath, id);
      return bundle.readAudit(workspacePath, id).map((event, index) => ({
        apiId: id,
        name: api.name,
        action: event.action,
        actor: event.actor,
        version: event.version,
        at: event.at,
        order: index
      }));
    });
    rows.sort((a, b) => {
      const ta = a.at ? Date.parse(a.at) : 0;
      const tb = b.at ? Date.parse(b.at) : 0;
      return tb - ta || b.order - a.order;
    });
    return rows.slice(0, Math.max(0, Number(limit) || 20)).map(({ order: _order, ...row }) => row);
  }

  function isUnexpiredLock(lock: ApiLock | null, t: Date): lock is ApiLock {
    return Boolean(lock && Date.parse(lock.expiresAt) > t.getTime());
  }

  function holdsValidLock(lock: ApiLock | null, actor: { id: string } | null, t: Date): boolean {
    return Boolean(lock && actor && lock.holder === actor.id && isUnexpiredLock(lock, t));
  }

  function throwLockHeld(lock: ApiLock): never {
    throw new KernelError(CODES.SQLAPI_LOCK_HELD, `Edit lock held by '${lock.holder}'`, {
      holder: lock.holder,
      expiresAt: lock.expiresAt,
      retry: true
    });
  }

  function requireHolder(id: string, actor?: Actor) {
    const caller = normalizeActor(actor) || defaultActor;
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (!holdsValidLock(lock, caller, t)) {
      if (isUnexpiredLock(lock, t)) throwLockHeld(lock);
      throw new KernelError(CODES.SQLAPI_LOCK_HELD, "Edit lock is not held by the caller", { retry: true });
    }
    return { caller, lock: lock as ApiLock, t };
  }

  function lockDetails(lock: ApiLock | null): Record<string, unknown> {
    return lock ? { holder: lock.holder, expiresAt: lock.expiresAt } : {};
  }

  function assertMutable(id: string, actor?: Actor) {
    bundle.requireExists(workspacePath, id);
    const head = bundle.readHead(workspacePath, id);
    const lock = bundle.readLock(workspacePath, id);
    const review = bundle.readReview(workspacePath, id);
    const caller = normalizeActor(actor) || defaultActor;
    const t = now();
    if (isUnexpiredLock(lock, t) && lock.holder !== caller.id) {
      throwLockHeld(lock);
    }
    if (!holdsValidLock(lock, caller, t)) {
      const diskHash = definitionHash(bundle.bundleDir(workspacePath, id));
      if (diskHash !== head.definitionHash) {
        throw new KernelError(CODES.SQLAPI_LOCK_STALE, "Definition files drifted while unlocked", lockDetails(lock));
      }
      throw new KernelError(CODES.SQLAPI_LOCK_REQUIRED, "Edit lock is required", lockDetails(lock));
    }
    return { caller, lock: lock as ApiLock, t, head, review };
  }

  function applyDefinitionPatch(id: string, patch: Partial<ApiDefinition>): void {
    const current = bundle.readDefinition(workspacePath, id);
    const next: Partial<ApiDefinition> = {};
    if (patch.api !== undefined) next.api = { ...current.api, ...patch.api };
    if (patch.sql !== undefined) next.sql = patch.sql;
    if (patch.params !== undefined) next.params = patch.params;
    if (patch.fields !== undefined) next.fields = patch.fields;
    bundle.writeDefinition(workspacePath, id, next);
  }

  function writeHeadFromDisk(id: string): string {
    const hash = definitionHash(bundle.bundleDir(workspacePath, id));
    bundle.writeHead(workspacePath, id, { definitionHash: hash });
    return hash;
  }

  function saveDefinition(id: string, actor?: Actor, patch?: Partial<ApiDefinition>): { id: string } {
    const { lock, t, review } = assertMutable(id, actor);
    if (patch) applyDefinitionPatch(id, patch);
    writeHeadFromDisk(id);
    const nextReview: ApiReview = { ...(review || {}) };
    if (nextReview.status !== "Published") nextReview.status = "Draft";
    nextReview.approved = false;
    delete nextReview.changesRequested;
    delete nextReview.approvedBy;
    delete nextReview.approvedAt;
    bundle.writeReview(workspacePath, id, nextReview);
    extendLock(id, lock, t);
    return { id };
  }

  function submitReview(id: string, actor?: Actor): { id: string } {
    const { lock, t, review } = assertMutable(id, actor);
    bundle.writeReview(workspacePath, id, { ...(review || {}), status: "Review" });
    writeHeadFromDisk(id);
    extendLock(id, lock, t);
    return { id };
  }

  function approve(id: string, _actor?: Actor): { id: string } {
    bundle.requireExists(workspacePath, id);
    const review = bundle.readReview(workspacePath, id) || {};
    const hash = definitionHash(bundle.bundleDir(workspacePath, id));
    bundle.writeReview(workspacePath, id, {
      ...review,
      approved: true,
      approvedHash: hash,
      changesRequested: false,
      status: "Review"
    });
    return { id };
  }

  function requestChanges(id: string, _actor?: Actor): { id: string } {
    bundle.requireExists(workspacePath, id);
    const review = bundle.readReview(workspacePath, id) || {};
    const nextReview: ApiReview = {
      ...review,
      changesRequested: true,
      approved: false,
      status: "Draft"
    };
    delete nextReview.approvedHash;
    bundle.writeReview(workspacePath, id, nextReview);
    return { id };
  }

  function schedule(id: string, actor?: Actor): { id: string } {
    const { lock, t, review } = assertMutable(id, actor);
    bundle.writeReview(workspacePath, id, { ...(review || {}), scheduled: true, status: "Review" });
    writeHeadFromDisk(id);
    extendLock(id, lock, t);
    return { id };
  }

  function nextSnapshotNumber(id: string): number {
    const numbers = bundle.listSnapshots(workspacePath, id);
    return numbers.length ? numbers[numbers.length - 1] + 1 : 1;
  }

  function emptySnapshot(): ApiDefinition {
    return { api: {}, sql: "", params: [], fields: [] };
  }

  function resolveToVersion(review: ApiReview | null, snapshots: number[], requested?: unknown): number | null {
    if (requested !== undefined && requested !== null && requested !== "") {
      return Number(requested);
    }
    const current = Number(review?.version);
    const previous = snapshots.filter((n) => n < current);
    return previous.length ? previous[previous.length - 1] : null;
  }

  function publish(id: string, actor?: Actor): { id: string; version: number } {
    const { caller, lock, t, review } = assertMutable(id, actor);
    const definition = bundle.readDefinition(workspacePath, id);
    const riskLevel = computeRisk({ ...definition.api, fields: definition.fields });
    if (riskLevel === "High") {
      const currentHash = definitionHash(bundle.bundleDir(workspacePath, id));
      if (review?.approvedHash && review.approvedHash !== currentHash) {
        throw new KernelError(CODES.SQLAPI_APPROVAL_STALE, "Approved definition hash no longer matches current content");
      }
      if (!review?.approved || (review.approvedHash && review.approvedHash !== currentHash)) {
        throw new KernelError(CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL, "High-risk API requires approval before publish");
      }
    }
    const n = nextSnapshotNumber(id);
    bundle.writeSnapshot(workspacePath, id, n, definition);
    const nextReview: ApiReview = {
      ...(review || {}),
      version: n,
      status: "Published",
      publishedAt: t.toISOString(),
      approved: false
    };
    delete nextReview.approvedHash;
    bundle.writeReview(workspacePath, id, nextReview);
    writeHeadFromDisk(id);
    bundle.appendAudit(workspacePath, id, { action: "PUBLISH", actor: caller.id, version: n, at: t.toISOString() });
    extendLock(id, lock, t);
    return { id, version: n };
  }

  function rollback(
    id: string,
    actor?: Actor,
    toVersion?: number | string | { toVersion?: number | string; restoreDraft?: boolean }
  ): { id: string; version: number; restoredDraft: boolean } {
    const { caller, lock, t, review } = assertMutable(id, actor);
    let requested: unknown = toVersion;
    let restoreDraft = false;
    if (toVersion && typeof toVersion === "object") {
      requested = toVersion.toVersion;
      restoreDraft = Boolean(toVersion.restoreDraft);
    }
    const snapshots = bundle.listSnapshots(workspacePath, id);
    const target = resolveToVersion(review, snapshots, requested);
    const snapshot = target == null || Number.isNaN(target) ? null : bundle.readSnapshot(workspacePath, id, target);
    if (!snapshot) {
      throw new KernelError(CODES.SQLAPI_NO_SNAPSHOT, `No snapshot available for rollback of '${id}'`);
    }
    if (restoreDraft) {
      bundle.writeDefinition(workspacePath, id, snapshot);
    }
    // Rollback re-points active release without overwriting workspace definition files (ADR-0020) unless restoreDraft is requested
    bundle.writeReview(workspacePath, id, {
      ...(review || {}),
      version: target as number,
      status: "Published",
      publishedAt: t.toISOString()
    });
    writeHeadFromDisk(id);
    bundle.appendAudit(workspacePath, id, {
      action: "ROLLBACK",
      actor: caller.id,
      version: target as number,
      at: t.toISOString(),
      ...(restoreDraft ? { restoredDraft: true } : {})
    });
    extendLock(id, lock, t);
    return { id, version: target as number, restoredDraft: restoreDraft };
  }

  function diff(id: string): { previous: ApiDefinition; current: ApiDefinition } {
    bundle.requireExists(workspacePath, id);
    const current = bundle.readDefinition(workspacePath, id);
    const numbers = bundle.listSnapshots(workspacePath, id);
    if (!numbers.length) {
      return { previous: emptySnapshot(), current };
    }
    const previous = bundle.readSnapshot(workspacePath, id, numbers[numbers.length - 1]) || emptySnapshot();
    return { previous, current };
  }

  function issueLock(id: string, holder: { id: string; source: string }, t: Date, previous?: ApiLock | null): ApiLock {
    const lock: ApiLock = {
      holder: holder.id,
      source: holder.source,
      acquiredAt: previous?.acquiredAt ?? t.toISOString(),
      expiresAt: new Date(t.getTime() + lockTtlMinutes * 60 * 1000).toISOString(),
      definitionHash: definitionHash(bundle.bundleDir(workspacePath, id))
    };
    bundle.writeLock(workspacePath, id, lock);
    return lock;
  }

  function extendLock(id: string, lock: ApiLock, t: Date): ApiLock {
    const next: ApiLock = {
      ...lock,
      expiresAt: new Date(t.getTime() + lockTtlMinutes * 60 * 1000).toISOString()
    };
    bundle.writeLock(workspacePath, id, next);
    return next;
  }

  function acquireLock(id: string, actor?: Actor): ApiLock {
    const caller = normalizeActor(actor) || defaultActor;
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (isUnexpiredLock(lock, t) && lock.holder !== caller.id) {
      throwLockHeld(lock);
    }
    const previous = holdsValidLock(lock, caller, t) ? lock : null;
    return issueLock(id, caller, t, previous);
  }

  function renewLock(id: string, actor?: Actor): ApiLock {
    const { lock, t } = requireHolder(id, actor);
    return extendLock(id, lock, t);
  }

  function releaseLock(id: string, actor?: Actor): void {
    requireHolder(id, actor);
    bundle.deleteLock(workspacePath, id);
  }

  function breakLock(id: string, actor?: Actor): void {
    const caller = normalizeActor(actor) || defaultActor;
    bundle.deleteLock(workspacePath, id);
    bundle.appendAudit(workspacePath, id, { action: "BREAK", actor: caller.id, at: now().toISOString() });
  }

  function validate(id: string, actor?: Actor) {
    const caller = normalizeActor(actor) || defaultActor;
    const definition = bundle.readDefinition(workspacePath, id);
    const messages = collectMessages(definition);
    const status = messages.length ? "Failed" : "Passed";
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (status === "Passed" && holdsValidLock(lock, caller, t) && lock) {
      writeHeadFromDisk(id);
      extendLock(id, lock, t);
      return { status, messages };
    }
    const result: { status: string; messages: string[]; details?: { lock: { holder: string; expiresAt: string } } } = {
      status,
      messages
    };
    if (!holdsValidLock(lock, caller, t) && lock) {
      result.details = { lock: { holder: lock.holder, expiresAt: lock.expiresAt } };
    }
    return result;
  }

  function debug(id: string, actor?: Actor, { fields }: { params?: unknown; fields?: string[] } = {}) {
    const caller = normalizeActor(actor) || defaultActor;
    const definition = bundle.readDefinition(workspacePath, id);
    const messages = collectMessages(definition);
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (messages.length) {
      const blocked: {
        status: string;
        code: string;
        resultRows: Record<string, string>[];
        details?: { lock: { holder: string; expiresAt: string } };
      } = { status: "Blocked", code: CODES.SQLAPI_VALIDATION_FAILED, resultRows: [] };
      if (!holdsValidLock(lock, caller, t) && lock) {
        blocked.details = { lock: { holder: lock.holder, expiresAt: lock.expiresAt } };
      }
      return blocked;
    }
    const requested = Array.isArray(fields) ? fields : [];
    const denied = requested.filter((name) =>
      (definition.fields || []).some((field) => field.name === name && field.permission === "Denied")
    );
    if (denied.length) {
      throw new KernelError(CODES.SQLAPI_FIELD_DENIED, `Field '${denied[0]}' is denied`, { fields: denied });
    }
    const resultRows = buildResultRows(definition, requested);
    if (holdsValidLock(lock, caller, t) && lock) {
      extendLock(id, lock, t);
    }
    const result: {
      status: string;
      time: string;
      rows: string;
      cache: string;
      resultRows: Record<string, string>[];
      details?: { lock: { holder: string; expiresAt: string } };
    } = {
      status: "200 OK",
      time: "74 ms",
      rows: String(resultRows.length),
      cache: definition.api.cache === "No cache" ? "绕过" : "命中",
      resultRows
    };
    if (!holdsValidLock(lock, caller, t) && lock) {
      result.details = { lock: { holder: lock.holder, expiresAt: lock.expiresAt } };
    }
    return result;
  }

  return {
    createApi,
    listApis,
    loadApi,
    listRecentAudit,
    validate,
    debug,
    saveDefinition,
    submitReview,
    approve,
    requestChanges,
    schedule,
    acquireLock,
    renewLock,
    releaseLock,
    breakLock,
    publish,
    rollback,
    diff,
    listPackages: () => governance.listPackages(),
    listPolicies: () => governance.listPolicies(),
    listErrorCodes: () => governance.listErrorCodes()
  };
}

function computeRisk(api: ApiDefinitionMeta & { fields?: ApiField[] }): RiskLevel {
  if (api.operation === "DELETE") return "High";
  if (api.operation === "UPDATE") return "High";
  if ((api.fields || []).some((field) => field.permission === "Denied")) return "Medium";
  return "Low";
}

function collectMessages({ api, sql: sqlText, params, fields }: ApiDefinition): string[] {
  const messages: string[] = [];
  if (!String(api.name ?? "").trim()) messages.push("名称必填。");
  if (!String(api.path ?? "").startsWith("/")) messages.push("路由必须以 / 开头。");
  if (!String(sqlText ?? "").trim()) messages.push("SQL 必填。");
  if (api.operation && ["UPDATE", "DELETE"].includes(api.operation) && !/\bwhere\b/i.test(String(sqlText ?? ""))) {
    messages.push(`${api.operation} 必须带 WHERE 条件。`);
  }
  if ((params || []).some((param) => !String(param?.name ?? "").trim())) {
    messages.push("所有参数都需要名称。");
  }
  if ((fields || []).some((field) => !String(field?.name ?? "").trim())) {
    messages.push("所有回传字段都需要名称。");
  }
  // The same pure definition validator used by propose and execution, so a
  // definition rejected there is also rejected by the CLI validate path.
  for (const message of validateParamDefinitions(params)) {
    messages.push(`参数定义无效：${message}`);
  }
  return messages;
}

function buildResultRows(definition: ApiDefinition, requestedNames?: string[]): Record<string, string>[] {
  let visibleFields = (definition.fields || []).filter((field) => field.permission === "Allowed");
  if (requestedNames && requestedNames.length) {
    const requested = new Set(requestedNames);
    visibleFields = visibleFields.filter((field) => requested.has(field.name));
  } else {
    visibleFields = visibleFields.slice(0, 5);
  }
  return [0, 1, 2].map((rowIndex) => {
    const row: Record<string, string> = {};
    visibleFields.forEach((field) => {
      row[field.name] = sampleValue(field, rowIndex);
    });
    return row;
  });
}

function sampleValue(field: ApiField, index: number): string {
  const values: Record<string, string[]> = {
    UUID: [`a8f3c2b${index}...`, `b7e1d2c${index}...`, `c1d2e3f${index}...`],
    TEXT: ["CHECKING", "SAVINGS", "CREDIT_CARD"],
    NUMERIC: ["1250.75", "5320.10", "-320.45"],
    INTEGER: ["42", "128", "1000"],
    TIMESTAMP: ["2026-05-14T10:15:30Z", "2026-05-14T09:42:11Z", "2026-05-13T16:22:05Z"],
    DATE: ["2026-05-01", "2026-04-01", "2026-03-01"]
  };
  return (field.type && values[field.type] ? values[field.type] : [`${field.name}_${index + 1}`])[index] || `${field.name}_${index + 1}`;
}

module.exports = { createKernel, sql, risk };
