const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { analyzeSql } = require("../../kernel/sql");
const { hmacParamHash } = require("../execution");
const { routeSpecificity, matchRoute } = require("../route");
const { createAuthFailureLimiter } = require("../auth-failure-limiter");
const { usesSessionTransport, usesModernTransport, SUPPORTED_PROTOCOL_VERSIONS } = require("../mcp");
const { generateTraceId } = require("../operations/logging");
const { traceAdapterNames } = require("../operations/tracing");
const { createConsumerCatalogService } = require("../catalog/service-from-store");
const { createOpenApiValidator } = require("../catalog/validator");
const { authorize: authorizeAction, describeActions } = require("../authorization");
const {
  recordAudit,
  withTransaction,
  hasRole,
  hasAnyRole,
  isApiVisibleToActor,
  checkRole,
  authorizeApiAction,
  normalizeBindingExpiry,
  bindingIsExpired
} = require("../support");

const STATIC_ROOT = path.resolve(__dirname, "../../..");
const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8" }]
]);

function statusFor(code) {
  if (
    code === CODES.SQLAPI_APPROVAL_STALE ||
    code === CODES.SQLAPI_PUBLISH_NEEDS_APPROVAL ||
    code === CODES.SQLAPI_RELEASE_BASE_STALE ||
    code === CODES.SQLAPI_ROUTE_CONFLICT
  ) {
    return 409;
  }
  if (code === CODES.SQLAPI_NOT_FOUND || code === CODES.SQLAPI_NO_ACTIVE_RELEASE || code === CODES.SQLAPI_NO_SNAPSHOT) {
    return 404;
  }
  if (code === CODES.SQLAPI_UNAUTHENTICATED) return 401;
  if (code === CODES.SQLAPI_FORBIDDEN || code === CODES.SQLAPI_SELF_APPROVAL || code === CODES.SQLAPI_FIELD_DENIED) {
    return 403;
  }
  if (code === CODES.SQLAPI_RATE_LIMITED) return 429;
  if (code === CODES.SQLAPI_TIMEOUT) return 504;
  if (code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE) return 503;
  if (code === CODES.SQLAPI_EXECUTION_FAILED || code === CODES.SQLAPI_CONTRACT_MISMATCH) return 500;
  return 400;
}

