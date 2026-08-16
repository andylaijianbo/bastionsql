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

module.exports = { definitionHash };
