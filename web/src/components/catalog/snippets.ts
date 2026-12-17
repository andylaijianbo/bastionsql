import type { PublishedAPIItem } from "../../api/client";
import { invokeTool, jsonSchemaType, mcpInvokeCall, releaseRequest } from "../../api/releaseRequest";

/** Quotes a value for a POSIX shell command line. */
export function shellArg(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** MCP tool name a capability is advertised under. */
export function capabilityToolName(apiId: string) {
  return apiId.replace(/[-. /]/g, "_");
}

/** JSON Schema of the invoke tool's arguments for one API, shown in the catalog. */
export function invokeSchema(apiId: string, release: PublishedAPIItem | undefined) {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of release?.contract.params || []) {
    props[p.name] = { type: jsonSchemaType(p.type), ...(p.pattern ? { pattern: p.pattern } : {}) };
    if (p.required) required.push(p.name);
  }
  return {
    name: invokeTool,
    capabilityToolName: capabilityToolName(apiId),
    inputSchema: {
      type: "object",
      properties: {
        apiId: { type: "string", const: apiId },
        params: { type: "object", properties: props, ...(required.length ? { required } : {}) },
        fields: { type: "array", items: { type: "string" } },
      },
      required: ["apiId"],
    },
  };
}

/** curl, fetch and MCP examples that call the released API with sample parameters. */
export function invokeSnippets(apiId: string, release: PublishedAPIItem | undefined, base: string, params: Record<string, unknown>) {
  if (!release) return { curl: "", ts: "", mcpRpc: "" };
  const meta = release.contract.api;
  const request = releaseRequest(release, params);
  const method = request.method;
  const sampleUrl = `${base}/svc${request.path}`;
  const oboHdr = meta.agentic?.oboEnabled ? `\n  -H "X-Delegated-User-Token: $BASTION_USER_OBO_TOKEN" \\` : "";
  const idemHdr = meta.kind === "sql-write" ? `\n  -H "Idempotency-Key: req-$(uuidgen)" \\` : "";
  const bodyArg = request.body ? `\n  -H "Content-Type: application/json" \\\n  -d ${shellArg(request.body)}` : "";
  const curl = `curl -X ${method} \\${oboHdr}${idemHdr}\n  -H "Authorization: Bearer $BASTION_CONSUMER_TOKEN" \\\n  ${shellArg(sampleUrl)}${bodyArg}`;

  const ts = `const res = await fetch(${JSON.stringify(sampleUrl)}, {\n  method: "${method}",\n  headers: {\n    Authorization: \`Bearer \${process.env.BASTION_CONSUMER_TOKEN}\`,${
    meta.agentic?.oboEnabled ? `\n    "X-Delegated-User-Token": process.env.BASTION_USER_OBO_TOKEN ?? "",` : ""
  }${meta.kind === "sql-write" ? `\n    "Idempotency-Key": crypto.randomUUID(),` : ""}${
    request.body ? `\n    "Content-Type": "application/json",` : ""
  }\n  },${request.body ? `\n  body: ${JSON.stringify(request.body)},` : ""}\n});\nconst payload = await res.json();`;

  const mcpRpc = JSON.stringify(mcpInvokeCall({ apiId, params }), null, 2);
  return { curl, ts, mcpRpc };
}
