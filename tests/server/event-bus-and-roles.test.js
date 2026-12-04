"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const {
  createMemoryEventBus,
  createStoreChangeEventBus,
  normalizeDomainEvent
} = require("../../src/infra/event-bus");
const { normalizeServerConfig, loadServerConfig } = require("../../src/server/config");
const { createStudioServer, createMemoryStore } = require("../../src/server");
const { CODES } = require("../../src/kernel/errors");
const { makeWorkspace } = require("../helpers/workspace");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const CLI_BIN = path.join(__dirname, "../../src/cli/bin.js");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function runCliSync(cwd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("close", (status) => resolve({ status, stdout, stderr }));
    proc.on("error", reject);
  });
}

function startCliAndWaitForStdout(cwd, args, needle, env = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill();
      reject(new Error(`Timed out waiting for ${JSON.stringify(needle)}; stdout=${stdout} stderr=${stderr}`));
    }, 10000);

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes(needle)) {
        proc.kill();
        finish(resolve, { stdout, stderr });
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("close", (status) => {
      if (!settled) {
        finish(reject, new Error(`CLI exited early with status ${status}; stdout=${stdout} stderr=${stderr}`));
      }
    });
    proc.on("error", (err) => finish(reject, err));
  });
}

function createFakeChannelStore() {
  const memoryStore = createMemoryStore({ nodeEnv: "test" });
  const channels = [];
  memoryStore.createChangeChannel = (opts = {}) => {
    let channelHandler = null;
    const published = [];
    let closed = false;
    const channel = {
      name: opts.name || "dataapi_changes",
      published,
      get closed() {
        return closed;
      },
      async publish(payload) {
        published.push(payload);
        if (channelHandler) {
          channelHandler(payload);
        }
      },
      async subscribe(handler) {
        channelHandler = handler;
        return () => {
          if (channelHandler === handler) channelHandler = null;
        };
      },
      emitIncoming(payload) {
        if (channelHandler) channelHandler(payload);
      },
      async close() {
        closed = true;
        channelHandler = null;
      }
    };
    channels.push(channel);
    return channel;
  };
  return { store: memoryStore, channels };
}

describe("EventBus abstraction", () => {
  test("createMemoryEventBus delivers all DomainEvent types and supports unsubscribe and close", async () => {
    const bus = createMemoryEventBus();
    const receivedA = [];
    const receivedB = [];

    const unsubA = await bus.subscribe((event) => {
      receivedA.push(event);
    });
    await bus.subscribe((event) => {
      receivedB.push(event);
    });

    const events = [
      { type: "release.activated", apiId: "api-1", releaseNo: 2, environment: "prod" },
      { type: "binding.changed", consumerId: "c-1", apiId: "api-1", action: "created" },
      { type: "credential.revoked", credentialId: "cred-1", consumerId: "c-1" },
      { type: "policy.updated", version: "2", hash: "abc" },
      { type: "tools.changed", consumerId: "c-1" }
    ];

    for (const event of events) {
      await bus.publish(event);
    }

    assert.equal(receivedA.length, 5);
    assert.equal(receivedB.length, 5);
    assert.deepEqual(receivedA, events);

    await unsubA();
    await bus.publish({ type: "tools.changed", consumerId: null });
    assert.equal(receivedA.length, 5);
    assert.equal(receivedB.length, 6);

    await bus.close();
    await bus.publish({ type: "tools.changed", consumerId: "c-2" });
    assert.equal(receivedB.length, 6);
  });

  test("createMemoryEventBus validates handlers and events and normalizes legacy notifications", async () => {
    const bus = createMemoryEventBus();
    await assert.rejects(() => bus.subscribe("not-a-fn"), TypeError);
    await assert.rejects(() => bus.publish({ type: "unknown.event" }), TypeError);

    assert.deepEqual(normalizeDomainEvent({ type: "mcp-tools-changed", consumerId: "c-9" }), {
      type: "tools.changed",
      consumerId: "c-9"
    });
    assert.equal(normalizeDomainEvent(null), null);
    await bus.close();
  });

  test("createStoreChangeEventBus wraps store.createChangeChannel with multiplexing and legacy compatibility", async () => {
    assert.throws(() => createStoreChangeEventBus({}), TypeError);

    const { store, channels } = createFakeChannelStore();
    const bus = createStoreChangeEventBus(store, { channelName: "custom_changes" });
    assert.equal(channels.length, 1);
    assert.equal(channels[0].name, "custom_changes");

    const seenA = [];
    const seenB = [];
    const unsubA = await bus.subscribe((event) => seenA.push(event));
    await bus.subscribe((event) => seenB.push(event));

    await bus.publish({ type: "release.activated", apiId: "orders", releaseNo: 3, environment: "prod" });
    assert.equal(channels[0].published.length, 1);
    assert.equal(seenA.length, 1);
    assert.equal(seenB.length, 1);
    assert.equal(seenA[0].type, "release.activated");

    // Backwards compatibility: legacy { type: "mcp-tools-changed", consumerId } arriving on the channel
    channels[0].emitIncoming({ type: "mcp-tools-changed", consumerId: "legacy-consumer" });
    await Promise.resolve();
    assert.deepEqual(seenA[1], { type: "tools.changed", consumerId: "legacy-consumer" });
    assert.deepEqual(seenB[1], { type: "tools.changed", consumerId: "legacy-consumer" });

    await unsubA();
    channels[0].emitIncoming({ type: "mcp-tools-changed" });
    await Promise.resolve();
    assert.equal(seenA.length, 2);
    assert.deepEqual(seenB[2], { type: "tools.changed", consumerId: null });

    await bus.close();
    assert.equal(channels[0].closed, true);
  });

  test("createStudioServer wires store change channel through EventBus and closes it cleanly", async () => {
    const { store, channels } = createFakeChannelStore();
    const server = createStudioServer({
      store,
      env: { NODE_ENV: "test" },
      config: { allowedHosts: ["127.0.0.1", "localhost"] }
    });

    const notified = [];
    server.app.notifyMcpToolsChanged = (consumerId) => {
      notified.push(consumerId);
    };

    try {
      await server.ready;
      assert.equal(channels.length, 1);
      channels[0].emitIncoming({ type: "mcp-tools-changed", consumerId: "c-legacy" });
      channels[0].emitIncoming({ type: "tools.changed", consumerId: "c-typed" });
      assert.deepEqual(notified, ["c-legacy", "c-typed"]);
    } finally {
      await server.close();
    }
    assert.equal(channels[0].closed, true);
  });
});

