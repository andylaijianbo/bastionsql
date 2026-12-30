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
  if (!release) return { curl: "", ts: "", python: "", mcpRpc: "" };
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
  }\n  },${request.body ? `\n  body: ${JSON.stringify(request.body)},` : ""}\n});\nif (!res.ok) {\n  // RFC 9457 problem details; older servers nest the members under "error".\n  const problem = await res.json().catch(() => ({}));\n  const error = problem.code ? problem : problem.error ?? {};\n  console.error(res.status, error.code, problem.detail ?? error.message, error.remediationHint, res.headers.get("Retry-After"));\n  process.exit(1);\n}\nconst payload = await res.json();\nconsole.log(payload.data, payload.meta);`;

  const pyHeaders = [
    `"Accept": "application/json"`,
    `"Authorization": "Bearer " + os.environ["BASTION_CONSUMER_TOKEN"]`,
    ...(meta.agentic?.oboEnabled ? [`"X-Delegated-User-Token": os.environ.get("BASTION_USER_OBO_TOKEN", "")`] : []),
    ...(meta.kind === "sql-write" ? [`"Idempotency-Key": str(uuid.uuid4())`] : []),
    ...(request.body ? [`"Content-Type": "application/json"`] : []),
  ].join(",\n    ");
  const pyBody = request.body ? `,\n    data=${JSON.stringify(request.body)}.encode("utf-8")` : "";
  const python = `import json, os, sys, urllib.error, urllib.request${meta.kind === "sql-write" ? ", uuid" : ""}\n\nreq = urllib.request.Request(\n    ${JSON.stringify(sampleUrl)},\n    method="${method}",\n    headers={\n    ${pyHeaders},\n    }${pyBody},\n)\ntry:\n    with urllib.request.urlopen(req) as res:\n        payload = json.loads(res.read())\n        print(payload["data"], payload["meta"])\nexcept urllib.error.HTTPError as err:\n    body = json.loads(err.read() or b"{}")\n    error = body if body.get("code") else body.get("error") or {}\n    print(err.code, error.get("code"), body.get("detail") or error.get("message"), error.get("remediationHint"), err.headers.get("Retry-After"), file=sys.stderr)\n    sys.exit(1)`;

  const mcpRpc = JSON.stringify(mcpInvokeCall({ apiId, params }), null, 2);
  return { curl, ts, python, mcpRpc };
}
