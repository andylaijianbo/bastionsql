"use strict";

// Official-client interoperability, second language (review-67 item 2): the
// OFFICIAL Python SDK (pinned in tools/mcp-python-client/requirements.txt) is
// the independent witness here, exactly as the official TypeScript client is in
// mcp-sdk-interop.test.js. The hand-written stdlib client in
// tests/clients/mcp_client.py stays as a THIRD, fully independent
// implementation; it is not replaced by this test.
//
// The Python client connects with `mode='auto'`, which probes `server/discover`
// before any handshake and adopts the modern era only when the server offers a
// modern revision — so a passing run means a second official implementation
// reached the same agreement about the protocol.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

const TOOL_DIR = path.join(__dirname, "..", "..", "tools", "mcp-python-client");
const CLIENT = path.join(TOOL_DIR, "client.py");
const PINNED_PROTOCOL_VERSION = "2026-07-28";

/**
 * The pinned SDK lives in this directory's own virtual environment. A missing
 * environment is reported with the exact bootstrap command rather than skipped:
 * an interop requirement that quietly skips itself is not a requirement.
 */
function resolvePython() {
  const candidates =
    process.platform === "win32"
      ? [path.join(TOOL_DIR, ".venv", "Scripts", "python.exe")]
      : [path.join(TOOL_DIR, ".venv", "bin", "python")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  assert.fail(
    "the official Python MCP SDK environment is missing; run:\n" +
      `  py -3 -m venv "${path.join(TOOL_DIR, ".venv")}"\n` +
      `  "${path.join(TOOL_DIR, ".venv", "Scripts", "pip.exe")}" install -r "${path.join(TOOL_DIR, "requirements.txt")}"`
  );
}

function runPython(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

test("the official Python MCP SDK client negotiates 2026-07-28 via server/discover, lists, calls and subscribes", async () => {
  const pinned = fs.readFileSync(path.join(TOOL_DIR, "requirements.txt"), "utf8").trim();
  assert.match(pinned, /mcp==/, "the official Python SDK must be pinned to an exact version");

  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    await server.identity.createAccount({ id: "py-sdk-admin", name: "Py SDK Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const admin = await server.identity.issueAuthorToken({ accountId: "py-sdk-admin" });
    await server.datasources.register({ id: "pg-main", name: "Main DB" });
    mockPg.seedMockTable("pg-main", "accounts", [{ account_id: "acc-1", balance: "5000" }]);
    const proposed = await server.publication.propose({
      apiId: "customer-balances",
      definition: {
        api: {
          name: "Customer Balances",
          description: "Fetch customer account balances",
          operation: "SELECT",
          method: "GET",
          path: "/customers/balances",
          dataSource: "pg-main",
          limits: { timeoutMs: 3000, maxRows: 1000 }
        },
        sql: "SELECT account_id, balance FROM accounts",
        params: [],
        fields: [
          { name: "account_id", type: "STRING", permission: "Allowed" },
          { name: "balance", type: "NUMERIC", permission: "Allowed" }
        ]
      },
      proposedBy: { id: "py-sdk-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
    });
    await server.publication.activate({
      candidateId: proposed.candidate.id,
      actor: { id: "py-sdk-admin", roles: [ROLES.PLATFORM_ADMIN] }
    });
    const agent = await server.identity.createConsumer({ id: "py-sdk-agent", name: "Py SDK Agent", kind: "agent", team: "default" });
    const cred = await server.identity.issueConsumerCredential(agent.id, { name: "Py SDK Key" });
    const binding = await server.store.bindings.create({
      consumerId: agent.id,
      apiId: "customer-balances",
      environment: "prod",
      allowedFields: ["account_id", "balance"],
      rateLimitPerMin: 100,
      approvedBy: "py-sdk-admin"
    });

    const python = resolvePython();
    const result = await runPython(python, [
      "-I",
      CLIENT,
      "--url",
      running.url,
      "--token",
      cred.rawSecret,
      "--admin-token",
      admin.rawToken,
      "--binding-id",
      binding.id,
      "--tool",
      "customer_balances"
    ]);
    assert.equal(
      result.status,
      0,
      `official Python client failed (status ${result.status}, signal ${result.signal}): ` +
        `stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`
    );
    const payload = JSON.parse(result.stdout.trim().split("\n").pop());
    assert.equal(payload.ok, true, JSON.stringify(payload));
    const report = payload.report;

    // The revision was fixed by the probe result, not by a handshake.
    assert.equal(report.protocolVersion, PINNED_PROTOCOL_VERSION);
    assert.deepEqual(report.serverInfo, { name: "dataapi-studio-server", version: "1.0.0" });

    assert.deepEqual(report.toolNames, ["customer_balances"]);
    assert.equal(report.callOk, true);
    assert.equal(report.callData.data.length, 1);
    assert.deepEqual(report.callData.data[0], { account_id: "acc-1", balance: "5000" });

    // A tool-level failure stays a result on the connection.
    assert.equal(report.callError, true);
    assert.match(report.callErrorText, /SQLAPI_[A-Z_]+:/);

    // The subscription ack carried the honored filter, and the real change
    // (the binding being revoked) reached the stream.
    assert.equal(report.honoredToolsListChanged, true);
    assert.equal(report.revokeStatus, 200);
    assert.ok(report.changeNotifications >= 1, `no change notification arrived: ${JSON.stringify(report)}`);
    assert.equal(report.closedCleanly, true);
  } finally {
    await server.close();
  }
});
