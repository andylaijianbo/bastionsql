#!/usr/bin/env python3
"""Minimal, dependency-free MCP client (JSON-RPC over Streamable HTTP).
This is an INDEPENDENT client implementation for the protocol matrix: it shares
no code with the server or with the JavaScript client, and uses only the Python
standard library. It performs the session-based flow (initialize -> tools/list
-> tools/call) and prints one JSON object so a test can assert the exact
protocol behaviour.
Usage:
  mcp_client.py --url http://127.0.0.1:PORT --token <consumer credential>
                [--protocol-version 2025-06-18] [--tool <name>]
"""
import argparse
import json
import sys
import urllib.error
import urllib.request


def call(url, token, payload, session_id=None, protocol_version=None):
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=body, method="POST")
    request.add_header("Content-Type", "application/json")
    request.add_header("Authorization", "Bearer %s" % token)
    request.add_header("Accept", "application/json, text/event-stream")
    if session_id:
        request.add_header("Mcp-Session-Id", session_id)
    if protocol_version:
        request.add_header("Mcp-Protocol-Version", protocol_version)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read().decode("utf-8")
            return response.status, dict(response.headers), (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8")
        try:
            parsed = json.loads(raw) if raw else None
        except ValueError:
            parsed = {"raw": raw}
        return error.code, dict(error.headers), parsed


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--protocol-version", default="2025-06-18")
    parser.add_argument("--tool")
    parser.add_argument("--arguments", default="{}")
    parser.add_argument("--pretty", action="store_true")
    args = parser.parse_args()
    out = {}
    status, headers, body = call(
        args.url,
        args.token,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": args.protocol_version,
                "clientInfo": {"name": "dataapi-python-client", "version": "1.0.0"},
                "capabilities": {},
            },
        },
    )
    out["initializeStatus"] = status
    out["protocolVersion"] = (body or {}).get("result", {}).get("protocolVersion")
    out["listChanged"] = (body or {}).get("result", {}).get("capabilities", {}).get("tools", {}).get("listChanged")
    session_id = headers.get("Mcp-Session-Id") or headers.get("mcp-session-id")
    out["sessionId"] = session_id
    status, _, body = call(
        args.url,
        args.token,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        session_id=session_id,
        protocol_version=out["protocolVersion"],
    )
    out["listStatus"] = status
    tools = (body or {}).get("result", {}).get("tools", [])
    out["toolNames"] = [tool.get("name") for tool in tools]
    if args.tool and args.tool in out["toolNames"]:
        status, _, body = call(
            args.url,
            args.token,
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": args.tool, "arguments": json.loads(args.arguments)},
            },
            session_id=session_id,
            protocol_version=out["protocolVersion"],
        )
        out["callStatus"] = status
        result = (body or {}).get("result", {})
        out["callIsError"] = result.get("isError")
        out["callStructured"] = result.get("structuredContent")
    json.dump(out, sys.stdout, indent=2 if args.pretty else None)
    sys.stdout.write("\n")
    return 0 if out["initializeStatus"] == 200 and out["listStatus"] == 200 else 1


if __name__ == "__main__":
    sys.exit(main())
