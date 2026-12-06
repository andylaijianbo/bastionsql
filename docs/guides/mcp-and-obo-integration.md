# BastionSQL MCP & On-Behalf-Of (OBO) Integration Guide

BastionSQL exposes two strictly isolated Streamable HTTP MCP endpoints (`2026-07-28` through `2024-11-05` protocol negotiation):

1. **Consumer MCP (`/mcp`)** — Data Plane capability discovery, schema inspection, governed read/write invocation, and open-schema resources. Accepts `Authorization: Bearer bsql_c_*` credentials only.
2. **Authoring MCP (`/mcp-author`)** — Control Plane assistant interface exposing strictly 6 safe authoring tools (`list_datasources`, `introspect_schema`, `save_draft`, `debug_run`, `propose_candidate`, `run_acceptance`). Accepts `Authorization: Bearer bsql_a_*` human/author tokens only and rejects `approve`, `activate`, and `rollback` with `BASTION_FORBIDDEN`.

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

---

## 2. Official Node.js SDK (`@modelcontextprotocol/sdk`)

Verified in [tests/interop/node/mcp-interop.mjs](file:///e:/evework/dataapi-studio-prototype/tests/interop/node/mcp-interop.mjs):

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

## 3. Official Python SDK (`mcp >= 2.3.0`)

Verified in [tests/interop/python/test_mcp_interop.py](file:///e:/evework/dataapi-studio-prototype/tests/interop/python/test_mcp_interop.py):

```python
import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

async with httpx2.AsyncClient(headers={"Authorization": "Bearer bsql_c_demo_ai_assistant_01"}) as http:
    async with streamable_http_client("http://127.0.0.1:4174/mcp?env=prod", http_client=http) as (r, w):
        async with ClientSession(r, w) as session:
            await session.initialize()
            res = await session.call_tool("bastion_invoke_api", {"apiId": "commerce-orders", "params": {"status": "paid"}})
            print(res.structured_content)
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
