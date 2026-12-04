"use strict";

// The optional trace adapter (review-07 item 1, ADR-0035 §Consequences).
//
// ADR-0035 recorded that "a trace adapter interface is not implemented here".
// This is that interface: the server still correlates every request to itself
// with its own bounded trace id, and a deployment that has a collector bridges
// to it through a registered adapter. What is pinned here is the part that
// decides whether the seam is honest and safe — the default exports nothing and
// says so, a custom adapter receives only the bounded request shape, and a
// broken or slow collector can never take the serving path down with it.

const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const {
  TRACE_ADAPTER_MEMBERS,
  assertTraceAdapter,
  createNoopTraceAdapter,
  createTraceAdapter,
  traceAdapterNames
} = require("../../src/server/operations/tracing");

/** A capture adapter: records what the server hands it, exports nothing real. */
function captureFactory(sink) {
  return () => ({
    name: "capture",
    describe() {
      return { adapter: "capture", exporting: true, endpoint: "memory://test" };
    },
    startRequestSpan(fields) {
      const span = { ...fields, ended: false, result: null };
      sink.push(span);
      return {
        end(result) {
          span.ended = true;
          span.result = result;
        }
      };
    },
    shutdown() {
      sink.push({ shutdown: true });
    }
  });
}

test("the default adapter is a real no-op that reports it exports nothing", () => {
  const adapter = createTraceAdapter({});
  assert.equal(adapter.name, "none");
  assert.deepEqual(adapter.describe(), { adapter: "none", exporting: false, reason: "no trace adapter is configured" });
  assert.ok(traceAdapterNames().includes("none"), "the no-op is always selectable");

  const span = adapter.startRequestSpan({ traceId: "abcdefgh", route: "/svc", method: "GET", environment: "prod" });
  assert.ok(span, "the no-op still returns a usable handle");
  assert.equal(span.end({ status: 200, outcome: "success" }), true);
  assert.equal(span.end({ status: 200, outcome: "success" }), false, "a span ends exactly once");

  // Nothing was opened for a request the adapter cannot describe.
  assert.equal(adapter.startRequestSpan({ route: "/svc", method: "GET" }), null, "a span without a trace id is not opened");
  assert.equal(adapter.startRequestSpan({ traceId: "abcdefgh", method: "GET" }), null);
  assert.equal(adapter.startRequestSpan({ traceId: "abcdefgh", route: "/svc?token=1", method: "GET" }), null, "a raw URL is not a route");
  assert.equal(adapter.startRequestSpan({ traceId: "abcdefgh", route: "/svc", method: "TRACE" }), null);
  adapter.shutdown();

  // The default is the built-in no-op, and the no-op is validated like any other.
  assert.equal(createNoopTraceAdapter().name, "none");
  assert.doesNotThrow(() => assertTraceAdapter(createNoopTraceAdapter()));
});

test("an adapter is validated at construction, so a broken one is a startup failure", () => {
  const { registerTraceAdapter } = require("../../src/server/operations/tracing");
  // An unknown name is refused with the list of what is registered, rather than
  // silently falling back to the no-op.
  assert.throws(() => createTraceAdapter({ adapter: "otlp" }), /unknown trace adapter 'otlp'/);
  assert.throws(() => createTraceAdapter({ adapter: "OTLP" }), /must be a lowercase identifier/);

  assert.deepEqual(TRACE_ADAPTER_MEMBERS, ["name", "describe", "startRequestSpan", "shutdown"]);
  const complete = {
    name: "broken",
    describe: () => ({ adapter: "broken", exporting: false }),
    startRequestSpan: () => null,
    shutdown: () => {}
  };
  for (const member of ["describe", "startRequestSpan", "shutdown"]) {
    const broken = { ...complete };
    delete broken[member];
    const selector = `broken-missing-${member.toLowerCase()}`;
    registerTraceAdapter(selector, () => broken);
    // The failure happens where the server builds the adapter — at startup,
    // before a single request is served — not on the serving path.
    assert.throws(() => createTraceAdapter({ adapter: selector }), new RegExp(`must implement ${member}\\(\\)`));
    assert.throws(() => assertTraceAdapter(broken), new RegExp(`must implement ${member}\\(\\)`));
  }
  assert.throws(() => assertTraceAdapter(null), /must be an object/);
  assert.throws(
    () => assertTraceAdapter({ ...complete, describe: () => ({ adapter: "other", exporting: false }) }),
    /describe\(\) must report the adapter's own name/
  );
  assert.throws(() => assertTraceAdapter({ ...complete, describe: () => ({ adapter: "broken", exporting: "yes" }) }), /must state whether spans are exported/);
  assert.throws(() => assertTraceAdapter({ ...complete, describe: () => ({ adapter: "broken" }) }), /must state whether spans are exported/);
});

test("registering an adapter is bounded and never overwrites the built-in", () => {
  const { registerTraceAdapter } = require("../../src/server/operations/tracing");
  assert.throws(() => registerTraceAdapter("none", captureFactory([])), /already registered as 'none'/, "the no-op cannot be replaced");
  assert.throws(() => registerTraceAdapter("BadName", () => {}), /must be a lowercase identifier/);
  assert.throws(() => registerTraceAdapter("ok.name", "not a function"), /must be a function/);
  const name = registerTraceAdapter("capture-nonoverwrite", captureFactory([]));
  assert.equal(name, "capture-nonoverwrite");
  assert.ok(traceAdapterNames().includes("capture-nonoverwrite"));
  assert.throws(() => registerTraceAdapter("capture-nonoverwrite", captureFactory([])), /already registered/);
});

