"use strict";

// Standard-client interoperability (review-31 / review-67): the OFFICIAL MCP
// client is used as an independent implementation against this server. The
// official package is pinned and installed inside tools/mcp-client only, never
// as a project dependency. If it is not installed the test fails with the exact
// install command instead of silently skipping the standard-interop
// requirement.
//
// The connection is opened with EXPLICIT modern negotiation
// (`versionNegotiation: { mode: { pin: "2026-07-28" } }`). In pin mode the
// client's ONLY evidence that the server speaks the revision is its answer to a
// `server/discover` probe sent before any handshake, and there is no fallback:
// if the probe is refused the connection fails outright. That is exactly why
// this test is the one that proves the per-request-metadata transport is real.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

const SDK_DIR = path.join(__dirname, "..", "..", "tools", "mcp-client");
const PINNED_PROTOCOL_VERSION = "2026-07-28";

function loadSdk() {
  const manifest = path.join(SDK_DIR, "node_modules", "@modelcontextprotocol", "client", "package.json");
  if (!fs.existsSync(manifest)) {
    assert.fail(
      "the official MCP client is not installed; run: cd tools/mcp-client && npm install (pinned @modelcontextprotocol/client)"
    );
  }
  const installed = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const pinned = JSON.parse(fs.readFileSync(path.join(SDK_DIR, "package.json"), "utf8"));
  // The package is ESM-first but ships a CJS build, so `require` is enough and
  // keeps this test in the same module system as the rest of the suite.
  return {
    sdk: require(path.join(SDK_DIR, "node_modules", "@modelcontextprotocol", "client")),
    installedVersion: installed.version,
    pinnedVersion: pinned.dependencies["@modelcontextprotocol/client"]
  };
}

async function seedServer() {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    await server.identity.createAccount({ id: "sdk-admin", name: "SDK Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const admin = await server.identity.issueAuthorToken({ accountId: "sdk-admin" });
    await server.datasources.register({ id: "pg-main", name: "Main" });
    mockPg.seedMockTable("pg-main", "accounts", [{ account_id: "acc-1", balance: "5000" }]);
    const proposed = await server.publication.propose({
      apiId: "sdk-balances",
      definition: {
        api: {
          name: "SDK Balances",
          description: "Balances for the SDK client",
          operation: "SELECT",
          method: "GET",
          path: "/sdk/balances",
          dataSource: "pg-main",
          limits: { timeoutMs: 3000, maxRows: 100 }
        },
        sql: "SELECT account_id, balance FROM accounts",
        params: [],
        fields: [
          { name: "account_id", type: "STRING", permission: "Allowed" },
          { name: "balance", type: "NUMERIC", permission: "Allowed" }
        ]
      },
      proposedBy: { id: "sdk-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
    });
    await server.publication.activate({
      candidateId: proposed.candidate.id,
      actor: { id: "sdk-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
    });
    const consumer = await server.identity.createConsumer({ id: "sdk-agent", name: "SDK Agent", kind: "agent", team: "default" });
    const cred = await server.identity.issueConsumerCredential(consumer.id, { name: "SDK Key" });
    const binding = await server.store.bindings.create({
      consumerId: consumer.id,
      apiId: "sdk-balances",
      environment: "prod",
      allowedFields: ["account_id", "balance"],
      rateLimitPerMin: 100,
      approvedBy: "sdk-admin"
    });
    return { server, url: running.url, cred, binding, adminToken: admin.rawToken };
  } catch (error) {
    await server.close();
    throw error;
  }
}

function connect(sdk, url, token) {
  const transport = new sdk.StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  const client = new sdk.Client(
    { name: "dataapi-sdk-interop", version: "1.0.0" },
    { capabilities: {}, versionNegotiation: { mode: { pin: PINNED_PROTOCOL_VERSION } } }
  );
  return { client, transport };
}

test("the official MCP client negotiates 2026-07-28 via server/discover, lists, calls, errors, subscribes and releases on disconnect", async () => {
  const { sdk, installedVersion, pinnedVersion } = loadSdk();
  assert.equal(installedVersion, pinnedVersion, "the official client version must match the pinned version");

  const { server, url, cred, binding, adminToken } = await seedServer();
  let client = null;
  let subscription = null;
  try {
    const opened = connect(sdk, url, cred.rawSecret);
    client = opened.client;
    await client.connect(opened.transport);

    // The probe result — not a handshake — is what fixed the revision: the
    // client only reaches the modern era when server/discover offered the
    // pinned revision, and the server identity it reports came from the
    // namespaced `_meta` key of that same result.
    assert.equal(client.getProtocolEra(), "modern", "server/discover must offer the pinned revision");
    assert.deepEqual(client.getServerVersion(), { name: "dataapi-studio-server", version: "1.0.0" });
    assert.equal(client.getServerCapabilities().tools.listChanged, true);

    const tools = await client.listTools();
    assert.equal(tools.tools.length, 1);
    assert.equal(tools.tools[0].name, "sdk_balances");

    const call = await client.callTool({ name: "sdk_balances", arguments: {} });
    assert.equal(call.isError, false, JSON.stringify(call));
    assert.equal(call.structuredContent.data.length, 1);
    assert.deepEqual(call.structuredContent.data[0], { account_id: "acc-1", balance: "5000" });

    // A tool-level failure is reported as a result with isError, never as a
    // transport error: the caller keeps its connection and reads the code.
    const failed = await client.callTool({ name: "sdk_missing", arguments: {} });
    assert.equal(failed.isError, true, JSON.stringify(failed));
    assert.match(failed.content[0].text, /SQLAPI_[A-Z_]+:/);

    // --- subscriptions/listen on the modern era -------------------------
    const changes = [];
    client.setNotificationHandler("notifications/tools/list_changed", () => {
      changes.push(Date.now());
    });
    subscription = await client.listen({ toolsListChanged: true });
    assert.equal(subscription.honoredFilter.toolsListChanged, true, "the server must confirm the honored filter");
    assert.equal(server.mcpTransportStats().subscriptions, 1);

    // A real change to what this consumer may see: revoking the binding
    // through the management API drops the tool from tools/list.
    const revoke = await fetch(`${url}/manage/bindings/${binding.id}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(revoke.status, 200);
    const deadline = Date.now() + 5000;
    while (changes.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(changes.length > 0, true, "the subscription stream must carry notifications/tools/list_changed");

    // --- disconnect releases the server-side resources -------------------
    await subscription.close();
    assert.equal(await subscription.closed, "local");
    subscription = null;
    const releaseDeadline = Date.now() + 5000;
    while (server.mcpTransportStats().subscriptions !== 0 && Date.now() < releaseDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(server.mcpTransportStats(), { sessions: 0, streams: 0, subscriptions: 0 });

    await client.close();
    client = null;
    assert.deepEqual(server.mcpTransportStats(), { sessions: 0, streams: 0, subscriptions: 0 });
  } finally {
    if (subscription) await subscription.close().catch(() => {});
    if (client) await client.close().catch(() => {});
    await server.close();
  }
});
