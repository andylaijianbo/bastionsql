"""Minimal non-root HTTP worker for isolated BastionSQL Python transforms.

Deploy in a dedicated container without outbound network access and with a
read-only root filesystem (plus a small tmpfs at /tmp for ephemeral scripts).
"""

import hmac
import json
import os
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_SCRIPT_BYTES = 64 * 1024
MAX_OUTPUT_BYTES = 8 * 1024 * 1024
MAX_STDERR_BYTES = 4 * 1024
DEFAULT_TIMEOUT_MS = 3000
MAX_TIMEOUT_MS = 120000
DEFAULT_MEMORY_MB = 128
MAX_MEMORY_MB = 1024

SIDECAR_TOKEN = os.environ.get("SIDECAR_TOKEN", "").strip()

WORKER_BOOTSTRAP = r"""
import json, os, sys
try:
    import resource
    cpu = max(1, int(os.environ.get("BBS_CPU_SECONDS", "5")))
    mem = max(16, int(os.environ.get("BBS_MEMORY_MB", "128"))) * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 1))
    if hasattr(resource, "RLIMIT_AS"):
        resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
except Exception:
    pass
sys.setrecursionlimit(200)
payload = json.load(sys.stdin)
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    source = fh.read()
ns = {"__name__": "__bastionsql_transform__"}
exec(compile(source, "<bastionsql-transform>", "exec"), ns)
fn = ns.get("transform")
if not callable(fn):
    raise SystemExit("transform(payload) function is required")
result = fn(payload)
json.dump(result, sys.stdout, ensure_ascii=False, default=str)
"""


def _write_json(handler: BaseHTTPRequestHandler, status: int, body: bytes) -> None:
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def _write_error(handler: BaseHTTPRequestHandler, status: int, message: str) -> None:
    _write_json(handler, status, json.dumps({"error": message}).encode("utf-8"))


class TransformHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:  # noqa: A002
        return

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            _write_json(self, 200, b'{"ok":true}')
            return
        _write_error(self, 404, "not found")

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/v1/transform":
            _write_error(self, 404, "not found")
            return
        if SIDECAR_TOKEN:
            auth = self.headers.get("Authorization", "")
            expected = f"Bearer {SIDECAR_TOKEN}"
            if not hmac.compare_digest(auth, expected):
                _write_error(self, 401, "unauthorized")
                return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            _write_error(self, 400, "invalid Content-Length")
            return
        if length <= 0 or length > MAX_REQUEST_BYTES:
            _write_error(self, 400, "request body size out of bounds")
            return
        try:
            req = json.loads(self.rfile.read(length))
        except Exception:
            _write_error(self, 400, "invalid JSON request body")
            return
        if not isinstance(req, dict):
            _write_error(self, 400, "request body must be a JSON object")
            return

        script = req.get("script")
        if not isinstance(script, str) or not script.strip() or len(script.encode("utf-8")) > MAX_SCRIPT_BYTES:
            _write_error(self, 400, "script must be between 1 and 65536 bytes")
            return
        payload = req.get("payload")
        timeout_ms = req.get("timeoutMs", DEFAULT_TIMEOUT_MS)
        if not isinstance(timeout_ms, (int, float)) or timeout_ms <= 0:
            timeout_ms = DEFAULT_TIMEOUT_MS
        timeout_ms = min(int(timeout_ms), MAX_TIMEOUT_MS)
        memory_mb = req.get("memoryMB", DEFAULT_MEMORY_MB)
        if not isinstance(memory_mb, (int, float)) or memory_mb <= 0:
            memory_mb = DEFAULT_MEMORY_MB
        memory_mb = min(int(memory_mb), MAX_MEMORY_MB)

        timeout_s = max(0.1, timeout_ms / 1000.0)
        input_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        env = {
            "BBS_CPU_SECONDS": str(max(1, int(timeout_s) + 1)),
            "BBS_MEMORY_MB": str(memory_mb),
            "PYTHONIOENCODING": "utf-8",
            "PYTHONDONTWRITEBYTECODE": "1",
        }

        with tempfile.TemporaryDirectory(prefix="bastion-sidecar-") as tmpdir:
            script_path = os.path.join(tmpdir, "transform.py")
            with open(script_path, "w", encoding="utf-8") as fh:
                fh.write(script)
            os.chmod(script_path, 0o400)
            try:
                proc = subprocess.run(
                    [sys.executable, "-I", "-B", "-c", WORKER_BOOTSTRAP, script_path],
                    input=input_bytes,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    cwd=tmpdir,
                    env=env,
                    timeout=timeout_s + 2.0,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                _write_error(self, 504, f"python transform exceeded {timeout_ms}ms")
                return
            except Exception as exc:
                _write_error(self, 500, f"failed to spawn worker: {exc}")
                return

        if len(proc.stdout) > MAX_OUTPUT_BYTES:
            _write_error(self, 500, f"python transform output exceeds {MAX_OUTPUT_BYTES} bytes")
            return
        if proc.returncode != 0:
            detail = proc.stderr[:MAX_STDERR_BYTES].decode("utf-8", errors="replace").strip()
            _write_error(self, 500, detail or f"worker exited with status {proc.returncode}")
            return
        _write_json(self, 200, proc.stdout or b"[]")


def main() -> None:
    listen = os.environ.get("SIDECAR_LISTEN", "0.0.0.0:8080")
    host, _, port_str = listen.rpartition(":")
    host = host or "0.0.0.0"
    port = int(port_str or "8080")
    server = ThreadingHTTPServer((host, port), TransformHandler)
    server.serve_forever()


if __name__ == "__main__":
    main()
