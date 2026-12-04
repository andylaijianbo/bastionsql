"use strict";

// Second real MCP client, written in Python (review-31 / review-67): the
// JavaScript client lives in tests/server/mcp-protocol.test.js; this one proves
// the protocol works for a different language and runtime. It is not a copy of
// the server's own logic and does not reuse the JS client.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

const CLIENT = path.join(__dirname, "..", "clients", "mcp_client.py");

/**
 * Resolve a real Python 3 interpreter. `python3` is not always on PATH on
 * Windows (the store shim reports 9009), so the launcher forms are tried in
 * order and a missing interpreter is a failure with the exact reason, never a
 * silent skip of the second client.
 */
function resolvePython() {
  const candidates = process.env.DATAAPI_PYTHON
    ? [[process.env.DATAAPI_PYTHON]]
    : [["python3"], ["py", "-3"], ["python"]];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate[0], [...candidate.slice(1), "-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8"
    });
    if (probe.status === 0 && String(probe.stdout).trim() === "3") return candidate;
  }
  return null;
}

/**
 * Run the Python client asynchronously. `spawnSync` would block this process's
 * event loop, and the server under test lives in the same process, so the
 * request could never be answered.
 */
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

test("a real Python MCP client completes initialize / tools-list / tools-call", async () => {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    await server.identity.createAccount({ id: "py-admin", name: "Py Admin", roles: [ROLES.PLATFORM_ADMIN] });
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
      proposedBy: { id: "py-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
    });
    await server.publication.activate({ candidateId: proposed.candidate.id, actor: { id: "py-admin", roles: [ROLES.PLATFORM_ADMIN] } });
    const agent = await server.identity.createConsumer({ id: "py-agent", name: "Python Agent", kind: "agent", team: "default" });
    const cred = await server.identity.issueConsumerCredential(agent.id, { name: "Py Key" });
    await server.store.bindings.create({
      consumerId: agent.id,
      apiId: "customer-balances",
      environment: "prod",
      allowedFields: ["account_id", "balance"],
      rateLimitPerMin: 100,
      approvedBy: "py-admin"
    });

    const python = resolvePython();
    assert.ok(
      python,
      "a Python 3 interpreter is required for the second real MCP client (tried: python3, py -3, python)"
    );
    const result = await runPython(
      python[0],
      [
        ...python.slice(1),
        CLIENT,
        "--url",
        `${running.url}/mcp`,
        "--token",
        cred.rawSecret,
        "--protocol-version",
        "2025-06-18",
        "--tool",
        "customer_balances"
      ]
    );
    assert.equal(
      result.status,
      0,
      `python client failed (status ${result.status}, signal ${result.signal}): ` +
        `stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`
    );
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.initializeStatus, 200);
    assert.equal(payload.protocolVersion, "2025-06-18");
    assert.equal(payload.listChanged, true);
    assert.ok(payload.sessionId, "the session-based version returns a session id");
    assert.equal(payload.listStatus, 200);
    assert.deepEqual(payload.toolNames, ["customer_balances"]);
    assert.equal(payload.callStatus, 200);
    assert.equal(payload.callIsError, false);
    // The result shape matches the shared execution service: the rows the
    // binding allows, exactly as the JavaScript client sees them.
    assert.equal(payload.callStructured.data.length, 1);
    assert.deepEqual(payload.callStructured.data[0], { account_id: "acc-1", balance: "5000" });
  } finally {
    await server.close();
  }
});
