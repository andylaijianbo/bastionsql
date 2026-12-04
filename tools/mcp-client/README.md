# Pinned official MCP client (TypeScript)

The official Model Context Protocol client, used as an independent standard
client in `tests/server/mcp-sdk-interop.test.js`. Separate from the project's
own `package.json`: the server implements MCP itself and must not depend on a
client SDK.

- Package: `@modelcontextprotocol/client`
- Exact version: `2.3.1`
- Install: `node tools/mcp-client/install.js` (`npm ci`, so the installed
  version is the audited version; `npm install` could rewrite the lock)
- Loaded by absolute path from the test, so the project's `node_modules` cannot
  stand in for it.

If it is missing the test fails with the install command instead of skipping: a
client that is not installed proves nothing about interoperability.

## Why it is here

The server must be connectable by the official clients, not just by the
repository's own client code. This is one of the two official implementations
(the other is `tools/mcp-python-client`, pinned by `requirements.txt`). Both use
modern protocol negotiation with an explicit version pin, so a server that only
speaks the legacy handshake fails here rather than in a customer's deployment.
