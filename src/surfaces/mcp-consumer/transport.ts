"use strict";

import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpTransportController, RequestContext } from "../http-common/types.ts";

const crypto = require("node:crypto");
const { CODES, KernelError } = require("../../kernel/errors");
const { usesSessionTransport, usesModernTransport, SUPPORTED_PROTOCOL_VERSIONS } = require("../../server/mcp");
const {
  sendJson,
  readBody,
  extractBearer,
  extractAgentSessionId,
  extractMaxResponseBytes
} = require("../http-common/transport.ts");
const { resolveVerifiedDelegatedUser } = require("../http-common/obo-auth.ts");

type McpStream = {
  res: ServerResponse;
  heartbeat: ReturnType<typeof setInterval>;
  lifetime: ReturnType<typeof setTimeout>;
};

type McpSession = {
  id: string;
  consumerId: string;
  environment: string;
  protocolVersion: string;
  createdAt: number;
  expiresAt: number;
  streams: Set<McpStream>;
};

type McpSubscription = {
  id: string;
  consumerId: string;
  environment: string;
  honored: { toolsListChanged?: boolean };
  res: ServerResponse;
  createdAt: number;
  heartbeat: ReturnType<typeof setInterval>;
  lifetime: ReturnType<typeof setTimeout>;
};

type McpTransportDeps = {
  store: any;
  identity: any;
  mcp: any;
  config: any;
  publishChange: ((payload: { type: string; consumerId: string | null }) => void) | null;
  auth?: any;
  cookieSessionTransportAllowed?: ((req: IncomingMessage) => boolean) | null;
};

const MCP_SESSION_TTL_MS = 30 * 60 * 1000;
const MCP_MAX_SESSIONS = 1000;
const MCP_MAX_STREAMS_PER_SESSION = 4;
const MCP_STREAM_MAX_MS = 10 * 60 * 1000;
const MCP_MAX_SUBSCRIPTIONS = 1000;
// The namespaced keys of the 2026-07-28 per-request metadata envelope
// (server/discover probe, subscriptions/listen demux). These are the exact
// key strings the official SDKs emit; they are part of the wire contract, so
// they are spelled out rather than derived.
const META_PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const META_SUBSCRIPTION_ID_KEY = "io.modelcontextprotocol/subscriptionId";

