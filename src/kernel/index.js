const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const bundle = require("./bundle");
const { CODES, KernelError } = require("./errors");
const { validateParamDefinitions } = require("./param-schema");
const { definitionHash } = require("./hash");
const governance = require("./governance");
const { allocateId } = require("./slug");
const sql = require("./sql");
const risk = require("./risk");

const DEFAULT_SQL = "SELECT id, name FROM example_table WHERE id = :id";
const DEFAULT_PARAMS = [{ name: "id", type: "UUID", source: "Query", example: "example-id", required: true }];
const DEFAULT_FIELDS = [
  { name: "id", type: "UUID", permission: "Allowed" },
  { name: "name", type: "TEXT", permission: "Allowed" }
];

function loadStudio(workspacePath) {
  const filePath = path.join(workspacePath, "studio.yaml");
  try {
    return yaml.parse(fs.readFileSync(filePath, "utf8")) || {};
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
}

function normalizeActor(actor) {
  if (!actor) return null;
  if (typeof actor === "string") return { id: actor, source: "cli" };
  return { id: actor.id, source: actor.source || "cli" };
}

function createKernel(workspacePath, options = {}) {
  const studio = loadStudio(workspacePath);
  const now = options.now || (() => new Date());
  const lockTtlMinutes = options.lockTtlMinutes ?? studio.lockTtlMinutes ?? 30;
  const defaultActor = normalizeActor(options.actor ?? studio.actor) || { id: "local-dev", source: "cli" };

  function createApi(input = {}, actor) {
    const holder = normalizeActor(actor) || defaultActor;
    const id = allocateId({ id: input.id, name: input.name, used: bundle.listIds(workspacePath) });
    const api = {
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
    const sql = input.sql ?? DEFAULT_SQL;
    const params = input.params ?? DEFAULT_PARAMS;
    const fields = input.fields ?? DEFAULT_FIELDS;
    bundle.writeDefinition(workspacePath, id, { api, sql, params, fields });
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

  function listApis({ query, status } = {}) {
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

  function loadApi(id) {
    const loaded = bundle.readBundle(workspacePath, id);
    let sqlAnalysis = null;
    try {
      sqlAnalysis = sql.analyzeSql(loaded.sql, {
        dialect: loaded.api.dataSource || loaded.api.source || "postgresql",
        operation: loaded.api.operation
      });
    } catch (err) {
      sqlAnalysis = {
        isValid: false,
        error: `SQL analysis error: ${err.message}`,
        diagnostics: [{ level: "error", message: err.message }]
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

  function listRecentAudit({ limit = 20 } = {}) {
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
    return rows.slice(0, Math.max(0, Number(limit) || 20)).map(({ order, ...row }) => row);
  }

  function isUnexpiredLock(lock, t) {
    return Boolean(lock && Date.parse(lock.expiresAt) > t.getTime());
  }

  function holdsValidLock(lock, actor, t) {
    return Boolean(lock && actor && lock.holder === actor.id && isUnexpiredLock(lock, t));
  }

  function throwLockHeld(lock) {
    throw new KernelError(CODES.SQLAPI_LOCK_HELD, `Edit lock held by '${lock.holder}'`, {
      holder: lock.holder,
      expiresAt: lock.expiresAt,
      retry: true
    });
  }

  function requireHolder(id, actor) {
    const caller = normalizeActor(actor) || defaultActor;
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (!holdsValidLock(lock, caller, t)) {
      if (isUnexpiredLock(lock, t)) throwLockHeld(lock);
      throw new KernelError(CODES.SQLAPI_LOCK_HELD, "Edit lock is not held by the caller", { retry: true });
    }
    return { caller, lock, t };
  }

  function lockDetails(lock) {
    return lock ? { holder: lock.holder, expiresAt: lock.expiresAt } : {};
  }

  function assertMutable(id, actor) {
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
    return { caller, lock, t, head, review };
  }

  function applyDefinitionPatch(id, patch) {
    const current = bundle.readDefinition(workspacePath, id);
    const next = {};
    if (patch.api !== undefined) next.api = { ...current.api, ...patch.api };
    if (patch.sql !== undefined) next.sql = patch.sql;
    if (patch.params !== undefined) next.params = patch.params;
    if (patch.fields !== undefined) next.fields = patch.fields;
    bundle.writeDefinition(workspacePath, id, next);
  }

  function writeHeadFromDisk(id) {
    const hash = definitionHash(bundle.bundleDir(workspacePath, id));
    bundle.writeHead(workspacePath, id, { definitionHash: hash });
    return hash;
  }

  function saveDefinition(id, actor, patch) {
    const { lock, t, review } = assertMutable(id, actor);
    if (patch) applyDefinitionPatch(id, patch);
    writeHeadFromDisk(id);
    const nextReview = { ...(review || {}) };
    if (nextReview.status !== "Published") nextReview.status = "Draft";
    nextReview.approved = false;
    delete nextReview.changesRequested;
    delete nextReview.approvedBy;
    delete nextReview.approvedAt;
    bundle.writeReview(workspacePath, id, nextReview);
    extendLock(id, lock, t);
    return { id };
  }

  function submitReview(id, actor) {
    const { lock, t, review } = assertMutable(id, actor);
    bundle.writeReview(workspacePath, id, { ...(review || {}), status: "Review" });
    writeHeadFromDisk(id);
    extendLock(id, lock, t);
    return { id };
  }

  function approve(id, actor) {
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

  function requestChanges(id, actor) {
    bundle.requireExists(workspacePath, id);
    const review = bundle.readReview(workspacePath, id) || {};
    const nextReview = {
      ...review,
      changesRequested: true,
      approved: false,
      status: "Draft"
    };
    delete nextReview.approvedHash;
    bundle.writeReview(workspacePath, id, nextReview);
    return { id };
  }

  function schedule(id, actor) {
    const { lock, t, review } = assertMutable(id, actor);
    bundle.writeReview(workspacePath, id, { ...(review || {}), scheduled: true, status: "Review" });
    writeHeadFromDisk(id);
    extendLock(id, lock, t);
    return { id };
  }

  function nextSnapshotNumber(id) {
    const numbers = bundle.listSnapshots(workspacePath, id);
    return numbers.length ? numbers[numbers.length - 1] + 1 : 1;
  }

  function emptySnapshot() {
    return { api: {}, sql: "", params: [], fields: [] };
  }

  function resolveToVersion(review, snapshots, requested) {
    if (requested !== undefined && requested !== null && requested !== "") {
      return Number(requested);
    }
    const current = Number(review?.version);
    const previous = snapshots.filter((n) => n < current);
    return previous.length ? previous[previous.length - 1] : null;
  }

  function publish(id, actor) {
    const { caller, lock, t, review } = assertMutable(id, actor);
    const definition = bundle.readDefinition(workspacePath, id);
    const risk = computeRisk({ ...definition.api, fields: definition.fields });
    if (risk === "High") {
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
    const nextReview = {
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

  function rollback(id, actor, toVersion) {
    const { caller, lock, t, review } = assertMutable(id, actor);
    let requested = toVersion;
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
      version: target,
      status: "Published",
      publishedAt: t.toISOString()
    });
    writeHeadFromDisk(id);
    bundle.appendAudit(workspacePath, id, {
      action: "ROLLBACK",
      actor: caller.id,
      version: target,
      at: t.toISOString(),
      ...(restoreDraft ? { restoredDraft: true } : {})
    });
    extendLock(id, lock, t);
    return { id, version: target, restoredDraft: restoreDraft };
  }

  function diff(id) {
    bundle.requireExists(workspacePath, id);
    const current = bundle.readDefinition(workspacePath, id);
    const numbers = bundle.listSnapshots(workspacePath, id);
    if (!numbers.length) {
      return { previous: emptySnapshot(), current };
    }
    const previous = bundle.readSnapshot(workspacePath, id, numbers[numbers.length - 1]) || emptySnapshot();
    return { previous, current };
  }

  function issueLock(id, holder, t, previous) {
    const lock = {
      holder: holder.id,
      source: holder.source,
      acquiredAt: previous?.acquiredAt ?? t.toISOString(),
      expiresAt: new Date(t.getTime() + lockTtlMinutes * 60 * 1000).toISOString(),
      definitionHash: definitionHash(bundle.bundleDir(workspacePath, id))
    };
    bundle.writeLock(workspacePath, id, lock);
    return lock;
  }

  function extendLock(id, lock, t) {
    const next = {
      ...lock,
      expiresAt: new Date(t.getTime() + lockTtlMinutes * 60 * 1000).toISOString()
    };
    bundle.writeLock(workspacePath, id, next);
    return next;
  }

  function acquireLock(id, actor) {
    const caller = normalizeActor(actor) || defaultActor;
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (isUnexpiredLock(lock, t) && lock.holder !== caller.id) {
      throwLockHeld(lock);
    }
    const previous = holdsValidLock(lock, caller, t) ? lock : null;
    return issueLock(id, caller, t, previous);
  }

  function renewLock(id, actor) {
    const { lock, t } = requireHolder(id, actor);
    return extendLock(id, lock, t);
  }

  function releaseLock(id, actor) {
    requireHolder(id, actor);
    bundle.deleteLock(workspacePath, id);
  }

  function breakLock(id, actor) {
    const caller = normalizeActor(actor) || defaultActor;
    bundle.deleteLock(workspacePath, id);
    bundle.appendAudit(workspacePath, id, { action: "BREAK", actor: caller.id, at: now().toISOString() });
  }

  function validate(id, actor) {
    const caller = normalizeActor(actor) || defaultActor;
    const definition = bundle.readDefinition(workspacePath, id);
    const messages = collectMessages(definition);
    const status = messages.length ? "Failed" : "Passed";
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (status === "Passed" && holdsValidLock(lock, caller, t)) {
      writeHeadFromDisk(id);
      extendLock(id, lock, t);
      return { status, messages };
    }
    const result = { status, messages };
    if (!holdsValidLock(lock, caller, t) && lock) {
      result.details = { lock: { holder: lock.holder, expiresAt: lock.expiresAt } };
    }
    return result;
  }

  function debug(id, actor, { params, fields } = {}) {
    const caller = normalizeActor(actor) || defaultActor;
    const definition = bundle.readDefinition(workspacePath, id);
    const messages = collectMessages(definition);
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (messages.length) {
      const blocked = { status: "Blocked", code: CODES.SQLAPI_VALIDATION_FAILED, resultRows: [] };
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
    if (holdsValidLock(lock, caller, t)) {
      extendLock(id, lock, t);
    }
    const result = {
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

function computeRisk(api) {
  if (api.operation === "DELETE") return "High";
  if (api.operation === "UPDATE") return "High";
  if ((api.fields || []).some((field) => field.permission === "Denied")) return "Medium";
  return "Low";
}

function collectMessages({ api, sql, params, fields }) {
  const messages = [];
  if (!String(api.name ?? "").trim()) messages.push("名称必填。");
  if (!String(api.path ?? "").startsWith("/")) messages.push("路由必须以 / 开头。");
  if (!String(sql ?? "").trim()) messages.push("SQL 必填。");
  if (["UPDATE", "DELETE"].includes(api.operation) && !/\bwhere\b/i.test(String(sql ?? ""))) {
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

function buildResultRows(definition, requestedNames) {
  let visibleFields = (definition.fields || []).filter((field) => field.permission === "Allowed");
  if (requestedNames && requestedNames.length) {
    const requested = new Set(requestedNames);
    visibleFields = visibleFields.filter((field) => requested.has(field.name));
  } else {
    visibleFields = visibleFields.slice(0, 5);
  }
  return [0, 1, 2].map((rowIndex) => {
    const row = {};
    visibleFields.forEach((field) => {
      row[field.name] = sampleValue(field, rowIndex);
    });
    return row;
  });
}

function sampleValue(field, index) {
  const values = {
    UUID: [`a8f3c2b${index}...`, `b7e1d2c${index}...`, `c1d2e3f${index}...`],
    TEXT: ["CHECKING", "SAVINGS", "CREDIT_CARD"],
    NUMERIC: ["1250.75", "5320.10", "-320.45"],
    INTEGER: ["42", "128", "1000"],
    TIMESTAMP: ["2026-05-14T10:15:30Z", "2026-05-14T09:42:11Z", "2026-05-13T16:22:05Z"],
    DATE: ["2026-05-01", "2026-04-01", "2026-03-01"]
  };
  return (values[field.type] || [`${field.name}_${index + 1}`])[index] || `${field.name}_${index + 1}`;
}

module.exports = { createKernel, sql, risk };
