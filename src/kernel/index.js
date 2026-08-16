const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const bundle = require("./bundle");
const { definitionHash } = require("./hash");
const { allocateId } = require("./slug");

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
    const hash = definitionHash(bundle.bundleDir(workspacePath, id));
    const t = now();
    bundle.writeHead(workspacePath, id, { definitionHash: hash });
    bundle.writeReview(workspacePath, id, {
      status: "Draft",
      version: 1,
      approved: false,
      changesRequested: false,
      scheduled: false,
      publishedAt: null
    });
    bundle.writeLock(workspacePath, id, {
      holder: holder.id,
      source: holder.source,
      acquiredAt: t.toISOString(),
      expiresAt: new Date(t.getTime() + lockTtlMinutes * 60 * 1000).toISOString(),
      definitionHash: hash
    });
    return { id };
  }

  function listApis({ query, status } = {}) {
    const needle = (query || "").trim().toLowerCase();
    return bundle.listIds(workspacePath).flatMap((id) => {
      const { api } = bundle.readDefinition(workspacePath, id);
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
        status: review.status,
        version: review.version
      }];
    });
  }

  function loadApi(id) {
    const loaded = bundle.readBundle(workspacePath, id);
    return { id, ...loaded, risk: computeRisk({ ...loaded.api, fields: loaded.fields }) };
  }

  function holdsValidLock(lock, actor, t) {
    return Boolean(lock && actor && lock.holder === actor.id && Date.parse(lock.expiresAt) > t.getTime());
  }

  function validate(id, actor) {
    const caller = normalizeActor(actor) || defaultActor;
    const definition = bundle.readDefinition(workspacePath, id);
    const messages = collectMessages(definition);
    const status = messages.length ? "Failed" : "Passed";
    const lock = bundle.readLock(workspacePath, id);
    const t = now();
    if (status === "Passed" && holdsValidLock(lock, caller, t)) {
      const hash = definitionHash(bundle.bundleDir(workspacePath, id));
      bundle.writeHead(workspacePath, id, { definitionHash: hash });
      bundle.writeLock(workspacePath, id, {
        ...lock,
        expiresAt: new Date(t.getTime() + lockTtlMinutes * 60 * 1000).toISOString()
      });
      return { status, messages };
    }
    const result = { status, messages };
    if (!holdsValidLock(lock, caller, t) && lock) {
      result.details = { lock: { holder: lock.holder, expiresAt: lock.expiresAt } };
    }
    return result;
  }

  return { createApi, listApis, loadApi, validate };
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
  return messages;
}

module.exports = { createKernel };
