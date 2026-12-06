"use strict";

import type { ServerResponse } from "node:http";
import type { ManageRequestContext } from "../http-common/types.ts";

interface KernelErrorConstructor {
  new (code: string, message: string, details?: Record<string, unknown>): Error & {
    code: string;
    traceId: string;
    details: Record<string, unknown>;
  };
}

const { CODES, KernelError } = require("../../kernel/errors") as {
  CODES: Record<string, string>;
  KernelError: KernelErrorConstructor;
};

const ALLOWED_SAFE_FIELDS = [
  "type",
  "apiId",
  "candidateId",
  "releaseNo",
  "state",
  "ticketId",
  "consumerId",
  "bindingId",
  "credentialId",
  "environment",
  "action",
  "version",
  "timestamp"
] as const;

function sanitizeDomainEvent(event: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const field of ALLOWED_SAFE_FIELDS) {
    if (event[field] !== undefined) {
      safe[field] = event[field];
    }
  }
  if (!safe.timestamp) {
    safe.timestamp = new Date().toISOString();
  }
  return safe;
}

/**
 * Create the SSE `/manage/events` handler subscribed to the server EventBus
 * so open Workbenches receive real-time candidate, release, ticket, and binding
 * updates across single-node and PostgreSQL multi-node deployments.
 */
function createManageEventsStream({
  eventBus = null,
  maxClients = 64,
  heartbeatMs = 25000
}: {
  eventBus?: any;
  maxClients?: number;
  heartbeatMs?: number;
} = {}) {
  const clients = new Set<ServerResponse>();
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let unsubscribe: (() => void) | null = null;
  let closed = false;

  function ensureHeartbeat() {
    if (heartbeatTimer || closed || clients.size === 0) return;
    heartbeatTimer = setInterval(() => {
      for (const client of [...clients]) {
        if (client.writableEnded || client.destroyed) {
          clients.delete(client);
          continue;
        }
        try {
          client.write(": heartbeat\n\n");
        } catch {
          clients.delete(client);
        }
      }
      if (clients.size === 0 && heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }, heartbeatMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  function broadcast(event: unknown) {
    if (closed || !event || typeof event !== "object" || clients.size === 0) return;
    const payload = JSON.stringify(sanitizeDomainEvent(event as Record<string, unknown>));
    const frame = `event: domain\ndata: ${payload}\n\n`;
    for (const client of [...clients]) {
      if (client.writableEnded || client.destroyed) {
        clients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        clients.delete(client);
      }
    }
  }

  if (eventBus && typeof eventBus.subscribe === "function") {
    Promise.resolve(eventBus.subscribe(broadcast))
      .then((unsub) => {
        if (closed && typeof unsub === "function") {
          Promise.resolve(unsub()).catch(() => {});
        } else {
          unsubscribe = typeof unsub === "function" ? unsub : null;
        }
      })
      .catch(() => {});
  }

  function handle(ctx: ManageRequestContext): boolean {
    const { req, res, resource, resourceId } = ctx;
    if (resource !== "events" || resourceId || req.method !== "GET") {
      return false;
    }
    if (closed) {
      throw new KernelError(CODES.SQLAPI_DATASOURCE_UNAVAILABLE, "Server is shutting down");
    }
    if (clients.size >= maxClients) {
      throw new KernelError(CODES.SQLAPI_RATE_LIMITED, "Too many concurrent management event streams", {
        retry: true
      });
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ connected: true })}\n\n`);
    clients.add(res);
    ensureHeartbeat();

    const removeClient = () => {
      clients.delete(res);
      if (clients.size === 0 && heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };
    req.on("close", removeClient);
    res.on("close", removeClient);
    res.on("error", removeClient);
    return true;
  }

  function close() {
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (unsubscribe) {
      const fn = unsubscribe;
      unsubscribe = null;
      Promise.resolve(fn()).catch(() => {});
    }
    for (const client of [...clients]) {
      clients.delete(client);
      if (!client.writableEnded && !client.destroyed) {
        try {
          client.end();
        } catch {
          // ignore stream close error
        }
      }
    }
  }

  return {
    handle,
    close,
    clientCount: () => clients.size
  };
}

module.exports = { createManageEventsStream };
