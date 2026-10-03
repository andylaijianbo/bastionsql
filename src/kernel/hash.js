const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFINITION_FILES = ["api.yaml", "query.sql", "params.yaml", "fields.yaml"];

function readBytes(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return Buffer.alloc(0);
    throw err;
  }
}

function definitionHash(dir) {
  const hash = crypto.createHash("sha256");
  for (const file of DEFINITION_FILES) {
    hash.update(readBytes(path.join(dir, file)));
  }
  return `sha256:${hash.digest("hex")}`;
}

function canonicalStringify(obj) {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(canonicalStringify).join(",") + "]";
  }
  const sortedKeys = Object.keys(obj).sort();
  const pairs = sortedKeys.map((k) => JSON.stringify(k) + ":" + canonicalStringify(obj[k]));
  return "{" + pairs.join(",") + "}";
}

function computeDefinitionHash(definition) {
  const canonical = canonicalStringify({
    api: definition.api || {},
    fields: definition.fields || [],
    params: definition.params || [],
    sql: String(definition.sql || "").replace(/\r\n/g, "\n").trim()
  });
  return "sha256:" + crypto.createHash("sha256").update(Buffer.from(canonical, "utf8")).digest("hex");
}

module.exports = { definitionHash, computeDefinitionHash, canonicalStringify };
