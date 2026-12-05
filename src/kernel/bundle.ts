const fs = require("node:fs") as typeof import("node:fs");
const path = require("node:path") as typeof import("node:path");
const yaml = require("yaml") as {
  parse: (text: string) => unknown;
  stringify: (value: unknown, options?: Record<string, unknown>) => string;
};
const { CODES, KernelError } = require("./errors") as {
  CODES: Record<string, string>;
  KernelError: new (
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) => Error & { code: string; traceId: string; details: Record<string, unknown> };
};

export interface ApiDefinitionMeta {
  id?: string;
  name?: string;
  method?: string;
  operation?: string;
  path?: string;
  owner?: string;
  group?: string;
  source?: string;
  dataSource?: string;
  schema?: string;
  security?: string;
  cache?: string;
  [key: string]: unknown;
}

export interface ApiParam {
  name?: string;
  type?: string;
  source?: string;
  example?: unknown;
  required?: boolean;
  [key: string]: unknown;
}

export interface ApiField {
  name: string;
  type?: string;
  permission?: string;
  sensitive?: boolean;
  [key: string]: unknown;
}

export interface ApiDefinition {
  api: ApiDefinitionMeta;
  sql: string;
  params: ApiParam[];
  fields: ApiField[];
}

export interface ApiHead {
  definitionHash: string;
  [key: string]: unknown;
}

export interface ApiLock {
  holder: string;
  source?: string;
  acquiredAt: string;
  expiresAt: string;
  definitionHash?: string;
}

export interface ApiReview {
  status?: string;
  version?: number;
  approved?: boolean;
  approvedHash?: string;
  changesRequested?: boolean;
  approvedBy?: string;
  approvedAt?: string;
  scheduled?: boolean;
  publishedAt?: string | null;
  [key: string]: unknown;
}

export interface AuditEvent {
  action: string;
  actor: string;
  version?: number;
  at: string;
  restoredDraft?: boolean;
  [key: string]: unknown;
}

export interface ApiBundle extends ApiDefinition {
  head: ApiHead;
  lock: ApiLock | null;
  review: ApiReview | null;
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT");
}

function bundleDir(workspacePath: string, id: string): string {
  return path.join(workspacePath, "apis", id);
}

function stateDir(workspacePath: string, id: string): string {
  return path.join(bundleDir(workspacePath, id), ".state");
}

