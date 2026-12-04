"use strict";

import type { IncomingMessage, ServerResponse } from "node:http";
import type { HeaderMap, ResponseSender, SendResponseOptions, TransportSecurityHelpers } from "./types.ts";

const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { CODES, KernelError } = require("../../kernel/errors");
const { matchRoute } = require("../../server/route");

const STATIC_ROOT = path.resolve(__dirname, "../../..");
const STATIC_FILES: ReadonlyMap<string, { file: string; type: string }> = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8" }]
]);

const SESSION_COOKIE_TRANSPORT_MESSAGE =
  "Session cookies are only accepted over HTTPS or from a trusted TLS-terminating proxy";

function statusFor(code: string): number {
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
  if (code === CODES.SQLAPI_RATE_LIMITED || code === CODES.SQLAPI_LOOP_DETECTED) return 429;
  if (code === CODES.SQLAPI_PAYLOAD_TOO_LARGE) return 413;
  if (code === CODES.SQLAPI_APPROVAL_REQUIRED) return 202;
  if (code === CODES.SQLAPI_TIMEOUT) return 504;
  if (code === CODES.SQLAPI_DATASOURCE_UNAVAILABLE) return 503;
  if (code === CODES.SQLAPI_EXECUTION_FAILED || code === CODES.SQLAPI_CONTRACT_MISMATCH) return 500;
  return 400;
}

