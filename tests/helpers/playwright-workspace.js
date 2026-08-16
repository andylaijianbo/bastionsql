const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "../..");
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-pw-"));
fs.copyFileSync(path.join(repoRoot, "studio.yaml"), path.join(workspace, "studio.yaml"));
fs.cpSync(path.join(repoRoot, "apis"), path.join(workspace, "apis"), { recursive: true });

const child = spawn(
  process.execPath,
  [path.join(repoRoot, "src/cli/bin.js"), "serve", "--port", "4173", "--workspace", workspace],
  { stdio: "inherit" }
);

const shutdown = () => {
  if (child.exitCode == null && !child.killed) child.kill();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", shutdown);

child.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