test("a custom adapter observes real requests and receives only the bounded shape", async () => {
  const { registerTraceAdapter } = require("../../src/server/operations/tracing");
  const sink = [];
  registerTraceAdapter("capture-e2e", captureFactory(sink));

  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: { tracing: { adapter: "capture-e2e" } },
    tracingOptions: { sink }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    // The adapter's own name differs from the selector it was registered under,
    // and describe() says so instead of hiding it.
    assert.deepEqual(server.tracingStatus(), {
      adapter: "capture",
      exporting: true,
      configuredAs: "capture-e2e",
      endpoint: "memory://test",
      available: traceAdapterNames()
    });

    await server.identity.createAccount({ id: "trace-admin", name: "Trace Admin", roles: [ROLES.PLATFORM_ADMIN] });
    const admin = await server.identity.issueAuthorToken({ accountId: "trace-admin" });

    // A served request, a rejected request, and a request carrying credential
    // material: none of the three may put anything but the bounded shape on the
    // span.
    const ok = await fetch(`${running.url}/manage/system/tracing`, {
      headers: { Authorization: `Bearer ${admin.rawToken}` }
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).tracing.adapter, "capture");
    await fetch(`${running.url}/manage/system/tracing`, { headers: { Authorization: "Bearer dpat_leaked_secret_value" } });

    const traced = sink.filter((entry) => !entry.shutdown);
    assert.ok(traced.length >= 2, `expected a span per request, got ${traced.length}`);
    for (const span of traced) {
      assert.deepEqual(
        Object.keys(span).sort(),
        ["ended", "environment", "method", "result", "route", "traceId"].sort(),
        "a span carries the bounded request shape and nothing else"
      );
      assert.match(span.traceId, /^[A-Za-z0-9_-]{8,64}$/);
      assert.equal(span.route, "/manage", "the route is the bounded bucket, not the raw path");
      assert.equal(span.method, "GET");
      assert.equal(span.environment, "prod");
      assert.equal(span.ended, true, "every opened span is closed");
      assert.equal(JSON.stringify(span).includes("dpat_leaked_secret_value"), false, "no credential reaches the adapter");
      assert.deepEqual(Object.keys(span.result).sort(), ["durationMs", "outcome", "status"]);
      assert.equal(typeof span.result.status, "number");
      assert.ok(span.result.durationMs >= 0);
      assert.ok(["success", "failure", "abort"].includes(span.result.outcome));
    }
    // The rejected request was a 401, which is an outcome the serving path still
    // calls a success at the transport level — the distinction that matters is
    // that the span knows the status.
    assert.ok(traced.some((span) => span.result.status === 401), "the refused request is traced with its status");

    // Shutdown flushes the adapter exactly once.
    const before = sink.filter((entry) => entry.shutdown).length;
    await server.close();
    const after = sink.filter((entry) => entry.shutdown).length;
    assert.equal(after, before + 1, "the adapter is flushed once, when the listener has stopped");
  } finally {
    await server.close();
  }
});

test("an adapter that throws cannot fail a request, and an invalid span is ignored", async () => {
  const { registerTraceAdapter } = require("../../src/server/operations/tracing");
  registerTraceAdapter("capture-throwing", () => ({
    name: "throwing",
    describe() {
      return { adapter: "throwing", exporting: true };
    },
    startRequestSpan() {
      throw new Error("collector unreachable");
    },
    shutdown() {
      throw new Error("flush failed");
    }
  }));
  registerTraceAdapter("capture-null-span", () => ({
    name: "nullspan",
    describe() {
      return { adapter: "nullspan", exporting: true };
    },
    startRequestSpan() {
      return { notAnEndMethod: true };
    },
    shutdown() {}
  }));

  for (const adapter of ["capture-throwing", "capture-null-span"]) {
    const server = createStudioServer({
      ephemeral: true,
      allowedHosts: ["127.0.0.1", "localhost"],
      config: { tracing: { adapter } }
    });
    const running = await server.listen(0, "127.0.0.1");
    try {
      const res = await fetch(`${running.url}/readyz`);
      assert.equal(res.status, 200, `${adapter}: the request is unaffected by the adapter`);
      // A close must complete even when the adapter's shutdown throws.
      await server.close();
    } finally {
      await server.close();
    }
  }
});

test("the tracing section is validated like every other configuration section", () => {
  const { normalizeServerConfig } = require("../../src/server/config");
  assert.deepEqual(normalizeServerConfig({}).tracing, { adapter: "none" });
  assert.deepEqual(normalizeServerConfig({ tracing: { adapter: "otlp-http" } }).tracing, { adapter: "otlp-http" });
  assert.throws(() => normalizeServerConfig({ tracing: { adaptor: "otlp" } }), /Unknown key in configuration 'tracing'/);
  assert.throws(() => normalizeServerConfig({ tracing: { adapter: "OTLP" } }), /must be a lowercase identifier/);
  assert.throws(() => normalizeServerConfig({ tracing: [] }), /'tracing' must be an object/);
  assert.throws(() => normalizeServerConfig({ tracing: { adapter: "" } }), /must be a non-empty string/);
  // A name that is well-formed but unregistered is a startup failure of the
  // server, not of the configuration.
  assert.throws(() => createTraceAdapter({ adapter: "never-registered" }), /unknown trace adapter/);
});
