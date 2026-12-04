"use strict";

// Session cookies are ambient credentials: a browser attaches them without the
// caller naming a credential. They are therefore accepted only over a transport
// that is confidential, or from a proxy the operator explicitly trusts. This
// suite proves the plaintext refusal, the trusted-proxy exception, and that a
// direct TLS listener still works.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

process.env.NODE_ENV = "test";
process.env.DATAAPI_SECRET_KEY = "test_secret_key_strictly_32_bytes_value";
process.env.DATAAPI_PARAM_HASH_KEY = "test_param_hash_key_strictly_32_bytes";

const { createStudioServer } = require("../../src/server");
const { ROLES } = require("../../src/kernel/roles");
const { createSelfSignedCert } = require("../helpers/self-signed-cert");

async function withServer(options, run) {
  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    ...options
  });
  const running = await server.listen(0);
  try {
    await server.identity.createAccount({ id: "session-user", name: "Session User", roles: [ROLES.PLATFORM_ADMIN] });
    const issued = await server.auth.sessionManager.issue({ accountId: "session-user" });
    return await run({ server, running, issued, cookie: `dataapi_session=${issued.token}` });
  } finally {
    await server.close();
  }
}

async function get(url, headers, options = {}) {
  const res = await fetch(url, { headers, ...options });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* a non-JSON error body is still a result */
  }
  return { status: res.status, body, text };
}

test("a session cookie over plaintext is refused unless the cookie policy explicitly allows local development", async () => {
  await withServer({}, async ({ running, cookie }) => {
    const read = await get(`${running.url}/manage/auth/session`, { Cookie: cookie });
    assert.equal(read.status, 403);
    assert.equal(read.body.code, "SQLAPI_FORBIDDEN");
    assert.match(read.body.message, /HTTPS|trusted TLS-terminating proxy/);
  });
});

test("a spoofed X-Forwarded-Proto from an untrusted peer does not make a plaintext cookie acceptable", async () => {
  await withServer({}, async ({ running, cookie }) => {
    const read = await get(`${running.url}/manage/auth/session`, {
      Cookie: cookie,
      "X-Forwarded-Proto": "https"
    });
    assert.equal(read.status, 403);
  });
});

test("trustProxy trusts the loopback proxy's X-Forwarded-Proto assertion", async () => {
  await withServer({ config: { trustProxy: true } }, async ({ running, cookie }) => {
    const read = await get(`${running.url}/manage/auth/session`, {
      Cookie: cookie,
      "X-Forwarded-Proto": "https"
    });
    assert.equal(read.status, 200);
    assert.equal(read.body.id, "session-user");
  });
});

test("an explicitly named trusted proxy CIDR is accepted, and a plaintext assertion from it without https is not", async () => {
  await withServer({ config: { trustedProxies: ["127.0.0.1/32"] } }, async ({ running, cookie }) => {
    const withoutProto = await get(`${running.url}/manage/auth/session`, { Cookie: cookie });
    assert.equal(withoutProto.status, 403);

    const overTlsProxy = await get(`${running.url}/manage/auth/session`, {
      Cookie: cookie,
      "X-Forwarded-Proto": "https"
    });
    assert.equal(overTlsProxy.status, 200);
    assert.equal(overTlsProxy.body.id, "session-user");
  });
});

test("the explicit local-development cookie policy remains a loopback-only exception", async () => {
  await withServer(
    {
      config: {
        session: {
          secure: false,
          allowInsecureLoopback: true,
          devLoopbackHosts: ["127.0.0.1", "localhost"]
        }
      }
    },
    async ({ running, cookie }) => {
      const read = await get(`${running.url}/manage/auth/session`, { Cookie: cookie });
      assert.equal(read.status, 200);
      assert.equal(read.body.id, "session-user");
    }
  );
});

test("a direct TLS listener accepts the session cookie without a proxy", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dataapi-cookie-tls-"));
  const { cert, key } = createSelfSignedCert();
  const certPath = path.join(tmp, "cert.pem");
  const keyPath = path.join(tmp, "key.pem");
  fs.writeFileSync(certPath, cert);
  fs.writeFileSync(keyPath, key);

  const server = createStudioServer({
    ephemeral: true,
    allowedHosts: ["127.0.0.1", "localhost"],
    config: { listen: { tls: { cert: certPath, key: keyPath } } }
  });
  const running = await server.listen(0, "127.0.0.1");
  try {
    await server.identity.createAccount({ id: "session-user", name: "Session User", roles: [ROLES.PLATFORM_ADMIN] });
    const issued = await server.auth.sessionManager.issue({ accountId: "session-user" });
    const result = await new Promise((resolve, reject) => {
      const req = https.get(
        `${running.url}/manage/auth/session`,
        { rejectUnauthorized: false, headers: { Cookie: `dataapi_session=${issued.token}` } },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        }
      );
      req.on("error", reject);
    });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.body).id, "session-user");
  } finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