// HTTP status for the session/login-flow error vocabulary (review-50).
// A base64url-encoded JSON object from a query string, rejected when it is not
// a bounded object so a chain parameter can never be an arbitrary payload.
function decodeBase64Json(value: unknown, name: string): Record<string, unknown> {
  let text: string;
  try {
    text = Buffer.from(String(value), "base64url").toString("utf8");
  } catch {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} is not valid base64url`);
  }
  if (text.length > 4096) throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} is too large`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new KernelError(CODES.SQLAPI_VALIDATION_FAILED, `${name} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function decodeChainStart(value: unknown): { sequence: number; prevHash: string } | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = decodeBase64Json(value, "start");
  return { sequence: Number(parsed.sequence), prevHash: String(parsed.prevHash) };
}

function decodeCheckpoint(value: unknown): Record<string, unknown> {
  return decodeBase64Json(value, "checkpoint");
}

function statusForSessionCode(code: string): number {
  if (code === "AUTH_LOGIN_REQUEST_ALREADY_CLAIMED" || code === "AUTH_LOGIN_CODE_REPLAYED") return 409;
  if (
    code === "AUTH_LOGIN_STATE_LIMIT_EXCEEDED" ||
    code === "AUTH_LOGIN_CODE_LIMIT_EXCEEDED" ||
    code === "AUTH_LOGIN_REQUEST_LIMIT_EXCEEDED"
  ) {
    return 409;
  }
  if (code === "AUTH_LOGIN_REQUEST_NOT_APPROVED") return 202;
  if (
    code === "AUTH_LOGIN_REQUEST_INVALID" ||
    code === "AUTH_LOGIN_STATE_INVALID" ||
    code === "AUTH_LOGIN_STATE_MISMATCH"
  ) {
    return 404;
  }
  if (
    code === "AUTH_LOGIN_POLL_TOO_FAST" ||
    code === "AUTH_LOGIN_POLL_LIMIT_EXCEEDED" ||
    code === "AUTH_LOGIN_ATTEMPTS_EXCEEDED"
  ) {
    return 429;
  }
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
  if (
    code === "AUTH_SESSION_TIMEOUT" ||
    code === "AUTH_SESSION_STORE_FAILURE" ||
    code === "AUTH_SESSION_AUDIT_FAILURE"
  ) {
    return 503;
  }
  if (code === "AUTH_SESSION_CONFIG_INVALID" || code === "AUTH_SESSION_RECORD_INVALID") return 500;
  return 400;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  { allowCors = false, headers: extraHeaders = {} }: SendResponseOptions = {}
): void {
  const body = JSON.stringify(payload ?? null);
  const headers: HeaderMap = {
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
function sendText(
  res: ServerResponse,
  status: number,
  text: string,
  { headers: extraHeaders = {} }: { headers?: HeaderMap } = {}
): void {
  const body = String(text ?? "");
  const headers: HeaderMap = {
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
function sendError(res: ServerResponse, err: unknown, requestTraceId: string | null = null): void {
  const bindTrace = (payload: unknown): unknown =>
    requestTraceId && payload && typeof payload === "object" ? { ...(payload as Record<string, unknown>), traceId: requestTraceId } : payload;
  if (err instanceof KernelError) {
    const kernelErr = err as {
      code: string;
      details?: { retryAfterSeconds?: unknown; retryAfterMs?: unknown };
      toJSON: () => unknown;
    };
    const headers: HeaderMap = {};
    if (kernelErr.code === CODES.SQLAPI_RATE_LIMITED) {
      // A 429 always carries a bounded Retry-After: the shared limiter reports
      // the remaining slice of its window, the local limiter a whole window.
      const fromSeconds = Number(kernelErr.details && kernelErr.details.retryAfterSeconds);
      const fromMs = Number(kernelErr.details && kernelErr.details.retryAfterMs);
      const seconds =
        Number.isFinite(fromSeconds) && fromSeconds > 0
          ? Math.ceil(fromSeconds)
          : Number.isFinite(fromMs) && fromMs > 0
            ? Math.max(1, Math.ceil(fromMs / 1000))
            : 1;
      headers["Retry-After"] = String(seconds);
    }
    sendJson(res, statusFor(kernelErr.code), bindTrace(kernelErr.toJSON()), { headers });
    return;
  }
  // Session / login-flow errors carry their own stable code vocabulary
  // (review-50). They are mapped here so the HTTP layer never turns an
  // "already claimed" or "expired" outcome into a generic 500. The
  // AuthSessionError body is already a closed whitelist and carries no secret.
  if (
    err &&
    typeof err === "object" &&
    (err as { name?: unknown }).name === "AuthSessionError" &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    const sessionErr = err as { code: string; toJSON: () => unknown };
    const headers: HeaderMap = {};
    if (sessionErr.code === "AUTH_LOGIN_POLL_TOO_FAST" || sessionErr.code === "AUTH_LOGIN_ATTEMPTS_EXCEEDED") {
      headers["Retry-After"] = "1";
    }
    sendJson(res, statusForSessionCode(sessionErr.code), bindTrace(sessionErr.toJSON()), { headers });
    return;
  }
  const traceId = requestTraceId || crypto.randomBytes(4).toString("hex");
  sendJson(res, 500, {
    code: CODES.SQLAPI_EXECUTION_FAILED,
    message: "An internal server error occurred",
    traceId
  });
}

function readBody(req: IncomingMessage, maxBytes = 1048576): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    let byteCount = 0;
    req.on("data", (chunk: Buffer | string) => {
      byteCount += chunk.length;
      if (byteCount > maxBytes) {
        req.destroy();
        reject(new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Request body exceeds maximum allowed size of 1MB"));
        return;
      }
      raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new KernelError(CODES.SQLAPI_VALIDATION_FAILED, "Malformed JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function extractBearer(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  return null;
}

function extractAgentSessionId(req: IncomingMessage): string | undefined {
  const raw = req.headers["x-agent-session-id"];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
}

function extractMaxResponseBytes(req: IncomingMessage): number | undefined {
  const raw = req.headers["x-max-response-bytes"];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== "string" || candidate.trim() === "") return undefined;
  const parsed = Number(candidate.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new KernelError(CODES.SQLAPI_PARAM_INVALID, "Header 'x-max-response-bytes' must be a positive integer", {
      retry: false
    });
  }
  return parsed;
}

function matchRouteTemplate(
  pattern: string,
  pathname: string
): { matched: boolean; params: Record<string, string>; [key: string]: unknown } {
  if (!pattern || !pathname) return { matched: false, params: {} };
  const result = matchRoute(pattern, pathname);
  return result.matched ? { matched: true, params: result.params } : { matched: false, params: {}, ...result };
}

function createTransportSecurityHelpers({ config, auth }: { config: any; auth: any }): TransportSecurityHelpers {
  // Address matching for the explicitly trusted proxy peers. `trustProxy: true`
  // keeps its historical meaning (the immediate peer is a loopback proxy);
  // named addresses/CIDRs let a cluster proxy reach the pod over its own IP.
  const trustedProxyMatcher = ((): ((address: string | null) => boolean) => {
    const entries: unknown[] = Array.isArray(config?.trustedProxies) ? config.trustedProxies : [];
    if (entries.length === 0) return () => false;
    const blockList = new net.BlockList();
    for (const rawEntry of entries) {
      if (typeof rawEntry !== "string") continue;
      const slash = rawEntry.indexOf("/");
      const address = slash === -1 ? rawEntry : rawEntry.slice(0, slash);
      const family = net.isIP(address);
      if (family === 0) continue;
      const type = family === 6 ? "ipv6" : "ipv4";
      if (slash === -1) blockList.addAddress(address, type);
      else blockList.addSubnet(address, Number(rawEntry.slice(slash + 1)), type);
    }
    return (address: string | null): boolean => {
      if (typeof address !== "string") return false;
      const family = net.isIP(address);
      if (family === 0) return false;
      return blockList.check(address, family === 6 ? "ipv6" : "ipv4");
    };
  })();

  function normalizePeerAddress(address: unknown): string | null {
    if (typeof address !== "string") return null;
    const lower = address.toLowerCase();
    return lower.startsWith("::ffff:") ? lower.slice(7) : lower;
  }

  function peerIsLoopback(req: IncomingMessage): boolean {
    const peer = normalizePeerAddress(req.socket?.remoteAddress);
    return peer === "127.0.0.1" || peer === "::1";
  }

  function peerIsTrustedProxy(req: IncomingMessage): boolean {
    const peer = normalizePeerAddress(req.socket?.remoteAddress);
    if (!peer) return false;
    if (config?.trustProxy === true && (peer === "127.0.0.1" || peer === "::1")) return true;
    return trustedProxyMatcher(peer);
  }

  function forwardingHeadersPresent(req: IncomingMessage): boolean {
    return Boolean(
      req.headers["x-forwarded-for"] ||
        req.headers["x-real-ip"] ||
        req.headers["x-forwarded-proto"] ||
        req.headers["forwarded"]
    );
  }

  function hostHeaderName(req: IncomingMessage): string {
    const raw = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
    if (raw.startsWith("[")) {
      const end = raw.indexOf("]");
      return end > 0 ? raw.slice(1, end) : "";
    }
    return raw.split(":")[0];
  }

  function isLoopbackRequest(req: IncomingMessage): boolean {
    return (
      peerIsLoopback(req) &&
      ["127.0.0.1", "localhost", "::1"].includes(hostHeaderName(req)) &&
      !forwardingHeadersPresent(req)
    );
  }

  function forwardedProto(req: IncomingMessage): string | null {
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
  function cookieSessionTransportAllowed(req: IncomingMessage): boolean {
    const socket = req.socket as { encrypted?: boolean } | undefined;
    if (socket?.encrypted === true) return true;
    if (peerIsTrustedProxy(req) && forwardedProto(req) === "https") return true;
    const policy = auth?.cookiePolicy;
    if (!policy || policy.secure !== false || policy.allowInsecureLoopback !== true) return false;
    if (!isLoopbackRequest(req)) return false;
    const host = hostHeaderName(req);
    const devHosts: string[] = Array.isArray(policy.devLoopbackHosts) ? policy.devLoopbackHosts : [];
    return devHosts.some((allowed) => allowed === host || (allowed === "[::1]" && host === "::1"));
  }

  // Trusted source for failure buckets: the immediate peer, unless an explicit
  // trusted-proxy configuration makes X-Forwarded-For credible.
  function trustedClientIp(req: IncomingMessage): string {
    const peer = req.socket?.remoteAddress || "unknown";
    if (peerIsTrustedProxy(req)) {
      const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      if (forwarded) return forwarded;
    }
    return peer;
  }

  return {
    SESSION_COOKIE_TRANSPORT_MESSAGE,
    normalizePeerAddress,
    peerIsLoopback,
    peerIsTrustedProxy,
    forwardingHeadersPresent,
    hostHeaderName,
    isLoopbackRequest,
    forwardedProto,
    cookieSessionTransportAllowed,
    trustedClientIp
  };
}

function createResponseSender(req: IncomingMessage, res: ServerResponse, config: any): ResponseSender {
  return (status: number, payload: unknown, { allowCors = false, headers: extraHeaders = {} }: SendResponseOptions = {}) => {
    const corsHeaders: HeaderMap = {};
    if (allowCors && config?.cors?.enabled) {
      const origin = req.headers["origin"];
      const allowedOrigins: string[] = config.cors.allowedOrigins || [];
      const isAllowedOrigin =
        allowedOrigins.length === 0 || allowedOrigins.includes("*") || (typeof origin === "string" && allowedOrigins.includes(origin));
      if (isAllowedOrigin) {
        corsHeaders["Access-Control-Allow-Origin"] = typeof origin === "string" && origin ? origin : "*";
        corsHeaders["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Request-Id";
        corsHeaders["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
      }
    }
    sendJson(res, status, payload, { headers: { ...corsHeaders, ...extraHeaders } });
  };
}

function handleCorsPreflight(req: IncomingMessage, res: ServerResponse, pathname: string, config: any): boolean {
  if (req.method !== "OPTIONS") return false;
  if (pathname.startsWith("/manage")) {
    // Management API never exposes open CORS
    res.writeHead(204);
    res.end();
    return true;
  }
  if (config?.cors?.enabled) {
    const origin = req.headers["origin"];
    const allowedOrigins: string[] = config.cors.allowedOrigins || [];
    const isAllowedOrigin =
      allowedOrigins.length === 0 || allowedOrigins.includes("*") || (typeof origin === "string" && allowedOrigins.includes(origin));
    if (isAllowedOrigin) {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": typeof origin === "string" && origin ? origin : "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Request-Id"
      });
      res.end();
      return true;
    }
  }
  res.writeHead(204);
  res.end();
  return true;
}

function parseQueryParams(reqUrl: URL): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of reqUrl.searchParams.entries()) {
    if (key in query) {
      throw new KernelError(CODES.SQLAPI_PARAM_INVALID, `Duplicate query parameter: ${key}`);
    }
    query[key] = value;
  }
  return query;
}

function serveStaticAsset(pathname: string, res: ServerResponse): boolean {
  const asset = STATIC_FILES.get(pathname);
  if (!asset) return false;
  const filePath = path.join(STATIC_ROOT, asset.file);
  if (!fs.existsSync(filePath)) return false;
  const content: Buffer = fs.readFileSync(filePath);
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
    return true;
  }
  res.writeHead(200, { "Content-Type": asset.type });
  res.end(content);
  return true;
}

module.exports = {
  STATIC_ROOT,
  STATIC_FILES,
  SESSION_COOKIE_TRANSPORT_MESSAGE,
  statusFor,
  statusForSessionCode,
  decodeBase64Json,
  decodeChainStart,
  decodeCheckpoint,
  sendJson,
  sendText,
  sendError,
  readBody,
  extractBearer,
  extractAgentSessionId,
  extractMaxResponseBytes,
  matchRouteTemplate,
  createTransportSecurityHelpers,
  createResponseSender,
  handleCorsPreflight,
  parseQueryParams,
  serveStaticAsset
};
