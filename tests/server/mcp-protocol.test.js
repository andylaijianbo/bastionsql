"use strict";

// MCP protocol negotiation and Streamable-HTTP session transport over a real
// server (review-08 §1-2), driven by TWO independent client implementations:
// one uses fetch + a streaming SSE reader, the other uses node:http and parses
// the raw response itself. Neither shares the server's own code.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createMockPgAdapter } = require("../helpers/mock-datasource");

async function seedServer() {
  const mockPg = createMockPgAdapter();
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    datasourceAdapters: { postgresql: mockPg }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
  await server.identity.createAccount({ id: "mcp-admin", name: "MCP Admin", roles: [ROLES.PLATFORM_ADMIN] });
  const admin = await server.identity.issueAuthorToken({ accountId: "mcp-admin" });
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
    proposedBy: { id: "mcp-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" }
  });
  await server.publication.activate({ candidateId: proposed.candidate.id, actor: { id: "mcp-admin", roles: [ROLES.PLATFORM_ADMIN] } });
  const agent = await server.identity.createConsumer({ id: "agent-a", name: "Agent A", kind: "agent", team: "default" });
  const other = await server.identity.createConsumer({ id: "agent-b", name: "Agent B", kind: "agent", team: "default" });
  const credA = await server.identity.issueConsumerCredential(agent.id, { name: "A Key" });
  const credB = await server.identity.issueConsumerCredential(other.id, { name: "B Key" });
  const binding = await server.store.bindings.create({
    consumerId: agent.id,
    apiId: "customer-balances",
    environment: "prod",
    allowedFields: ["account_id", "balance"],
    rateLimitPerMin: 100,
    approvedBy: "mcp-admin"
  });
    return { server, url: running.url, credA, credB, adminToken: admin.rawToken, binding };
  } catch (error) {
    await server.close();
    throw error;
  }
}

/**
 * Open a 2026-07-28 `subscriptions/listen` stream and hand back a reader that
 * can wait for a needle. This is the raw wire form of the call the official
 * client makes, so the assertion does not depend on the SDK being installed.
 */
async function openSubscription(url, token, id = "listen:1", filter = { toolsListChanged: true }) {
  const response = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "Mcp-Protocol-Version": "2026-07-28",
      Accept: "text/event-stream"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "subscriptions/listen",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {}
        },
        notifications: filter
      }
    })
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const count = (needle) => buffer.split(needle).length - 1;
  const readEvent = async (needle) => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (buffer.includes(needle)) return true;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    return buffer.includes(needle);
  };
  /**
   * Wait for the needle's occurrence count to STRICTLY EXCEED `seen`. The
   * stream is only pumped while someone reads it, so a second event has to be
   * awaited by reading again — asking for an occurrence the buffer already
   * holds would return immediately and silently assert nothing.
   */
  const readEventBeyond = async (needle, seen) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (count(needle) > seen) return true;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    return count(needle) > seen;
  };
  return { response, reader, readEvent, readEventBeyond, count, text: () => buffer };
}

async function postJson(url, token, body, headers = {}) {
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, headers: res.headers, body: json };
}

/** Client B: node:http only, with its own raw body accumulation. */
function rawPost(port, token, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.length,
          Authorization: `Bearer ${token}`,
          ...headers
        }
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

