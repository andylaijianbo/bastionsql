import type { PublishedAPIItem } from "./client";

/** Parameter types the server coerces to numbers (kernel/params). */
export function isNumericParamType(type: string): boolean {
  return type === "INTEGER" || type === "NUMBER" || type === "NUMERIC";
}

/** JSON Schema type the MCP surface advertises for a parameter type. */
export function jsonSchemaType(type: string): "integer" | "number" | "boolean" | "string" {
  if (type === "INTEGER") return "integer";
  if (isNumericParamType(type)) return "number";
  return type === "BOOLEAN" ? "boolean" : "string";
}

/**
 * Whether a published API can be a workflow step: the engine only runs
 * read-only, non-workflow children ("Workflow steps require a read-only leaf API").
 */
export function isWorkflowStepCandidate(release: PublishedAPIItem): boolean {
  return release.contract.sideEffect === "read" && release.contract.api.kind !== "workflow";
}

/** MCP tool every consumer invocation goes through. */
export const invokeTool = "bastion_invoke_api";

/** Data plane origin: the configured data plane URL, else this page's origin. */
export function dataPlaneBase(configuredUrl?: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return (configuredUrl || origin).replace(/\/+$/, "");
}

/** Release reference "api@env#vN" (store.ReleaseRef) sent as the expected release. */
export function releaseRef(release: PublishedAPIItem): string {
  return `${release.id}@${release.environment}#v${release.activeReleaseNo}`;
}

/** JSON-RPC body of an MCP tools/call to the invoke tool. */
export function mcpInvokeCall(args: Record<string, unknown>) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: invokeTool, arguments: args } };
}

export function sampleParameters(release: PublishedAPIItem): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const p of release.contract.params || []) {
    if (p.example !== undefined && p.example !== "") values[p.name] = p.example;
    else if (p.default !== undefined && p.default !== "") values[p.name] = p.default;
    else if (p.required) {
      if (isNumericParamType(p.type)) values[p.name] = 1;
      else if (p.type === "BOOLEAN") values[p.name] = true;
      else values[p.name] = p.enum?.[0] || `<${p.name}>`;
    }
  }
  return values;
}

export function releaseRequest(release: PublishedAPIItem, values: Record<string, unknown>) {
  const { path, method } = release.contract.api;
  const query = new URLSearchParams({ env: release.environment });
  const body: Record<string, unknown> = {};
  const pathParams = new Set<string>();
  const route = path.split("/").map((segment) => {
    const name = segment.startsWith(":") ? segment.slice(1) : segment.match(/^\{([^}]+)\}$/)?.[1];
    if (!name) return segment;
    pathParams.add(name);
    return values[name] == null ? segment : encodeURIComponent(String(values[name]));
  }).join("/");
  for (const [name, value] of Object.entries(values)) {
    if (name === "env" || pathParams.has(name) || value == null) continue;
    const param = release.contract.params?.find((p) => p.name === name);
    const source = param?.source?.toUpperCase();
    if (method === "GET" || method === "HEAD" || source === "QUERY") {
      if (param?.type === "JSON" && typeof value === "object") query.set(name, JSON.stringify(value));
      else if (Array.isArray(value)) value.forEach((part) => query.append(name, String(part)));
      else query.set(name, String(value));
    } else {
      body[name] = value;
    }
  }
  return { method, path: `${route}?${query}`, body: Object.keys(body).length ? JSON.stringify(body) : undefined };
}
