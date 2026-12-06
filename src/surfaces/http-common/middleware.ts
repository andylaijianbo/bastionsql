"use strict";

import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthorizationActor, AuthorizationDecision, AuthorizationResource } from "../../server/authorization/index.ts";
import type { InvocationSummaryLimits, ManageRequestContext, MiddlewareHelpers } from "./types.ts";

const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { ROLES } = require("../../kernel/roles");
const { createAuthFailureLimiter } = require("../../server/auth-failure-limiter");
const { generateTraceId } = require("../../server/operations/logging");
const { authorize: authorizeAction } = require("../../server/authorization");
const { recordAudit, hasRole, isApiVisibleToActor } = require("../../server/support");
const { extractBearer } = require("./transport.ts");

// Consumption summary bounds (Phase 6). An aggregate is only as trustworthy as
// what it was computed over, so the response states its window, how many records
// were actually read, and whether the read was capped — a caller can never read
// a total as if it covered everything when it did not.
const INVOCATION_SUMMARY_LIMITS: Readonly<InvocationSummaryLimits> = Object.freeze({
  defaultDays: 7,
  maxDays: 90,
  maxRows: 50000,
  maxGroups: 50
});

function validateInvocationSummaryLimits(
  invocationSummaryLimits: Partial<InvocationSummaryLimits> | null | undefined
): InvocationSummaryLimits {
  const summaryLimits: InvocationSummaryLimits = {
    ...INVOCATION_SUMMARY_LIMITS,
    ...(invocationSummaryLimits || {})
  };
  for (const key of Object.keys(INVOCATION_SUMMARY_LIMITS) as Array<keyof InvocationSummaryLimits>) {
    const value = summaryLimits[key];
    if (!Number.isInteger(value) || value < 1) {
      throw new KernelError(
        CODES.SQLAPI_PARAM_INVALID,
        `invocationSummaryLimits.${key} must be a positive integer`
      );
    }
  }
  return summaryLimits;
}

function summaryDays(value: unknown, maxDays = INVOCATION_SUMMARY_LIMITS.maxDays): number {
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
async function invocationSummary(
  readVisible: (actor: AuthorizationActor, filter: Record<string, unknown>) => Promise<any[]>,
  actor: AuthorizationActor,
  query: Record<string, unknown> = {},
  limits: InvocationSummaryLimits = INVOCATION_SUMMARY_LIMITS
): Promise<Record<string, unknown>> {
  const days = summaryDays(query.days, limits.maxDays);
  const until = Date.now();
  const since = until - days * 24 * 60 * 60 * 1000;
  const filter: Record<string, unknown> = {};
  for (const key of ["apiId", "consumerId", "outcome"]) {
    const value = Array.isArray(query[key]) ? query[key][0] : query[key];
    if (typeof value === "string" && value.length > 0) filter[key] = value;
  }

  const rows = await readVisible(actor, filter);
  const totals = { calls: 0, failures: 0 };
  type GroupEntry = { calls: number; failures: number; kind?: string };
  const outcomes = new Map<string, GroupEntry>();
  const apis = new Map<string, GroupEntry>();
  const consumers = new Map<string, GroupEntry>();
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
    const bump = (map: Map<string, GroupEntry>, key: string): GroupEntry => {
      const entry = map.get(key) || { calls: 0, failures: 0 };
      entry.calls += 1;
      if (failed) entry.failures += 1;
      map.set(key, entry);
      return entry;
    };
    bump(outcomes, outcome);
    bump(apis, typeof record.apiId === "string" && record.apiId ? record.apiId : "UNKNOWN");
    const consumer = bump(
      consumers,
      typeof record.consumerId === "string" && record.consumerId ? record.consumerId : "UNKNOWN"
    );
    if (consumer.kind === undefined && typeof record.consumerKind === "string") consumer.kind = record.consumerKind;
  }

  type GroupRow = GroupEntry & Record<string, string | number | undefined>;
  const groups = (map: Map<string, GroupEntry>, name: string): Array<Record<string, unknown>> =>
    [...map.entries()]
      .map<GroupRow>(([key, entry]) => ({ [name]: key, ...entry }))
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

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";

function parseTraceparent(raw: unknown): { version: "00"; traceId: string; spanId: string; traceFlags: string } | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  const m = TRACEPARENT_REGEX.exec(trimmed);
  if (!m) return null;
  const [, traceId, spanId, traceFlags] = m;
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
  return { version: "00", traceId, spanId, traceFlags };
}

function toW3cTraceId(requestTraceId: string): string {
  const lower = String(requestTraceId || "").toLowerCase();
  if (/^[0-9a-f]{32}$/.test(lower) && lower !== ZERO_TRACE_ID) {
    return lower;
  }
  const digest = crypto.createHash("sha256").update(lower || generateTraceId()).digest("hex").slice(0, 32);
  return digest === ZERO_TRACE_ID ? "00000000000000000000000000000001" : digest;
}

