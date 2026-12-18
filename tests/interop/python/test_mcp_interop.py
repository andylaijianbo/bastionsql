import asyncio
import json
import os
import urllib.error
import urllib.request
from importlib.metadata import version

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client


async def run_checks() -> None:
    base_url = os.environ.get("BASTION_BASE_URL", "http://127.0.0.1:4188")
    consumer_token = os.environ.get("BASTION_CONSUMER_TOKEN", "bsql_c_demo_ai_assistant_01")
    author_token = os.environ.get("BASTION_AUTHOR_TOKEN", "bsql_a_demo_author_01")

    # 1. Consumer /mcp interop
    async with httpx2.AsyncClient(headers={"Authorization": f"Bearer {consumer_token}"}) as c_http:
        async with streamable_http_client(
            f"{base_url}/mcp?env=prod",
            http_client=c_http,
            terminate_on_close=False,
        ) as (read_stream, write_stream):
            async with ClientSession(read_stream, write_stream) as session:
                await session.initialize()
                tools = await session.list_tools()
                names = [t.name for t in tools.tools]
                assert "bastion_discover_apis" in names and len(names) == 3, f"unexpected consumer tools: {names}"

                disc = await session.call_tool("bastion_discover_apis", {})
                assert not disc.is_error, f"discover failed: {disc}"

                inv = await session.call_tool(
                    "bastion_invoke_api",
                    {"apiId": "commerce-orders", "params": {"status": "paid"}},
                )
                assert not inv.is_error, f"invoke failed: {inv}"
                sc = inv.structured_content or {}
                rows = sc.get("data", [])
                masked = {row["id"]: row["customer_email"] for row in rows}
                assert masked == {101: "l***@example.com", 103: "z***@example.com", 104: "s***@example.com"}, (
                    "paid orders must expose only the masked email for each demo customer"
                )

                resources = await session.list_resources()
                assert len(resources.resources) >= 1, "expected >= 1 resource"

    # 2. Author /mcp-author interop
    async with httpx2.AsyncClient(headers={"Authorization": f"Bearer {author_token}"}) as a_http:
        async with streamable_http_client(
            f"{base_url}/mcp-author",
            http_client=a_http,
            terminate_on_close=False,
        ) as (read_stream, write_stream):
            async with ClientSession(read_stream, write_stream) as session:
                await session.initialize()
                tools = await session.list_tools()
                names = [t.name for t in tools.tools]
                assert len(names) == 6, f"expected 6 author tools, got: {names}"

                ds = await session.call_tool("bastion_author_list_datasources", {})
                assert not ds.is_error, f"list datasources failed: {ds}"

                # Forbidden lifecycle tool must fail with BASTION_FORBIDDEN
                denied = await session.call_tool("rollback_release", {})
                assert denied.is_error and any(
                    block.type == "text" and "BASTION_FORBIDDEN" in block.text for block in denied.content
                ), "rollback_release must return BASTION_FORBIDDEN on /mcp-author"

    # 3. Verify consumer token rejected on /mcp-author (stdlib HTTP check)
    req = urllib.request.Request(
        f"{base_url}/mcp-author",
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {consumer_token}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raise AssertionError(f"expected 403 for bsql_c_* on /mcp-author, got {resp.status}")
    except urllib.error.HTTPError as err:
        assert err.code == 403, f"expected 403 for bsql_c_* on /mcp-author, got {err.code}"

    print(f"PYTHON_MCP_SDK_INTEROP_OK: Official Python mcp {version('mcp')} Streamable HTTP client verified /mcp & /mcp-author")


if __name__ == "__main__":
    asyncio.run(run_checks())
