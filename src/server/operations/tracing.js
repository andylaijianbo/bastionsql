"use strict";

// Optional trace adapter (review-07 item 1, ADR-0035).
//
// The server always correlates a request to itself: `generateTraceId` mints a
// bounded id, it is returned as `x-request-id`, and it is written on every
// structured log record for that request. What this module adds is a seam for
// *exporting* that lifecycle to a collector, so a deployment that has one can
// bridge to it without the server depending on it.
//
// Three rules shape the contract:
//
//   * The default is a real no-op, not a pretend exporter. `describe()` says
//     `exporting: false`, so no screen and no document can claim spans are
//     leaving the process when none are (ADR-0024).
//   * An adapter receives only the delivered shape of a request: a bounded
//     trace id, a bounded route bucket, the method, the environment, and the
//     final status/outcome/duration. It never receives SQL, parameters, a
//     token, a data source id, a consumer id or a binding id — the same
//     discipline the metrics registry and the structured logger follow, and for
//     the same reason: a collector's cardinality is not this service's to blow
//     up, and a span is not a place to move secrets.
//   * A tracing failure never fails a request. The adapter object itself is
//     validated when it is created (at startup, where a mistake must be loud),
//     and every per-request call is isolated, so a collector that dies takes
//     its spans with it and nothing else.

const crypto = require("node:crypto");
const { OPERATIONS_CODES, OperationsError } = require("./errors");

const ADAPTER_NAME_REGEX = /^[a-z][a-z0-9._-]{0,31}$/;
const ROUTE_TEMPLATE_REGEX = /^\/[A-Za-z0-9._~/{}-]{0,127}$/;
const METHODS = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]);
const ENVIRONMENTS = Object.freeze(["dev", "test", "prod"]);
const OUTCOMES = Object.freeze(["success", "failure", "abort"]);

/** The members a trace adapter must provide. */
const TRACE_ADAPTER_MEMBERS = Object.freeze(["name", "describe", "startRequestSpan", "shutdown"]);

function traceError(code, message, details) {
  return new OperationsError(code, message, details);
}

function assertAdapterName(name, what) {
  if (typeof name !== "string" || !ADAPTER_NAME_REGEX.test(name)) {
    throw traceError(
      OPERATIONS_CODES.TRACE_CONFIG_INVALID,
      `${what} must be a lowercase identifier matching ${ADAPTER_NAME_REGEX}`
    );
  }
  return name;
}

/**
 * The span the server opens for one request. `end` is called exactly once, with
 * whatever the request finally produced; the server never calls it twice, and a
 * second call on the returned span is ignored.
 */
function frozenSpan() {
  let ended = false;
  return Object.freeze({
    get ended() {
      return ended;
    },
    end() {
      if (ended) return false;
      ended = true;
      return true;
    }
  });
}

/**
 * The default adapter: it accepts the request lifecycle and exports nothing.
 * It is a real implementation of the contract, so the serving path can call it
 * unconditionally and a deployment with no collector pays only a frozen object
 * per request.
 */
function createNoopTraceAdapter() {
  return Object.freeze({
    name: "none",
    describe() {
      return { adapter: "none", exporting: false, reason: "no trace adapter is configured" };
    },
    startRequestSpan() {
      return frozenSpan();
    },
    shutdown() {}
  });
}

/**
 * Validate an adapter before it is used. A missing member is refused here, at
 * startup, rather than becoming a silently skipped span on the serving path.
 *
 * The adapter's own `name` is its identity, not the name it was selected by: a
 * factory registered as `otlp` may answer to `otlp-http-1.2`, and `describe()`
 * reports that difference rather than hiding it.
 */
function assertTraceAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw traceError(OPERATIONS_CODES.TRACE_ADAPTER_INVALID, "a trace adapter must be an object");
  }
  assertAdapterName(adapter.name, "the trace adapter name");
  for (const member of TRACE_ADAPTER_MEMBERS) {
    if (member === "name") continue;
    if (typeof adapter[member] !== "function") {
      throw traceError(OPERATIONS_CODES.TRACE_ADAPTER_INVALID, `a trace adapter must implement ${member}()`);
    }
  }
  const described = adapter.describe();
  if (!described || typeof described !== "object" || described.adapter !== adapter.name) {
    throw traceError(OPERATIONS_CODES.TRACE_ADAPTER_INVALID, "describe() must report the adapter's own name");
  }
  if (typeof described.exporting !== "boolean") {
    throw traceError(OPERATIONS_CODES.TRACE_ADAPTER_INVALID, "describe() must state whether spans are exported");
  }
  return adapter;
}

let currentW3cContext = null;

function toUnixNanoString(epochMs) {
  return String(BigInt(Math.max(0, Math.round(epochMs))) * 1000000n);
}

