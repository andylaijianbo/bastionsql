const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-ws-"));
  fs.writeFileSync(path.join(root, "studio.yaml"), "actor: alice\nlockTtlMinutes: 30\nenv: Dev\n");
  fs.mkdirSync(path.join(root, "apis"));
  return root;
}

module.exports = { makeWorkspace };
