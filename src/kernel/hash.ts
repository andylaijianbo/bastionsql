const crypto = require("node:crypto") as typeof import("node:crypto");
const fs = require("node:fs") as typeof import("node:fs");
const path = require("node:path") as typeof import("node:path");

const DEFINITION_FILES = ["api.yaml", "query.sql", "params.yaml", "fields.yaml"];

export interface DefinitionLike {
  api?: Record<string, unknown>;
  fields?: unknown[];
  params?: unknown[];
  sql?: string;
}

function readBytes(filePath: string): Buffer {
  try {
    return fs.readFileSync(filePath);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT") {
      return Buffer.alloc(0);
    }
    throw err;
  }
}

function definitionHash(dir: string): string {
  const hash = crypto.createHash("sha256");
  for (const file of DEFINITION_FILES) {
    hash.update(readBytes(path.join(dir, file)));
  }
  return `sha256:${hash.digest("hex")}`;
}

function canonicalStringify(obj: unknown): string {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(canonicalStringify).join(",") + "]";
  }
  const record = obj as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs = sortedKeys.map((k) => JSON.stringify(k) + ":" + canonicalStringify(record[k]));
  return "{" + pairs.join(",") + "}";
}

function computeDefinitionHash(definition: DefinitionLike): string {
  const canonical = canonicalStringify({
    api: definition.api || {},
    fields: definition.fields || [],
    params: definition.params || [],
    sql: String(definition.sql || "").replace(/\r\n/g, "\n").trim()
  });
  return "sha256:" + crypto.createHash("sha256").update(Buffer.from(canonical, "utf8")).digest("hex");
}

module.exports = { definitionHash, computeDefinitionHash, canonicalStringify };
