"""Verify one published read-only release with a real application on HTTP and MCP."""

import argparse
import json
import os
import time
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def exchange(url, token, method="GET", body=None, headers=None):
    req = Request(url, method=method, headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json",
        # MCP Streamable HTTP requires both; plain HTTP endpoints ignore it.
        "Accept": "application/json, text/event-stream", **(headers or {})
    }, data=None if body is None else json.dumps(body).encode())
    try:
        response = build_opener(NoRedirect()).open(req, timeout=30)
    except HTTPError as err:
        response = err
    with response:
        return response.status, json.load(response)


def smoke(control, data, candidate, api, env, version, app, expected, params, author_token, consumer_token, obo=None):
    control, data = control.rstrip("/"), data.rstrip("/")
    qs = urlencode({"apiId": api, "env": env, "version": version})
    status, release = exchange(control + "/api/v1/catalog/releases?" + qs, author_token)
    if status != 200 or release.get("contract", {}).get("sideEffect") != "read":
        raise ValueError("Select a published read-only release")
    contract = release["contract"]
    method = contract["api"]["method"].upper()
    query, body = {}, {}
    path = contract["api"]["path"].split("/")
    used = set()
    for i, part in enumerate(path):
        if part.startswith(":") or (part.startswith("{") and part.endswith("}")):
            name = part[1:] if part.startswith(":") else part[1:-1]
            path[i] = quote(str(params[name]), safe="")
            used.add(name)
    definitions = {p["name"]: p for p in contract.get("params") or []}
    for name, value in params.items():
        if name in used:
            continue
        if method in ("GET", "HEAD") or definitions.get(name, {}).get("source", "").upper() == "QUERY":
            query[name] = value if isinstance(value, str) else json.dumps(value, separators=(",", ":"))
        else:
            body[name] = value
    query.update(env=env, mode="smoke")
    target = f"{api}@{env}#v{version}"
    delegated = {"X-Delegated-User-Token": obo} if obo else {}
    status, http = exchange(data + "/svc" + "/".join(path) + "?" + urlencode(query), consumer_token,
                            method, body or None, {**delegated, "X-Bastion-Expected-Release": target,
                                                   "X-Bastion-Expected-Consumer": app})
    rpc_status, rpc = exchange(data + "/mcp?" + urlencode({"env": env}), consumer_token, "POST", {
        "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "bastion_invoke_api", "arguments": {
                "apiId": api, "params": params, "mode": "smoke", "expectedRelease": target, "expectedConsumer": app
            }}}, delegated)
    tool = rpc.get("result", {})
    mcp = tool.get("structuredContent", {})
    http_trace = http.get("meta", {}).get("traceId") or http.get("error", {}).get("traceId")
    mcp_trace = mcp.get("meta", {}).get("traceId") or tool.get("traceId")
    if not http_trace or not mcp_trace or http_trace == mcp_trace:
        raise RuntimeError(f"Missing distinct application traces (HTTP {status}, MCP transport {rpc_status})")
    evidence_url = control + "/api/v1/candidates/" + quote(candidate, safe="") + "/application-smoke"
    evidence = {"consumerId": app, "expectedFields": expected, "httpTraceId": http_trace, "mcpTraceId": mcp_trace}
    deadline = time.monotonic() + 8
    while True:
        code, report = exchange(evidence_url, author_token, "POST", evidence)
        if code != 404 or time.monotonic() >= deadline:
            break
        time.sleep(0.25)  # A separate data-plane process flushes traces asynchronously.
    if code != 200:
        raise RuntimeError(f"Evidence verification returned HTTP {code} for traces {http_trace} and {mcp_trace}")
    for channel, result in (("HTTP", http), ("MCP", mcp)):
        meta, rows = result.get("meta", {}), result.get("data")
        if ((meta.get("api"), meta.get("environment"), meta.get("release"), meta.get("consumerId"))
                != (api, env, version, app) or not rows or not all(set(row) == set(expected) for row in rows)):
            raise RuntimeError(f"{channel} application or field check failed for {app}, traces {http_trace} and {mcp_trace}")
    if not report["passed"]:
        raise RuntimeError(f"Recorded application checks failed for traces {http_trace} and {mcp_trace}")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("control", "data", "candidate", "api", "app", "fields"):
        parser.add_argument("--" + flag, required=True)
    parser.add_argument("--env", required=True, choices=("dev", "test", "prod"))
    parser.add_argument("--release", type=int, required=True)
    parser.add_argument("--params", default="{}")
    args = parser.parse_args()
    report = smoke(args.control, args.data, args.candidate, args.api, args.env, args.release, args.app,
                   [f.strip() for f in args.fields.split(",")], json.loads(args.params),
                   os.environ["BASTION_TOKEN"], os.environ["BASTION_CONSUMER_TOKEN"], os.getenv("BASTION_DELEGATED_TOKEN"))
    print(json.dumps(report, indent=2))