function resolveRequestTraceId(req: IncomingMessage, res: ServerResponse): string {
  const raw = req.headers["x-request-id"];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  const parsedTp = parseTraceparent(req.headers["traceparent"]);
  const requestTraceId =
    typeof candidate === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(candidate)
      ? candidate
      : parsedTp
        ? parsedTp.traceId
        : String(generateTraceId());
  try {
    res.setHeader("x-request-id", requestTraceId);
  } catch {
    /* headers may already be sent on an error path; correlation is best-effort */
  }
  return requestTraceId;
}

function resolveTraceContext(
  req: IncomingMessage,
  res: ServerResponse,
  requestTraceId: string
): { w3cTraceId: string; spanId: string; parentSpanId: string | null } {
  const parsedTp = parseTraceparent(req.headers["traceparent"]);
  const w3cTraceId = parsedTp ? parsedTp.traceId : toW3cTraceId(requestTraceId);
  const parentSpanId = parsedTp ? parsedTp.spanId : null;
  let spanId = crypto.randomBytes(8).toString("hex");
  if (spanId === ZERO_SPAN_ID) spanId = "0000000000000001";
  try {
    res.setHeader("traceparent", `00-${w3cTraceId}-${spanId}-01`);
  } catch {
    /* best-effort header */
  }
  return { w3cTraceId, spanId, parentSpanId };
}

function parsePathnameSafe(req: IncomingMessage): string | null {
  try {
    return new URL(req.url || "/", `http://${req.headers.host || "localhost"}`).pathname || "/";
  } catch {
    return null;
  }
}

