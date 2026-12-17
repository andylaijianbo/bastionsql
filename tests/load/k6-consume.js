// k6 load/soak profile for the data plane.
//
//   k6 run tests/load/k6-consume.js \
//     -e BASE_URL=http://127.0.0.1:4174 \
//     -e CONSUMER_TOKEN=bsql_c_demo_ai_assistant_01 \
//     -e API_PATH=/svc/commerce/orders \
//     -e DURATION=5m -e VUS=20
//
// With WORKLOAD_FILE, both channels invoke each configured read API. Without
// a workload, MCP uses tools/list. Set MCP_ENABLED=false to run only HTTP.
import http from "k6/http";
import exec from "k6/execution";
import { check, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";

const baseURL = (__ENV.BASE_URL || "http://127.0.0.1:4174").replace(/\/$/, "");
const token = __ENV.CONSUMER_TOKEN || "bsql_c_demo_ai_assistant_01";
const apiPath = __ENV.API_PATH || "/svc/commerce/orders";
const mcpPath = __ENV.MCP_PATH || "/mcp";
const mcpEnabled = (__ENV.MCP_ENABLED || "true") !== "false";
const duration = __ENV.DURATION || "5m";
const vus = Number(__ENV.VUS || 20);
const workload = __ENV.WORKLOAD_FILE ? JSON.parse(open(__ENV.WORKLOAD_FILE)) : null;
if (workload && (!Array.isArray(workload) || !workload.length || workload.some(c => !c.name || !c.apiId || !c.httpPath))) {
  throw new Error("A workload must contain named cases with apiId and httpPath");
}

const mcpFailures = new Rate("mcp_rpc_failed");
const mcpDuration = new Trend("mcp_rpc_duration", true);
const httpDuration = new Trend("http_consume_duration", true);
const caseThresholds = {};
for (const c of workload || []) {
  caseThresholds["http_consume_duration{workload:" + c.name + "}"] = ["p(95)<800"];
  if (mcpEnabled) caseThresholds["mcp_rpc_duration{workload:" + c.name + "}"] = ["p(95)<800"];
}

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
            exec: "mcpRPC",
          },
        }
      : {}),
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<800", "p(99)<2000"],
    checks: ["rate>0.99"],
    ...(mcpEnabled ? { mcp_rpc_failed: ["rate<0.01"], mcp_rpc_duration: ["p(95)<800"] } : {}),
    ...caseThresholds,
  },
};

function selectCase(channel) {
  if (!workload) return null;
  const iteration = exec.scenario.iterationInTest;
  const c = workload[iteration % workload.length];
  const params = { ...c.params };
  // Keep cold keys unique across scenarios as well as virtual users.
  if (c.uniqueParam) params[c.uniqueParam] = 1 + iteration * 2 + (channel === "mcp" ? 1 : 0);
  return { ...c, params };
}

function checkRows(result, c) {
  if (!result || !result.meta || result.meta.api !== c.apiId || !Array.isArray(result.data)) return false;
  if (!c.expectedFields) return true;
  return result.data.length > 0 && result.data.every(row =>
    Object.keys(row).length === c.expectedFields.length && c.expectedFields.every(f => f in row));
}

export function httpConsume() {
  const c = selectCase("http");
  let path = c ? c.httpPath : apiPath;
  if (c) {
    const params = Object.entries(c.params).map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v));
    if (params.length) path += (path.includes("?") ? "&" : "?") + params.join("&");
  }
  const tags = { plane: "data", channel: "http", workload: c ? c.name : "default", name: c ? c.name : apiPath };
  const res = http.get(baseURL + path, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    tags,
  });
  check(res, {
    "http status 200": (r) => r.status === 200,
    "has expected body": (r) => c ? (r.status === 200 && checkRows(r.json(), c)) : !!r.body && r.body.length > 0,
  });
  httpDuration.add(res.timings.duration, tags);
  sleep(Math.random() * 0.2);
}

export function mcpRPC() {
  const c = selectCase("mcp");
  const rpc = c ? { method: "tools/call", params: { name: "bastion_invoke_api", arguments: { apiId: c.apiId, params: c.params } } }
    : { method: "tools/list" };
  const tags = { plane: "data", channel: "mcp", workload: c ? c.name : "discovery" };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, ...rpc });
  const res = http.post(`${baseURL}${mcpPath}`, body, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    tags,
  });
  const ok = check(res, {
    "mcp status 200": (r) => r.status === 200,
    "mcp operation succeeded": (r) => {
      if (r.status !== 200) return false;
      const result = r.json("result");
      return c ? !!result && !result.isError && checkRows(result.structuredContent, c) : !!result && Array.isArray(result.tools);
    },
  });
  mcpFailures.add(!ok);
  mcpDuration.add(res.timings.duration, tags);
  sleep(Math.random() * 0.2);
}
