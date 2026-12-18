"""Run an acceptance command against a fresh, isolated loopback demo."""

from contextlib import contextmanager
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


@contextmanager
def demo_server(binary):
    with tempfile.TemporaryDirectory(prefix="bastionsql-acceptance-") as temp:
        root = Path(temp)
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("BASTION_")}
        env["BASTION_CONFIG"] = str(root / "config.json")
        log = root / "demo.log"
        with log.open("wb") as output:
            demo = subprocess.Popen([str(binary), "demo", "--host", "127.0.0.1", "--port", "0"],
                                    cwd=root, env=env, stdout=output, stderr=subprocess.STDOUT)
            try:
                deadline = time.monotonic() + 45
                while time.monotonic() < deadline and demo.poll() is None:
                    match = re.search(rb"Demo Ready: (http://127\.0\.0\.1:\d+)", log.read_bytes())
                    if match:
                        env["BASTION_BASE_URL"] = match[1].decode("ascii")
                        yield root, env
                        break
                    time.sleep(0.1)
                else:
                    raise RuntimeError("loopback demo did not become ready")
            finally:
                if demo.poll() is None:
                    demo.terminate()
                try:
                    demo.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    demo.kill()
                    demo.wait()


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit("usage: demo_server.py BINARY COMMAND [ARGS ...]")
    with demo_server(Path(sys.argv[1]).resolve(strict=True)) as (_, env):
        raise SystemExit(subprocess.run(sys.argv[2:], env=env).returncode)