function wrapRequestObservability({
  inflight,
  servingMetrics,
  tracing,
  logger,
  config,
  handleRequest
}: {
  inflight: { count: number };
  servingMetrics: any;
  tracing: any;
  logger: any;
  config: any;
  handleRequest: (req: IncomingMessage, res: ServerResponse, requestTraceId: string | null) => Promise<void>;
}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    inflight.count += 1;
    const startedAt = process.hrtime.bigint();
    const requestTraceId = resolveRequestTraceId(req, res);
    const w3cCtx = resolveTraceContext(req, res, requestTraceId);
    let observation: any = null;
    let traceSpan: any = null;
    const pathname = parsePathnameSafe(req);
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
          w3cTraceId: w3cCtx.w3cTraceId,
          spanId: w3cCtx.spanId,
          parentSpanId: w3cCtx.parentSpanId,
          route: servingMetrics ? servingMetrics.routeBucket(pathname) : pathname,
          method: req.method,
          environment: config?.environment
        });
      } catch {
        traceSpan = null;
      }
    }
    try {
      await handleRequest(req, res, requestTraceId);
    } finally {
      inflight.count -= 1;
      const aborted = !res.writableEnded;
      if (observation) observation.end({ status: res.statusCode, aborted });
      if (traceSpan) {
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
          logger.log({
            level: status >= 500 ? "error" : "info",
            code: "http.request",
            phase: "http",
            traceId: requestTraceId,
            route: parsePathnameSafe(req),
            method: req.method,
            status,
            durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
            outcome: aborted ? "abort" : status >= 500 ? "error" : status >= 400 ? "denied" : "success",
            environment: config?.environment
          });
        } catch {
          /* controlled logger rejects out-of-spec records; never fail request */
        }
      }
    }
  };
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const a = Buffer.from(String(left), "utf8");
  const b = Buffer.from(String(right), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

type MiddlewareDeps = {
  store: any;
  identity: any;
  auth: any;
  config: any;
  isDevInsecure: boolean | null;
  sharedAuthFailureLimiter: any;
  metricsToken: string | null;
  trustedClientIp: (req: IncomingMessage) => string;
  cookieSessionTransportAllowed: (req: IncomingMessage) => boolean;
  SESSION_COOKIE_TRANSPORT_MESSAGE: string;
  invocationSummaryLimits?: Partial<InvocationSummaryLimits> | null;
};

function createMiddleware({
  store,
  identity,
  auth,
  config,
  isDevInsecure,
  sharedAuthFailureLimiter,
  metricsToken,
  trustedClientIp,
  cookieSessionTransportAllowed,
  SESSION_COOKIE_TRANSPORT_MESSAGE,
  invocationSummaryLimits
}: MiddlewareDeps): MiddlewareHelpers {
  const summaryLimits = validateInvocationSummaryLimits(invocationSummaryLimits);

  // Shared (PostgreSQL) failure counting when the deployment coordinates
  // across instances; the bounded in-process limiter remains the explicit
  // single-instance path, never a silent fallback for a failed shared count.
  const authFailureLimiter =
    sharedAuthFailureLimiter ||
    createAuthFailureLimiter({
      limitPerMin: config?.limits?.authFailureLimitPerMin ?? 20,
      maxBuckets: config?.limits?.authFailureMaxBuckets ?? 1000
    });

  /**
   * Authorization through the single table (R207-18). Routes that use this
   * helper never write their own role list; the table is the contract, and a
   * denial always carries the stable reason.
   */
  function requireAuthorization(
    actor: AuthorizationActor | null | undefined,
    action: string,
    resource: AuthorizationResource = {}
  ): AuthorizationDecision {
    const decision = authorizeAction(actor, action, resource);
    if (!decision.allowed) {
      throw new KernelError(CODES.SQLAPI_FORBIDDEN, `Not authorized to ${action} (${decision.reason})`);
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
  async function visibleInvocations(actor: AuthorizationActor, filter: Record<string, unknown>): Promise<any[]> {
    if (hasRole(actor, ROLES.PLATFORM_ADMIN) || hasRole(actor, ROLES.API_ADMIN)) {
      return store.invocations.list(filter);
    }
    const allApis = await store.apis.list();
    const ownedApiIds = allApis.filter((api: any) => isApiVisibleToActor(api, actor)).map((api: any) => api.id);
    if (filter.apiId && !ownedApiIds.includes(filter.apiId)) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        `Actor '${actor.id}' is not authorized to view invocations for '${filter.apiId}'`
      );
    }
    if (ownedApiIds.length === 0) return [];
    const all = await store.invocations.list(filter);
    return all.filter((invocation: any) => ownedApiIds.includes(invocation.apiId));
  }

  /**
   * Metrics authorization (review-07 item 1): never public by default. Either a
   * dedicated metrics service token is configured and presented, or an author
   * token belonging to a platform administrator is used. A rejected credential
   * is counted, and the body is never written for an unauthorized caller.
   */
  const configuredMetricsToken = typeof metricsToken === "string" && metricsToken.length > 0 ? metricsToken : null;
  async function authorizeMetrics(req: IncomingMessage): Promise<{ allowed: boolean; status?: number; via?: string }> {
    const token = extractBearer(req);
    if (!token) return { allowed: false, status: 401 };
    if (configuredMetricsToken && timingSafeStringEqual(token, configuredMetricsToken)) {
      return { allowed: true, via: "service-token" };
    }
    let actor: any = null;
    try {
      actor = await identity.authenticateAuthor(token, { ip: trustedClientIp(req) });
    } catch {
      actor = null;
    }
    if (!actor) return { allowed: false, status: 401 };
    const roles: string[] = Array.isArray(actor.roles) ? actor.roles : [];
    if (roles.includes(ROLES.PLATFORM_ADMIN)) return { allowed: true, via: "platform-admin" };
    // The read-only auditor role may scrape metrics (review-07 §1).
    if (roles.includes(ROLES.AUDITOR)) return { allowed: true, via: "auditor" };
    return { allowed: false, status: 403 };
  }

  /**
   * Record one failed authentication attempt against the shared limiter and
   * refuse with 429 once the window is exhausted (R207-16). The key is the
   * trusted source address, never a credential; the audit record carries no
   * free text.
   */
  async function registerAuthFailure(req: IncomingMessage, phase: string): Promise<void> {
    const ip = trustedClientIp(req);
    const decision = await authFailureLimiter.check(ip);
    if (!decision.allowed) {
      try {
        await recordAudit(
          store,
          { id: "anonymous", roles: [] },
          "auth.failed.limited",
          "security",
          "identity",
          `Authentication failures were rate limited (${phase})`
        );
      } catch {
        /* an audit failure must not change the refusal */
      }
      throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Too many failed authentication attempts", {
        retryAfterSeconds: Math.max(1, Number(decision.retryAfterSeconds) || 1),
        retry: true
      });
    }
  }

  async function authenticateManageActor(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<{ handled: boolean; actor: ManageRequestContext["actor"] | null; sessionToken: string | null }> {
    const token = extractBearer(req);
    let actor: ManageRequestContext["actor"] | null = null;
    let sessionToken: string | null = null;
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
    if (sessionViaCookie && !["GET", "HEAD", "OPTIONS"].includes(req.method || "")) {
      const csrfHeader = req.headers["x-csrf-token"];
      const csrfOk =
        typeof csrfHeader === "string" &&
        (await auth.sessionManager.verifyCsrf({ sessionId: actor?.sessionId, token: csrfHeader }));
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
          return { handled: true, actor: null, sessionToken: null };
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

    return { handled: false, actor, sessionToken };
  }

  return {
    summaryLimits,
    requireAuthorization,
    registerAuthFailure,
    visibleInvocations,
    authorizeMetrics,
    authenticateManageActor
  };
}

module.exports = {
  INVOCATION_SUMMARY_LIMITS,
  validateInvocationSummaryLimits,
  summaryDays,
  invocationSummary,
  resolveRequestTraceId,
  resolveTraceContext,
  parseTraceparent,
  wrapRequestObservability,
  timingSafeStringEqual,
  createMiddleware
};
