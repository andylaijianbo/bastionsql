// k6 load/soak profile for the data plane.
//
//   k6 run tests/load/k6-consume.js \
//     -e BASE_URL=http://127.0.0.1:4174 \
//     -e CONSUMER_TOKEN=bsql_c_demo_ai_assistant_01 \
//     -e API_PATH=/svc/commerce/orders \
//     -e DURATION=5m -e VUS=20
//
// MCP is exercised with a JSON-RPC tools/list call. Pass MCP_ENABLED=false to
// skip it, or point MCP_PATH at a different endpoint.
import http from "k6/http";
import { check, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";

const baseURL = (__ENV.BASE_URL || "http://127.0.0.1:4174").replace(/\/$/, "");
const token = __ENV.CONSUMER_TOKEN || "bsql_c_demo_ai_assistant_01";
const apiPath = __ENV.API_PATH || "/svc/commerce/orders";
const mcpPath = __ENV.MCP_PATH || "/mcp";
const mcpEnabled = (__ENV.MCP_ENABLED || "true") !== "false";
const duration = __ENV.DURATION || "5m";
const vus = Number(__ENV.VUS || 20);

const mcpFailures = new Rate("mcp_rpc_failed");
const mcpDuration = new Trend("mcp_rpc_duration", true);

export const options = {
  scenarios: {
    http_consume: {
      executor: "ramping-vus",
      startVUs: 1,
      stages: [
        { duration: "30s", target: vus },
        { duration: duration, target: vus },
        { duration: "15s", target: 0 },
      ],
      exec: "httpConsume",
    },
    ...(mcpEnabled
      ? {
          mcp_rpc: {
            executor: "constant-vus",
            vus: Math.max(1, Math.floor(vus / 4)),
            duration: duration,
            exec: "mcpToolsList",
          },
        }
      : {}),
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<800", "p(99)<2000"],
    mcp_rpc_failed: ["rate<0.01"],
    mcp_rpc_duration: ["p(95)<800"],
  },
};

export function httpConsume() {
  const res = http.get(`${baseURL}${apiPath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    tags: { plane: "data", channel: "http" },
  });
  check(res, {
    "http status 200": (r) => r.status === 200,
    "has body": (r) => !!r.body && r.body.length > 0,
  });
  sleep(Math.random() * 0.2);
}

export function mcpToolsList() {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const res = http.post(`${baseURL}${mcpPath}`, body, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    tags: { plane: "data", channel: "mcp" },
  });
  const ok = check(res, {
    "mcp status 200": (r) => r.status === 200,
    "mcp has result": (r) => !!r.body && r.body.includes("result"),
  });
  mcpFailures.add(!ok);
  mcpDuration.add(res.timings.duration);
  sleep(Math.random() * 0.2);
}
