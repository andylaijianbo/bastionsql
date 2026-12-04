"use strict";

// G5 serving metrics (review-07 item 1). Real HTTP server, real authorization
// boundary, real one-count-per-request accounting.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = process.env.DATAAPI_SECRET_KEY || "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = process.env.DATAAPI_PARAM_HASH_KEY || "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");

const METRICS_TOKEN = "metrics-service-token-0123456789";

async function withServer(options, run) {
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    metricsToken: METRICS_TOKEN,
    ...options
  });
  const running = await server.listen(0);
  let mainError = null;
  try {
    await run(server, running.url);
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
}

async function get(url, token) {
  const response = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

test("metrics are not public: an unauthenticated scrape is refused with no body", async () => {
  await withServer({}, async (_server, baseUrl) => {
    const refused = await get(`${baseUrl}/metrics`);
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get("www-authenticate"), 'Bearer realm="DataAPI metrics"');
    assert.doesNotMatch(refused.text, /dataapi_requests_total/, "no series may be exposed");
  });
});

test("a dedicated metrics service token or a platform administrator may scrape", async () => {
  await withServer({}, async (server, baseUrl) => {
    const byServiceToken = await get(`${baseUrl}/metrics`, METRICS_TOKEN);
    assert.equal(byServiceToken.status, 200);
    assert.match(byServiceToken.headers.get("content-type"), /text\/plain/);
    assert.match(byServiceToken.text, /# TYPE dataapi_requests_total counter/);
    assert.match(byServiceToken.text, /# TYPE dataapi_request_duration_ms histogram/);

    await server.identity.createAccount({ id: "metrics-admin", name: "Metrics Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const admin = await server.identity.issueAuthorToken({ accountId: "metrics-admin" });
    const byAdmin = await get(`${baseUrl}/metrics`, admin.rawToken);
    assert.equal(byAdmin.status, 200);
    assert.match(byAdmin.text, /dataapi_pool_connections\{kind="datasource",phase="total"\} 0/);

    await server.identity.createAccount({ id: "metrics-dev", name: "Metrics Dev", roles: [ROLES.DEVELOPER_OWNER] });
    const developer = await server.identity.issueAuthorToken({ accountId: "metrics-dev" });
    const byDeveloper = await get(`${baseUrl}/metrics`, developer.rawToken);
    assert.equal(byDeveloper.status, 403);
    assert.doesNotMatch(byDeveloper.text, /dataapi_requests_total/);
  });
});

test("every request is counted exactly once with bounded route and status labels", async () => {
  await withServer({}, async (server, baseUrl) => {
    for (let index = 0; index < 3; index += 1) {
      const health = await get(`${baseUrl}/healthz`);
      assert.equal(health.status, 200);
    }
    // A management read without a token fails, but it is still one request on a
    // bounded route bucket — never a raw URL label.
    const refused = await get(`${baseUrl}/manage/apis/secret-looking-id?token=leak-me`);
    assert.equal(refused.status, 401);

    const scrape = await get(`${baseUrl}/metrics`, METRICS_TOKEN);
    assert.equal(scrape.status, 200);
    assert.match(scrape.text, /dataapi_responses_total\{method="GET",route="\/healthz",status="2xx"\} 3/);
    assert.match(
      scrape.text,
      /dataapi_requests_total\{method="GET",outcome="success",route="\/healthz"\} 3/,
      "the outcome dimension is reported on requests_total"
    );
    assert.match(scrape.text, /dataapi_responses_total\{method="GET",route="\/manage",status="4xx"\} 1/);
    assert.match(scrape.text, /dataapi_in_flight\{method="GET",route="\/healthz"\} 0/);
    const histogram = server.metrics.histogram("request_duration_ms", { route: "/healthz", method: "GET" });
    assert.equal(histogram.count, 3, "three healthz requests, no more and no less");
    assert.doesNotMatch(scrape.text, /secret-looking-id/, "a raw path must never become a label");
    assert.doesNotMatch(scrape.text, /leak-me/, "a raw query value must never become a label");
    assert.doesNotMatch(scrape.text, new RegExp(METRICS_TOKEN), "the service token must never be rendered");
  });
});

test("an instance without a shared store publishes no fabricated pool numbers", async () => {
  await withServer({}, async (server, baseUrl) => {
    const scrape = await get(`${baseUrl}/metrics`, METRICS_TOKEN);
    assert.equal(scrape.status, 200);
    assert.doesNotMatch(scrape.text, /kind="store"/, "a memory instance has no real store pool to report");
    assert.doesNotMatch(scrape.text, /kind="coordination"/, "no coordination pool exists here");
    assert.match(scrape.text, /kind="datasource",phase="waiting"\} 0/);
    assert.equal(
      server.metrics.value("responses_total", { route: "/mcp", method: "GET", status: "2xx" }),
      null,
      "unwritten is null, not 0"
    );
  });
});

/**
 * `rate_limit_hits_total` is only useful if the real limiter writes it. The
 * counter used to be declared and never incremented, so the alert rule in
 * docs/ops/alert-rules-example.yml could never fire. Both sides of the fraction
 * are asserted here: an alert on the refusal *ratio* needs the allowed calls
 * too, and a metric that only ever counts refusals cannot tell "no traffic"
 * from "no limit".
 *
 * The rate-limit decision is taken before parameter validation and before any
 * data source is touched, so this needs a real serving route and a real binding
 * but no working database.
 */
test("the real limiter writes both sides of rate_limit_hits_total", async () => {
  await withServer({}, async (server, baseUrl) => {
    await server.identity.createConsumer({ id: "limited-app", name: "Limited App", team: "alpha" });
    const credential = await server.identity.issueConsumerCredential("limited-app");
    await server.store.apis.upsert({ id: "limited-api", name: "Limited API", ownerTeam: "alpha" });
    await server.store.releases.create({
      apiId: "limited-api",
      releaseNo: 1,
      definition: {
        api: {
          name: "Limited API",
          operation: "SELECT",
          method: "GET",
          path: "/limited/{cust_id}",
          dataSource: "pg-payments",
          limits: { timeoutMs: 3000, maxRows: 100 }
        },
        sql: "SELECT account_id FROM customers WHERE customer_id = :cust_id",
        params: [{ name: "cust_id", type: "UUID", required: true, source: "path" }],
        fields: [{ name: "account_id", type: "UUID", permission: "Allowed" }]
      },
      definitionHash: "sha256:limited-1",
      environment: "prod"
    });
    await server.store.apis.upsert({
      id: "limited-api",
      name: "Limited API",
      ownerTeam: "alpha",
      activeReleaseNo: 1,
      activeReleases: { prod: 1 }
    });
    // One call per minute: the second call in this test is the refused one.
    await server.store.bindings.create({
      consumerId: "limited-app",
      apiId: "limited-api",
      environment: "prod",
      allowedFields: ["account_id"],
      rateLimitPerMin: 1
    });

    const call = () =>
      fetch(`${baseUrl}/svc/limited/7`, { headers: { Authorization: `Bearer ${credential.rawSecret}` } });

    const first = await call();
    assert.notEqual(first.status, 429, "the first call is inside the quota");
    const second = await call();
    assert.equal(second.status, 429, "the second call must really be refused by the limiter");
    assert.equal((await second.json()).code, "SQLAPI_RATE_LIMITED");

    assert.equal(server.metrics.value("rate_limit_hits_total", { result: "allowed" }), 1);
    assert.equal(server.metrics.value("rate_limit_hits_total", { result: "limited" }), 1);

    const scrape = await get(`${baseUrl}/metrics`, METRICS_TOKEN);
    assert.match(scrape.text, /dataapi_rate_limit_hits_total\{result="allowed"\} 1/);
    assert.match(scrape.text, /dataapi_rate_limit_hits_total\{result="limited"\} 1/);
  });
});
