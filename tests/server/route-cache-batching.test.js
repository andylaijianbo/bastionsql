"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMemoryStore, createSqliteStore } = require("../../src/server/store");
const { createMemoryEventBus } = require("../../src/infra/event-bus");
const { createHttpConsumerHandler } = require("../../src/surfaces/http-consumer/routes.ts");

async function testStoreBatchListActive(store) {
  await store.apis.upsert({ id: "api-a", name: "API A", ownerTeam: "core", activeReleaseNo: 1 });
  await store.releases.create({
    apiId: "api-a",
    releaseNo: 1,
    environment: "prod",
    definitionHash: "h-a-1",
    definition: { api: { path: "/a", method: "GET" } }
  });

  await store.apis.upsert({
    id: "api-b",
    name: "API B",
    ownerTeam: "core",
    activeReleaseNo: null,
    activeReleases: { dev: 2 }
  });
  await store.releases.create({
    apiId: "api-b",
    releaseNo: 2,
    environment: "dev",
    definitionHash: "h-b-2",
    definition: { api: { path: "/b-dev", method: "POST" } }
  });

  const prodPairs = await store.releases.listActive("prod");
  assert.deepEqual(prodPairs.map((p) => p.api.id), ["api-a"]);
  assert.equal(prodPairs[0].release.releaseNo, 1);

  const devPairs = await store.releases.listActive("dev");
  assert.deepEqual(devPairs.map((p) => p.api.id), ["api-b"]);
  assert.equal(devPairs[0].release.releaseNo, 2);
}

test("releases.listActive batches active releases per environment across memory and SQLite stores", async () => {
  const mem = createMemoryStore({ secretKey: process.env.DATAAPI_SECRET_KEY });
  await testStoreBatchListActive(mem);

  const sqlite = createSqliteStore(":memory:", { secretKey: process.env.DATAAPI_SECRET_KEY });
  await sqlite.ready;
  try {
    await testStoreBatchListActive(sqlite);
  } finally {
    await sqlite.close();
  }
});

test("HTTP consumer handler caches compiled routes without getRouteVersion and invalidates on EventBus release.activated", async () => {
  let listActiveCalls = 0;
  let currentPath = "/v1/ping";
  let currentReleaseNo = 1;

  const customPgLikeStore = {
    apis: {
      async list() {
        throw new Error("N+1 store.apis.list() should not be called when releases.listActive exists");
      }
    },
    releases: {
      async listActive(environment) {
        listActiveCalls += 1;
        if (environment !== "prod") return [];
        return [
          {
            api: { id: "ping-api" },
            release: {
              apiId: "ping-api",
              releaseNo: currentReleaseNo,
              definition: { api: { path: currentPath, method: "GET" }, params: [] }
            }
          }
        ];
      },
      async getActive() {
        throw new Error("N+1 getActive should not be called for routing");
      }
    }
  };

  const eventBus = createMemoryEventBus();
  const executed = [];
  const handler = createHttpConsumerHandler({
    store: customPgLikeStore,
    identity: { async authenticateConsumer() { return { consumerId: "c1" }; } },
    execution: {
      async execute(input) {
        executed.push(input);
        return { data: [{ ok: currentReleaseNo }], meta: { release: currentReleaseNo } };
      }
    },
    config: {},
    openApiValidator: null,
    eventBus
  });

  async function dispatchGet(pathname) {
    let status = 0;
    let body = null;
    await handler({
      req: { method: "GET", headers: { authorization: "Bearer dapi_test", host: "127.0.0.1" } },
      res: {},
      reqUrl: new URL(`http://127.0.0.1${pathname}`),
      pathname,
      query: {},
      requestTraceId: "tr-1",
      sendResponse(code, payload) {
        status = code;
        body = payload;
      }
    });
    return { status, body };
  }

  // First hit populates cached route table (1 batched listActive call)
  const r1 = await dispatchGet("/svc/v1/ping");
  assert.equal(r1.status, 200);
  assert.equal(listActiveCalls, 1);

  // Repeated hits are O(1) cached (0 additional listActive calls)
  const r2 = await dispatchGet("/svc/v1/ping");
  const r3 = await dispatchGet("/svc/v1/ping");
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  assert.equal(listActiveCalls, 1);

  // Simulate remote release activation changing route from /v1/ping -> /v2/ping via EventBus
  currentPath = "/v2/ping";
  currentReleaseNo = 2;
  await eventBus.publish({ type: "release.activated", apiId: "ping-api", releaseNo: 2, environment: "prod" });

  // Cache rebuilds cleanly on next request: /v2/ping returns 200 and /v1/ping is no longer matched
  const r4 = await dispatchGet("/svc/v2/ping");
  assert.equal(r4.status, 200);
  assert.equal(r4.body.meta.release, 2);
  assert.equal(listActiveCalls, 2);

  await assert.rejects(() => dispatchGet("/svc/v1/ping"), /No active SQL API found/);
  await eventBus.close();
});
