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
    return { id, ...loaded };
  }

  return { createApi, listApis, loadApi };
}

module.exports = { createKernel };
