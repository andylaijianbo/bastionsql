"""Official Python MCP SDK client used as an independent interop witness.

This is deliberately NOT a hand-written protocol client: it drives the official
``mcp`` package (pinned in ``requirements.txt``) against a running DataAPI
Studio server. The point of the exercise is that an implementation written by
someone else, from the specification, reaches the same agreement about the
protocol revision and the tool set.

It runs one whole scenario and prints a single JSON object on stdout:

  negotiate  -> connect with ``mode='auto'``, which probes ``server/discover``
                before any handshake and adopts the modern era only when the
                server offers a modern revision
  list/call  -> tools/list, one successful tools/call and one failing one
  subscribe  -> subscriptions/listen, then a real change (the binding is
                revoked over the management API) and the change notification
  release    -> the subscription is closed and the connection torn down

Run it with an interpreter that can import the pinned SDK:

    tools/mcp-python-client/.venv/Scripts/python.exe -I client.py \
        --url http://127.0.0.1:PORT --token <consumer> \
        --admin-token <admin> --binding-id <binding>
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from typing import Any

import httpx2

from mcp.client import Client
from mcp.client.streamable_http import streamable_http_client
from mcp.types import Implementation

READ_TIMEOUT_SECONDS = 15.0
NOTIFICATION_WAIT_SECONDS = 10.0


async def revoke_binding(url: str, admin_token: str, binding_id: str) -> int:
    """Drop the consumer's access binding through the real management API."""
    async with httpx2.AsyncClient(timeout=READ_TIMEOUT_SECONDS) as http:
        response = await http.post(
            f"{url}/manage/bindings/{binding_id}/revoke",
            headers={"Authorization": f"Bearer {admin_token}"},
        )
        return response.status_code


async def run(args: argparse.Namespace) -> dict[str, Any]:
    report: dict[str, Any] = {}
    http_client = httpx2.AsyncClient(
        headers={"Authorization": f"Bearer {args.token}"},
        timeout=READ_TIMEOUT_SECONDS,
    )
    transport = streamable_http_client(f"{args.url}/mcp", http_client=http_client)
    client = Client(
        transport,
        mode="auto",
        client_info=Implementation(name="dataapi-mcp-python-interop", version="1.0.0"),
        read_timeout_seconds=READ_TIMEOUT_SECONDS,
    )
    try:
        async with client:
            report["protocolVersion"] = client.protocol_version
            report["serverInfo"] = (
                {"name": client.server_info.name, "version": client.server_info.version}
                if client.server_info is not None
                else None
            )

            listed = await client.list_tools()
            report["toolNames"] = [tool.name for tool in listed.tools]

            call = await client.call_tool(args.tool, {})
            report["callOk"] = not bool(getattr(call, "is_error", False))
            report["callData"] = getattr(call, "structured_content", None)

            failed = await client.call_tool("sdk_missing_tool", {})
            report["callError"] = bool(getattr(failed, "is_error", False))
            report["callErrorText"] = (failed.content[0].text if failed.content else "")[:200]

            # A subscription is the only way to observe the modern era's push
            # model, and the ack carries the filter the server agreed to honor.
            received: list[str] = []
            async with client.listen(tools_list_changed=True) as subscription:
                report["honoredToolsListChanged"] = bool(
                    getattr(subscription.honored, "tools_list_changed", False)
                )
                status = await revoke_binding(args.url, args.admin_token, args.binding_id)
                report["revokeStatus"] = status

                async def collect() -> None:
                    async for event in subscription:
                        received.append(type(event).__name__)
                        # One change is the whole point; the stream stays open
                        # afterwards, so waiting for it to end would only make
                        # the scenario slow.
                        break

                try:
                    await asyncio.wait_for(collect(), timeout=NOTIFICATION_WAIT_SECONDS)
                except (asyncio.TimeoutError, TimeoutError):
                    pass

            report["changeNotifications"] = len(received)
            report["changeEventTypes"] = received[:5]

        report["closedCleanly"] = True
    finally:
        await http_client.aclose()
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="Official Python MCP SDK interop client")
    parser.add_argument("--url", required=True, help="Server base URL, e.g. http://127.0.0.1:4173")
    parser.add_argument("--token", required=True, help="Consumer credential (dapi_...) used for /mcp")
    parser.add_argument("--admin-token", required=True, dest="admin_token", help="Admin token for the management API")
    parser.add_argument("--binding-id", required=True, dest="binding_id", help="Binding to revoke as the change event")
    parser.add_argument("--tool", required=True, help="Tool name to call successfully")
    args = parser.parse_args()

    try:
        report = asyncio.run(run(args))
    except Exception as error:  # noqa: BLE001 - the failure is the result
        print(
            json.dumps({"ok": False, "error": f"{type(error).__name__}: {error}"}, ensure_ascii=False),
            flush=True,
        )
        return 1
    print(json.dumps({"ok": True, "report": report}, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
