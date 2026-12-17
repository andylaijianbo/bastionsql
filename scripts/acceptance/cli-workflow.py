"""Exercise the packaged CLI against its loopback demo. Requires Python 3 only."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from application_smoke import smoke


PUBLIC_DEMO_CREDENTIALS = {
    "author": ("BASTION_TOKEN", "bsql_a_demo_author_01"),
    "admin": ("BASTION_TOKEN", "bsql_a_demo_admin_01"),
    "reviewer": ("BASTION_TOKEN", "bsql_a_demo_reviewer_01"),
    "reader": ("BASTION_CONSUMER_TOKEN", "bsql_c_demo_orders_reader_01"),
    "assistant": ("BASTION_CONSUMER_TOKEN", "bsql_c_demo_ai_assistant_01"),
}


def workflow(binary, project, env, server):
    def cli(*args, actor=None, status=0, structured=True):
        cmd_env = env.copy()
        if actor:
            key, value = PUBLIC_DEMO_CREDENTIALS[actor]
            cmd_env[key] = value
        command = [str(binary), *args]
        if structured:
            command.extend(["--output", "json"])
        result = subprocess.run(command, cwd=project, env=cmd_env, capture_output=True,
                                text=True, encoding="utf-8", timeout=45)
        if result.returncode != status:
            raise RuntimeError(f"{' '.join(args)}: expected exit {status}, got "
                               f"{result.returncode}\n{result.stderr}\n{result.stdout[:2000]}")
        if structured and result.stdout.strip():
            return json.loads(result.stdout)
        return result.stdout

    cli("init", ".", structured=False)
    cli("context", "set", "demo", "--control-server", server, "--data-server", server,
        "--environment", "prod", structured=False)
    cli("context", "use", "demo", structured=False)
    api = "starter-orders"
    file = project / "apis" / "orders.yaml"
    good = file.read_text(encoding="utf-8")
    second = good.replace(api, "second-orders").replace("/starter/orders", "/second/orders")
    (file.parent / "second.yaml").write_text(second, encoding="utf-8")
    assert len(cli("project", "lint")["items"]) == 4
    plan = cli("project", "plan", "--exit-code", actor="admin", status=2)
    assert plan["environment"] == "prod" and plan["context"] == "demo"
    cli("project", "apply", actor="admin")
    assert all(i["status"] == "UNCHANGED" for i in
               cli("project", "plan", "--exit-code", actor="admin")["items"])
    assert all(i["status"] == "UNCHANGED" for i in cli("project", "apply", actor="admin")["items"])

    def catalog(env_name):
        items = cli("catalog", "ls", "--env", env_name, actor="author")["items"]
        assert all(i["environment"] == env_name for i in items)
        return {i["id"]: i["activeReleaseNo"] for i in items}

    assert catalog("dev") == catalog("prod") and "commerce-orders" in catalog("prod")
    file.write_text(good.replace("expectMinRows: 1", "expectMinRows: 999"), encoding="utf-8")
    cli("api", "apply", "-f", str(file), actor="author")
    bad = cli("api", "propose", api, actor="author")["candidate"]["id"]
    failed = cli("review", "acceptance", bad, actor="author", status=1)["acceptance"]
    assert failed["passed"] is False and len(failed["cases"]) == 1
    cli("review", "approve", bad, actor="reviewer")
    cli("review", "activate", bad, actor="reviewer", status=1)
    assert api not in catalog("prod")

    file.write_text(good, encoding="utf-8")
    cli("api", "apply", "-f", str(file), actor="author")
    debug = cli("api", "debug", api, "--env", "prod", actor="author")
    proposed = cli("api", "propose", api, actor="author")
    candidate = proposed["candidate"]
    assert proposed["source"] == debug["source"] == "draft"
    assert candidate["definitionHash"] == debug["definitionHash"] and debug["meta"]["rowCount"] > 0
    assert len(json.loads(candidate["acceptanceCasesJson"])) == 1
    case = cli("review", "acceptance", candidate["id"], actor="author")["acceptance"]["cases"][0]
    assert case["passed"] and case["httpOk"] and case["mcpOk"]
    cli("review", "approve", candidate["id"], actor="reviewer")
    release = cli("review", "activate", candidate["id"], actor="reviewer")
    assert release["definitionHash"] == candidate["definitionHash"]
    assert catalog("prod")[api] == 1 and api not in catalog("dev")
    assert cli("api", "diff", "-f", str(file), "--exit-code", actor="author")["driftCount"] == 0

    assert api not in {a["apiId"] for a in cli("discover", actor="reader")["apis"]}
    cli("call", api, actor="reader", status=1)
    for actor, consumer, fields in (("reader", "demo-orders-reader", "id,status"),
                                    ("assistant", "demo-ai-assistant", "id,order_no")):
        cli("consumer", "binding", "create", "--consumer", consumer, "--api", api,
            "--env", "prod", "--fields", fields, actor="admin")
        allowed = set(fields.split(","))
        assert api in {a["apiId"] for a in cli("discover", actor=actor)["apis"]}
        assert {f["name"] for f in cli("describe", api, actor=actor)["effectiveFields"]} == allowed
        result = cli("call", api, "--params", '{"status":"paid"}', actor=actor)
        assert result["data"] and all(set(row) == allowed for row in result["data"])
        traces = cli("trace", "get", result["meta"]["traceId"], actor="reviewer")["items"]
        assert any(t["apiId"] == api and t["consumerId"] == consumer and t["releaseNo"] == 1
                   and t["environment"] == "prod" and t["outcome"] == "allow" for t in traces)
        report = smoke(server, server, candidate["id"], api, "prod", 1, consumer, sorted(allowed),
                       {"status": "paid"}, PUBLIC_DEMO_CREDENTIALS["reviewer"][1], PUBLIC_DEMO_CREDENTIALS[actor][1])
        assert report["http"]["passed"] and report["mcp"]["passed"]
    evidence = cli("review", "impact", candidate["id"], actor="reviewer")["applicationSmoke"]
    assert {check["consumerId"] for check in evidence if check["passed"]} == {"demo-orders-reader", "demo-ai-assistant"}

    changed = good.replace("  path: /starter/orders", "  deprecated: true\n  path: /starter/orders")
    file.write_text(changed, encoding="utf-8")
    diff = cli("api", "diff", "-f", str(file), "--exit-code", actor="author", status=2)
    assert "api.deprecated" in diff["items"][0]["changes"]
    cli("api", "diff", "-f", "missing.yaml", "--exit-code", actor="author", status=1)
    changed = changed.replace("required: false", "required: true").replace("permission: Masked", "permission: Allowed")
    changed = changed.replace("    mask: email\n", "")
    file.write_text(changed, encoding="utf-8")
    proposal = cli("api", "propose", api, "-f", str(file), actor="author")
    assert proposal["source"] == "file"
    impact = cli("review", "impact", proposal["candidate"]["id"], actor="reviewer")
    assert "PARAMETER_NOW_REQUIRED" in {x["code"] for x in impact["compatibility"]}
    assert "FIELD_ACCESS_WIDENED" in {x["code"] for x in impact["permissions"]}
    assert {"demo-orders-reader", "demo-ai-assistant"} <= set(impact["observedConsumers"])
    assert all(x["field"] != "customer_email" for b in impact["bindings"]
               for x in b["changes"] if x.get("field"))

    file.write_text(good.replace(" FROM orders WHERE ", " FROM orders WHERE 1=0 AND "), encoding="utf-8")
    cli("api", "apply", "-f", str(file), actor="author")
    assert cli("api", "debug", api, actor="author")["meta"]["rowCount"] == 0
    assert cli("api", "debug", api, "--release", "1", actor="author")["meta"]["rowCount"] > 0
    print("PASS: project apply, failed and successful acceptance, independent release, "
          "environment catalog, drift exit codes, two consumer projections, impact and trace")


def main():
    binary = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="bastionsql-cli-") as temp:
        root = Path(temp)
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("BASTION_")}
        env["BASTION_CONFIG"] = str(root / "config.json")
        project = root / "project"
        project.mkdir()
        log = root / "demo.log"
        with log.open("wb") as output:
            demo = subprocess.Popen([str(binary), "demo", "--host", "127.0.0.1", "--port", "0"],
                                    cwd=root, env=env, stdout=output, stderr=subprocess.STDOUT)
            try:
                deadline = time.monotonic() + 45
                while time.monotonic() < deadline and demo.poll() is None:
                    match = re.search(rb"Demo Ready: (http://127\.0\.0\.1:\d+)", log.read_bytes())
                    if match:
                        workflow(binary, project, env, match[1].decode("ascii"))
                        break
                    time.sleep(0.1)
                else:
                    raise RuntimeError("loopback demo did not become ready")
            finally:
                demo.kill()
                demo.wait(timeout=15)


if __name__ == "__main__":
    main()
