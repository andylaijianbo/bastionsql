"use strict";

// CLI identity commands against a real studio server (review-05 §2): the
// pending-code login, whoami, and logout, with the token kept in a 0600 file.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { makeWorkspace } = require("../helpers/workspace");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const CLI = path.resolve(__dirname, "../../src/cli/bin.js");

function runCli(args, { onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, DATAAPI_SECRET_KEY: "test_secret_key_strictly_32_bytes_value" }
    });
    let stdout = "";
    let stderr = "";
    let pending = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (onStderr) {
        pending += text;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop();
        for (const line of lines) onStderr(line);
      }
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("CLI login approves a device code, whoami reads it, logout clears it", async () => {
  const workspace = makeWorkspace();
  const server = createStudioServer({ ephemeral: true, allowedHosts: ["127.0.0.1", "localhost"] });
  const running = await server.listen(0);
  const tokenDir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-cli-token-"));
  const tokenFile = path.join(tokenDir, "token");

  try {
    await server.identity.createAccount({ id: "cli-admin", name: "CLI Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const author = await server.identity.issueAuthorToken({ accountId: "cli-admin" });

    let approval = null;
    const loginPromise = runCli(["login", "--server", running.url, "--token-file", tokenFile, "--workspace", workspace], {
      onStderr: (line) => {
        const match = line.match(/approve code:\s*([A-Z2-9]{8})/);
        if (match && !approval) {
          approval = fetch(`${running.url}/auth/device/approve`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${author.rawToken}` },
            body: JSON.stringify({ userCode: match[1] })
          });
        }
      }
    });
    const login = await loginPromise;
    assert.ok(approval, "the CLI must print a device code to approve");
    const approvalResponse = await approval;
    assert.equal(approvalResponse.status, 200);
    assert.equal(login.code, 0, `login failed: ${login.stderr}`);
    assert.ok(fs.existsSync(tokenFile));
    const stat = fs.statSync(tokenFile);
    // The token file is written with mode 0600. Windows does not apply POSIX
    // mode bits, so the strict check only runs where they are enforced; the
    // file is still verified to be non-empty everywhere.
    assert.ok(stat.size > 0);
    if (process.platform !== "win32") {
      assert.equal(stat.mode & 0o077, 0, "the token file must be owner-only");
    }

    const whoami = await runCli(["whoami", "--server", running.url, "--token-file", tokenFile, "--workspace", workspace]);
    assert.equal(whoami.code, 0, `whoami failed: ${whoami.stderr}`);
    assert.match(whoami.stdout, /cli-admin/);
    assert.match(whoami.stdout, /platform-admin/);

    const logout = await runCli(["logout", "--server", running.url, "--token-file", tokenFile, "--workspace", workspace]);
    assert.equal(logout.code, 0, `logout failed: ${logout.stderr}`);
    assert.equal(fs.existsSync(tokenFile), false);

    const afterLogout = await runCli(["whoami", "--server", running.url, "--token-file", tokenFile, "--workspace", workspace]);
    assert.equal(afterLogout.code, 1);
  } finally {
    await server.close();
    fs.rmSync(tokenDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
