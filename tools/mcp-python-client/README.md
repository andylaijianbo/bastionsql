# Pinned official MCP client (Python)

The official Model Context Protocol Python SDK, used as the second independent
standard client in `tests/server/mcp-python-sdk-interop.test.js`. A second
implementation matters because the two official SDKs are written separately from
the specification: agreement between them is evidence, whereas a repository's
own client agreeing with itself is not.

- Package: `mcp`
- Exact version: `2.3.0` (pinned in `requirements.txt`)
- Install: create this directory's own virtual environment and install the pin
  into it; nothing is installed globally and nothing enters the project's
  dependencies:

```bash
python -m venv tools/mcp-python-client/.venv
tools/mcp-python-client/.venv/bin/pip install -r tools/mcp-python-client/requirements.txt
```

On Windows the interpreter is `tools/mcp-python-client/.venv/Scripts/python.exe`.

- `client.py` is the scenario driver: it negotiates with `mode='auto'` (which
  probes `server/discover` before any handshake), lists and calls tools, opens a
  subscription and observes a real change, then closes the subscription and the
  connection. It prints one JSON object on stdout.

If the virtual environment is missing the test fails with the install command
instead of skipping: an uninstalled client proves nothing about interop.

## CI

The `unit` job creates the virtual environment and installs the pin
(`actions/setup-python@v5`, Python 3.12) before running the suite.