describe("Server role configuration and validation", () => {
  test("config.role defaults to 'all', accepts valid roles, and rejects invalid values", () => {
    assert.equal(normalizeServerConfig({}).role, "all");
    assert.equal(normalizeServerConfig({ role: "all" }).role, "all");
    assert.equal(normalizeServerConfig({ role: "control" }).role, "control");
    assert.equal(normalizeServerConfig({ role: "data" }).role, "data");

    for (const badRole of ["worker", "admin", "", null, 42, true]) {
      assert.throws(
        () => normalizeServerConfig({ role: badRole }),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED,
        `expected role ${JSON.stringify(badRole)} to fail validation`
      );
    }
  });

  test("loadServerConfig validates role from YAML", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-role-cfg-"));
    try {
      const okFile = path.join(tmp, "ok.yaml");
      fs.writeFileSync(okFile, "role: control\n");
      assert.equal(loadServerConfig(okFile).config.role, "control");

      const badFile = path.join(tmp, "bad.yaml");
      fs.writeFileSync(badFile, "role: edge\n");
      assert.throws(
        () => loadServerConfig(badFile),
        (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test("createStudioServer resolves role (options.role > config.role > 'all') and validates it", async () => {
    const defaultServer = createStudioServer({ ephemeral: true, env: { NODE_ENV: "test" } });
    assert.equal(defaultServer.role, "all");
    await defaultServer.close();

    const cfgServer = createStudioServer({
      ephemeral: true,
      env: { NODE_ENV: "test" },
      config: { role: "control", store: { type: "memory" } }
    });
    assert.equal(cfgServer.role, "control");
    await cfgServer.close();

    const overrideServer = createStudioServer({
      ephemeral: true,
      env: { NODE_ENV: "test" },
      config: { role: "control", store: { type: "memory" } },
      role: "data"
    });
    assert.equal(overrideServer.role, "data");
    await overrideServer.close();

    assert.throws(
      () => createStudioServer({ ephemeral: true, env: { NODE_ENV: "test" }, role: "invalid" }),
      (err) => err.code === CODES.SQLAPI_VALIDATION_FAILED
    );
  });
});

describe("CLI --role and serve deprecation", () => {
  test("dataapi server start validates --role and accepts valid roles", async () => {
    const workspace = makeWorkspace();
    const invalidRes = await runCliSync(workspace, ["server", "start", "--ephemeral", "--role", "invalid", "--json"]);
    assert.equal(invalidRes.status, 1);
    const parsed = JSON.parse(invalidRes.stdout);
    assert.equal(parsed.code, CODES.SQLAPI_VALIDATION_FAILED);

    const missingVal = await runCliSync(workspace, ["server", "start", "--ephemeral", "--role"]);
    assert.equal(missingVal.status, 1);
    assert.match(missingVal.stderr, /requires a value/);

    const freePort = await getFreePort();
    const started = await startCliAndWaitForStdout(
      workspace,
      ["server", "start", "--ephemeral", "--port", String(freePort), "--role", "data"],
      "Studio Server listening on",
      { NODE_ENV: "test" }
    );
    assert.match(started.stdout, /Studio Server listening on http:\/\/127\.0\.0\.1:\d+/);
  });

  test("dataapi serve emits a deprecation warning to stderr while keeping stdout clean", async () => {
    const workspace = makeWorkspace();
    const res = await startCliAndWaitForStdout(workspace, ["serve", "--port", "0"], "Listening on http://");
    assert.match(res.stdout, /^Listening on http:\/\/127\.0\.0\.1:\d+/);
    assert.match(res.stderr, /deprecated/i);
    assert.match(res.stderr, /dataapi server start/);
  });
});
