"use strict";

// CLI audit chain commands against a real server and a real SQLite store
// (review-07 §2, ADR-0033): a clean chain verifies, a tampered row and a
// deleted tail are both detected against an externally stored checkpoint.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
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

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, DATAAPI_SECRET_KEY: "test_secret_key_strictly_32_bytes_value" }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("dataapi audit verify/export/checkpoint detect tampering and a deleted tail", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-audit-cli-"));
  const dbPath = path.join(dir, "audit.sqlite");
  const workspace = makeWorkspace();
  const server = createStudioServer({ sqlitePath: dbPath, allowedHosts: ["127.0.0.1", "localhost"] });
  const running = await server.listen(0, "127.0.0.1");
  const tokenFile = path.join(dir, "token");
  const exportFile = path.join(dir, "export.json");

  try {
    await server.identity.createAccount({ id: "audit-admin", name: "Audit Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const author = await server.identity.issueAuthorToken({ accountId: "audit-admin" });
    fs.writeFileSync(tokenFile, author.rawToken, { mode: 0o600 });
    for (let i = 0; i < 3; i += 1) {
      await server.identity.createAccount({ id: "extra-" + i, name: "Extra " + i, roles: [ROLES.REVIEWER] });
    }
    const baseArgs = ["--server", running.url, "--token-file", tokenFile, "--workspace", workspace];

    const clean = await runCli(["audit", "verify", ...baseArgs]);
    assert.equal(clean.code, 0, clean.stderr + clean.stdout);
    assert.match(clean.stdout, /chain verified/);
    assert.match(clean.stdout, /no external checkpoint: tail deletion not provable/);

    const checkpointFile = path.join(dir, "checkpoint.json");
    const made = await runCli(["audit", "checkpoint", "--path", checkpointFile, ...baseArgs]);
    assert.equal(made.code, 0, made.stderr + made.stdout);
    const checkpoint = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
    assert.ok(checkpoint.sequence >= 3);

    const withCheckpoint = await runCli(["audit", "verify", "--path", checkpointFile, ...baseArgs]);
    assert.equal(withCheckpoint.code, 0, withCheckpoint.stderr + withCheckpoint.stdout);
    assert.match(withCheckpoint.stdout, /chain verified/);

    const exported = await runCli(["audit", "export", "--path", exportFile, ...baseArgs]);
    assert.equal(exported.code, 0, exported.stderr + exported.stdout);
    const exportBody = JSON.parse(fs.readFileSync(exportFile, "utf8"));
    assert.equal(exportBody.verified, true);
    assert.equal(exportBody.count, exportBody.rows.length);

    // Tamper one stored audit row directly in the database file.
    const db = new DatabaseSync(dbPath);
    const original = db.prepare("SELECT summary FROM audit_events WHERE sequence = 1").get();
    db.prepare("UPDATE audit_events SET summary = 'tampered' WHERE sequence = 1").run();
    db.close();

    const tampered = await runCli(["audit", "verify", "--path", checkpointFile, ...baseArgs]);
    assert.equal(tampered.code, 1, "a tampered chain must fail the command");
    assert.match(tampered.stdout, /chain FAILED/);
    assert.match(tampered.stdout, /reason=hmac/);

    // Restore the row, then remove the newest rows so the stored head no longer
    // reaches the externally checkpointed head. That is what a tail deletion
    // looks like to an operator holding a checkpoint: the remaining chain
    // verifies, but it ends before the head they recorded outside the database.
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("UPDATE audit_events SET summary = ? WHERE sequence = 1").run(original.summary);
    const tail = db2.prepare("SELECT MAX(sequence) AS max FROM audit_events").get();
    assert.ok(Number(tail.max) > checkpoint.sequence, "the checkpoint write must have appended a new row");
    db2.prepare("DELETE FROM audit_events WHERE sequence >= ?").run(checkpoint.sequence);
    db2.close();

    const tailDeleted = await runCli(["audit", "verify", "--path", checkpointFile, ...baseArgs]);
    assert.equal(tailDeleted.code, 1, "a deleted tail must fail against the external checkpoint");
    assert.match(tailDeleted.stdout, /reason=tail-deleted/);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