function exists(workspacePath: string, id: string): boolean {
  try {
    return fs.statSync(bundleDir(workspacePath, id)).isDirectory();
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

function requireExists(workspacePath: string, id: string): void {
  if (!exists(workspacePath, id)) {
    throw new KernelError(CODES.SQLAPI_NOT_FOUND, `SQL API '${id}' not found`);
  }
}

function listIds(workspacePath: string): string[] {
  const apisDir = path.join(workspacePath, "apis");
  let entries: import("node:fs").Dirent[];
  try {
    entries = fs.readdirSync(apisDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function readText(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (isEnoent(err)) return "";
    throw err;
  }
}

function parseYaml(text: string): Record<string, unknown> | unknown[] | null {
  return (yaml.parse(text) as Record<string, unknown> | unknown[] | null | undefined) ?? null;
}

function writeYaml(filePath: string, value: unknown): void {
  fs.writeFileSync(filePath, yaml.stringify(value, { lineWidth: 0 }));
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonFile(
  filePath: string,
  { missing = "throw", id, name }: { missing?: "throw" | "null"; id?: string; name?: string } = {}
): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (isEnoent(err)) {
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

function readDefinition(workspacePath: string, id: string): ApiDefinition {
  requireExists(workspacePath, id);
  const dir = bundleDir(workspacePath, id);
  const api = (parseYaml(readText(path.join(dir, "api.yaml"))) as ApiDefinitionMeta | null) || {};
  const sql = readText(path.join(dir, "query.sql"));
  const params = (parseYaml(readText(path.join(dir, "params.yaml"))) as ApiParam[] | null) || [];
  const fields = (parseYaml(readText(path.join(dir, "fields.yaml"))) as ApiField[] | null) || [];
  return { api, sql, params, fields };
}

function writeDefinition(
  workspacePath: string,
  id: string,
  { api, sql, params, fields }: Partial<ApiDefinition>
): void {
  const dir = bundleDir(workspacePath, id);
  fs.mkdirSync(dir, { recursive: true });
  if (api !== undefined) writeYaml(path.join(dir, "api.yaml"), api);
  if (sql !== undefined) fs.writeFileSync(path.join(dir, "query.sql"), sql ?? "");
  if (params !== undefined) writeYaml(path.join(dir, "params.yaml"), params ?? []);
  if (fields !== undefined) writeYaml(path.join(dir, "fields.yaml"), fields ?? []);
}

function readHead(workspacePath: string, id: string): ApiHead {
  requireExists(workspacePath, id);
  return readJsonFile(path.join(stateDir(workspacePath, id), "head.json"), {
    id,
    name: "head.json"
  }) as ApiHead;
}

function writeHead(workspacePath: string, id: string, head: ApiHead): void {
  writeJson(path.join(stateDir(workspacePath, id), "head.json"), head);
}

function readLock(workspacePath: string, id: string): ApiLock | null {
  requireExists(workspacePath, id);
  return readJsonFile(path.join(stateDir(workspacePath, id), "lock.json"), {
    missing: "null",
    id,
    name: "lock.json"
  }) as ApiLock | null;
}

function writeLock(workspacePath: string, id: string, lock: ApiLock): void {
  writeJson(path.join(stateDir(workspacePath, id), "lock.json"), lock);
}

function deleteLock(workspacePath: string, id: string): void {
  requireExists(workspacePath, id);
  try {
    fs.unlinkSync(path.join(stateDir(workspacePath, id), "lock.json"));
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
}

function readReview(workspacePath: string, id: string): ApiReview | null {
  requireExists(workspacePath, id);
  return readJsonFile(path.join(stateDir(workspacePath, id), "review.json"), {
    missing: "null",
    id,
    name: "review.json"
  }) as ApiReview | null;
}

function writeReview(workspacePath: string, id: string, review: ApiReview): void {
  writeJson(path.join(stateDir(workspacePath, id), "review.json"), review);
}

function appendAudit(workspacePath: string, id: string, event: AuditEvent): void {
  const filePath = path.join(stateDir(workspacePath, id), "audit.jsonl");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`);
}

function readAudit(workspacePath: string, id: string): AuditEvent[] {
  const text = readText(path.join(stateDir(workspacePath, id), "audit.jsonl"));
  return text.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as AuditEvent];
    } catch {
      return [];
    }
  });
}

function versionsDir(workspacePath: string, id: string): string {
  return path.join(stateDir(workspacePath, id), "versions");
}

function listSnapshots(workspacePath: string, id: string): number[] {
  let names: string[];
  try {
    names = fs.readdirSync(versionsDir(workspacePath, id));
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const numbers = new Set<number>();
  for (const name of names) {
    const match = /^v(\d+)\.(yaml|sql)$/.exec(name);
    if (match) numbers.add(Number(match[1]));
  }
  return [...numbers].sort((a, b) => a - b);
}

function snapshotPaths(workspacePath: string, id: string, n: number): { yaml: string; sql: string } {
  const dir = versionsDir(workspacePath, id);
  return {
    yaml: path.join(dir, `v${n}.yaml`),
    sql: path.join(dir, `v${n}.sql`)
  };
}

function writeSnapshot(workspacePath: string, id: string, n: number, { api, sql, params, fields }: ApiDefinition): void {
  const files = snapshotPaths(workspacePath, id, n);
  fs.mkdirSync(path.dirname(files.yaml), { recursive: true });
  writeYaml(files.yaml, { api, params, fields });
  fs.writeFileSync(files.sql, sql ?? "");
}

function readSnapshot(workspacePath: string, id: string, n: number): ApiDefinition | null {
  const files = snapshotPaths(workspacePath, id, n);
  if (!fs.existsSync(files.yaml) && !fs.existsSync(files.sql)) return null;
  const parsed = (parseYaml(readText(files.yaml)) as Partial<ApiDefinition> | null) || {};
  return {
    api: parsed.api || {},
    params: parsed.params || [],
    fields: parsed.fields || [],
    sql: readText(files.sql)
  };
}

function readBundle(workspacePath: string, id: string): ApiBundle {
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
