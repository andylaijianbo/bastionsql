"use strict";

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const http = require("node:http");
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createStudioServer } = require("../../src/server");
const { parseTraceparent } = require("../../src/surfaces/http-common/middleware.ts");
const { createOtlpHttpTraceAdapter } = require("../../src/server/operations/tracing");
const { ROLES } = require("../../src/kernel/roles");

function startLoopbackServer(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            srv.close(() => r());
            if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
          })
      });
    });
  });
}

test("parseTraceparent validates strict W3C format and rejects all-zero trace/span ids", () => {
  assert.deepEqual(
    parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
    {
      version: "00",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01"
    }
  );
  assert.equal(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"), null);
  assert.equal(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"), null);
  assert.equal(parseTraceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"), null);
});

test("server propagates W3C traceparent inbound, outbound to http-upstream, and exports bounded spans to otlp-http collector", async () => {
  const collectedBatches = [];
  const collector = await startLoopbackServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        collectedBatches.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        // ignore
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ partialSuccess: {} }));
    });
  });

  const upstreamHeaders = [];
  const upstream = await startLoopbackServer((req, res) => {
    upstreamHeaders.push(req.headers);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([{ id: "u1", secret_note: "top-secret-db-val" }]));
  });

  let server = null;
  try {
    server = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      config: {
        tracing: { adapter: "otlp-http" }
      },
      tracingOptions: {
        endpoint: `${collector.url}/v1/traces`,
        serviceName: "dataapi-test-svc",
        batchSize: 1
      }
    });
    const listen = await server.listen(0, "127.0.0.1");

    const inboundTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const inboundParentSpan = "00f067aa0ba902b7";

    // Publish an http-upstream API
    const actor = { id: "tr-admin", roles: [ROLES.PLATFORM_ADMIN], team: "platform" };
    await server.store.apis.upsert({ id: "ext-trace", name: "Ext Trace", ownerTeam: "platform", activeReleaseNo: 1 });
    await server.store.releases.create({
      apiId: "ext-trace",
      releaseNo: 1,
      environment: "prod",
      definitionHash: "h-ext-trace-1",
      definition: {
        api: {
          name: "Ext Trace",
          description: "Test outbound W3C traceparent",
          kind: "http-upstream",
          method: "GET",
          path: "/ext-trace",
          dataSource: "http-ext",
          backend: { baseUrl: upstream.url, pathTemplate: "/items" },
          limits: { timeoutMs: 2000, maxRows: 10 }
        },
        params: [],
        fields: [{ name: "id", type: "STRING", permission: "Allowed" }]
      }
    });
    const consumer = await server.identity.createConsumer({ id: "c-trace", name: "Trace Consumer", kind: "agent", team: "platform" });
    const cred = await server.identity.issueConsumerCredential(consumer.id);
    await server.store.bindings.create({
      id: "b-trace",
      consumerId: consumer.id,
      apiId: "ext-trace",
      environment: "prod",
      allowedFields: ["id"],
      rateLimitPerMin: 200
    });

    const svcRes = await fetch(`${listen.url}/svc/ext-trace`, {
      headers: {
        Authorization: `Bearer ${cred.rawSecret}`,
        traceparent: `00-${inboundTraceId}-${inboundParentSpan}-01`
      }
    });
    assert.equal(svcRes.status, 200);
    assert.equal(svcRes.headers.get("x-request-id"), inboundTraceId);
    const respTp = parseTraceparent(svcRes.headers.get("traceparent"));
    assert.ok(respTp);
    assert.equal(respTp.traceId, inboundTraceId);
    assert.notEqual(respTp.spanId, inboundParentSpan);

    // Outbound http-upstream receives valid W3C traceparent derived from request traceId
    assert.equal(upstreamHeaders.length, 1);
    const outTp = parseTraceparent(upstreamHeaders[0].traceparent);
    assert.ok(outTp, `Expected valid W3C traceparent on upstream call, got ${upstreamHeaders[0].traceparent}`);

    await new Promise((r) => setTimeout(r, 80));
    assert.ok(collectedBatches.length >= 1);
    const span = collectedBatches[0].resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.traceId, inboundTraceId);
    assert.equal(span.parentSpanId, inboundParentSpan);
    assert.equal(span.spanId, respTp.spanId);
    const serialized = JSON.stringify(collectedBatches);
    assert.equal(serialized.includes(cred.rawSecret), false, "Consumer credential must NEVER reach OTLP spans");
    assert.equal(serialized.includes("top-secret-db-val"), false, "Upstream payload must NEVER reach OTLP spans");
  } finally {
    if (server) await server.close();
    await upstream.close();
    await collector.close();
  }
});

test("otlp-http adapter validates endpoint at startup and degrades silently when collector is unreachable", async () => {
  assert.throws(() => createOtlpHttpTraceAdapter({}), /requires an HTTP\/HTTPS 'endpoint'/);
  assert.throws(() => createOtlpHttpTraceAdapter({ endpoint: "ftp://bad" }), /must use http or https/);

  const adapter = createOtlpHttpTraceAdapter({
    endpoint: "http://127.0.0.1:1/unreachable-collector?token=secret_query",
    batchSize: 1,
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    }
  });
  assert.equal(adapter.describe().adapter, "otlp-http");
  assert.equal(adapter.describe().exporting, true);
  assert.equal(adapter.describe().endpoint, "http://127.0.0.1:1/unreachable-collector");

  const span = adapter.startRequestSpan({ traceId: "trace-1234", route: "/svc", method: "GET", environment: "prod" });
  assert.doesNotThrow(() => span.end({ status: 200, durationMs: 5, outcome: "success" }));
  assert.doesNotThrow(() => adapter.shutdown());
});
