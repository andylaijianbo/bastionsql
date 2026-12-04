"use strict";

import type { IncomingMessage } from "node:http";
import type { RequestContext } from "../http-common/types.ts";

const { CODES } = require("../../kernel/errors");
const { sendText } = require("../http-common/transport.ts");

type OpsHandlerDeps = {
  store: any;
  servingMetrics: any;
  authorizeMetrics: (req: IncomingMessage) => Promise<{ allowed: boolean; status?: number; via?: string }>;
  publishMetricsGauges: (() => void) | null;
};

function createOpsHandler({ store, servingMetrics, authorizeMetrics, publishMetricsGauges }: OpsHandlerDeps) {
  return async function handleOpsRequest(ctx: RequestContext): Promise<boolean> {
    const { req, res, pathname, sendResponse } = ctx;

    // 0. Health and Readiness Endpoints (S1, S13, O5)
    if (pathname === "/healthz") {
      sendResponse(200, { status: "ok" });
      return true;
    }

    // 0b. Metrics (review-07 item 1). The body is only written for an
    // authorized caller; an unauthenticated request is refused before any
    // series is exposed.
    if (pathname === "/metrics" && req.method === "GET") {
      if (!servingMetrics) {
        sendResponse(404, { code: CODES.SQLAPI_NOT_FOUND, message: "Metrics are not enabled on this instance" });
        return true;
      }
      const decision = await authorizeMetrics(req);
      if (!decision.allowed) {
        if (servingMetrics) {
          servingMetrics.recordAuthDecision("rejected");
        }
        const status = decision.status ?? 401;
        sendResponse(
          status,
          {
            code: status === 401 ? CODES.SQLAPI_UNAUTHENTICATED : CODES.SQLAPI_FORBIDDEN,
            message: "Metrics require a metrics service token or a platform administrator credential"
          },
          { headers: status === 401 ? { "WWW-Authenticate": 'Bearer realm="DataAPI metrics"' } : {} }
        );
        return true;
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
      return true;
    }

    if (pathname === "/readyz") {
      try {
        // A readiness check must reflect the real migration state. The value
        // is awaited because a store may report it synchronously or as a
        // promise; a pending promise must never be read as "migrated".
        const migrated = typeof store.isMigrated === "function" ? await store.isMigrated() : true;
        if (!migrated) {
          sendResponse(503, { status: "unhealthy", ready: false });
          return true;
        }
        await store.apis.list();
        sendResponse(200, { status: "ready", ready: true });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[Readiness] Health check failed:", message);
        sendResponse(503, { status: "unhealthy", ready: false });
      }
      return true;
    }

    return false;
  };
}

module.exports = { createOpsHandler };