function createMcpTransport({
  store,
  identity,
  mcp,
  config,
  publishChange,
  auth = null,
  cookieSessionTransportAllowed = null
}: McpTransportDeps): McpTransportController {
  // -------------------------------------------------------------------------
  // MCP session transport (review-08 §2). One session binds exactly one
  // consumer and one environment; the server-to-client stream is bounded in
  // count and lifetime, and a revoked credential can no longer use it.
  // -------------------------------------------------------------------------
  const mcpSessions = new Map<string, McpSession>();
  // Modern (2026-07-28) subscriptions: a POST subscriptions/listen response
  // stream. There is no session, so each subscription carries its own
  // consumer/environment binding and its own lifetime.
  const mcpSubscriptions = new Map<string, McpSubscription>();

  /** Is this Origin acceptable for an MCP request on this host? */
  function isMcpOriginAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (typeof origin !== "string" || origin === "") return true;
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const configured: string[] = (config && config.cors && config.cors.allowedOrigins) || [];
    if (configured.includes("*")) return true;
    if (configured.includes(origin)) return true;
    if (configured.length > 0) return false;
    // With no explicit allow-list only same-origin requests are accepted: the
    // Origin host must equal the Host header the request arrived on.
    const host = String(req.headers.host || "").split(":")[0];
    return host !== "" && parsed.hostname === host;
  }

  function closeMcpSubscription(id: string, ending: boolean): void {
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

  function openMcpSubscription(
    req: IncomingMessage,
    res: ServerResponse,
    {
      consumerId,
      environment,
      subscriptionId,
      requestedFilter = {}
    }: {
      consumerId: string;
      environment: string;
      subscriptionId: string;
      requestedFilter?: Record<string, unknown>;
    }
  ): void {
    if (mcpSubscriptions.size >= MCP_MAX_SUBSCRIPTIONS) {
      const oldest = [...mcpSubscriptions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest) closeMcpSubscription(oldest[0], true);
    }
    // The honored filter is the intersection of what the caller asked for and
    // what this server can actually deliver. Only tools/list_changed exists
    // here, so any other requested stream is reported as NOT honored rather
    // than silently promised.
    const honored: { toolsListChanged?: boolean } =
      requestedFilter && requestedFilter.toolsListChanged === true ? { toolsListChanged: true } : {};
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
    const subscription: McpSubscription = {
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
    const remove = (): void => closeMcpSubscription(subscriptionId, false);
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

  function closeMcpSession(session: McpSession, ending: boolean): void {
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

  function pruneMcpSessions(now: number): void {
    for (const [id, session] of mcpSessions) {
      if (session.expiresAt > now) continue;
      closeMcpSession(session, true);
      mcpSessions.delete(id);
    }
  }

  function createMcpSession({
    consumerId,
    environment,
    protocolVersion
  }: {
    consumerId: string;
    environment: string;
    protocolVersion: string;
  }): McpSession {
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
    const session: McpSession = {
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

  function openMcpStream(req: IncomingMessage, res: ServerResponse, session: McpSession): void {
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
    const stream: McpStream = {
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
    const remove = (): void => {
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
  function notifyMcpToolsChanged(consumerId?: string | null): void {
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
  function broadcastToolsChanged(consumerId?: string | null): void {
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
  async function broadcastToolsChangedByApi(apiId: string, environment?: string | null): Promise<void> {
    if (!apiId) return;
    let bindings: any[] = [];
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
    const consumers = new Set<string>();
    for (const binding of bindings) {
      if (binding.revokedAt) continue;
      if (environment && binding.environment && binding.environment !== environment) continue;
      if (binding.consumerId) consumers.add(String(binding.consumerId));
    }
    for (const consumerId of consumers) broadcastToolsChanged(consumerId);
  }

  async function handleMcpRequest(ctx: RequestContext): Promise<boolean> {
    const { req, res, pathname } = ctx;
    if (pathname !== "/mcp") return false;

    if (!["POST", "GET", "DELETE"].includes(req.method || "")) {
      sendJson(res, 405, { message: "Method Not Allowed" });
      return true;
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
      return true;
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
      return true;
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
      return true;
    }

    // GET opens the server-to-client stream; DELETE terminates the session.
    if (req.method === "GET") {
      const streamSessionId = req.headers["mcp-session-id"];
      pruneMcpSessions(Date.now());
      const streamSession = streamSessionId ? mcpSessions.get(String(streamSessionId)) : null;
      if (!streamSession || streamSession.consumerId !== mcpClient.consumerId) {
        sendJson(res, 404, { code: -32001, message: "Unknown or foreign MCP session" });
        return true;
      }
      openMcpStream(req, res, streamSession);
      return true;
    }
    if (req.method === "DELETE") {
      const deleteSessionId = req.headers["mcp-session-id"];
      const target = deleteSessionId ? mcpSessions.get(String(deleteSessionId)) : null;
      if (!target || target.consumerId !== mcpClient.consumerId) {
        sendJson(res, 404, { code: -32001, message: "Unknown or foreign MCP session" });
        return true;
      }
      closeMcpSession(target, true);
      mcpSessions.delete(target.id);
      res.writeHead(204);
      res.end();
      return true;
    }

    const body = await readBody(req);
    // Authenticate before any 202 notification shortcut: invalid, revoked,
    // or expired credentials must never be acknowledged as accepted.
    const mcpConsumer = mcpClient;

    // A session, when presented, must belong to THIS consumer and still be
    // live: consumer A can never drive consumer B's MCP session.
    const presentedSessionId = req.headers["mcp-session-id"] || null;
    let session: McpSession | null = null;
    if (presentedSessionId) {
      pruneMcpSessions(Date.now());
      session = mcpSessions.get(String(presentedSessionId)) || null;
      if (!session || session.consumerId !== mcpConsumer.consumerId) {
        sendJson(res, 404, { code: -32001, message: "Unknown or foreign MCP session" });
        return true;
      }
    }

    const isInitialize = Boolean(body && body.method === "initialize" && body.id !== undefined && body.id !== null);
    // `server/discover` is the other connection-establishing request: the
    // per-request-metadata era has no initialize, so an official 2.x client
    // opens the connection with a bare discover probe that carries no
    // session. It must be answered on its own, exactly like initialize.
    const isDiscover = Boolean(body && body.method === "server/discover" && body.id !== undefined && body.id !== null);
    if (!isInitialize && !isDiscover && !session && typeof declaredVersion === "string" && usesSessionTransport(declaredVersion)) {
      sendJson(res, 400, { code: -32600, message: "This protocol version requires an Mcp-Session-Id header" });
      return true;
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
        return true;
      }
      if (metaVersion !== effectiveVersion) {
        sendJson(res, 400, {
          code: -32020,
          message: "params._meta.protocolVersion does not match the Mcp-Protocol-Version header",
          data: { header: effectiveVersion, meta: metaVersion }
        });
        return true;
      }
      const headerMethod = req.headers["mcp-method"];
      if (typeof headerMethod === "string" && headerMethod !== body.method) {
        sendJson(res, 400, {
          code: -32020,
          message: "Mcp-Method header does not match the request method",
          data: { header: headerMethod, body: body.method }
        });
        return true;
      }
      const headerName = req.headers["mcp-name"];
      const bodyName = body.params && typeof body.params.name === "string" ? body.params.name : null;
      if (typeof headerName === "string" && bodyName !== null && headerName !== bodyName) {
        sendJson(res, 400, {
          code: -32020,
          message: "Mcp-Name header does not match the requested tool name",
          data: { header: headerName, body: bodyName }
        });
        return true;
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
      return true;
    }

    const isNotification =
      body &&
      (!("id" in body) || body.id === null || body.id === undefined || String(body.method || "").startsWith("notifications/"));

    const rawMode = ctx.reqUrl ? ctx.reqUrl.searchParams.get("mode") : null;
    const discoveryMode = rawMode && rawMode.trim() ? rawMode.trim() : undefined;
    const rawToolset = ctx.reqUrl ? ctx.reqUrl.searchParams.get("toolset") : null;
    const toolset =
      rawToolset && rawToolset.trim()
        ? rawToolset.includes(",")
          ? rawToolset
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : rawToolset.trim()
        : null;
    const agentSessionId = extractAgentSessionId(req);
    const maxResponseBytes = extractMaxResponseBytes(req);
    const delegatedUser = await resolveVerifiedDelegatedUser({
      req,
      auth,
      identity,
      store,
      cookieSessionTransportAllowed
    });

    const handleOptions = {
      credentialToken: token,
      message: body,
      environment,
      protocolVersion: effectiveVersion,
      ...(discoveryMode !== undefined ? { discoveryMode } : {}),
      ...(toolset !== null ? { toolset } : {}),
      ...(agentSessionId !== undefined ? { agentSessionId } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(delegatedUser ? { delegatedUser } : {})
    };

    if (isNotification) {
      try {
        await mcp.handleMessage(handleOptions);
      } catch (_) {}
      res.writeHead(202);
      res.end();
      return true;
    }

    const mcpRes = await mcp.handleMessage(handleOptions);
    if (isInitialize) {
      const negotiated = mcpRes && mcpRes.result ? mcpRes.result.protocolVersion : null;
      const headers: Record<string, string> = { "Mcp-Protocol-Version": String(negotiated || "") };
      if (negotiated && usesSessionTransport(negotiated)) {
        const created = createMcpSession({
          consumerId: mcpConsumer.consumerId,
          environment,
          protocolVersion: negotiated
        });
        headers["Mcp-Session-Id"] = created.id;
      }
      sendJson(res, 200, mcpRes, { headers });
      return true;
    }
    sendJson(res, 200, mcpRes, {
      headers: effectiveVersion ? { "Mcp-Protocol-Version": String(effectiveVersion) } : {}
    });
    return true;
  }

  function closeMcpStreams(): void {
    for (const session of mcpSessions.values()) closeMcpSession(session, true);
    mcpSessions.clear();
    for (const id of [...mcpSubscriptions.keys()]) closeMcpSubscription(id, true);
  }

  function mcpTransportStats(): { sessions: number; streams: number; subscriptions: number } {
    return {
      sessions: mcpSessions.size,
      streams: [...mcpSessions.values()].reduce((total, session) => total + session.streams.size, 0),
      subscriptions: mcpSubscriptions.size
    };
  }

  return {
    handleMcpRequest,
    notifyMcpToolsChanged,
    broadcastToolsChanged,
    broadcastToolsChangedByApi,
    closeMcpStreams,
    mcpTransportStats
  };
}

module.exports = { createMcpTransport };
