const fs = require("node:fs");
const path = require("node:path");
const yaml = require("yaml");
const { CODES, KernelError } = require("./errors");

function bundleDir(workspacePath, id) {
  return path.join(workspacePath, "apis", id);
}

function stateDir(workspacePath, id) {
  return path.join(bundleDir(workspacePath, id), ".state");
}

function exists(workspacePath, id) {
  try {
    return fs.statSync(bundleDir(workspacePath, id)).isDirectory();
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

function requireExists(workspacePath, id) {
  if (!exists(workspacePath, id)) {
    throw new KernelError(CODES.SQLAPI_NOT_FOUND, `SQL API '${id}' not found`);
  }
}

function listIds(workspacePath) {
  const apisDir = path.join(workspacePath, "apis");
  let entries;
  try {
    entries = fs.readdirSync(apisDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

function parseYaml(text) {
  return yaml.parse(text) ?? null;
}

function writeYaml(filePath, value) {
  fs.writeFileSync(filePath, yaml.stringify(value, { lineWidth: 0 }));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonFile(filePath, { missing = "throw", id, name } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      if (missing === "null") return null;
      throw new KernelError(CODES.SQLAPI_STATE_CORRUPT, `Missing ${name} for '${id}'`);
    }
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new KernelError(CODES.SQLAPI_STATE_CORRUPT, `Unreadable ${name} for '${id}'`);
  }
}

function readDefinition(workspacePath, id) {
  requireExists(workspacePath, id);
  const dir = bundleDir(workspacePath, id);
  const api = parseYaml(readText(path.join(dir, "api.yaml"))) || {};
  const sql = readText(path.join(dir, "query.sql"));
  const params = parseYaml(readText(path.join(dir, "params.yaml"))) || [];
  const fields = parseYaml(readText(path.join(dir, "fields.yaml"))) || [];
  return { api, sql, params, fields };
}

function writeDefinition(workspacePath, id, { api, sql, params, fields }) {
  const dir = bundleDir(workspacePath, id);
  fs.mkdirSync(dir, { recursive: true });
  if (api !== undefined) writeYaml(path.join(dir, "api.yaml"), api);
  if (sql !== undefined) fs.writeFileSync(path.join(dir, "query.sql"), sql ?? "");
  if (params !== undefined) writeYaml(path.join(dir, "params.yaml"), params ?? []);
  if (fields !== undefined) writeYaml(path.join(dir, "fields.yaml"), fields ?? []);
}

function readHead(workspacePath, id) {
  requireExists(workspacePath, id);
  return readJsonFile(path.join(stateDir(workspacePath, id), "head.json"), {
    id,
    name: "head.json"
  });
}

function writeHead(workspacePath, id, head) {
  writeJson(path.join(stateDir(workspacePath, id), "head.json"), head);
}

function readLock(workspacePath, id) {
  requireExists(workspacePath, id);
  return readJsonFile(path.join(stateDir(workspacePath, id), "lock.json"), {
    missing: "null",
    id,
    name: "lock.json"
  });
}

function writeLock(workspacePath, id, lock) {
  writeJson(path.join(stateDir(workspacePath, id), "lock.json"), lock);
}

function deleteLock(workspacePath, id) {
  requireExists(workspacePath, id);
  try {
    fs.unlinkSync(path.join(stateDir(workspacePath, id), "lock.json"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function readReview(workspacePath, id) {
  requireExists(workspacePath, id);
  return readJsonFile(path.join(stateDir(workspacePath, id), "review.json"), {
    missing: "null",
    id,
    name: "review.json"
  });
}

function writeReview(workspacePath, id, review) {
  writeJson(path.join(stateDir(workspacePath, id), "review.json"), review);
}

function appendAudit(workspacePath, id, event) {
  const filePath = path.join(stateDir(workspacePath, id), "audit.jsonl");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`);
}

function readAudit(workspacePath, id) {
  const text = readText(path.join(stateDir(workspacePath, id), "audit.jsonl"));
  return text.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function versionsDir(workspacePath, id) {
  return path.join(stateDir(workspacePath, id), "versions");
}

function listSnapshots(workspacePath, id) {
  let names;
  try {
    names = fs.readdirSync(versionsDir(workspacePath, id));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const numbers = new Set();
  for (const name of names) {
    const match = /^v(\d+)\.(yaml|sql)$/.exec(name);
    if (match) numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a, b) => a - b);
}

function snapshotPaths(workspacePath, id, n) {
  const dir = versionsDir(workspacePath, id);
  return {
    yaml: path.join(dir, `v${n}.yaml`),
    sql: path.join(dir, `v${n}.sql`)
  };
}

function writeSnapshot(workspacePath, id, n, { api, sql, params, fields }) {
  const files = snapshotPaths(workspacePath, id, n);
  fs.mkdirSync(path.dirname(files.yaml), { recursive: true });
  writeYaml(files.yaml, { api, params, fields });
  fs.writeFileSync(files.sql, sql ?? "");
}

function readSnapshot(workspacePath, id, n) {
  const files = snapshotPaths(workspacePath, id, n);
  if (!fs.existsSync(files.yaml) && !fs.existsSync(files.sql)) return null;
  const parsed = parseYaml(readText(files.yaml)) || {};
  return {
    api: parsed.api || {},
    params: parsed.params || [],
    fields: parsed.fields || [],
    sql: readText(files.sql)
  };
}

function readBundle(workspacePath, id) {
  const definition = readDefinition(workspacePath, id);
  return {
    ...definition,
    head: readHead(workspacePath, id),
    lock: readLock(workspacePath, id),
    review: readReview(workspacePath, id)
  };
}

module.exports = {
  appendAudit,
  bundleDir,
  deleteLock,
  exists,
  listIds,
  listSnapshots,
  readBundle,
  readAudit,
  readDefinition,
  readHead,
  readLock,
  readReview,
  readSnapshot,
  requireExists,
  writeDefinition,
  writeHead,
  writeLock,
  writeReview,
  writeSnapshot
};
