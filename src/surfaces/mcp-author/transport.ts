"use strict";

import type { IncomingMessage, ServerResponse } from "node:http";
import type { MiddlewareHelpers, RequestContext } from "../http-common/types.ts";

const { CODES, KernelError } = require("../../kernel/errors");
const { sendJson, readBody, extractBearer } = require("../http-common/transport.ts");

type AuthoringMcpTransportDeps = {
  authoringMcp: any;
  config: any;
  middleware: MiddlewareHelpers;
  trustedClientIp?: (req: IncomingMessage) => string;
};

function createAuthoringMcpTransport({
  authoringMcp,
  config,
  middleware,
  trustedClientIp
}: AuthoringMcpTransportDeps) {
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
    const host = String(req.headers.host || "").split(":")[0];
    return host !== "" && parsed.hostname === host;
  }

  async function handleAuthoringMcpRequest(ctx: RequestContext): Promise<boolean> {
    const { req, res, pathname } = ctx;
    if (pathname !== "/mcp-author") return false;

    if (req.method !== "POST") {
      sendJson(res, 405, { message: "Method Not Allowed" });
      return true;
    }

    const bearer = extractBearer(req);
    if (bearer && bearer.startsWith("dapi_")) {
      throw new KernelError(
        CODES.SQLAPI_FORBIDDEN,
        "Consumer credentials (dapi_) are not permitted on the authoring MCP endpoint",
        { retry: false }
      );
    }

    const authResult = await middleware.authenticateManageActor(req, res);
    if (authResult.handled || !authResult.actor) return true;

    if (!isMcpOriginAllowed(req)) {
      sendJson(res, 403, { code: -32000, message: "Origin is not allowed for this MCP endpoint" });
      return true;
    }

    const body = await readBody(req);
    const declaredProtocol = req.headers["mcp-protocol-version"];
    const protocolVersion = typeof declaredProtocol === "string" ? declaredProtocol : null;
    const ip = trustedClientIp ? trustedClientIp(req) : null;

    const isNotification =
      body &&
      (!("id" in body) ||
        body.id === null ||
        body.id === undefined ||
        String(body.method || "").startsWith("notifications/"));

    if (isNotification) {
      await authoringMcp.handleMessage({
        actor: authResult.actor,
        message: body,
        protocolVersion,
        ip
      });
      res.writeHead(202);
      res.end();
      return true;
    }

    const rpcRes = await authoringMcp.handleMessage({
      actor: authResult.actor,
      message: body,
      protocolVersion,
      ip
    });

    const isInitialize = Boolean(body && body.method === "initialize" && body.id !== undefined && body.id !== null);
    const negotiated = isInitialize && rpcRes && rpcRes.result ? rpcRes.result.protocolVersion : protocolVersion;
    const headers: Record<string, string> = negotiated
      ? { "Mcp-Protocol-Version": String(negotiated) }
      : {};
    sendJson(res, 200, rpcRes, { headers });
    return true;
  }

  return { handleAuthoringMcpRequest };
}

module.exports = { createAuthoringMcpTransport };