test("MCP: version negotiation, session transport, cross-consumer isolation, real list_changed", async () => {
  const { server, url, credA, credB, adminToken, binding } = await seedServer();
  const port = Number(new URL(url).port);
  try {
    // --- Client A (fetch) negotiates an explicit supported version. ---
    const init = await postJson(url, credA.rawSecret, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "client-a", version: "1.0.0" } }
    });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.equal(init.body.result.capabilities.tools.listChanged, true);
    const sessionId = init.headers.get("mcp-session-id");
    assert.ok(sessionId, "a session-based version returns an Mcp-Session-Id");
    assert.equal(init.headers.get("mcp-protocol-version"), "2025-06-18");

    // --- Client B (node:http) asks for a version the server does not support. ---
    const unsupported = await rawPost(port, credA.rawSecret, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" }
    });
    assert.equal(unsupported.status, 200);
    assert.equal(unsupported.body.result.protocolVersion, "2026-07-28", "the server answers with its latest supported version");
    assert.equal(unsupported.headers["mcp-session-id"], undefined, "the per-request-metadata model is stateless");

    // --- tools/list on the session, from BOTH client implementations. ---
    const listA = await postJson(
      url,
      credA.rawSecret,
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      { "Mcp-Session-Id": sessionId, "Mcp-Protocol-Version": "2025-06-18" }
    );
    assert.equal(listA.status, 200);
    assert.equal(listA.body.result.tools.length, 1);
    assert.equal(listA.body.result.tools[0].name, "customer_balances");

    const listB = await rawPost(
      port,
      credA.rawSecret,
      { jsonrpc: "2.0", id: 4, method: "tools/list" },
      { "Mcp-Session-Id": sessionId, "Mcp-Protocol-Version": "2025-06-18" }
    );
    assert.equal(listB.status, 200);
    assert.equal(listB.body.result.tools[0].name, "customer_balances");

    // --- A different consumer cannot use consumer A's session. ---
    const foreign = await postJson(
      url,
      credB.rawSecret,
      { jsonrpc: "2.0", id: 5, method: "tools/list" },
      { "Mcp-Session-Id": sessionId }
    );
    assert.equal(foreign.status, 404);

    // --- notifications/initialized is acknowledged with 202 and no body. ---
    const initialized = await postJson(
      url,
      credA.rawSecret,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "Mcp-Session-Id": sessionId }
    );
    assert.equal(initialized.status, 202);

    // --- The server-to-client stream carries a real tools/list_changed. ---
    const streamResponse = await fetch(`${url}/mcp`, {
      headers: { Authorization: `Bearer ${credA.rawSecret}`, "Mcp-Session-Id": sessionId, Accept: "text/event-stream" }
    });
    assert.equal(streamResponse.status, 200);
    const reader = streamResponse.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readEvent = async (needle) => {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (buffer.includes(needle)) return true;
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer.includes(needle);
    };
    assert.equal(await readEvent(": connected"), true);

    // Revoking the binding through the real management API changes tools/list.
    const revoke = await fetch(`${url}/manage/bindings/${binding.id}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(revoke.status, 200);
    assert.equal(await readEvent("notifications/tools/list_changed"), true, "the stream must receive list_changed");
    await reader.cancel();

    // --- DELETE terminates the session; later use is refused. ---
    const del = await fetch(`${url}/mcp`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${credA.rawSecret}`, "Mcp-Session-Id": sessionId }
    });
    assert.equal(del.status, 204);
    const afterDelete = await postJson(
      url,
      credA.rawSecret,
      { jsonrpc: "2.0", id: 6, method: "tools/list" },
      { "Mcp-Session-Id": sessionId }
    );
    assert.equal(afterDelete.status, 404);
  } finally {
    await server.close();
  }
});

test("MCP: a modern subscription is acknowledged in the 2026-07-28 shape and is told about activation and rollback", async () => {
  const { server, url, credA, adminToken } = await seedServer();
  try {
    const subscription = await openSubscription(url, credA.rawSecret, "listen:rollback-test");
    assert.equal(subscription.response.status, 200);
    assert.equal(subscription.response.headers.get("mcp-subscription-id"), "listen:rollback-test");

    // The acknowledgement must be the 2026-07-28 anchor: the method name, the
    // subscription id under its NAMESPACED `_meta` key (the client demuxes on
    // that key and a request id is a string), and the honored filter.
    assert.equal(await subscription.readEvent("notifications/subscriptions/acknowledged"), true);
    assert.equal(await subscription.readEvent("io.modelcontextprotocol/subscriptionId"), true);
    const ackPayload = subscription
      .text()
      .split("\n")
      .find((line) => line.startsWith("data: ") && line.includes("acknowledged"));
    const ack = JSON.parse(ackPayload.slice("data: ".length));
    assert.equal(ack.params._meta["io.modelcontextprotocol/subscriptionId"], "listen:rollback-test");
    assert.deepEqual(ack.params.notifications, { toolsListChanged: true });

    // --- activation notifies every consumer bound to the API -------------
    const admin = { id: "mcp-admin", roles: [ROLES.PLATFORM_ADMIN], team: "default" };
    const second = await server.publication.propose({
      apiId: "customer-balances",
      definition: {
        api: {
          name: "Customer Balances v2",
          description: "Renamed in release 2",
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
      proposedBy: admin
    });
    const activate = await fetch(`${url}/manage/candidates/${second.candidate.id}/activate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ environment: "prod" })
    });
    assert.equal(activate.status, 200);
    assert.equal(
      await subscription.readEvent("notifications/tools/list_changed"),
      true,
      "activating a release must notify the subscribers bound to that API"
    );

    // --- rollback notifies them too --------------------------------------
    const before = subscription.count("notifications/tools/list_changed");
    const rollback = await fetch(`${url}/manage/apis/customer-balances/rollback`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ toReleaseNo: 1, environment: "prod" })
    });
    assert.equal(rollback.status, 200);
    assert.equal(
      await subscription.readEventBeyond("notifications/tools/list_changed", before),
      true,
      "rolling a release back must notify the subscribers bound to that API"
    );

    // --- the disconnect releases the subscription ------------------------
    await subscription.reader.cancel();
    const releaseDeadline = Date.now() + 5000;
    while (server.mcpTransportStats().subscriptions !== 0 && Date.now() < releaseDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(server.mcpTransportStats().subscriptions, 0, "a cancelled listen stream must be released");
  } finally {
    await server.close();
  }
});
