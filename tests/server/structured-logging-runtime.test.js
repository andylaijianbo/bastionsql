"use strict";

// Structured JSON logging wired into the running service (review-07): the HTTP
// handler emits one bounded, redacted, traceId-correlated record per request,
// and startup is logged through the same controlled logger.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");

test("the server emits a structured, traceId-correlated access record per request", async () => {
  const lines = [];
  const server = createStudioServer({ ephemeral: true, logSink: (line) => lines.push(line) });
  const { url, close } = await server.listen(0);
  try {
    const clientTrace = "trace-abc-0123456789";
    const res = await fetch(`${url}/healthz`, { headers: { "x-request-id": clientTrace } });
    assert.equal(res.status, 200);
    // The client-supplied correlation id is echoed back.
    assert.equal(res.headers.get("x-request-id"), clientTrace);

    await new Promise((r) => setImmediate(r));

    const records = lines.map((line) => JSON.parse(line));
    const startup = records.find((record) => record.code === "server.listen");
    assert.ok(startup, "startup is logged through the structured logger");
    assert.equal(startup.phase, "startup");
    assert.equal(startup.service, "studio-server");

    const access = records.find((record) => record.code === "http.request");
    assert.ok(access, "each request produces an http.request record");
    assert.equal(access.phase, "http");
    assert.equal(access.traceId, clientTrace);
    assert.equal(access.method, "GET");
    assert.equal(access.status, 200);
    assert.equal(access.outcome, "success");
    assert.ok(typeof access.durationMs === "number" && access.durationMs >= 0);
    // The controlled field set never carries a free-form message or a secret.
    assert.equal(access.message, undefined);
    assert.equal(access.sql, undefined);
    assert.equal(access.params, undefined);
  } finally {
    await close();
  }
});

test("a malformed x-request-id is replaced with a generated traceId", async () => {
  const lines = [];
  const server = createStudioServer({ ephemeral: true, logSink: (line) => lines.push(line) });
  const { url, close } = await server.listen(0);
  try {
    const res = await fetch(`${url}/healthz`, { headers: { "x-request-id": "bad id!" } });
    assert.equal(res.status, 200);
    const echoed = res.headers.get("x-request-id");
    assert.ok(echoed && /^[A-Za-z0-9_-]{8,64}$/.test(echoed));
    assert.notEqual(echoed, "bad id!");

    await new Promise((r) => setImmediate(r));
    const access = lines.map((line) => JSON.parse(line)).find((record) => record.code === "http.request");
    assert.equal(access.traceId, echoed);
  } finally {
    await close();
  }
});