// HTTP status for the session/login-flow error vocabulary (review-50).
// A base64url-encoded JSON object from a query string, rejected when it is not
// a bounded object so a chain parameter can never be an arbitrary payload.
function decodeBase64Json(value, name) {
  let text;
  try {
    text = Buffer.from(String(value), "base64url").toString("utf8");
  } catch {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} is not valid base64url`);
  }
  if (text.length > 4096) throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} is too large`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} must be a JSON object`);
  }
  return parsed;
}

function decodeChainStart(value) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = decodeBase64Json(value, "start");
  return { sequence: Number(parsed.sequence), prevHash: String(parsed.prevHash) };
}

function decodeCheckpoint(value) {
  return decodeBase64Json(value, "checkpoint");
}

function statusForSessionCode(code) {
  if (code === "AUTH_LOGIN_REQUEST_ALREADY_CLAIMED" || code === "AUTH_LOGIN_CODE_REPLAYED") return 409;
  if (code === "AUTH_LOGIN_STATE_LIMIT_EXCEEDED" || code === "AUTH_LOGIN_CODE_LIMIT_EXCEEDED" || code === "AUTH_LOGIN_REQUEST_LIMIT_EXCEEDED") return 409;
  if (code === "AUTH_LOGIN_REQUEST_NOT_APPROVED") return 202;
  if (code === "AUTH_LOGIN_REQUEST_INVALID" || code === "AUTH_LOGIN_STATE_INVALID" || code === "AUTH_LOGIN_STATE_MISMATCH") return 404;
  if (code === "AUTH_LOGIN_POLL_TOO_FAST" || code === "AUTH_LOGIN_POLL_LIMIT_EXCEEDED" || code === "AUTH_LOGIN_ATTEMPTS_EXCEEDED") return 429;
  if (code === "AUTH_LOGIN_CANCELLED") return 410;
  if (
    code === "AUTH_LOGIN_APPROVER_INVALID" ||
    code === "AUTH_SESSION_ACCOUNT_DISABLED" ||
    code === "AUTH_SESSION_REVOKED" ||
    code === "AUTH_SESSION_EXPIRED" ||
    code === "AUTH_SESSION_CONSUMED" ||
    code === "AUTH_SESSION_WRONG_CREDENTIAL_KIND"
  ) {
    return 401;
  }
  if (code === "AUTH_SESSION_TIMEOUT" || code === "AUTH_SESSION_STORE_FAILURE" || code === "AUTH_SESSION_AUDIT_FAILURE") return 503;
  if (code === "AUTH_SESSION_CONFIG_INVALID" || code === "AUTH_SESSION_RECORD_INVALID") return 500;
  return 400;
}

function sendJson(res, status, payload, { allowCors = false, headers: extraHeaders = {} } = {}) {
  const body = JSON.stringify(payload ?? null);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  };
  if (allowCors) {
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Request-Id";
    headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
  }
  res.writeHead(status, headers);
  res.end(body);
}

// Prometheus text exposition (and any other non-JSON body) needs its own
// writer: sendJson would quote the payload and mislabel the content type.
function sendText(res, status, text, { headers: extraHeaders = {} } = {}) {
  const body = String(text ?? "");
  const headers = {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  };
  res.writeHead(status, headers);
  res.end(body);
}

// R207-13: the error body must carry the SAME trace id that was logged for the
// request and echoed in `x-request-id`, so an operator can join the response to
// its log line. `requestTraceId` is threaded down from the per-request handler;
// when it is absent (unit-level callers) the error's own id is kept.
function sendError(res, err, requestTraceId = null) {
  const bindTrace = (payload) =>
    requestTraceId && payload && typeof payload === "object" ? { ...payload, traceId: requestTraceId } : payload;
  if (err instanceof KernelError) {
    const headers = {};
    if (err.code === CODES.SQLAPI_RATE_LIMITED) {
      // A 429 always carries a bounded Retry-After: the shared limiter reports
      // the remaining slice of its window, the local limiter a whole window.
      const fromSeconds = Number(err.details && err.details.retryAfterSeconds);
      const fromMs = Number(err.details && err.details.retryAfterMs);
      const seconds =
        Number.isFinite(fromSeconds) && fromSeconds > 0
          ? Math.ceil(fromSeconds)
          : Number.isFinite(fromMs) && fromMs > 0
            ? Math.max(1, Math.ceil(fromMs / 1000))
            : 1;
      headers["Retry-After"] = String(seconds);
    }
    sendJson(res, statusFor(err.code), bindTrace(err.toJSON()), { headers });
    return;
  }
  // Session / login-flow errors carry their own stable code vocabulary
  // (review-50). They are mapped here so the HTTP layer never turns an
  // "already claimed" or "expired" outcome into a generic 500. The
  // AuthSessionError body is already a closed whitelist and carries no secret.
  if (err && err.name === "AuthSessionError" && typeof err.code === "string") {
    const headers = {};
    if (err.code === "AUTH_LOGIN_POLL_TOO_FAST" || err.code === "AUTH_LOGIN_ATTEMPTS_EXCEEDED") {
      headers["Retry-After"] = "1";
    }
    sendJson(res, statusForSessionCode(err.code), bindTrace(err.toJSON()), { headers });
    return;
  }
  const traceId = requestTraceId || crypto.randomBytes(4).toString("hex");
  sendJson(res, 500, {
    code: CODES.SQLAPI_EXECUTION_FAILED,
    message: "An internal server error occurred",
    traceId
  });
}

function readBody(req, maxBytes = 1048576) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let byteCount = 0;
    req.on("data", (chunk) => {
      byteCount += chunk.length;
      if (byteCount > maxBytes) {
        req.destroy();
        reject(new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Request body exceeds maximum allowed size of 1MB"));
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Malformed JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function extractBearer(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

function matchRouteTemplate(pattern, pathname) {
  if (!pattern || !pathname) return { matched: false, params: {} };
  const result = matchRoute(pattern, pathname);
  return result.matched ? { matched: true, params: result.params } : { matched: false, params: {}, ...result };
}

// Consumption summary bounds (Phase 6). An aggregate is only as trustworthy as
// what it was computed over, so the response states its window, how many records
// were actually read, and whether the read was capped — a caller can never read
// a total as if it covered everything when it did not.
const INVOCATION_SUMMARY_LIMITS = Object.freeze({
  defaultDays: 7,
  maxDays: 90,
  maxRows: 50000,
  maxGroups: 50
});

function summaryDays(value, maxDays = INVOCATION_SUMMARY_LIMITS.maxDays) {
  if (value === undefined || value === null || value === "") return INVOCATION_SUMMARY_LIMITS.defaultDays;
  const raw = Array.isArray(value) ? value[0] : value;
  if (!/^[0-9]{1,3}$/.test(String(raw))) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, `days must be an integer between 1 and ${maxDays}`);
  }
  const days = Number(raw);
  if (days < 1 || days > maxDays) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, `days must be an integer between 1 and ${maxDays}`);
  }
  return days;
}

/**
 * Aggregate consumption records by API, consumer and outcome over a window.
 *
 * `readVisible(actor, filter)` is the same reader the record list uses, so the
 * summary can only ever count records the actor may see. The store's contract
 * orders records newest first, so the scan stops at the first record older than
 * the window instead of walking the whole retention period, and stops after
 * `maxRows` records — `truncated` then says the window held more than that.
 */
async function invocationSummary(readVisible, actor, query = {}, limits = INVOCATION_SUMMARY_LIMITS) {
  const days = summaryDays(query.days, limits.maxDays);
  const until = Date.now();
  const since = until - days * 24 * 60 * 60 * 1000;
  const filter = {};
  for (const key of ["apiId", "consumerId", "outcome"]) {
    const value = Array.isArray(query[key]) ? query[key][0] : query[key];
    if (typeof value === "string" && value.length > 0) filter[key] = value;
  }

  const rows = await readVisible(actor, filter);
  const totals = { calls: 0, failures: 0 };
  const outcomes = new Map();
  const apis = new Map();
  const consumers = new Map();
  let scanned = 0;
  let truncated = false;
  for (const record of rows) {
    const at = Date.parse(record.at);
    if (!Number.isFinite(at)) continue;
    if (at < since) break; // newest first: everything after this is older too
    if (scanned >= limits.maxRows) {
      truncated = true;
      break;
    }
    scanned += 1;
    // "OK" is the success outcome the execution service records; everything else
    // is a failure code, and an absent outcome is counted as unknown rather than
    // as success.
    const outcome = typeof record.outcome === "string" && record.outcome.length > 0 ? record.outcome : "UNKNOWN";
    const failed = outcome !== "OK";
    totals.calls += 1;
    if (failed) totals.failures += 1;
    const bump = (map, key) => {
      const entry = map.get(key) || { calls: 0, failures: 0 };
      entry.calls += 1;
      if (failed) entry.failures += 1;
      map.set(key, entry);
      return entry;
    };
    bump(outcomes, outcome);
    bump(apis, typeof record.apiId === "string" && record.apiId ? record.apiId : "UNKNOWN");
    const consumer = bump(consumers, typeof record.consumerId === "string" && record.consumerId ? record.consumerId : "UNKNOWN");
    if (consumer.kind === undefined && typeof record.consumerKind === "string") consumer.kind = record.consumerKind;
  }

  const groups = (map, name) =>
    [...map.entries()]
      .map(([key, entry]) => ({ [name]: key, ...entry }))
      .sort((left, right) => right.calls - left.calls || String(left[name]).localeCompare(String(right[name])));
  const byOutcome = groups(outcomes, "outcome");
  const byApi = groups(apis, "apiId");
  const byConsumer = groups(consumers, "consumerId");
  const cap = limits.maxGroups;

  return {
    window: { days, since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    scanned,
    truncated,
    maxRows: limits.maxRows,
    totals,
    byOutcome: byOutcome.slice(0, cap),
    byApi: byApi.slice(0, cap),
    byConsumer: byConsumer.slice(0, cap),
    omitted: {
      outcomes: Math.max(0, byOutcome.length - cap),
      apis: Math.max(0, byApi.length - cap),
      consumers: Math.max(0, byConsumer.length - cap)
    }
  };
}

function createStudioServerApp({
  store,
  identity,
  publication,
  execution,
  mcp,
  datasources,
  config = {},
  configSource = "default",
  options = {},
  tls = null,
  retentionStatus = null,
  secretConfigured = null,
  isDevInsecure = null,
  paramHashKey = null,
  sharedAuthFailureLimiter = null,
  clusterStatus = null,
  policyStatus = null,
  policyDetail = null,
  jobsStatus = null,
  logger = null,
  jobHistory = null,
  jobsRun = null,
  datasourceHealth = null,
  servingMetrics = null,
  tracing = null,
  openApiValidator = null,
  metricsToken = null,
  publishMetricsGauges = null,
  auth = null,
  keysRotate = null,
  publishChange = null,
  invocationSummaryLimits = null
}) {
  // The aggregation bounds are constants in production; the seam exists so a
  // test can prove what happens when a window holds more records than the cap
  // without seeding the cap's own (large) value.
  const summaryLimits = { ...INVOCATION_SUMMARY_LIMITS, ...(invocationSummaryLimits || {}) };
  for (const key of Object.keys(INVOCATION_SUMMARY_LIMITS)) {
    const value = summaryLimits[key];
    if (!Number.isInteger(value) || value < 1) {
      throw new KernelError(
        CODES.SQLAPI_PARAM_INVALID,
        `invocationSummaryLimits.${key} must be a positive integer`
      );
    }
  }
  // Shared (PostgreSQL) failure counting when the deployment coordinates
  // across instances; the bounded in-process limiter remains the explicit
  // single-instance path, never a silent fallback for a failed shared count.
  const authFailureLimiter =
    sharedAuthFailureLimiter ||
    createAuthFailureLimiter({
      limitPerMin: config?.limits?.authFailureLimitPerMin ?? 20,
      maxBuckets: config?.limits?.authFailureMaxBuckets ?? 1000
    });

  // Real OpenAPI validator (R207-08). It is created lazily and only loaded when
  // the /svc/.../_openapi endpoint is actually used, so a deployment that never
  // serves documents does not pay for it.
  const openApiValidatorInstance = openApiValidator || createOpenApiValidator({});

  /**
   * Authorization through the single table (R207-18). Routes that use this
   * helper never write their own role list; the table is the contract, and a
   * denial always carries the stable reason.
   */
  function requireAuthorization(actor, action, resource = {}) {
    const decision = authorizeAction(actor, action, resource);
    if (!decision.allowed) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        `Not authorized to ${action} (${decision.reason})`
      );
    }
    return decision;
  }

  /**
   * The invocation records an actor may read. A platform or API admin sees the
   * whole fleet; every other role sees only the APIs its team owns, selected by
   * the same visibility rule the API list uses. Asking about an API the actor
   * does not own is refused rather than answered with an empty result, so the
   * response never confirms or denies the existence of another team's traffic.
   * Both the record list and the aggregate summary read through this one
   * function, so the two can never disagree about what is visible.
   */
  async function visibleInvocations(actor, filter) {
    if (hasRole(actor, ROLES.PLATFORM_ADMIN) || hasRole(actor, ROLES.API_ADMIN)) {
      return store.invocations.list(filter);
    }
    const allApis = await store.apis.list();
    const ownedApiIds = allApis.filter((api) => isApiVisibleToActor(api, actor)).map((api) => api.id);
    if (filter.apiId && !ownedApiIds.includes(filter.apiId)) {
      throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view invocations for '${filter.apiId}'`);
    }
    if (ownedApiIds.length === 0) return [];
    const all = await store.invocations.list(filter);
    return all.filter((invocation) => ownedApiIds.includes(invocation.apiId));
  }

  // Address matching for the explicitly trusted proxy peers. `trustProxy: true`
  // keeps its historical meaning (the immediate peer is a loopback proxy);
  // named addresses/CIDRs let a cluster proxy reach the pod over its own IP.
  const trustedProxyMatcher = (() => {
    const entries = Array.isArray(config?.trustedProxies) ? config.trustedProxies : [];
    if (entries.length === 0) return () => false;
    const blockList = new net.BlockList();
    for (const entry of entries) {
      const slash = entry.indexOf("/");
      const address = slash === -1 ? entry : entry.slice(0, slash);
      const family = net.isIP(address);
      if (family === 0) continue;
      const type = family === 6 ? "ipv6" : "ipv4";
      if (slash === -1) blockList.addAddress(address, type);
      else blockList.addSubnet(address, Number(entry.slice(slash + 1)), type);
    }
    return (address) => {
      if (typeof address !== "string") return false;
      const family = net.isIP(address);
      if (family === 0) return false;
      return blockList.check(address, family === 6 ? "ipv6" : "ipv4");
    };
  })();

  function normalizePeerAddress(address) {
    if (typeof address !== "string") return null;
    const lower = address.toLowerCase();
    return lower.startsWith("::ffff:") ? lower.slice(7) : lower;
  }

  function peerIsLoopback(req) {
    const peer = normalizePeerAddress(req.socket?.remoteAddress);
    return peer === "127.0.0.1" || peer === "::1";
  }

  function peerIsTrustedProxy(req) {
    const peer = normalizePeerAddress(req.socket?.remoteAddress);
    if (!peer) return false;
    if (config?.trustProxy === true && (peer === "127.0.0.1" || peer === "::1")) return true;
    return trustedProxyMatcher(peer);
  }

  function forwardingHeadersPresent(req) {
    return Boolean(
      req.headers["x-forwarded-for"] ||
        req.headers["x-real-ip"] ||
        req.headers["x-forwarded-proto"] ||
        req.headers["forwarded"]
    );
  }

  function hostHeaderName(req) {
    const raw = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    if (raw.startsWith("[")) {
      const end = raw.indexOf("]");
      return end > 0 ? raw.slice(1, end) : "";
    }
    return raw.split(":")[0];
  }

  function isLoopbackRequest(req) {
    return (
      peerIsLoopback(req) &&
      ["127.0.0.1", "localhost", "::1"].includes(hostHeaderName(req)) &&
      !forwardingHeadersPresent(req)
    );
  }

  function forwardedProto(req) {
    const raw = req.headers["x-forwarded-proto"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") return null;
    // A chain of assertions is ambiguous: which hop's scheme is authoritative
    // depends on whether the proxy set or appended the header. Only a single
    // explicit value is accepted; anything else fails closed.
    const parts = value
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    return parts.length === 1 ? parts[0] : null;
  }

  /**
   * Whether a request arrived over a transport that may carry an ambient
   * session cookie. A TLS socket is direct evidence. Behind a proxy, the
   * `X-Forwarded-Proto: https` assertion is believed only when the immediate
   * peer is an explicitly trusted proxy. The one other case is the documented
   * local-development exception: a cookie policy constructed with
   * `secure:false` + `allowInsecureLoopback`, a loopback peer, a loopback Host
   * and no forwarding headers. Nothing about the request itself can widen this.
   */
  function cookieSessionTransportAllowed(req) {
    if (req.socket?.encrypted === true) return true;
    if (peerIsTrustedProxy(req) && forwardedProto(req) === "https") return true;
    const policy = auth?.cookiePolicy;
    if (!policy || policy.secure !== false || policy.allowInsecureLoopback !== true) return false;
    if (!isLoopbackRequest(req)) return false;
    const host = hostHeaderName(req);
    return (policy.devLoopbackHosts || []).some((allowed) => allowed === host || (allowed === "[::1]" && host === "::1"));
  }

  // Trusted source for failure buckets: the immediate peer, unless an explicit
  // trusted-proxy configuration makes X-Forwarded-For credible.
  function trustedClientIp(req) {
    const peer = req.socket?.remoteAddress || "unknown";
    if (peerIsTrustedProxy(req)) {
      const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      if (forwarded) return forwarded;
    }
    return peer;
  }

  const SESSION_COOKIE_TRANSPORT_MESSAGE =
    "Session cookies are only accepted over HTTPS or from a trusted TLS-terminating proxy";

  // Every request that reaches the handler is counted on entry and released on
  // every exit path, including the rejected ones, so shutdown can observe real
  // in-flight work instead of inferring it from a counter that only counts
  // successful requests.
  const inflight = { count: 0 };

  const handler = async (req, res) => {
    inflight.count += 1;
    const startedAt = process.hrtime.bigint();
    // Correlate every log line for this request. A well-formed client
    // `x-request-id` is echoed so the caller can join the two; otherwise a
    // fresh id is generated. The header is best-effort and never fails a request.
    let requestTraceId = null;
    {
      const raw = req.headers["x-request-id"];
      const candidate = Array.isArray(raw) ? raw[0] : raw;
      requestTraceId =
        typeof candidate === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(candidate) ? candidate : generateTraceId();
      try {
        res.setHeader("x-request-id", requestTraceId);
      } catch {
        /* headers may already be sent on an error path; correlation is best-effort */
      }
    }
    // One observation per request: the route is a bounded bucket, the outcome
    // is decided once the response is written (or the request aborts).
    let observation = null;
    // The optional trace export (ADR-0035) opens alongside the metrics
    // observation and is closed from the same place, so a span can never
    // outlive the request it describes. It receives the bounded route bucket,
    // the same one the metrics record uses — never the raw path.
    let traceSpan = null;
    let pathname = null;
    try {
      pathname = new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname || "/";
    } catch {
      pathname = null;
    }
    if (servingMetrics && pathname) {
      try {
        observation = servingMetrics.beginRequest({ pathname, method: req.method });
      } catch {
        observation = null;
      }
    }
    if (tracing && pathname) {
      try {
        traceSpan = tracing.startRequestSpan({
          traceId: requestTraceId,
          route: servingMetrics ? servingMetrics.routeBucket(pathname) : pathname,
          method: req.method,
          environment: config?.environment
        });
      } catch {
        traceSpan = null;
      }
    }
    try {
      return await handleRequest(req, res, requestTraceId);
    } finally {
      inflight.count -= 1;
      const aborted = !res.writableEnded;
      if (observation) {
        observation.end({ status: res.statusCode, aborted });
      }
      if (traceSpan) {
        // The span's outcome vocabulary is the metrics one (success / failure /
        // abort): a tracing backend joined to the metrics must not disagree with
        // it about what "failed" means. `error` is a log-level distinction.
        const status = res.statusCode;
        traceSpan.end({
          status,
          durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
          outcome: aborted ? "abort" : status >= 500 ? "failure" : "success"
        });
      }
      if (logger) {
        try {
          const status = res.statusCode;
          let route = null;
          try {
            route = new URL(req.url, `http://${req.headers.host || "localhost"}`).pathname || "/";
          } catch {
            route = null;
          }
          const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
          logger.log({
            level: status >= 500 ? "error" : "info",
            code: "http.request",
            phase: "http",
            traceId: requestTraceId,
            route,
            method: req.method,
            status,
            durationMs,
            outcome: aborted ? "abort" : status >= 500 ? "error" : status >= 400 ? "denied" : "success",
            environment: config?.environment
          });
        } catch {
          /* the controlled logger rejects anything out of spec; never fail the request */
        }
      }
    }
  };

  /**
   * Metrics authorization (review-07 item 1): never public by default. Either a
   * dedicated metrics service token is configured and presented, or an author
   * token belonging to a platform administrator is used. A rejected credential
   * is counted, and the body is never written for an unauthorized caller.
   */
  function metricsAuth() {
    const configured = typeof metricsToken === "string" && metricsToken.length > 0 ? metricsToken : null;
    return async (req) => {
      const token = extractBearer(req);
      if (!token) return { allowed: false, status: 401 };
      if (configured && timingSafeStringEqual(token, configured)) return { allowed: true, via: "service-token" };
      let actor = null;
      try {
        actor = await identity.authenticateAuthor(token, { ip: trustedClientIp(req) });
      } catch {
        actor = null;
      }
      if (!actor) return { allowed: false, status: 401 };
      const roles = Array.isArray(actor.roles) ? actor.roles : [];
      if (roles.includes(ROLES.PLATFORM_ADMIN)) return { allowed: true, via: "platform-admin" };
      // The read-only auditor role may scrape metrics (review-07 §1).
      if (roles.includes(ROLES.AUDITOR)) return { allowed: true, via: "auditor" };
      return { allowed: false, status: 403 };
    };
  }

  function timingSafeStringEqual(left, right) {
    const a = Buffer.from(String(left), "utf8");
    const b = Buffer.from(String(right), "utf8");
    if (a.length !== b.length) return false;
    return require("node:crypto").timingSafeEqual(a, b);
  }

  /**
   * Record one failed authentication attempt against the shared limiter and
   * refuse with 429 once the window is exhausted (R207-16). The key is the
   * trusted source address, never a credential; the audit record carries no
   * free text.
   */
  async function registerAuthFailure(req, phase) {
    const ip = trustedClientIp(req);
    const decision = await authFailureLimiter.check(ip);
    if (!decision.allowed) {
      try {
        await recordAudit(store, { id: "anonymous", roles: [] }, "auth.failed.limited", "security", "identity", `Authentication failures were rate limited (${phase})`);
      } catch {
        /* an audit failure must not change the refusal */
      }
      throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Too many failed authentication attempts", {
        retryAfterSeconds: Math.max(1, Number(decision.retryAfterSeconds) || 1),
        retry: true
      });
    }
  }

  const authorizeMetrics = metricsAuth();

  // -------------------------------------------------------------------------
  // MCP session transport (review-08 §2). One session binds exactly one
  // consumer and one environment; the server-to-client stream is bounded in
  // count and lifetime, and a revoked credential can no longer use it.
  // -------------------------------------------------------------------------
  const mcpSessions = new Map();
  const MCP_SESSION_TTL_MS = 30 * 60 * 1000;
  const MCP_MAX_SESSIONS = 1000;
  const MCP_MAX_STREAMS_PER_SESSION = 4;
  const MCP_STREAM_MAX_MS = 10 * 60 * 1000;
  // Modern (2026-07-28) subscriptions: a POST subscriptions/listen response
  // stream. There is no session, so each subscription carries its own
  // consumer/environment binding and its own lifetime.
  const mcpSubscriptions = new Map();
  const MCP_MAX_SUBSCRIPTIONS = 1000;
  // The namespaced keys of the 2026-07-28 per-request metadata envelope
  // (server/discover probe, subscriptions/listen demux). These are the exact
  // key strings the official SDKs emit; they are part of the wire contract, so
  // they are spelled out rather than derived.
  const META_PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
  const META_SUBSCRIPTION_ID_KEY = "io.modelcontextprotocol/subscriptionId";

  /** Is this Origin acceptable for an MCP request on this host? */
  function isMcpOriginAllowed(req) {
    const origin = req.headers.origin;
    if (typeof origin !== "string" || origin === "") return true;
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const configured = (config && config.cors && config.cors.allowedOrigins) || [];
    if (configured.includes("*")) return true;
    if (configured.includes(origin)) return true;
    if (configured.length > 0) return false;
    // With no explicit allow-list only same-origin requests are accepted: the
    // Origin host must equal the Host header the request arrived on.
    const host = String(req.headers.host || "").split(":")[0];
    return host !== "" && parsed.hostname === host;
  }

  function closeMcpSubscription(id, ending) {
    const subscription = mcpSubscriptions.get(id);
    if (!subscription) return;
    try {
      clearInterval(subscription.heartbeat);
      clearTimeout(subscription.lifetime);
      if (ending && !subscription.res.writableEnded) subscription.res.end();
    } catch {
      /* already gone */
    }
    mcpSubscriptions.delete(id);
  }

  function openMcpSubscription(req, res, { consumerId, environment, subscriptionId, requestedFilter = {} }) {
    if (mcpSubscriptions.size >= MCP_MAX_SUBSCRIPTIONS) {
      const oldest = [...mcpSubscriptions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest) closeMcpSubscription(oldest[0], true);
    }
    // The honored filter is the intersection of what the caller asked for and
    // what this server can actually deliver. Only tools/list_changed exists
    // here, so any other requested stream is reported as NOT honored rather
    // than silently promised.
    const honored = requestedFilter && requestedFilter.toolsListChanged === true ? { toolsListChanged: true } : {};
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Subscription-Id": subscriptionId
    });
    // The acknowledgement is `notifications/subscriptions/acknowledged` — the
    // 2026-07-28 anchor — carrying the subscription id under its NAMESPACED
    // `_meta` key and the honored filter in `params.notifications`. A client
    // demuxes by that `_meta` id; the previous flat `params.subscriptionId`
    // shape (and the `notifications/acknowledged` method name) matched no
    // registered notification, so a real `subscriptions/listen` caller waited
    // for an ack that never arrived.
    res.write(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: {
          _meta: { [META_SUBSCRIPTION_ID_KEY]: subscriptionId },
          notifications: honored
        }
      })}\n\n`
    );
    const subscription = {
      id: subscriptionId,
      consumerId,
      environment,
      honored,
      res,
      createdAt: Date.now(),
      heartbeat: setInterval(() => {
        if (!res.writableEnded) res.write(": heartbeat\n\n");
      }, 15000),
      lifetime: setTimeout(() => closeMcpSubscription(subscriptionId, true), MCP_STREAM_MAX_MS)
    };
    if (typeof subscription.heartbeat.unref === "function") subscription.heartbeat.unref();
    if (typeof subscription.lifetime.unref === "function") subscription.lifetime.unref();
    mcpSubscriptions.set(subscriptionId, subscription);
    const remove = () => closeMcpSubscription(subscriptionId, false);
    // The DISCONNECT signal is `res.on("close")`: the response is still
    // streaming, so neither the request nor the response has "finished", and
    // the response's close is what fires when the peer goes away (aborted
    // fetch, dropped socket, process death). Relying on the request alone left
    // a closed subscription's socket and both timers held for the full stream
    // lifetime. `req` is kept as a second trigger because a client can also
    // terminate between the headers and the first write.
    res.on("close", remove);
    res.on("error", remove);
    req.on("close", remove);
    req.on("error", remove);
  }

  function closeMcpSession(session, ending) {
    for (const stream of session.streams) {
      try {
        clearInterval(stream.heartbeat);
        clearTimeout(stream.lifetime);
        if (ending && !stream.res.writableEnded) stream.res.end();
      } catch {
        // A stream that is already gone must not fail the session teardown.
      }
    }
    session.streams.clear();
  }

  function pruneMcpSessions(now) {
    for (const [id, session] of mcpSessions) {
      if (session.expiresAt > now) continue;
      closeMcpSession(session, true);
      mcpSessions.delete(id);
    }
  }

  function createMcpSession({ consumerId, environment, protocolVersion }) {
    pruneMcpSessions(Date.now());
    if (mcpSessions.size >= MCP_MAX_SESSIONS) {
      // Bounded: the oldest session is reclaimed instead of growing forever.
      const oldest = [...mcpSessions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest) {
        closeMcpSession(oldest[1], true);
        mcpSessions.delete(oldest[0]);
      }
    }
    const id = crypto.randomBytes(18).toString("base64url");
    const session = {
      id,
      consumerId,
      environment,
      protocolVersion,
      createdAt: Date.now(),
      expiresAt: Date.now() + MCP_SESSION_TTL_MS,
      streams: new Set()
    };
    mcpSessions.set(id, session);
    return session;
  }

  function openMcpStream(req, res, session) {
    if (session.streams.size >= MCP_MAX_STREAMS_PER_SESSION) {
      sendJson(res, 429, { code: -32002, message: "Too many open streams for this MCP session" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "Mcp-Session-Id": session.id
    });
    res.write(": connected\n\n");
    const stream = {
      res,
      heartbeat: setInterval(() => {
        if (!res.writableEnded) res.write(": heartbeat\n\n");
      }, 15000),
      lifetime: setTimeout(() => {
        try {
          if (!res.writableEnded) res.end();
        } catch {}
        session.streams.delete(stream);
      }, MCP_STREAM_MAX_MS)
    };
    if (typeof stream.heartbeat.unref === "function") stream.heartbeat.unref();
    if (typeof stream.lifetime.unref === "function") stream.lifetime.unref();
    session.streams.add(stream);
    const remove = () => {
      clearInterval(stream.heartbeat);
      clearTimeout(stream.lifetime);
      session.streams.delete(stream);
    };
    // See openMcpSubscription: the response's own close is the disconnect
    // signal while the stream is still open.
    res.on("close", remove);
    res.on("error", remove);
    req.on("close", remove);
    req.on("error", remove);
  }

  /** Deliver a real tools/list_changed notification to matching live streams. */
  function notifyMcpToolsChanged(consumerId) {
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    for (const session of mcpSessions.values()) {
      if (consumerId && session.consumerId !== consumerId) continue;
      for (const stream of session.streams) {
        if (!stream.res.writableEnded) stream.res.write(`event: message\ndata: ${payload}\n\n`);
      }
    }
    // Modern subscriptions live outside sessions but follow the same rule: only
    // the consumer that subscribed receives the change, and only when it
    // actually asked for the tools stream.
    for (const subscription of mcpSubscriptions.values()) {
      if (consumerId && subscription.consumerId !== consumerId) continue;
      if (!subscription.honored || subscription.honored.toolsListChanged !== true) continue;
      if (!subscription.res.writableEnded) {
        subscription.res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/tools/list_changed",
            params: { _meta: { [META_SUBSCRIPTION_ID_KEY]: subscription.id } }
          })}\n\n`
        );
      }
    }
  }

  /**
   * Broadcast a tools/list_changed: locally to this instance's streams AND, when
   * a shared change channel exists, to the other instances, which re-broadcast
   * to their own streams (review-08 §2).
   */
  function broadcastToolsChanged(consumerId) {
    notifyMcpToolsChanged(consumerId);
    if (typeof publishChange === "function") {
      publishChange({ type: "mcp-tools-changed", consumerId: consumerId || null });
    }
  }

  /**
   * Broadcast `tools/list_changed` to EVERY consumer holding a live binding for
   * one API. Activating a candidate or rolling a release back changes the tool
   * definition (or removes the tool entirely) for all of them at once — this is
   * not a single-consumer event, so signalling only the caller would leave the
   * other consumers with a stale tool list until they happened to re-list.
   * Each consumer is signalled individually so a subscription that only honors
   * the tools stream of its own consumer is refreshed.
   */
  async function broadcastToolsChangedByApi(apiId, environment) {
    if (!apiId) return;
    let bindings = [];
    try {
      // Only the apiId filter is pushed down: every backend supports it, while
      // the environment is narrowed here so the result cannot depend on which
      // backend happens to implement which filter.
      bindings = await store.bindings.list({ apiId });
    } catch {
      // A notification must never fail the activation that produced it: the
      // change itself is already committed and durable at this point.
      return;
    }
    const consumers = new Set();
    for (const binding of bindings) {
      if (binding.revokedAt) continue;
      if (environment && binding.environment && binding.environment !== environment) continue;
      if (binding.consumerId) consumers.add(String(binding.consumerId));
    }
    for (const consumerId of consumers) broadcastToolsChanged(consumerId);
  }

  const handleRequest = async (req, res, requestTraceId = null) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = reqUrl.pathname || "/";

    function sendResponse(status, payload, { allowCors = false, headers: extraHeaders = {} } = {}) {
      let corsHeaders = {};
      if (allowCors && config?.cors?.enabled) {
        const origin = req.headers["origin"];
        const allowedOrigins = config.cors.allowedOrigins || [];
        const isAllowedOrigin = allowedOrigins.length === 0 || allowedOrigins.includes("*") || allowedOrigins.includes(origin);
        if (isAllowedOrigin) {
          corsHeaders["Access-Control-Allow-Origin"] = origin || "*";
          corsHeaders["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Request-Id";
          corsHeaders["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
        }
      }
      sendJson(res, status, payload, { headers: { ...corsHeaders, ...extraHeaders } });
    }

    // Extract query parameters, strictly checking for duplicates (H2)
    const query = {};
    for (const [key, value] of reqUrl.searchParams.entries()) {
      if (key in query) {
        sendError(res, new KernelError(CODES.SQLAPI_PARAM_INVALID, `Duplicate query parameter: ${key}`), requestTraceId);
        return;
      }
      query[key] = value;
    }

    // CORS preflight handling (P0-4, N7)
    if (req.method === "OPTIONS") {
      if (pathname.startsWith("/manage")) {
        // Management API never exposes open CORS
        res.writeHead(204);
        res.end();
        return;
      }
      if (config?.cors?.enabled) {
        const origin = req.headers["origin"];
        const allowedOrigins = config.cors.allowedOrigins || [];
        const isAllowedOrigin = allowedOrigins.length === 0 || allowedOrigins.includes("*") || allowedOrigins.includes(origin);
        if (isAllowedOrigin) {
          res.writeHead(204, {
            "Access-Control-Allow-Origin": origin || "*",
            "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Request-Id"
          });
          res.end();
          return;
        }
      }
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // 0. Health and Readiness Endpoints (S1, S13, O5)
      if (pathname === "/healthz") {
        sendResponse(200, { status: "ok" });
        return;
      }

      // 0b. Metrics (review-07 item 1). The body is only written for an
      // authorized caller; an unauthenticated request is refused before any
      // series is exposed.
      if (pathname === "/metrics" && req.method === "GET") {
        if (!servingMetrics) {
          sendResponse(404, { code: CODES.SQLAPI_NOT_FOUND, message: "Metrics are not enabled on this instance" });
          return;
        }
        const decision = await authorizeMetrics(req);
        if (!decision.allowed) {
          if (servingMetrics) {
            servingMetrics.recordAuthDecision("rejected");
          }
          sendResponse(
            decision.status,
            {
              code: decision.status === 401 ? CODES.SQLAPI_UNAUTHENTICATED : CODES.SQLAPI_FORBIDDEN,
              message: "Metrics require a metrics service token or a platform administrator credential"
            },
            { headers: decision.status === 401 ? { "WWW-Authenticate": 'Bearer realm="DataAPI metrics"' } : {} }
          );
          return;
        }
        // Publish this scrape's pool gauges immediately before rendering, so
        // the values describe the process right now.
        if (typeof publishMetricsGauges === "function") {
          try {
            publishMetricsGauges();
          } catch {
            // never fail a scrape on a gauge read
          }
        }
        sendText(res, 200, servingMetrics.render());
        return;
      }

      if (pathname === "/readyz") {
        try {
          // A readiness check must reflect the real migration state. The value
          // is awaited because a store may report it synchronously or as a
          // promise; a pending promise must never be read as "migrated".
          const migrated = typeof store.isMigrated === "function" ? await store.isMigrated() : true;
          if (!migrated) {
            sendResponse(503, { status: "unhealthy", ready: false });
            return;
          }
          await store.apis.list();
          sendResponse(200, { status: "ready", ready: true });
        } catch (err) {
          console.error("[Readiness] Health check failed:", err.message);
          sendResponse(503, { status: "unhealthy", ready: false });
        }
        return;
      }

      // 0c. Identity and session channel (review-05 §2, ADR-0028). Public
      // endpoints are exactly the ones a browser or CLI must reach before it
      // has any credential; everything that approves or claims is authenticated.
      if (pathname === "/auth" || pathname.startsWith("/auth/")) {
        if (!auth || auth.enabled !== true) {
          sendResponse(404, { code: CODES.SQLAPI_NOT_FOUND, message: "Identity is not enabled on this instance" });
          return;
        }
        const authParts = pathname.split("/").filter(Boolean); // ["auth", ...]
        const hostHeader = String(req.headers.host || "").replace(/:\d+$/, "");

        // GET /auth/providers (public): which providers exist, never a secret.
        if (authParts[1] === "providers" && req.method === "GET") {
          sendResponse(200, {
            providers: auth.describeProviders(),
            // ADR-0024: the login page may only claim what the server actually
            // enforces, so the local-account switches are published here. The
            // emergency administrator account ids are not: this endpoint is
            // public and they are not needed to render the page.
            localAccounts: identity && typeof identity.localAccountPolicy === "function" ? identity.localAccountPolicy() : null,
            session: { cookieName: auth.cookiePolicy.name, secure: auth.cookiePolicy.secure }
          });
          return;
        }

        // GET /auth/login/:providerId/start: return the provider's own
        // authorization URL plus the one-time state bound to this browser.
        if (authParts[1] === "login" && authParts[2] && authParts[3] === "start" && req.method === "GET") {
          const providerId = decodeURIComponent(authParts[2]);
          const begin = await auth.oauthBegin({ providerId, clientBinding: trustedClientIp(req) });
          sendResponse(200, { authorizeUrl: begin.authorizeUrl, state: begin.state, expiresAt: begin.expiresAt });
          return;
        }

        // GET /auth/login/:providerId/callback: consume the one-time state,
        // exchange the code and establish the session.
        if (authParts[1] === "login" && authParts[2] && authParts[3] === "callback" && req.method === "GET") {
          const providerId = decodeURIComponent(authParts[2]);
          const code = query.code;
          const state = query.state;
          let issued;
          try {
            issued = await auth.oauthComplete({ providerId, state, code, clientBinding: trustedClientIp(req) });
          } catch (callbackError) {
            await registerAuthFailure(req, "identity.callback");
            throw callbackError;
          }
          const maxAge = Math.max(1, Math.floor((Date.parse(issued.absoluteExpiresAt) - Date.now()) / 1000));
          res.setHeader("Set-Cookie", [
            auth.sessionCookie(issued.token, hostHeader, maxAge),
            auth.csrfCookie(issued.csrfToken, hostHeader, maxAge)
          ]);
          // A browser expects to land back in the workbench; an API-style
          // caller (Accept: application/json) gets the same data as /auth/login.
          const wantsJson = String(req.headers.accept || "").includes("application/json");
          if (wantsJson) {
            sendResponse(200, {
              id: issued.accountId,
              sessionId: issued.sessionId,
              csrfToken: issued.csrfToken,
              roles: issued.roles,
              team: issued.team,
              absoluteExpiresAt: issued.absoluteExpiresAt
            });
            return;
          }
          res.writeHead(302, { Location: "/" });
          res.end();
          return;
        }

        // POST /auth/login/:providerId
        if (authParts[1] === "login" && authParts[2] && req.method === "POST") {
          const providerId = decodeURIComponent(authParts[2]);
          const provider = auth.provider(providerId);
          if (!provider) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Unknown identity provider '${providerId}'`);
          const body = await readBody(req);
          let issued;
          try {
            if (body.code !== undefined || provider.type === "feishu" || provider.type === "wecom") {
              issued = await auth.loginCode({
                providerId,
                code: body.code,
                state: body.state,
                clientBinding: body.clientBinding || trustedClientIp(req)
              });
            } else {
              issued = await auth.loginPassword({ providerId, username: body.username, password: body.password });
            }
          } catch (loginError) {
            // R207-16: every enterprise login entry shares the same failed
            // attempt limiter as /manage. A burst spread over instances still
            // converges on one shared counter, and the failure is audited with
            // no credential material.
            await registerAuthFailure(req, "identity.login");
            throw loginError;
          }
          const maxAgeSeconds = Math.max(1, Math.floor((Date.parse(issued.absoluteExpiresAt) - Date.now()) / 1000));
          res.setHeader("Set-Cookie", [
            auth.sessionCookie(issued.token, hostHeader, maxAgeSeconds),
            auth.csrfCookie(issued.csrfToken, hostHeader, maxAgeSeconds)
          ]);
          sendResponse(200, {
            id: issued.accountId,
            sessionId: issued.sessionId,
            csrfToken: issued.csrfToken,
            roles: issued.roles,
            team: issued.team,
            absoluteExpiresAt: issued.absoluteExpiresAt
          });
          return;
        }

        // POST /auth/device/start (public): the CLI begins a device confirmation.
        if (authParts[1] === "device" && authParts[2] === "start" && req.method === "POST") {
          const body = await readBody(req);
          const started = await auth.deviceStart({ clientBinding: body.clientBinding || trustedClientIp(req) });
          sendResponse(200, {
            requestSecret: started.requestSecret,
            userCode: started.userCode,
            expiresAt: started.expiresAt,
            intervalMs: started.intervalMs,
            maxPolls: started.maxPolls
          });
          return;
        }

        // POST /auth/device/approve: an authenticated human confirms the code.
        if (authParts[1] === "device" && authParts[2] === "approve" && req.method === "POST") {
          const body = await readBody(req);
          const cookieToken = auth.readCookie(req.headers.cookie);
          const sessionToken = cookieToken && cookieSessionTransportAllowed(req) ? cookieToken : null;
          if (cookieToken && !sessionToken && !extractBearer(req)) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, SESSION_COOKIE_TRANSPORT_MESSAGE);
          }
          const sessionActor = sessionToken ? await auth.resolveSession(sessionToken) : null;
          // R207-17: a cookie-authenticated write is ambient authority, so it
          // must present the same CSRF token as every other cookie write before
          // it can approve a device code.
          if (sessionActor) {
            const csrfHeader = req.headers["x-csrf-token"];
            const csrfOk =
              typeof csrfHeader === "string" &&
              (await auth.sessionManager.verifyCsrf({ sessionId: sessionActor.sessionId, token: csrfHeader }));
            if (!csrfOk) {
              throw new KernelError(CODES.SQLAPI_FORBIDDEN, "A session-authenticated write requires a valid CSRF token");
            }
          }
          let approverToken = sessionActor ? sessionToken : null;
          if (!approverToken) {
            // An author token is a person credential for automation; bridge it to
            // a real short session so the approval is bound to a live session.
            const authorActor = await identity.authenticateAuthor(extractBearer(req), { ip: trustedClientIp(req) });
            if (!authorActor) throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Approving a device code requires a signed-in session or a valid author token");
            if (authorActor.kind === "service") {
              throw new KernelError(
                CODES.SQLAPI_FORBIDDEN,
                "A service-account token cannot approve a device login; a person must approve it in the workbench"
              );
            }
            const bridged = await auth.sessionManager.issue({ accountId: authorActor.id });
            approverToken = bridged.token;
          }
          const approved = await auth.deviceApprove({ userCode: body.userCode, sessionToken: approverToken });
          sendResponse(200, { approved: true, accountId: approved.accountId, approvedAt: approved.approvedAt });
          return;
        }

        // POST /auth/device/token: the CLI polls/claims its approved session.
        if (authParts[1] === "device" && authParts[2] === "token" && req.method === "POST") {
          const body = await readBody(req);
          const claimed = await auth.deviceClaim({
            requestSecret: body.requestSecret,
            clientBinding: body.clientBinding || trustedClientIp(req)
          });
          if (claimed.status === "pending") {
            sendResponse(200, { status: "pending" });
            return;
          }
          const claimMaxAge = Math.max(1, Math.floor((Date.parse(claimed.absoluteExpiresAt) - Date.now()) / 1000));
          res.setHeader("Set-Cookie", [
            auth.sessionCookie(claimed.token, hostHeader, claimMaxAge),
            auth.csrfCookie(claimed.csrfToken, hostHeader, claimMaxAge)
          ]);
          sendResponse(200, {
            status: "approved",
            sessionId: claimed.sessionId,
            token: claimed.token,
            csrfToken: claimed.csrfToken,
            accountId: claimed.accountId,
            roles: claimed.roles,
            team: claimed.team,
            absoluteExpiresAt: claimed.absoluteExpiresAt
          });
          return;
        }

        // POST /auth/logout: revoke the presented session and clear the cookie.
        if (authParts[1] === "logout" && req.method === "POST") {
          const cookieToken = auth.readCookie(req.headers.cookie);
          // A plaintext cookie is not an authentication input. Logout still
          // clears the browser's cookie below, but the session is only revoked
          // when it arrived over a transport the cookie policy accepts.
          const usableCookieToken = cookieToken && cookieSessionTransportAllowed(req) ? cookieToken : null;
          // R207-17: logging out through the ambient cookie is a cookie write,
          // so it carries the same CSRF protection as every other one.
          if (usableCookieToken) {
            const sessionActor = await auth.resolveSession(usableCookieToken);
            if (sessionActor) {
              const csrfHeader = req.headers["x-csrf-token"];
              const csrfOk =
                typeof csrfHeader === "string" &&
                (await auth.sessionManager.verifyCsrf({ sessionId: sessionActor.sessionId, token: csrfHeader }));
              if (!csrfOk) {
                throw new KernelError(CODES.SQLAPI_FORBIDDEN, "A session-authenticated write requires a valid CSRF token");
              }
            }
          }
          const token = usableCookieToken || extractBearer(req);
          if (token) await auth.logout(token);
          res.setHeader("Set-Cookie", [auth.clearedCookie(hostHeader), auth.clearedCsrfCookie()]);
          sendResponse(200, { loggedOut: true });
          return;
        }

        sendResponse(404, { message: `Auth route not found: ${req.method} ${pathname}` });
        return;
      }

      // 1. MCP Endpoint (R1, test 15)
      if (pathname === "/mcp") {
        if (!["POST", "GET", "DELETE"].includes(req.method)) {
          sendJson(res, 405, { message: "Method Not Allowed" });
          return;
        }
        const token = extractBearer(req);
        if (!token) {
          res.writeHead(401, {
            "Content-Type": "application/json; charset=utf-8",
            "WWW-Authenticate": 'Bearer realm="DataAPI MCP Service"'
          });
          res.end(
            JSON.stringify({
              code: CODES.SQLAPI_UNAUTHENTICATED,
              message: "Missing consumer credential token"
            })
          );
          return;
        }
        const mcpClient = await identity.authenticateConsumer(token);
        if (!mcpClient) {
          throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
        }

        // Origin validation (R207-07): a browser-driven cross-origin request is
        // refused up front instead of being served. A request without an Origin
        // header (a normal SDK/CLI client) is unaffected.
        if (!isMcpOriginAllowed(req)) {
          sendJson(res, 403, { code: -32000, message: "Origin is not allowed for this MCP endpoint" });
          return;
        }

        const declaredProtocol = req.headers["mcp-protocol-version"];
        const declaredVersion = typeof declaredProtocol === "string" ? declaredProtocol : null;

        // The session-based transport is the only one with GET streams and
        // DELETE session teardown. A modern request that asks for them is
        // refused rather than silently answered by the old behaviour.
        if (usesModernTransport(declaredVersion) && (req.method === "GET" || req.method === "DELETE")) {
          sendJson(res, 405, {
            code: -32600,
            message: `Protocol version ${declaredVersion} does not use GET streams or DELETE session teardown`
          });
          return;
        }

        // GET opens the server-to-client stream; DELETE terminates the session.
        if (req.method === "GET") {
          const streamSessionId = req.headers["mcp-session-id"];
          pruneMcpSessions(Date.now());
          const streamSession = streamSessionId ? mcpSessions.get(String(streamSessionId)) : null;
          if (!streamSession || streamSession.consumerId !== mcpClient.consumerId) {
            sendJson(res, 404, { code: -32001, message: "Unknown or foreign MCP session" });
            return;
          }
          openMcpStream(req, res, streamSession);
          return;
        }
        if (req.method === "DELETE") {
          const deleteSessionId = req.headers["mcp-session-id"];
          const target = deleteSessionId ? mcpSessions.get(String(deleteSessionId)) : null;
          if (!target || target.consumerId !== mcpClient.consumerId) {
            sendJson(res, 404, { code: -32001, message: "Unknown or foreign MCP session" });
            return;
          }
          closeMcpSession(target, true);
          mcpSessions.delete(target.id);
          res.writeHead(204);
          res.end();
          return;
        }

        const body = await readBody(req);
        // Authenticate before any 202 notification shortcut: invalid, revoked,
        // or expired credentials must never be acknowledged as accepted.
        const mcpConsumer = mcpClient;

        // A session, when presented, must belong to THIS consumer and still be
        // live: consumer A can never drive consumer B's MCP session.
        const presentedSessionId = req.headers["mcp-session-id"] || null;
        let session = null;
        if (presentedSessionId) {
          pruneMcpSessions(Date.now());
          session = mcpSessions.get(String(presentedSessionId)) || null;
          if (!session || session.consumerId !== mcpConsumer.consumerId) {
            sendJson(res, 404, { code: -32001, message: "Unknown or foreign MCP session" });
            return;
          }
        }

        const isInitialize = body && body.method === "initialize" && body.id !== undefined && body.id !== null;
        // `server/discover` is the other connection-establishing request: the
        // per-request-metadata era has no initialize, so an official 2.x client
        // opens the connection with a bare discover probe that carries no
        // session. It must be answered on its own, exactly like initialize.
        const isDiscover = body && body.method === "server/discover" && body.id !== undefined && body.id !== null;
        if (!isInitialize && !isDiscover && !session && typeof declaredVersion === "string" && usesSessionTransport(declaredVersion)) {
          sendJson(res, 400, { code: -32600, message: "This protocol version requires an Mcp-Session-Id header" });
          return;
        }

        const environment = session ? session.environment : config?.environment || "prod";

        // Modern (2026-07-28) requests carry per-request metadata that must agree
        // with the mirrored headers. This is validated BEFORE the method runs: a
        // request with missing or inconsistent metadata is never executed.
        const effectiveVersion = session ? session.protocolVersion : declaredVersion;
        if (usesModernTransport(effectiveVersion) && !isInitialize) {
          const meta = body && body.params && body.params._meta;
          // The official clients stamp the version under the NAMESPACED key
          // (`io.modelcontextprotocol/protocolVersion`); the flat key is the
          // shape earlier drafts of this server accepted and is still honoured
          // so existing callers are not broken. Accepting only the flat key
          // made every official 2.x probe fail with -32600, which in `pin`
          // negotiation mode is unrecoverable.
          const metaVersion =
            meta && typeof meta.protocolVersion === "string"
              ? meta.protocolVersion
              : meta && typeof meta[META_PROTOCOL_VERSION_KEY] === "string"
                ? meta[META_PROTOCOL_VERSION_KEY]
                : null;
          if (metaVersion === null) {
            sendJson(res, 400, {
              code: -32600,
              message: `Protocol version ${effectiveVersion} requires params._meta.protocolVersion on every request`,
              data: { supported: SUPPORTED_PROTOCOL_VERSIONS }
            });
            return;
          }
          if (metaVersion !== effectiveVersion) {
            sendJson(res, 400, {
              code: -32020,
              message: "params._meta.protocolVersion does not match the Mcp-Protocol-Version header",
              data: { header: effectiveVersion, meta: metaVersion }
            });
            return;
          }
          const headerMethod = req.headers["mcp-method"];
          if (typeof headerMethod === "string" && headerMethod !== body.method) {
            sendJson(res, 400, {
              code: -32020,
              message: "Mcp-Method header does not match the request method",
              data: { header: headerMethod, body: body.method }
            });
            return;
          }
          const headerName = req.headers["mcp-name"];
          const bodyName = body.params && typeof body.params.name === "string" ? body.params.name : null;
          if (typeof headerName === "string" && bodyName !== null && headerName !== bodyName) {
            sendJson(res, 400, {
              code: -32020,
              message: "Mcp-Name header does not match the requested tool name",
              data: { header: headerName, body: bodyName }
            });
            return;
          }
        }

        // subscriptions/listen (2026-07-28): a POST whose response is an SSE
        // stream. The first message acknowledges the subscription; later
        // messages carry real tools/list_changed events for this consumer only.
        if (body && body.method === "subscriptions/listen") {
          // The subscription id is the LISTEN REQUEST's own id: that is the key
          // the 2026-07-28 client files its waiting `listen()` under and the
          // only id it will accept an acknowledgement for. An explicit
          // `params.subscriptionId` (a non-SDK caller) and, last, a generated
          // one keep other clients working.
          const subscriptionId =
            (body.id !== undefined && body.id !== null && String(body.id)) ||
            (body.params && typeof body.params.subscriptionId === "string" && body.params.subscriptionId) ||
            crypto.randomBytes(12).toString("base64url");
          const requestedFilter =
            body.params && body.params.notifications && typeof body.params.notifications === "object"
              ? body.params.notifications
              : {};
          openMcpSubscription(req, res, {
            consumerId: mcpConsumer.consumerId,
            environment,
            subscriptionId,
            requestedFilter
          });
          return;
        }

        const isNotification =
          body &&
          (!("id" in body) || body.id === null || body.id === undefined || String(body.method || "").startsWith("notifications/"));

        if (isNotification) {
          try {
            await mcp.handleMessage({ credentialToken: token, message: body, environment, protocolVersion: effectiveVersion });
          } catch (_) {}
          res.writeHead(202);
          res.end();
          return;
        }

        const mcpRes = await mcp.handleMessage({ credentialToken: token, message: body, environment, protocolVersion: effectiveVersion });
        if (isInitialize) {
          const negotiated = mcpRes && mcpRes.result ? mcpRes.result.protocolVersion : null;
          const headers = { "Mcp-Protocol-Version": String(negotiated || "") };
          if (negotiated && usesSessionTransport(negotiated)) {
            const created = createMcpSession({ consumerId: mcpConsumer.consumerId, environment, protocolVersion: negotiated });
            headers["Mcp-Session-Id"] = created.id;
          }
          sendJson(res, 200, mcpRes, { headers });
          return;
        }
        sendJson(res, 200, mcpRes, {
          headers: effectiveVersion ? { "Mcp-Protocol-Version": String(effectiveVersion) } : {}
        });
        return;
      }

      // 2. HTTP Consumer Channel: /svc/...
      if (pathname.startsWith("/svc")) {
        const token = extractBearer(req);
        const requestId = req.headers["x-request-id"] || null;
        // The environment is fixed by the PATH, never by the caller's body or
        // query: `/svc/...` is prod (legacy compatibility) and
        // `/svc/{dev|test|prod}/...` is that environment explicitly
        // (review-06 §1). The explicit form is only used when it resolves to an
        // active release, so an API whose own path starts with `/dev` keeps
        // working through the legacy form.
        const svcSegments = pathname.split("/").filter(Boolean);
        const explicitEnvironment = ["dev", "test", "prod"].includes(svcSegments[1]) ? svcSegments[1] : null;
        const explicitTargetPath = explicitEnvironment ? "/" + svcSegments.slice(2).join("/") : null;
        const catalogEnvironment =
          explicitEnvironment && pathname === `/svc/${explicitEnvironment}/_catalog` ? explicitEnvironment : "prod";

        if (
          (pathname === "/svc/_catalog" || (explicitEnvironment && pathname === `/svc/${explicitEnvironment}/_catalog`)) &&
          req.method === "GET"
        ) {
          const consumer = await identity.authenticateConsumer(token);
          if (!consumer) {
            throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
          }
          const bindings = await store.bindings.list({ consumerId: consumer.consumerId, environment: catalogEnvironment });
          const catalog = [];
          for (const b of bindings) {
            if (b.revokedAt) continue;
            // R207-08: a binding is only usable while it is active. An expired
            // binding must not expose an API, and the advertised fields are the
            // intersection of the binding's allow-list with the release's own
            // Allowed fields, so a Denied field can never leak through the
            // catalog.
            if (bindingIsExpired(b)) continue;
            const release = await store.releases.getActive(b.apiId, catalogEnvironment);
            if (release) {
              const releaseFields = (release.definition && release.definition.fields) || [];
              const allowedByRelease = new Set(
                releaseFields.filter((field) => field.permission === "Allowed").map((field) => field.name)
              );
              const effectiveFields = (Array.isArray(b.allowedFields) ? b.allowedFields : []).filter((name) =>
                allowedByRelease.has(name)
              );
              catalog.push({
                apiId: b.apiId,
                name: release.definition.api.name,
                description: release.definition.api.description,
                path: release.definition.api.path,
                method: release.definition.api.method,
                allowedFields: effectiveFields,
                freshness: release.definition.api.freshness
              });
            }
          }
          sendResponse(200, { catalog }, { allowCors: true });
          return;
        }

        // Consumer-scoped OpenAPI 3.1 document (R207-08). The document is built
        // from the REAL store for this consumer and environment, then checked by
        // the pinned external validator before it is returned. A document that
        // does not validate is reported as a server error, never as a success.
        if (
          (pathname === "/svc/_openapi" || (explicitEnvironment && pathname === `/svc/${explicitEnvironment}/_openapi`)) &&
          req.method === "GET"
        ) {
          const consumer = await identity.authenticateConsumer(token);
          if (!consumer) {
            throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Missing or invalid consumer credential");
          }
          const openApiService = createConsumerCatalogService({
            store,
            consumerId: consumer.consumerId,
            environment: catalogEnvironment,
            info: {
              title: "DataAPI Studio",
              version: String(config.environment || "1"),
              description: "Consumer-scoped API document"
            },
            servers: [],
            limits: {
              defaultMaxRows: config.limits?.defaultMaxRows,
              maxMaxRows: config.limits?.maxMaxRows,
              defaultTimeoutMs: config.limits?.defaultTimeoutMs,
              maxTimeoutMs: config.limits?.maxTimeoutMs
            }
          });
          const document = await openApiService.getDocument({
            consumer: consumer.consumerId,
            credential: consumer.credentialId,
            environment: catalogEnvironment
          });
          const validation = await openApiValidatorInstance.validate(document);
          if (!validation.valid) {
            throw new KernelError(
              CODES.SQLAPI_STATE_CORRUPT,
              "The generated OpenAPI document did not pass validation",
              { findings: validation.errors }
            );
          }
          sendResponse(200, document, {
            allowCors: true,
            headers: { "Content-Type": "application/json; charset=utf-8", "x-openapi-validator-version": openApiValidatorInstance.version() }
          });
          return;
        }

        // Match published route path to active API release with URL template
        // matching (H1). Routes are collected per environment: the legacy
        // interpretation is prod, and the explicit `/svc/{env}/...` form is
        // only accepted when that environment actually has a matching release.
        const allApis = await store.apis.list();
        async function collectSvcMatches(environment, targetPath) {
          const found = [];
          for (const a of allApis) {
            const rel = await store.releases.getActive(a.id, environment);
            if (rel && rel.definition && rel.definition.api) {
              const apiPath = rel.definition.api.path;
              const apiMethod = (rel.definition.api.method || "GET").toUpperCase();
              if (req.method === apiMethod) {
                const routeMatch = matchRouteTemplate(apiPath, targetPath);
                if (routeMatch.invalidEncoding || routeMatch.invalidParam) {
                  throw new KernelError(
                    CODES.SQLAPI_VALIDATION_FAILED,
                    "Request path contains an invalid or encoded path separator"
                  );
                }
                if (routeMatch.matched) {
                  found.push({
                    api: a,
                    release: rel,
                    params: routeMatch.params,
                    specificity: routeSpecificity(apiPath)
                  });
                }
              }
            }
          }
          return found;
        }

        let svcEnvironment = "prod";
        let targetPath = pathname.slice(4); // remove /svc (legacy = prod)
        let matches = await collectSvcMatches("prod", targetPath);
        if (matches.length === 0 && explicitEnvironment) {
          const explicitMatches = await collectSvcMatches(explicitEnvironment, explicitTargetPath);
          if (explicitMatches.length > 0) {
            matches = explicitMatches;
            svcEnvironment = explicitEnvironment;
            targetPath = explicitTargetPath;
          }
        }
        matches.sort((left, right) => {
          if (right.specificity !== left.specificity) return right.specificity - left.specificity;
          return String(left.api.id).localeCompare(String(right.api.id));
        });

        const matchedRelease = matches.length > 0 ? matches[0].release : null;
        const pathParams = matches.length > 0 ? matches[0].params : {};

        if (!matchedRelease) {
          throw new KernelError(CODES.SQLAPI_NOT_FOUND, `No active SQL API found matching ${req.method} ${targetPath}`);
        }

        let inputParams = {};
        if (req.method === "GET") {
          const hasBody = Number(req.headers["content-length"] || 0) > 0 || Boolean(req.headers["transfer-encoding"]);
          if (hasBody) {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "GET requests must not carry a body");
          }
          inputParams = { ...query };
        } else {
          inputParams = await readBody(req);
        }

        // Path parameters never silently override query fields of the same name.
        for (const key of Object.keys(pathParams)) {
          if (Object.prototype.hasOwnProperty.call(query, key) && req.method === "GET") {
            throw new KernelError(
              CODES.SQLAPI_VALIDATION_FAILED,
              `Path parameter '${key}' must not also be supplied in the query string`
            );
          }
        }

        // Merge path parameters (H1)
        inputParams = { ...inputParams, ...pathParams };

        let requestedFields = null;
        if (query.fields) {
          requestedFields = String(query.fields).split(",").map((s) => s.trim());
        } else if (inputParams.fields && Array.isArray(inputParams.fields)) {
          requestedFields = inputParams.fields;
        }
        delete inputParams.fields;

        const execResult = await execution.execute({
          credentialToken: token,
          apiId: matchedRelease.apiId,
          requestedFields,
          params: inputParams,
          environment: svcEnvironment,
          channel: "http",
          requestId
        });

        sendResponse(200, execResult, { allowCors: true });
        return;
      }

      // 3. Management API: /manage/... (Strict Security: P0-1, P0-2, P0-3, P0-4, A1-A4)
      if (pathname.startsWith("/manage")) {
        const parts = pathname.split("/").filter(Boolean); // e.g. ["manage", "apis", "cand_1", "approve"]
        const resource = parts[1];
        const resourceId = parts[2];
        const subAction = parts[3];

        // Actor authentication via Bearer token (P0-1)
        const token = extractBearer(req);
        let actor = null;
        let sessionToken = null;
        let sessionViaCookie = false;
        if (token) {
          actor = await identity.authenticateAuthor(token, { ip: trustedClientIp(req) });
        }

        // A browser keeps its session in an HttpOnly cookie (review-05 §2). The
        // cookie is only accepted when the request carries it; the session
        // manager re-reads the account and its roles on every request.
        if (!actor && auth && auth.enabled === true) {
          // A person session may arrive as the HttpOnly cookie (browser) or as
          // the bearer token the CLI obtained from the device flow. Only the
          // ambient cookie form is subject to the CSRF gate below.
          //
          // An ambient cookie is also only believable over a confidential
          // transport. A plaintext request may still present an explicit
          // Bearer token; it may not authenticate with the cookie.
          const cookieToken = auth.readCookie(req.headers.cookie);
          const cookieTransportAllowed = !cookieToken || cookieSessionTransportAllowed(req);
          if (cookieToken && !cookieTransportAllowed && !token) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, SESSION_COOKIE_TRANSPORT_MESSAGE);
          }
          const usableCookieToken = cookieTransportAllowed ? cookieToken : null;
          const candidate = usableCookieToken || token;
          if (candidate) {
            const sessionActor = await auth.resolveSession(candidate);
            if (sessionActor) {
              actor = sessionActor;
              sessionToken = candidate;
              sessionViaCookie = Boolean(usableCookieToken) && candidate === usableCookieToken;
            }
          }
        }

        // A cookie-authenticated write must present the session CSRF token. A
        // Bearer credential is an explicit credential, not ambient, and is exempt.
        if (sessionViaCookie && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
          const csrfHeader = req.headers["x-csrf-token"];
          const csrfOk =
            typeof csrfHeader === "string" &&
            (await auth.sessionManager.verifyCsrf({ sessionId: actor.sessionId, token: csrfHeader }));
          if (!csrfOk) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, "A session-authenticated write requires a valid CSRF token");
          }
        }

        // Insecure local dev bypass ONLY when explicitly enabled (O8)
        if (!actor) {
          const hasProxyHeaders = Boolean(req.headers["x-forwarded-for"] || req.headers["x-real-ip"]);
          const clientIp = req.socket?.remoteAddress;
          const isLoopbackIp = clientIp === "127.0.0.1" || clientIp === "::1" || clientIp === "::ffff:127.0.0.1";
          const rawHostHeader = req.headers["host"] || "";
          const hostHeader = rawHostHeader.startsWith("[")
            ? rawHostHeader.slice(1, rawHostHeader.indexOf("]"))
            : rawHostHeader.split(":")[0];
          const isLoopbackHost = hostHeader === "127.0.0.1" || hostHeader === "localhost" || hostHeader === "::1";

          const devInsecure = isDevInsecure !== null ? isDevInsecure : process.env.DATAAPI_DEV_INSECURE === "1";
          if (devInsecure && isLoopbackIp && isLoopbackHost && !hasProxyHeaders) {
            actor = {
              id: "dev-admin",
              roles: [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.REVIEWER, ROLES.DEVELOPER_OWNER],
              team: "default"
            };
          } else {
            const trustedIp = trustedClientIp(req);
            const decision = await authFailureLimiter.check(trustedIp);
            if (!decision.allowed) {
              if (decision.firstDenied) {
                try {
                  await recordAudit(
                    store,
                    { id: "anonymous", roles: [] },
                    "auth.failed.limited",
                    "security",
                    "token",
                    "Authentication failures were rate limited"
                  );
                } catch {
                  console.error("[Security] auth failure audit unavailable", { phase: "auth.failed.limited" });
                }
              }
              res.writeHead(429, {
                "Content-Type": "application/json; charset=utf-8",
                "Retry-After": String(decision.retryAfterSeconds)
              });
              res.end(
                JSON.stringify({
                  code: CODES.SQLAPI_RATE_LIMITED,
                  message: "Too many failed authentication attempts",
                  retryAfterSeconds: decision.retryAfterSeconds
                })
              );
              return;
            }
            try {
              await recordAudit(
                store,
                { id: "anonymous", roles: [] },
                "auth.failed",
                "security",
                "token",
                "Failed author token authentication"
              );
            } catch {
              console.error("[Security] auth failure audit unavailable", { phase: "auth.failed" });
            }
            throw new KernelError(CODES.SQLAPI_UNAUTHENTICATED, "Management API requires a valid author Bearer token");
          }
        }

        // GET /manage/whoami (N11)
        if (resource === "whoami" && req.method === "GET") {
          sendResponse(200, {
            id: actor.id,
            roles: actor.roles || [],
            team: actor.team || "default"
          });
          return;
        }

        // Session lifecycle for the workbench (review-05 §2).
        if (resource === "auth" && auth && auth.enabled === true) {
          if (resourceId === "session" && req.method === "GET") {
            const descriptor = auth.describeProviders();
            sendResponse(200, {
              id: actor.id,
              sessionId: actor.sessionId || null,
              roles: actor.roles || [],
              team: actor.team || "default",
              idleExpiresAt: actor.idleExpiresAt || null,
              absoluteExpiresAt: actor.absoluteExpiresAt || null,
              providers: descriptor
            });
            return;
          }
          if (resourceId === "renew" && req.method === "POST" && sessionToken) {
            const renewed = await auth.renew(sessionToken);
            const perHost = String(req.headers.host || "").replace(/:\d+$/, "");
            const renewMaxAge = Math.max(1, Math.floor((Date.parse(renewed.absoluteExpiresAt) - Date.now()) / 1000));
            const renewHeaders = [auth.sessionCookie(sessionToken, perHost, renewMaxAge)];
            // The CSRF token value is unchanged; re-issue only when the caller
            // presented it, so a renew keeps the double-submit pair aligned.
            const presentedCsrf = req.headers["x-csrf-token"];
            if (typeof presentedCsrf === "string") renewHeaders.push(auth.csrfCookie(presentedCsrf, perHost, renewMaxAge));
            res.setHeader("Set-Cookie", renewHeaders);
            sendResponse(200, { renewed: true, idleExpiresAt: renewed.idleExpiresAt, absoluteExpiresAt: renewed.absoluteExpiresAt });
            return;
          }
          if (resourceId === "logout" && req.method === "POST") {
            if (sessionToken) await auth.logout(sessionToken);
            res.setHeader("Set-Cookie", [
              auth.clearedCookie(String(req.headers.host || "").replace(/:\d+$/, "")),
              auth.clearedCsrfCookie()
            ]);
            sendResponse(200, { loggedOut: true });
            return;
          }
        }

        // GET /manage/apis (A2, A4)
        if (resource === "apis" && !resourceId && req.method === "GET") {
          const list = await store.apis.list();
          const visible = list.filter((a) => isApiVisibleToActor(a, actor));
          sendResponse(200, visible);
          return;
        }

        // GET /manage/apis/:id (A2, A4)
        if (resource === "apis" && resourceId && !subAction && req.method === "GET") {
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          if (!isApiVisibleToActor(api, actor)) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view API '${resourceId}'`);
          }
          const activeRelease = await store.releases.getActive(resourceId);
          const candidates = await store.candidates.list({ apiId: resourceId });
          // The releases the open candidates were proposed from (review-08 §4).
          // A candidate records the `baseReleaseNo` it was created against, and
          // that release — not whatever is active now — is what a "what does this
          // candidate change" view must compare with. Only the referenced
          // releases are returned, so the response stays bounded by the number of
          // candidates rather than by the whole append-only release history.
          const baseReleaseNos = [...new Set(
            candidates
              .map((candidate) => candidate.baseReleaseNo)
              .filter((releaseNo) => Number.isInteger(releaseNo) && releaseNo > 0)
          )];
          const baseReleases = [];
          for (const releaseNo of baseReleaseNos) {
            const release = await store.releases.get(resourceId, releaseNo);
            if (release) baseReleases.push(release);
          }
          baseReleases.sort((left, right) => left.releaseNo - right.releaseNo);
          sendJson(res, 200, { api, activeRelease, candidates, baseReleases });
          return;
        }

        // POST /manage/apis/:id/candidates (propose) - A2: First propose assigns ownerTeam
        if (resource === "apis" && resourceId && subAction === "candidates" && req.method === "POST") {
          checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.PLATFORM_ADMIN], "proposing candidates");
          const API_ID_REGEX = /^[a-z0-9][a-z0-9-]{2,63}$/;
          if (!API_ID_REGEX.test(resourceId)) {
            throw new KernelError(
              CODES.SQLAPI_VALIDATION_FAILED,
              `API id '${resourceId}' is invalid. Must match ^[a-z0-9][a-z0-9-]{2,63}$`
            );
          }
          const body = await readBody(req);
          const existingApi = await store.apis.get(resourceId);
          if (existingApi) {
            authorizeApiAction(actor, existingApi, "propose");
          }
          const result = await publication.propose({
            apiId: resourceId,
            definition: body.definition || body,
            proposedBy: { id: actor.id, roles: actor.roles, team: actor.team },
            actor,
            proposedVia: "manage_api"
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/apis/:id/debug (A1: Secure debug endpoint)
        if (resource === "apis" && resourceId && subAction === "debug" && req.method === "POST") {
          checkRole(actor, [ROLES.DEVELOPER_OWNER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "debug query execution");
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          authorizeApiAction(actor, api, "debug");

          const body = await readBody(req);
          if (body.sql !== undefined || body.dataSource !== undefined) {
            throw new KernelError(
              CODES.SQLAPI_VALIDATION_FAILED,
              "Debug SQL and dataSource cannot be overridden in request body; they are retrieved from API definition"
            );
          }

          // Fetch definition from open candidate or active release
          let def = null;
          const candidates = await store.candidates.list({ apiId: resourceId });
          const openCand = [...candidates].reverse().find((c) => ["Proposed", "Ready", "AwaitingApproval"].includes(c.state));
          if (openCand && openCand.definition) {
            def = openCand.definition;
          } else {
            const rel = await store.releases.getActive(resourceId);
            if (rel && rel.definition) {
              def = rel.definition;
            }
          }
          if (!def) {
            throw new KernelError(CODES.SQLAPI_NOT_FOUND, `No candidate or active release definition found for API '${resourceId}'`);
          }

          const dialect = def.api?.dialect || "postgresql";
          const dsId = def.api?.dataSource || "default";

          // Static SQL analysis: read-only check
          const analysis = analyzeSql(def.sql, { dialect, operation: def.api?.operation || "SELECT" });
          if (!analysis.isValid || !analysis.isReadOnly) {
            throw new KernelError(CODES.SQLAPI_SQL_REJECTED, "Debug SQL must be a valid read-only query without write side-effects");
          }

          // Server-side limits: respect config.limits (N7)
          const serverDebugMaxRows = Math.min(config.limits?.defaultMaxRows ?? 100, config.limits?.maxMaxRows ?? 100);
          const serverDebugTimeoutMs = Math.min(config.limits?.defaultTimeoutMs ?? 3000, config.limits?.maxTimeoutMs ?? 5000);
          const requestedMaxRows = Number(body.maxRows);
          const maxRows = Math.min(serverDebugMaxRows, Math.max(1, !Number.isNaN(requestedMaxRows) && requestedMaxRows > 0 ? requestedMaxRows : serverDebugMaxRows));
          const requestedTimeout = Number(body.timeoutMs);
          const timeoutMs = Math.min(serverDebugTimeoutMs, Math.max(10, !Number.isNaN(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : serverDebugTimeoutMs));

          // Field permissions
          const declaredFields = def.fields || [];
          const deniedFieldNames = new Set(
            declaredFields.filter((f) => f.permission === "Denied").map((f) => f.name)
          );

          // Check if caller explicitly requested a denied field
          const requestedFieldNames = body.fields
            ? Array.isArray(body.fields)
              ? body.fields
              : [body.fields]
            : body.field
            ? [body.field]
            : null;
          if (requestedFieldNames) {
            for (const fn of requestedFieldNames) {
              if (deniedFieldNames.has(fn)) {
                throw new KernelError(CODES.SQLAPI_FIELD_DENIED, `Field '${fn}' is denied for debug execution`, {
                  field: fn
                });
              }
            }
          }

          const startTime = Date.now();
          const execRes = await datasources.executeQuery(dsId, {
            sql: def.sql,
            params: body.params || {},
            timeoutMs,
            maxRows
          });
          const durationMs = Date.now() - startTime;

          // Filter denied fields out of rows
          const filteredRows = (execRes.rows || []).map((row) => {
            const clean = {};
            for (const [k, v] of Object.entries(row)) {
              if (!deniedFieldNames.has(k)) {
                clean[k] = v;
              }
            }
            return clean;
          });

          const omittedFields = Array.from(deniedFieldNames);

          // Write invocation record (channel: "debug")
          // Invocation and audit share one transaction, and the parameter hash
          // uses the instance-resolved key instead of the global default.
          await withTransaction(store, async () => {
            await store.invocations.create({
              apiId: resourceId,
              channel: "debug",
              paramHash: hmacParamHash(body.params || {}, paramHashKey),
              fieldsReturned: Object.keys(filteredRows[0] || {}),
              rowCount: filteredRows.length,
              truncated: execRes.truncated,
              outcome: "OK",
              durationMs,
              actorId: actor.id
            });

            await recordAudit(store, actor, "api.debug", "api", resourceId, `Executed debug query on API ${resourceId}`, {
              rowCount: filteredRows.length
            });
          });

          sendJson(res, 200, {
            status: "200 OK",
            rows: String(filteredRows.length),
            resultRows: filteredRows,
            omittedFields,
            durationMs
          });
          return;
        }

        // POST /manage/apis/:id/rollback - A2
        if (resource === "apis" && resourceId && subAction === "rollback" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "rollback release");
          const body = await readBody(req);
          const target =
            body.toReleaseNo !== undefined
              ? body.toReleaseNo
              : body.releaseNo !== undefined
              ? body.releaseNo
              : body.targetReleaseNo;
          const api = await store.apis.get(resourceId);
          if (!api) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${resourceId}' not found`);
          authorizeApiAction(actor, api, "rollback");

          const result = await publication.rollback({
            apiId: resourceId,
            toReleaseNo: target,
            actor: { id: actor.id, roles: actor.roles, team: actor.team },
            // R207-04: the requested environment is validated against the
            // release's own environment inside publication.rollback.
            environment: body.environment
          });
          // A rollback changes what every consumer bound to this API can call
          // (review-08 §2), so each of them is told, not just the caller.
          await broadcastToolsChangedByApi(resourceId, result && result.environment ? result.environment : body.environment);
          sendJson(res, 200, result);
          return;
        }

        // GET /manage/candidates (A2)
        if (resource === "candidates" && !resourceId && req.method === "GET") {
          const allCandidates = await store.candidates.list({ state: query.state });
          const allApis = await store.apis.list();
          const visibleApiIds = new Set(allApis.filter((a) => isApiVisibleToActor(a, actor)).map((a) => a.id));
          const visible = allCandidates.filter((c) => visibleApiIds.has(c.apiId));
          sendJson(res, 200, visible);
          return;
        }

        // GET /manage/candidates/:cid (A2, A4)
        if (resource === "candidates" && resourceId && !subAction && req.method === "GET") {
          const candidate = await store.candidates.get(resourceId);
          if (!candidate) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${resourceId}' not found`);
          const api = await store.apis.get(candidate.apiId);
          if (!isApiVisibleToActor(api, actor)) {
            throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to view candidate '${resourceId}'`);
          }
          const approvals = await store.approvals.listForCandidate(resourceId);
          const activeRelease = await store.releases.getActive(candidate.apiId);
          sendJson(res, 200, { candidate, approvals, activeRelease });
          return;
        }

        // GET /manage/candidates/:cid/impact (review-06 §3): the change impact,
        // computed from real store data and scoped to the owning team/admin.
        if (resource === "candidates" && resourceId && subAction === "impact" && req.method === "GET") {
          const impact = await publication.impact({ candidateId: resourceId, actor });
          sendJson(res, 200, impact);
          return;
        }

        // POST /manage/candidates/:cid/approve
        if (resource === "candidates" && resourceId && subAction === "approve" && req.method === "POST") {
          checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "approving candidates");
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: { id: actor.id, roles: actor.roles, team: actor.team },
            actor,
            decision: "approve",
            comment: body.comment || ""
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/request-changes
        if (resource === "candidates" && resourceId && subAction === "request-changes" && req.method === "POST") {
          checkRole(actor, [ROLES.REVIEWER, ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "requesting changes");
          const body = await readBody(req);
          const result = await publication.approve({
            candidateId: resourceId,
            reviewer: { id: actor.id, roles: actor.roles, team: actor.team },
            actor,
            decision: "request-changes",
            comment: body.comment || ""
          });
          sendJson(res, 200, result);
          return;
        }

        // POST /manage/candidates/:cid/activate (A2)
        if (resource === "candidates" && resourceId && subAction === "activate" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER], "activating candidate");
          const candidate = await store.candidates.get(resourceId);
          if (!candidate) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Candidate '${resourceId}' not found`);
          const api = await store.apis.get(candidate.apiId);
          authorizeApiAction(actor, api, "activate");

          // The environment is never an upgrade path: publication.activate
          // refuses any mismatch with the candidate's own environment.
          const activateBody = await readBody(req);
          const result = await publication.activate({
            candidateId: resourceId,
            actor: { id: actor.id, roles: actor.roles, team: actor.team },
            environment: activateBody && activateBody.environment
          });
          // Activation is the other change that rewrites the tool list every
          // consumer bound to this API sees (review-08 §2).
          await broadcastToolsChangedByApi(
            candidate.apiId,
            (result && result.environment) || (activateBody && activateBody.environment)
          );
          sendJson(res, 200, result);
          return;
        }

        // GET/POST /manage/consumers (A4: field whitelist)
        if (resource === "consumers" && !resourceId) {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "managing consumers");
          if (req.method === "GET") {
            const list = await store.consumers.list();
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const { id, name, kind, team, responsiblePerson } = body;
            const created = await identity.createConsumer({ id, name, kind, team, responsiblePerson, actor });
            sendJson(res, 200, created);
            return;
          }
        }

        // POST /manage/consumers/:id/credentials (A4)
        if (resource === "consumers" && resourceId && subAction === "credentials" && !parts[4] && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "issuing consumer credentials");
          const body = await readBody(req);
          const { name, expiresAt } = body;
          const cred = await identity.issueConsumerCredential(resourceId, { name, expiresAt, actor });
          sendJson(res, 200, cred);
          return;
        }

        // POST /manage/consumers/:id/credentials/:credentialId/rotate (G4 §3):
        // the new secret is returned once and the previous one is revoked in the
        // same transaction.
        if (
          resource === "consumers" &&
          resourceId &&
          subAction === "credentials" &&
          parts[3] === "credentials" &&
          parts[4] &&
          parts[5] === "rotate" &&
          req.method === "POST"
        ) {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "rotating consumer credentials");
          const body = await readBody(req);
          const rotated = await identity.rotateConsumerCredential(resourceId, {
            credentialId: parts[4],
            name: body.name,
            expiresAt: body.expiresAt,
            actor
          });
          sendJson(res, 200, rotated);
          return;
        }

        // POST /manage/consumers/:id/revoke (R7: Existence check & Audit)
        if (resource === "consumers" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking consumer");
          await withTransaction(store, async () => {
            const existing = await store.consumers.get(resourceId);
            if (!existing) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${resourceId}' not found`);
            await store.consumers.update(resourceId, { revokedAt: new Date().toISOString() });
            await recordAudit(store, actor, "consumer.revoke", "consumer", resourceId, `Revoked consumer ${resourceId}`);
          });
          sendJson(res, 200, { revoked: true, consumerId: resourceId });
          return;
        }

        // POST /manage/credentials/:id/revoke (R7)
        if (resource === "credentials" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking credential");
          await withTransaction(store, async () => {
            const success = await store.credentials.revoke(resourceId);
            if (!success) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Credential '${resourceId}' not found`);
            await recordAudit(store, actor, "credential.revoke", "credential", resourceId, `Revoked credential ${resourceId}`);
          });
          sendJson(res, 200, { revoked: true, credentialId: resourceId });
          return;
        }

        // GET/POST /manage/bindings (A4: field whitelist)
        if (resource === "bindings" && !resourceId) {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "managing bindings");
          if (req.method === "GET") {
            const filter = {};
            if (query.consumerId) filter.consumerId = query.consumerId;
            if (query.apiId) filter.apiId = query.apiId;
            if (query.environment) filter.environment = query.environment;
            const list = await store.bindings.list(filter);
            sendJson(res, 200, list);
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const { consumerId, apiId, environment = "prod", allowedFields = [], rateLimitPerMin, expiresAt } = body;
            const created = await withTransaction(store, async () => {
              const consumer = await store.consumers.get(consumerId);
              if (!consumer) {
                throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Consumer '${consumerId}' not found`);
              }
              const api = await store.apis.get(apiId);
              if (!api) {
                throw new KernelError(CODES.SQLAPI_NOT_FOUND, `API '${apiId}' not found`);
              }
              const activeRelease = await store.releases.getActive(apiId);
              if (activeRelease && activeRelease.definition && Array.isArray(activeRelease.definition.fields)) {
                const allowedSet = new Set(
                  activeRelease.definition.fields.filter((f) => f.permission !== "Denied").map((f) => f.name)
                );
                for (const f of allowedFields) {
                  if (!allowedSet.has(f)) {
                    throw new KernelError(
                      CODES.SQLAPI_FIELD_DENIED,
                      `Field '${f}' is not allowed in active release of API '${apiId}'`
                    );
                  }
                }
              }

              const binding = await store.bindings.create({
                consumerId,
                apiId,
                environment,
                allowedFields,
                rateLimitPerMin: rateLimitPerMin || body.rateLimitRps || 100,
                expiresAt: normalizeBindingExpiry(expiresAt),
                approvedBy: actor.id
              });
              await recordAudit(store, actor, "binding.create", "binding", binding.id, `Created binding for ${consumerId} -> ${apiId}`, { consumerId, apiId, environment });
              return binding;
            });
            // A new binding changes this consumer's tools/list.
            broadcastToolsChanged(created.consumerId);
            sendJson(res, 200, created);
            return;
          }
        }

        // POST /manage/bindings/:id/revoke (R7)
        if (resource === "bindings" && resourceId && subAction === "revoke" && req.method === "POST") {
          checkRole(actor, [ROLES.API_ADMIN, ROLES.PLATFORM_ADMIN], "revoking binding");
          await withTransaction(store, async () => {
            const existing = await store.bindings.get(resourceId);
            if (!existing) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Binding '${resourceId}' not found`);
            await store.bindings.update(resourceId, { revokedAt: new Date().toISOString() });
            await recordAudit(store, actor, "binding.revoke", "binding", resourceId, `Revoked binding ${resourceId}`);
          });
          const revokedBinding = await store.bindings.get(resourceId);
          if (revokedBinding) broadcastToolsChanged(revokedBinding.consumerId);
          sendJson(res, 200, { revoked: true, bindingId: resourceId });
          return;
        }

        // GET /manage/invocations/summary (Phase 6): the same records the list
        // serves, aggregated by API, consumer and outcome. Declared before the
        // record list because `summary` is parsed as the resource id.
        if (resource === "invocations" && resourceId === "summary" && req.method === "GET") {
          requireAuthorization(actor, "invocations.read");
          const summary = await invocationSummary(visibleInvocations, actor, query, summaryLimits);
          sendJson(res, 200, summary);
          return;
        }

        // GET /manage/invocations (A2, A3)
        if (resource === "invocations" && !resourceId && req.method === "GET") {
          requireAuthorization(actor, "invocations.read");
          const list = await visibleInvocations(actor, { ...query });
          sendJson(res, 200, list);
          return;
        }

        // S3: Accounts Management (/manage/accounts)
        if (resource === "accounts") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN], "managing accounts");
          if (!resourceId && req.method === "GET") {
            const list = await identity.listAccounts();
            sendJson(res, 200, list);
            return;
          }
          if (!resourceId && req.method === "POST") {
            const body = await readBody(req);
            const { id, name, roles, team, status } = body;
            const created = await identity.createAccount({ id, name, roles, team, status, actor });
            sendJson(res, 200, created);
            return;
          }
          if (resourceId && req.method === "PATCH") {
            const patch = await readBody(req);
            const updated = await identity.updateAccount(resourceId, patch, actor);
            sendJson(res, 200, updated);
            return;
          }
        }

        // S4: Author Tokens Management (/manage/tokens)
        if (resource === "tokens") {
          if (!resourceId && req.method === "GET") {
            checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.API_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], "listing tokens");
            const filter = hasRole(actor, ROLES.PLATFORM_ADMIN) ? query : { accountId: actor.id };
            const list = await identity.listAuthorTokens(filter);
            sendJson(res, 200, list);
            return;
          }
          if (!resourceId && req.method === "POST") {
            checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], "issuing author token");
            const body = await readBody(req);
            const targetAccountId = hasRole(actor, ROLES.PLATFORM_ADMIN) ? (body.accountId || actor.id) : actor.id;
            const tokenRes = await identity.issueAuthorToken({
              accountId: targetAccountId,
              name: body.name,
              ttlDays: body.ttlDays,
              expiresAt: body.expiresAt,
              // Source-address binding (G3): the server has always supported it,
              // but the HTTP surface never passed it through, so an operator
              // could not bind a static token to a network.
              ipAllowlist: body.ipAllowlist,
              actor
            });
            sendJson(res, 200, tokenRes);
            return;
          }
          // POST /manage/tokens/:tokenId/rotate (G3 §3): the replacement secret
          // is returned once and the previous token is revoked in the same
          // transaction, so there is never a window with two live secrets and a
          // failed rotation never leaves the caller without a working token.
          if (resourceId && subAction === "rotate" && req.method === "POST") {
            checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], "rotating author token");
            const body = await readBody(req);
            const tok = await store.authorTokens.getById(resourceId);
            if (!tok) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
            if (!hasRole(actor, ROLES.PLATFORM_ADMIN) && tok.accountId !== actor.id) {
              throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to rotate token '${resourceId}'`);
            }
            const rotated = await identity.rotateAuthorToken(resourceId, {
              name: body.name,
              ttlDays: body.ttlDays,
              expiresAt: body.expiresAt,
              ipAllowlist: body.ipAllowlist,
              actor
            });
            sendJson(res, 200, rotated);
            return;
          }
          if (resourceId && subAction === "revoke" && req.method === "POST") {
            checkRole(actor, [ROLES.PLATFORM_ADMIN, ROLES.DEVELOPER_OWNER, ROLES.REVIEWER], "revoking author token");
            const tok = await store.authorTokens.getById(resourceId);
            if (!tok) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
            if (!hasRole(actor, ROLES.PLATFORM_ADMIN) && tok.accountId !== actor.id) {
              throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Actor '${actor.id}' is not authorized to revoke token '${resourceId}'`);
            }
            const success = await identity.revokeAuthorToken(resourceId, { actor });
            if (!success) throw new KernelError(CODES.SQLAPI_NOT_FOUND, `Token '${resourceId}' not found or already revoked`);
            sendJson(res, 200, { revoked: true, id: resourceId });
            return;
          }
        }

        // S5: Data Sources Management (/manage/datasources)
        if (resource === "datasources") {
          checkRole(actor, [ROLES.PLATFORM_ADMIN], "managing data sources");
          if (!resourceId && req.method === "GET") {
            const list = await datasources.list();
            sendJson(res, 200, list);
            return;
          }
          if (!resourceId && req.method === "POST") {
            const body = await readBody(req);
            const { id, name, dialect, connection, environment } = body;
            const created = await datasources.register({ id, name, dialect, connection, environment, actor });
            sendJson(res, 201, created);
            return;
          }
          if (resourceId && !subAction && req.method === "PATCH") {
            const patch = await readBody(req);
            const updated = await datasources.update(resourceId, patch, actor);
            sendJson(res, 200, updated);
            return;
          }
          if (resourceId && !subAction && req.method === "DELETE") {
            await datasources.delete(resourceId, actor);
            sendJson(res, 200, { deleted: true, id: resourceId });
            return;
          }
          if (resourceId && subAction === "test" && req.method === "POST") {
            const testRes = await datasources.testConnection(resourceId);
            await recordAudit(store, actor, "datasource.test", "datasource", resourceId, `Tested data source ${resourceId}`, {
              ok: testRes.ok,
              error: testRes.error
            });
            sendJson(res, 200, testRes);
            return;
          }
        }

        // G5: audit chain verification (review-07 §2, ADR-0033). Only an
        // administrator or the read-only auditor may read the chain, and the
        // verification never mutates it.
        if (resource === "audit" && ["verify", "export", "checkpoint"].includes(resourceId)) {
          requireAuthorization(actor, "audit.chain.verify");
          if (!store.auditChain || typeof store.auditEvents.chain !== "function") {
            throw new KernelError(
              CODES.SQLAPI_DATASOURCE_UNAVAILABLE,
              "The audit chain is not available: this store has no audit chain key configured"
            );
          }
          let chainLimit = 20000;
          if (query.limit !== undefined) {
            if (!/^\d+$/.test(String(query.limit)) || Number(query.limit) <= 0 || Number(query.limit) > 200000) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "audit chain 'limit' must be between 1 and 200000");
            }
            chainLimit = Number(query.limit);
          }
          const rows = await store.auditEvents.chain({ limit: chainLimit });
          // The signed retention boundary is the trusted anchor when a
          // controlled purge has removed a prefix (R207-05). A caller-supplied
          // start is only accepted when it agrees with it, so a caller cannot
          // silently re-anchor the chain to hide a gap.
          const storedStart =
            typeof store.auditEvents.getChainStart === "function" ? await store.auditEvents.getChainStart() : null;
          const requestedStart = decodeChainStart(query.start);
          if (storedStart && requestedStart) {
            const sameStart =
              storedStart.sequence === requestedStart.sequence && storedStart.prevHash === requestedStart.prevHash;
            if (!sameStart) {
              throw new KernelError(
                CODES.SQLAPI_VALIDATION_FAILED,
                "audit chain 'start' does not match this store's signed retention boundary"
              );
            }
          }
          const start = storedStart || requestedStart;
          const head =
            typeof store.auditEvents.chainHead === "function"
              ? await store.auditEvents.chainHead()
              : { headSequence: rows.length > 0 ? rows[rows.length - 1].sequence : start ? start.sequence : 0, headHash: null, count: rows.length };
          const startSequence = start && Number.isInteger(start.sequence) ? start.sequence : 0;
          const lastFetched = rows.length > 0 ? rows[rows.length - 1].sequence : startSequence;
          // A bounded prefix is NOT the whole chain. `complete` is true only
          // when the fetched window reaches the real chained head.
          const complete = lastFetched >= head.headSequence;

          if (resourceId === "verify" && req.method === "GET") {
            const result = store.auditChain.verify(rows, { start });
            const baseValid = result.valid && complete;
            if (query.checkpoint) {
              const externalCheckpoint = decodeCheckpoint(query.checkpoint);
              const checkpointValid = store.auditChain.verifyCheckpoint(externalCheckpoint).valid;
              // The stored chain must still contain the exact row the operator
              // recorded outside the database. Matching only the sequence
              // number is not enough: the hash at that position must agree.
              const matchingRow = rows.find((row) => row.sequence === externalCheckpoint.sequence);
              const headMatches = matchingRow ? matchingRow.hmac === externalCheckpoint.hash : null;
              // The checkpoint head is only "beyond the window" when the read
              // itself was bounded. When the whole chain was read and the
              // checkpoint still names a higher sequence, the tail is missing.
              const beyondWindow = !matchingRow && !complete && externalCheckpoint.sequence > lastFetched;
              const tailDeleted = checkpointValid && !beyondWindow && externalCheckpoint.sequence > head.headSequence;
              let valid = baseValid && checkpointValid && !tailDeleted;
              let reason = result.reason || (complete ? null : "incomplete");
              if (!checkpointValid) {
                valid = false;
                reason = "checkpoint-invalid";
              } else if (tailDeleted) {
                valid = false;
                reason = "tail-deleted";
              } else if (headMatches === false) {
                valid = false;
                reason = "checkpoint-mismatch";
              } else if (beyondWindow) {
                valid = false;
                reason = "incomplete";
              }
              sendResponse(200, {
                ...result,
                valid,
                reason,
                rows: rows.length,
                chainStart: rows.length > 0 ? rows[0].sequence : null,
                headSequence: head.headSequence,
                checkedThrough: rows.length > 0 ? lastFetched : null,
                complete,
                checkpoint: { provided: true, valid: checkpointValid, sequence: externalCheckpoint.sequence, count: externalCheckpoint.count },
                checkpointHeadMatches: headMatches,
                tailDeletionVerifiable: checkpointValid && complete,
                checkedAgainstCheckpoint: true
              });
              return;
            }
            sendResponse(200, {
              ...result,
              valid: baseValid,
              reason: result.reason || (complete ? null : "incomplete"),
              rows: rows.length,
              chainStart: rows.length > 0 ? rows[0].sequence : null,
              headSequence: head.headSequence,
              checkedThrough: rows.length > 0 ? lastFetched : null,
              complete,
              retentionBoundary: start && start.prunedRanges ? true : false,
              tailDeletionVerifiable: false,
              note: complete
                ? "The whole stored chain was read and verified. A database-internal head cannot prove a tail deletion without an external checkpoint."
                : "Only a bounded prefix of the chain was read; this result does NOT verify the whole chain. Raise 'limit' or page with afterSequence."
            });
            return;
          }

          if (resourceId === "checkpoint" && req.method === "POST") {
            if (!complete) {
              throw new KernelError(
                CODES.SQLAPI_VALIDATION_FAILED,
                "refusing to sign a checkpoint for a partial chain; raise 'limit' until the whole stored chain is covered"
              );
            }
            const checkpoint = store.auditChain.checkpoint(rows, { start });
            if (store.auditEvents && typeof store.auditEvents.create === "function") {
              await recordAudit(store, actor, "audit.checkpoint", "audit", String(checkpoint.sequence), "Created an audit chain checkpoint", {
                headSequence: checkpoint.sequence,
                count: checkpoint.count
              });
            }
            sendResponse(200, { checkpoint, chainStart: rows.length > 0 ? rows[0].sequence : null, complete });
            return;
          }

          if (resourceId === "export" && req.method === "GET") {
            const verification = store.auditChain.verify(rows, { start });
            const verified = verification.valid && complete;
            const checkpoint = verified ? store.auditChain.checkpoint(rows, { start }) : null;
            sendResponse(200, {
              chainStart: rows.length > 0 ? rows[0].sequence : null,
              count: rows.length,
              headSequence: head.headSequence,
              complete,
              verified,
              verification: { ...verification, valid: verified, reason: verification.reason || (complete ? null : "incomplete") },
              checkpoint,
              rows
            });
            return;
          }
        }

        // S8: Audit Log Query Endpoint (/manage/audit)
        if (resource === "audit" && !resourceId && req.method === "GET") {
          requireAuthorization(actor, "audit.read");
          const allowedAuditFilters = new Set(["action", "targetId", "actorId", "limit"]);
          for (const key of Object.keys(query)) {
            if (!allowedAuditFilters.has(key)) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `Unknown audit query parameter: '${key}'`);
            }
          }
          for (const field of ["action", "targetId", "actorId"]) {
            if (query[field] !== undefined && String(query[field]).length > 256) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `audit '${field}' is too long`);
            }
          }
          let auditLimit = 100;
          if (query.limit !== undefined) {
            if (!/^\d+$/.test(String(query.limit))) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "audit 'limit' must be a positive integer");
            }
            auditLimit = Number(query.limit);
            if (!Number.isInteger(auditLimit) || auditLimit <= 0 || auditLimit > 1000) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "audit 'limit' must be between 1 and 1000");
            }
          }
          const filter = {};
          if (query.action) filter.action = query.action;
          if (query.targetId) filter.targetId = query.targetId;
          if (query.actorId) filter.actorId = query.actorId;
          filter.limit = auditLimit; // the store contract takes a number
          const logs = await store.auditEvents.list(filter);
          sendJson(res, 200, logs);
          return;
        }

        // G5: encryption key ring status and rotation (review-07 §3, ADR-0034).
        // Notification outbox read surface (review-06 §3): status counts and the
        // dead-letter list. Bodies are bounded and never contain a credential.
        if (resource === "notifications" && req.method === "GET") {
          requireAuthorization(actor, "notifications.read");
          if (typeof store.notifications?.stats !== "function") {
            throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "The notification outbox is not available on this instance");
          }
          const stats = await store.notifications.stats();
          const deadLetters = await store.notifications.list({ status: "dead", limit: 50 });
          const recent = await store.notifications.list({ limit: 50 });
          sendResponse(200, { stats, deadLetters, recent });
          return;
        }
        // Only versions, counts and ids are ever returned: no key material and
        // no ciphertext.
        if (resource === "keys") {
          if (!resourceId && req.method === "GET") {
            requireAuthorization(actor, "keys.read");
            const keys = typeof store.describeKeys === "function" ? store.describeKeys() : { configured: false };
            const versions = typeof store.datasourceKeyVersions?.list === "function" ? await store.datasourceKeyVersions.list() : [];
            const byVersion = {};
            for (const entry of versions) {
              const key = entry.keyVersion === null || entry.keyVersion === undefined ? "unknown" : String(entry.keyVersion);
              byVersion[key] = (byVersion[key] || 0) + 1;
            }
            sendResponse(200, {
              ...keys,
              datasources: { total: versions.length, byVersion },
              residualOldVersions: versions
                .filter((entry) => keys.configured && entry.keyVersion !== keys.activeVersion)
                .map((entry) => ({ id: entry.id, keyVersion: entry.keyVersion }))
            });
            return;
          }
          if (resourceId === "rotate" && req.method === "POST") {
            requireAuthorization(actor, "keys.rotate");
            if (typeof keysRotate !== "function") {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Key rotation is not available on this instance");
            }
            const summary = await keysRotate(actor);
            await recordAudit(store, actor, "key.rotate", "keyring", String(summary.activeVersion), "Rotated data source secrets", {
              activeVersion: summary.activeVersion,
              rotatedCount: summary.rotated.length,
              failedCount: summary.failed.length
            });
            sendJson(res, 200, summary);
            return;
          }
        }

        // S6: Platform Settings (Read-only effective values)
        if (resource === "settings" && req.method === "GET") {
          requireAuthorization(actor, "settings.read");
          sendJson(res, 200, {
            environment: config?.environment || "prod",
            storeType: store.kind || "memory",
            // Real store facts, never a hostname or connection detail.
            storeSchemaVersion: typeof store.schemaVersion === "number" ? store.schemaVersion : null,
            storeSchema: typeof store.schema === "string" ? store.schema : null,
            // The real coordination mode of this instance, including the pool
            // budget and the effective scheduling intervals. Single-instance
            // stores report that truthfully instead of implying shared state.
            cluster:
              typeof clusterStatus === "function"
                ? clusterStatus()
                : { enabled: false, mode: "single-instance", reason: "not-configured" },
            configSource: configSource || "default",
            // Read-only effective approval policy (review-06 §2): version, hash
            // and source only, so an operator can confirm which policy is live.
            approvalPolicy:
              typeof policyStatus === "function"
                ? policyStatus()
                : { version: null, hash: null, source: null, ruleCount: 0 },
            // R207-09: the workbench shows the ENFORCED policy, including which
            // role and how many distinct approvers each rule needs. These are
            // rule ids/roles/counts only - never a secret.
            approvalPolicyRules:
              typeof policyDetail === "function" ? policyDetail() : [],
            environments: ["dev", "test", "prod"],
            // The capability table itself, so UI text derives from the
            // authorization contract instead of inventing it (R207-18).
            authorization: describeActions(),
            serviceTokens:
              identity && typeof identity.describeServiceTokenPolicy === "function"
                ? identity.describeServiceTokenPolicy()
                : null,
            listen: {
              host: config?.listen?.host ?? "127.0.0.1",
              port: config?.listen?.port ?? 4174,
              tls: Boolean(config?.listen?.tls),
              allowInsecureHttp: Boolean(config?.listen?.allowInsecureHttp)
            },
            behindTls: Boolean(config?.behindTls),
            trustProxy: Boolean(config?.trustProxy),
            trustedProxies: Array.isArray(config?.trustedProxies) ? [...config.trustedProxies] : [],
            limits: {
              defaultMaxRows: config?.limits?.defaultMaxRows ?? 100,
              maxMaxRows: config?.limits?.maxMaxRows ?? 1000,
              defaultTimeoutMs: config?.limits?.defaultTimeoutMs ?? 3000,
              maxTimeoutMs: config?.limits?.maxTimeoutMs ?? 5000,
              defaultRateLimitPerMin: config?.limits?.defaultRateLimitPerMin ?? 100,
              authFailureLimitPerMin: config?.limits?.authFailureLimitPerMin ?? 20,
              authFailureMaxBuckets: config?.limits?.authFailureMaxBuckets ?? 1000
            },
            secrets: {
              secretKeyEnv: config?.secrets?.secretKeyEnv || "DATAAPI_SECRET_KEY",
              paramHashKeyEnv: config?.secrets?.paramHashKeyEnv || "DATAAPI_PARAM_HASH_KEY",
              secretKeyConfigured: Boolean(secretConfigured?.secretKey),
              paramHashKeyConfigured: Boolean(secretConfigured?.paramHashKey)
            },
            retention: {
              invocationsDays: config?.retention?.invocationsDays ?? 0,
              auditEventsDays: config?.retention?.auditEventsDays ?? 0,
              status: typeof retentionStatus === "function" ? retentionStatus() : null
            },
            cors: {
              enabled: !!config?.cors?.enabled,
              allowedOrigins: config?.cors?.allowedOrigins || []
            },
            allowedHosts: config?.allowedHosts || []
          });
          return;
        }

        // G2: Scheduled job state (platform administrators only). Auditors are
        // not wired yet (G3), so no read-only role is invented here.
        if (resource === "system" && resourceId === "jobs" && !subAction && req.method === "GET") {
          requireAuthorization(actor, "jobs.read");
          const cluster = typeof clusterStatus === "function" ? clusterStatus() : { enabled: false, mode: "single-instance" };
          const jobs = typeof jobsStatus === "function" ? await jobsStatus() : null;
          sendJson(res, 200, { cluster, jobs });
          return;
        }

        // G2/G3: Run one scheduled job now (platform administrators only).
        // review-05 §3 requires an operator-triggered identity sync; the same
        // entry point covers every registered job, and a job that is not
        // configured is refused rather than reported as something it did not do.
        if (
          resource === "system" &&
          resourceId === "jobs" &&
          subAction &&
          parts[4] === "run" &&
          req.method === "POST"
        ) {
          requireAuthorization(actor, "jobs.run");
          if (typeof jobsRun !== "function") {
            sendJson(res, 404, { message: "Job triggering is not available in this deployment" });
            return;
          }
          const outcome = await jobsRun(subAction, { actor: { id: actor.id, roles: actor.roles, team: actor.team } });
          sendJson(res, 200, { job: subAction, outcome });
          return;
        }

        // G2: Job run history for one job (platform administrators only).
        if (resource === "system" && resourceId === "jobs" && subAction && parts[4] === "history" && req.method === "GET") {
          requireAuthorization(actor, "jobs.read");
          if (typeof jobHistory !== "function") {
            sendJson(res, 404, { message: "Job history is not available in single-instance mode" });
            return;
          }
          let limit = 20;
          if (query.limit !== undefined) {
            if (!/^\d+$/.test(String(query.limit))) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "job history 'limit' must be a positive integer");
            }
            limit = Number(query.limit);
            if (!Number.isInteger(limit) || limit <= 0 || limit > 200) {
              throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "job history 'limit' must be between 1 and 200");
            }
          }
          const history = await jobHistory(subAction, limit);
          sendJson(res, 200, { job: subAction, history });
          return;
        }

        // G2: Last known data source health (platform administrators only).
        if (resource === "system" && resourceId === "health" && !subAction && req.method === "GET") {
          requireAuthorization(actor, "system.health.read");
          const health = typeof datasourceHealth === "function" ? await datasourceHealth() : null;
          sendJson(res, 200, { health });
          return;
        }

        // ADR-0035: what the trace seam actually does. `exporting: false` with
        // the default adapter is the honest answer, so no screen or document can
        // imply spans are being collected when none are.
        if (resource === "system" && resourceId === "tracing" && !subAction && req.method === "GET") {
          requireAuthorization(actor, "tracing.read");
          const trace = tracing && typeof tracing.describe === "function" ? tracing.describe() : null;
          sendJson(res, 200, { tracing: trace, available: traceAdapterNames() });
          return;
        }

        sendJson(res, 404, { message: `Manage route not found: ${req.method} ${pathname}` });
        return;
      }

      // 4. Static frontend asset serving
      const asset = STATIC_FILES.get(pathname);
      if (asset) {
        const filePath = path.join(STATIC_ROOT, asset.file);
        if (fs.existsSync(filePath)) {
          let content = fs.readFileSync(filePath);
          if (asset.file === "index.html") {
            const html = content.toString("utf8").replace(
              "<head>",
              '<head><script>window.__DATAAPI_MODE__ = "server";</script>'
            );
            res.writeHead(200, {
              "Content-Type": asset.type,
              "Content-Length": Buffer.byteLength(html)
            });
            res.end(html);
            return;
          }
          res.writeHead(200, { "Content-Type": asset.type });
          res.end(content);
          return;
        }
      }

      sendJson(res, 404, { message: "Not found" });
    } catch (err) {
      sendError(res, err, requestTraceId);
    }
  };

  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.tlsEnabled = Boolean(tls);
  // Real in-flight request count for a bounded, observable shutdown.
  server.inflightRequests = () => inflight.count;
  // Delivery hook for tools/list_changed (review-08 §2): the caller that
  // changes what a consumer may see signals the affected MCP streams.
  server.notifyMcpToolsChanged = notifyMcpToolsChanged;
  // Close every open MCP stream before the socket itself is torn down.
  server.closeMcpStreams = () => {
    for (const session of mcpSessions.values()) closeMcpSession(session, true);
    mcpSessions.clear();
    for (const id of [...mcpSubscriptions.keys()]) closeMcpSubscription(id, true);
  };
  // Live transport counts. An MCP stream is a real resource (a socket, a
  // heartbeat timer and a lifetime timer); leaking one on disconnect is
  // invisible from the client side, so the server reports the counts it holds
  // and a disconnect is verified by watching them fall back to zero.
  server.mcpTransportStats = () => ({
    sessions: mcpSessions.size,
    streams: [...mcpSessions.values()].reduce((total, session) => total + session.streams.size, 0),
    subscriptions: mcpSubscriptions.size
  });

  return server;
}

module.exports = {
  createStudioServerApp,
  statusFor,
  statusForSessionCode,
  matchRouteTemplate,
  checkRole,
  hasRole,
  hasAnyRole,
  isApiVisibleToActor,
  authorizeApiAction
};
