"use strict";

// G5 /metrics on a real PostgreSQL-backed instance (review-07 item 1): the pool
// gauges must describe this process's own real pools, and the authorization
// boundary must hold on the real deployment shape too.

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "dataapi-integration-test-secret-key";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "dataapi-integration-test-param-key";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresStore } = require("../../src/server/store/postgres");
const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { getTestPostgresConnection, pgClientConfig, withTestSchema } = require("./helpers/postgres");

const connection = getTestPostgresConnection();
const METRICS_TOKEN = "integration-metrics-service-token";

test("a real PG instance exposes its own pools on an authorized /metrics scrape", async () => {
  await withTestSchema(connection, async ({ schema }) => {
    const store = createPostgresStore({
      schema,
      pool: pgClientConfig(connection),
      max: 3,
      applicationName: "dataapi-metrics-pg"
    });
    const server = createStudioServer({
      store,
      allowedHosts: [connection.host],
      config: { cluster: { healthIntervalMs: 3600000, janitorIntervalMs: 3600000 } },
      metricsToken: METRICS_TOKEN
    });
    let running = null;
    let mainError = null;
    try {
      running = await server.listen(0, "127.0.0.1");
      await server.identity.createAccount({ id: "metrics-admin", name: "Metrics Admin", roles: [ROLES.PLATFORM_ADMIN] });
      const admin = await server.identity.issueAuthorToken({ accountId: "metrics-admin" });

      const refused = await fetch(`${running.url}/metrics`);
      assert.equal(refused.status, 401);
      assert.doesNotMatch(await refused.text(), /dataapi_requests_total/);

      const scrape = await fetch(`${running.url}/metrics`, { headers: { Authorization: `Bearer ${admin.rawToken}` } });
      assert.equal(scrape.status, 200);
      const text = await scrape.text();
      assert.match(text, /# TYPE dataapi_pool_connections gauge/);
      // Real, non-fabricated counters read from this process's own pools.
      assert.match(text, /dataapi_pool_connections\{kind="store",phase="max"\} 3/);
      assert.match(text, /dataapi_pool_connections\{kind="coordination",phase="max"\} 4/);
      assert.ok(
        /dataapi_pool_connections\{kind="store",phase="total"\} [1-9]/.test(text),
        `the store really holds connections: ${text.split("\n").filter((line) => line.includes('kind="store"')).join(" | ")}`
      );
      // The unauthorized scrape above is a real, counted 4xx response and its
      // body was never written; this scrape's own response is recorded after
      // the body, so it appears in the next scrape instead.
      assert.match(text, /dataapi_responses_total\{method="GET",route="\/metrics",status="4xx"\} 1/);
      assert.match(text, /dataapi_auth_decisions_total\{result="rejected"\} 1/);
    } catch (error) {
      mainError = error;
      throw error;
    } finally {
      try {
        await server.close();
      } catch (error) {
        if (mainError) mainError.cleanupError = error;
        else throw error;
      }
    }
  });
});
