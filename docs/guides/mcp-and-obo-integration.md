# BastionSQL MCP & On-Behalf-Of (OBO) Integration Guide

BastionSQL exposes two strictly isolated Streamable HTTP MCP endpoints (`2026-07-28` through `2024-11-05` protocol negotiation):

1. **Consumer MCP (`/mcp`)** — Data Plane capability discovery, schema inspection, governed read/write invocation, and open-schema resources. Accepts `Authorization: Bearer bsql_c_*` credentials only.
2. **Authoring MCP (`/mcp-author`)** — Control Plane assistant interface exposing strictly 6 safe authoring tools (`list_datasources`, `introspect_schema`, `save_draft`, `debug_run`, `propose_candidate`, `run_acceptance`). Accepts `Authorization: Bearer bsql_a_*` human/author tokens only and rejects `approve`, `activate`, and `rollback` with `BASTION_FORBIDDEN`.

Both endpoints are served by the official [MCP Go SDK](https://github.com/modelcontextprotocol/go-sdk) and are tested against the official Go and Python SDK clients.

### Transport behavior

- **Stateless.** Every `POST` is a complete exchange. No `Mcp-Session-Id` is issued, so any data-plane replica can answer any request. `GET` and `DELETE` return `405`: there is no standalone notification stream, and `tools.listChanged` / `resources.listChanged` / `prompts.listChanged` are advertised as `false`. Re-list tools when the catalog may have changed.
- **Headers.** Clients must send `Accept: application/json, text/event-stream` (Streamable HTTP requirement); responses are `application/json`, except for a request that asks for progress (see [Progress notifications](#progress-notifications)). Official SDK clients do this automatically.
- **Browser origins.** Cross-origin browser requests are rejected unless the origin is listed in `BASTION_CORS_ORIGINS`. Requests that reach a loopback listener with a non-loopback `Host` are rejected (DNS rebinding protection).
- **Pagination.** `tools/list` and `resources/list` are paginated (100 per page) with `nextCursor`.

### Tool contracts

- Every tool has a `title`, a description written for the model, an `inputSchema`, an `outputSchema`, and annotations: discovery tools are `readOnlyHint: true`; `bastion_invoke_api` and direct-mode write tools are `readOnlyHint: false, destructiveHint: true`.
- In direct mode (`/mcp?mode=direct`) each authorized API is one tool. Its input schema carries the declared parameters with `description`, `examples`, `default`, `pattern`, `minimum`/`maximum` and `maxLength`, the declared filters and sort keys, and the reserved control arguments `fields`, `mode`, `cursor` (paginated APIs) and, for writes, `idempotencyKey` (required) and `approvalTicketId`. A declared parameter with the same name as a reserved argument takes precedence. The output schema lists the consumer's effective fields.
- Parameter and field descriptions come from `description` on `params[]` and `fields[]` in the API definition.
- A failed tool call is a result with `isError: true` whose `structuredContent.error` carries `code`, `retryable`, `action`, `remediationHint`, `details` and `traceId`.

### Resources

- `bastion://catalog/summary` — all authorized APIs for the consumer.
- `bastion://contracts/{env}/{apiId}` — one API contract (also listed as a resource template). `apiId` is URL path-escaped (`url.PathEscape`), so IDs containing `/`, `%`, `#` or `?` round-trip unambiguously. BastionSQL 2.0 removed the old `bastionsql://contracts/...` scheme.

### MCP prompts

Each endpoint offers one prompt that returns workflow guidance as a single `user` message. Prompts contain static instructions plus the arguments you pass; they never contain catalog entries, schemas or rows. All arguments are optional.

| Endpoint | Prompt | Arguments |
| --- | --- | --- |
| `/mcp` (progressive and direct mode) | `explore_catalog` | `focus`: business goal, API id or keyword. `env`: the environment you intend to use; the prompt names the connection's environment (`?env=`) and tells you to reconnect if they differ. |
| `/mcp-author` | `draft_api_from_table` | `datasourceId` (omit to start from `bastion_author_list_datasources`), `table`, `apiId`, `env` (defaults to `dev`). |

```json
{"jsonrpc": "2.0", "id": 3, "method": "prompts/get",
 "params": {"name": "explore_catalog", "arguments": {"focus": "unpaid orders"}}}
```

`explore_catalog` walks through `bastion_discover_apis` (or `bastion://catalog/summary`), `bastion_describe_api` and `bastion_invoke_api` in progressive mode, or `tools/list` and the API's own tool in direct mode, with the pagination, write and error-handling rules. `draft_api_from_table` walks through list datasources, introspect schema, save draft, debug run, propose candidate and run acceptance, and states first that the agent cannot approve, activate or roll back. Prompt arguments are echoed with whitespace collapsed and cut at 200 characters.

### Progress notifications

Tool calls on both endpoints report progress when the request carries `_meta.progressToken`:

```json
{"jsonrpc": "2.0", "id": 7, "method": "tools/call",
 "params": {"_meta": {"progressToken": "call-7"}, "name": "bastion_invoke_api",
            "arguments": {"apiId": "commerce-orders", "params": {"status": "paid"}}}}
```

Such a request is answered with `Content-Type: text/event-stream`: one SSE event per `notifications/progress`, then the JSON-RPC response as the last event. A request without a progress token is answered with `application/json` as before. Official SDK clients set the token when you pass one in the call's `_meta` (Go: `params.SetProgressToken("call-7")`) and hand notifications to their progress handler.

```json
{"jsonrpc": "2.0", "method": "notifications/progress",
 "params": {"progressToken": "call-7", "progress": 1, "total": 3, "message": "executing"}}
```

`progress` grows with every notification and never exceeds `total`. Messages name stages only (`loading catalog`, `executing`, `formatting result`, `running debug query`, `done`); they never contain parameter values, rows or credentials. Stages follow what the server can observe: a running SQL query reports no intermediate progress.

### Cancellation

To cancel a tool call, cancel or close its HTTP request; in the official SDKs, cancel the call's context or abort signal. The tool handler's context is then cancelled and the datasource query is interrupted, on every protocol version: from `2026-07-28` by the SDK, and on older versions by BastionSQL, which ties each tool call to its HTTP request. The cancelled call gets no response.

A `notifications/cancelled` message sent in a separate `POST` cannot reach the original call, because the transport is stateless and each `POST` is its own session. Clients that send it after aborting the request (the official SDKs do) lose nothing; clients that send it while keeping the original request open must close that request instead.

Stdio clients behind `bastionsql mcp-stdio` can send `notifications/cancelled` as usual: the bridge cancels the matching HTTP request itself (see [Progress and cancellation over stdio](#progress-and-cancellation-over-stdio)).

---

## 1. Cursor / Claude Desktop Configuration

### Consumer Agent (`/mcp`)

```json
{
  "mcpServers": {
    "bastionsql-data": {
      "url": "http://127.0.0.1:4174/mcp?env=prod",
      "headers": {
        "Authorization": "Bearer bsql_c_demo_ai_assistant_01"
      }
    }
  }
}
```

### AI Authoring Copilot (`/mcp-author`)

```json
{
  "mcpServers": {
    "bastionsql-author": {
      "url": "http://127.0.0.1:4174/mcp-author",
      "headers": {
        "Authorization": "Bearer bsql_a_demo_author_01"
      }
    }
  }
}
```

### Clients that only launch local (stdio) servers

`bastionsql mcp-stdio` bridges stdin/stdout to the remote endpoint. Each JSON-RPC message becomes one `POST`; diagnostics go to stderr.

```json
{
  "mcpServers": {
    "bastionsql-data": {
      "command": "bastionsql",
      "args": ["mcp-stdio", "--env", "prod"],
      "env": {
        "BASTION_DATA_SERVER": "https://data.bastion.example.com",
        "BASTION_CONSUMER_TOKEN": "bsql_c_..."
      }
    }
  }
}
```

Use `--author` with `BASTION_SERVER` and `BASTION_TOKEN` (`bsql_a_*`) to bridge `/mcp-author`, and `--delegated-token` (or `BASTION_DELEGATED_TOKEN`) for on-behalf-of APIs. OAuth tokens (`bsql_o_*`) work in place of `bsql_c_*`.

#### Progress and cancellation over stdio

- **Progress.** When the server answers a tool call with an SSE stream, the bridge writes each `notifications/progress` to stdout as soon as it arrives, before the final response.
- **Cancellation.** A `notifications/cancelled` from the client is not forwarded. The bridge cancels the in-flight HTTP request named by `params.requestId`, which stops the server-side query, and writes nothing more for that request: no response and no error. Cancellations for unknown or finished requests are ignored.
- **Batches.** A JSON-RPC batch (`[...]`) is still answered as one array line once the whole response has arrived; its requests are not streamed and cannot be cancelled individually.
- **Concurrency.** Up to 8 requests run at once and up to 256 more wait in a queue. The bridge keeps reading stdin while every slot is busy, so a cancellation always reaches the request it names. A request cancelled while still queued is never sent. A request that arrives with the queue full is answered at once with a `-32603` "bridge overloaded" error. `initialize` is the exception: it runs alone and stdin is read again only after it finishes.
- **One answer per request.** Each request id gets at most one response or error. Notifications and server requests in the stream (anything with a `method`) are passed through; `data: null`, `{}` and other non-message events are skipped. A non-JSON event ends the stream with a single error.
- **Protocol versions.** After `initialize`, requests carry the negotiated version in `MCP-Protocol-Version`. A request that carries its own version in `params._meta["io.modelcontextprotocol/protocolVersion"]` (protocol 2026-07-28 and later, starting with `server/discover`) sends that version instead, plus the `Mcp-Method` and `Mcp-Name` headers the server checks against the body. The per-request version is not reused for requests without `_meta`.
- **Timeouts and limits.** The built-in HTTP client has no overall request timeout, so long streamed tool calls are not cut off. It waits at most 150 s for response headers (a non-streamed call sends them when it finishes; the server caps calls at 120 s) and aborts a response body that sends no bytes for 150 s. A response body over 32 MiB is answered with an error instead of being truncated.

---

## 2. Official Node.js SDK (`@modelcontextprotocol/sdk`)

Example only; the repository's interop suite covers the Python SDK
([tests/interop/python](../../tests/interop/python/)), not this Node snippet:

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const client = new Client({ name: "agent-app", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(
  new URL("http://127.0.0.1:4174/mcp?env=prod"),
  { requestInit: { headers: { Authorization: "Bearer bsql_c_demo_ai_assistant_01" } } }
));

const result = await client.callTool({
  name: "bastion_invoke_api",
  arguments: { apiId: "commerce-orders", params: { status: "paid" } },
});
console.log(result.structuredContent);
```

---

## 3. Official Python SDK

Use the [tested SDK versions](../../tests/interop/python/requirements.txt) from the [interop suite](../../tests/interop/python/test_mcp_interop.py).

```python
import asyncio

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

async def main():
    async with httpx2.AsyncClient(headers={"Authorization": "Bearer bsql_c_demo_ai_assistant_01"}) as http:
        async with streamable_http_client("http://127.0.0.1:4174/mcp?env=prod", http_client=http) as (r, w, _):
            async with ClientSession(r, w) as session:
                await session.initialize()
                res = await session.call_tool("bastion_invoke_api", {"apiId": "commerce-orders", "params": {"status": "paid"}})
                print(res.structured_content)

asyncio.run(main())
```

---

## 4. On-Behalf-Of (OBO) Human Row-Level Isolation

When an API declares `agentic.oboRequired: true` and `rowScope.regionColumn` (or `departmentColumn`), the consumer supplies both:
- `Authorization: Bearer bsql_c_...` (identifying the calling AI app), and
- `X-Delegated-User-Token: bsql_a_...` (delegating the end user identity, e.g., Alice `sales/cn-east` vs Bob `finance/us-west`).

BastionSQL verifies the delegated user against `author_tokens`, strips any caller-supplied `__bastion_obo_*` parameters, and injects an AST-verified outer WHERE filter (`region = :__bastion_obo_region`) that cannot be bypassed by SQL parameters.

```bash
curl -s "http://127.0.0.1:4174/svc/commerce/regional-orders?env=prod" \
  -H "Authorization: Bearer bsql_c_demo_ai_assistant_01" \
  -H "X-Delegated-User-Token: bsql_a_demo_alice_01"
```

---

## 5. Error Responses

Both MCP endpoints (`/mcp` and `/mcp-author`, any method) report a failure that happens before the request is dispatched (authentication, authorization, and an internal failure while authenticating) through one mapping. The HTTP status is derived from the structured `BASTION_*` error, so it matches what the HTTP API returns for the same failure. The body is a JSON-RPC error object, and `error.data.code` repeats the `BASTION_*` code:

```json
{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"BASTION_FORBIDDEN: Client IP 192.0.2.1 is not in consumer allowed CIDRs","data":{"code":"BASTION_FORBIDDEN","retryable":false,"action":"check_ip_allowlist","remediationHint":"...","traceId":"..."}}}
```

| Failure | HTTP status | JSON-RPC `error.code` | `error.data.code` |
| --- | --- | --- | --- |
| Missing, malformed, unknown, expired, or revoked bearer token; wrong token kind on `/mcp` | `401` | `-32001` | `BASTION_UNAUTHENTICATED` |
| Forbidden: `bsql_c_*` token on `/mcp-author`, consumer CIDR allowlist, inactive author account | `403` | `-32001` | `BASTION_FORBIDDEN` |
| Internal failure, for example the store failing while the token is looked up | `500` | `-32603` | `BASTION_EXECUTION_FAILED` |

- **`401` and `403` share `-32001` on both endpoints.** Forbidden on `/mcp-author` is `-32001` (previously `-32003`), the same code the public consumer endpoint `/mcp` uses. Clients tell the two apart by the HTTP status and by `error.data.code`.
- A `500` carries only the generic message `BASTION_EXECUTION_FAILED: Internal server error`. The underlying driver or store error is logged server-side with the trace ID and is never sent to the client. The trace ID is returned in the `X-Bastion-Trace-Id` header and in `error.data.traceId` on every failure.
- `error.data` can also carry `retryable`, `action`, `remediationHint`, and `details` from the structured error.
- Errors raised while a request is being handled use the same mapping. `tools/call` failures are tool results with `isError: true`: a structured `BASTION_*` error keeps its code and message, and any other failure is reported as `BASTION_EXECUTION_FAILED: Internal server error` with the cause logged server-side. Calls to an unregistered tool on `/mcp-author` are answered with an in-band `BASTION_FORBIDDEN` tool result. Method or resource errors (for example `-32601` for an unknown method, `-32002` for an unknown resource, or `-32603` when the store fails while listing tools or resources) are JSON-RPC errors returned with HTTP `200`, carrying `error.data.code` and `error.data.traceId`.
- The mapping is keyed by `BASTION_*` code in `internal/surface/mcptransport/errors.go`, which also reserves `-32002` for `BASTION_NOT_FOUND`, `-32602` for the validation family, and `-32000` for other client errors.