function sanitizeOtlpEndpoint(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw traceError(OPERATIONS_CODES.TRACE_CONFIG_INVALID, "otlp-http trace adapter requires an HTTP/HTTPS 'endpoint' URL");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw traceError(OPERATIONS_CODES.TRACE_CONFIG_INVALID, "otlp-http trace adapter 'endpoint' must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw traceError(OPERATIONS_CODES.TRACE_CONFIG_INVALID, "otlp-http trace adapter 'endpoint' must use http or https");
  }
  return {
    fullUrl: parsed.toString(),
    redactedEndpoint: `${parsed.origin}${parsed.pathname}`
  };
}

function createOtlpHttpTraceAdapter(options = {}) {
  const { fullUrl, redactedEndpoint } = sanitizeOtlpEndpoint(options.endpoint);
  const serviceName =
    typeof options.serviceName === "string" && options.serviceName.trim()
      ? options.serviceName.trim().slice(0, 64)
      : "dataapi-studio";
  const batchSize =
    Number.isInteger(options.batchSize) && options.batchSize >= 1 && options.batchSize <= 500
      ? options.batchSize
      : 20;
  const flushIntervalMs =
    Number.isInteger(options.flushIntervalMs) && options.flushIntervalMs >= 100 && options.flushIntervalMs <= 60000
      ? options.flushIntervalMs
      : 5000;
  const fetchFn = typeof options.fetchImpl === "function" ? options.fetchImpl : fetch;
  const extraHeaders = {};
  if (options.headers && typeof options.headers === "object" && !Array.isArray(options.headers)) {
    for (const [k, v] of Object.entries(options.headers)) {
      if (typeof v === "string") extraHeaders[k] = v;
    }
  }

  let queue = [];
  let timer = null;
  let closed = false;

  function flushBatch() {
    if (queue.length === 0) return Promise.resolve();
    const batch = queue;
    queue = [];
    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: serviceName } }]
          },
          scopeSpans: [
            {
              scope: { name: "dataapi-studio-tracing", version: "1.0.0" },
              spans: batch
            }
          ]
        }
      ]
    };
    return Promise.resolve(
      fetchFn(fullUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...extraHeaders },
        body: JSON.stringify(payload),
        signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(3000) : undefined
      })
    ).catch(() => {});
  }

  function scheduleFlush() {
    if (timer || closed) return;
    timer = setInterval(() => {
      flushBatch();
    }, flushIntervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  return Object.freeze({
    name: "otlp-http",
    describe() {
      return { adapter: "otlp-http", exporting: true, endpoint: redactedEndpoint };
    },
    startRequestSpan(fields = {}) {
      if (closed) return null;
      const w3c = currentW3cContext || {};
      const startMs = Date.now();
      const traceId =
        typeof w3c.w3cTraceId === "string" && /^[0-9a-f]{32}$/.test(w3c.w3cTraceId)
          ? w3c.w3cTraceId
          : crypto.createHash("sha256").update(String(fields.traceId || "trace")).digest("hex").slice(0, 32);
      const spanId =
        typeof w3c.spanId === "string" && /^[0-9a-f]{16}$/.test(w3c.spanId)
          ? w3c.spanId
          : crypto.randomBytes(8).toString("hex");
      const parentSpanId =
        typeof w3c.parentSpanId === "string" && /^[0-9a-f]{16}$/.test(w3c.parentSpanId) ? w3c.parentSpanId : undefined;

      scheduleFlush();
      return {
        end(result = {}) {
          if (closed) return;
          const durMs = typeof result.durationMs === "number" && result.durationMs >= 0 ? result.durationMs : 0;
          const attributes = [
            { key: "http.request.method", value: { stringValue: String(fields.method || "GET") } },
            { key: "http.route", value: { stringValue: String(fields.route || "/") } },
            ...(Number.isInteger(result.status)
              ? [{ key: "http.response.status_code", value: { intValue: String(result.status) } }]
              : []),
            ...(fields.environment
              ? [{ key: "deployment.environment", value: { stringValue: String(fields.environment) } }]
              : []),
            ...(result.outcome
              ? [{ key: "dataapi.outcome", value: { stringValue: String(result.outcome) } }]
              : [])
          ];
          const span = {
            traceId,
            spanId,
            ...(parentSpanId ? { parentSpanId } : {}),
            name: `${fields.method || "GET"} ${fields.route || "/"}`,
            kind: 2,
            startTimeUnixNano: toUnixNanoString(startMs),
            endTimeUnixNano: toUnixNanoString(startMs + durMs),
            attributes
          };
          queue.push(span);
          if (queue.length >= batchSize) {
            flushBatch();
          }
        }
      };
    },
    shutdown() {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      flushBatch();
    }
  });
}

// The registered factories. A deployment bridges to its own collector by
// registering one; `none` (default no-op) and `otlp-http` (zero-dependency OTLP
// JSON over HTTP) are built in.
const REGISTERED = new Map([
  ["none", createNoopTraceAdapter],
  ["otlp-http", createOtlpHttpTraceAdapter]
]);

/**
 * Register an adapter factory under a name. Re-registering an existing name is
 * refused: two factories under one name would make the effective adapter depend
 * on import order.
 */
function registerTraceAdapter(name, factory) {
  assertAdapterName(name, "the trace adapter name");
  if (typeof factory !== "function") {
    throw traceError(OPERATIONS_CODES.TRACE_CONFIG_INVALID, "a trace adapter factory must be a function");
  }
  if (REGISTERED.has(name)) {
    throw traceError(OPERATIONS_CODES.TRACE_CONFIG_INVALID, `a trace adapter is already registered as '${name}'`);
  }
  REGISTERED.set(name, factory);
  return name;
}

/** The names a deployment may select. Never exposes a factory. */
function traceAdapterNames() {
  return Object.freeze([...REGISTERED.keys()].sort());
}

function boundedRoute(route) {
  return typeof route === "string" && ROUTE_TEMPLATE_REGEX.test(route) ? route : null;
}

function boundedEnum(value, allowed) {
  return allowed.includes(value) ? value : null;
}

/**
 * One adapter for one server process.
 *
 * `fields` is filtered down to the bounded shape before it reaches the adapter,
 * so an adapter cannot be handed a value the server never agreed to publish —
 * and cannot be blamed for what it never received. A call that throws is
 * swallowed: traces are observability, and observability must not become the
 * outage.
 */
function createTraceAdapter(options = {}) {
  const requested = options.adapter === undefined || options.adapter === null ? "none" : options.adapter;
  assertAdapterName(requested, "the configured trace adapter");
  const factory = REGISTERED.get(requested);
  if (!factory) {
    throw traceError(
      OPERATIONS_CODES.TRACE_CONFIG_INVALID,
      `unknown trace adapter '${requested}'; registered adapters are: ${traceAdapterNames().join(", ")}`
    );
  }
  const adapter = assertTraceAdapter(factory(options.options || {}));
  const reported = Object.freeze({ ...adapter.describe() });
  // Reported once, at construction: a describe() that throws or returns
  // something malformed is a startup error, not a broken status page.
  const described = Object.freeze({
    adapter: reported.adapter,
    exporting: reported.exporting === true,
    ...(reported.adapter === requested ? {} : { configuredAs: requested }),
    ...(typeof reported.endpoint === "string" ? { endpoint: reported.endpoint } : {}),
    ...(typeof reported.reason === "string" && reported.reason.length > 0 && reported.reason.length <= 200
      ? { reason: reported.reason }
      : {})
  });

  return Object.freeze({
    name: adapter.name,
    /** The adapter itself, for a deployment that needs its own extra hooks. */
    adapter,
    describe() {
      return { ...described };
    },
    /**
     * Open the span for one request. Returns a handle whose `end` takes the
     * delivered outcome. A null return means nothing was opened, which is what
     * the no-op adapter reports and what a failing adapter degrades to.
     */
    startRequestSpan({ traceId, w3cTraceId = null, spanId = null, parentSpanId = null, route, method, environment } = {}) {
      if (typeof traceId !== "string" || traceId.length === 0) return null;
      const fields = {
        traceId,
        route: boundedRoute(route),
        method: boundedEnum(method, METHODS),
        environment: boundedEnum(environment, ENVIRONMENTS)
      };
      if (!fields.route || !fields.method) return null;
      let span;
      currentW3cContext = w3cTraceId || spanId || parentSpanId ? { w3cTraceId, spanId, parentSpanId } : null;
      try {
        span = adapter.startRequestSpan({ ...fields });
      } catch {
        return null;
      } finally {
        currentW3cContext = null;
      }
      if (!span || typeof span.end !== "function") return null;
      let ended = false;
      return Object.freeze({
        traceId: fields.traceId,
        route: fields.route,
        end(result = {}) {
          if (ended) return false;
          ended = true;
          const outcome = {
            status: Number.isInteger(result.status) ? result.status : null,
            durationMs:
              typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs >= 0
                ? result.durationMs
                : null,
            outcome: boundedEnum(result.outcome, OUTCOMES)
          };
          try {
            span.end(outcome);
          } catch {
            /* a collector that fails must not fail the request */
          }
          return true;
        }
      });
    },
    shutdown() {
      try {
        adapter.shutdown();
      } catch {
        /* shutdown is best-effort: the process is leaving anyway */
      }
    }
  });
}

module.exports = {
  ENVIRONMENTS,
  METHODS,
  OUTCOMES,
  TRACE_ADAPTER_MEMBERS,
  assertTraceAdapter,
  createNoopTraceAdapter,
  createOtlpHttpTraceAdapter,
  createTraceAdapter,
  registerTraceAdapter,
  traceAdapterNames
};
