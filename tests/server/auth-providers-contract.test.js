"use strict";

/**
 * Contract tests for the shared provider entry point and error model
 * (src/server/auth/providers/index.js, errors.js, shared.js).
 *
 * review-12 B / review-27 / review-34: an unknown provider type must never fall
 * back to a fake identity, all failures are stable classified errors, and no
 * credential may survive in an error object.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const {
  createIdentityProvider,
  describeProvider,
  identityKey,
  httpJson,
  toProviderError,
  AuthProviderError,
  ERROR_CODES,
  PROVIDER_TYPES
} = require("../../src/server/auth/providers");

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function serverUrl(server) {
  return "http://127.0.0.1:" + server.address().port + "/";
}

async function closeServer(server) {
  if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  await new Promise((resolve) => server.close(() => resolve()));
}

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthProviderError, `expected AuthProviderError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

describe("provider factory", () => {
  test("an unknown provider type is refused instead of faked", () => {
    assert.throws(() => createIdentityProvider({ providerId: "x", type: "saml" }), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider({ providerId: "x" }), assertCode(ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createIdentityProvider({ type: "ldap" }), assertCode(ERROR_CODES.CONFIG_INVALID));
  });

  test("a provider instance exposes its stable identity contract", () => {
    const provider = createIdentityProvider({
      providerId: "corp",
      type: "wecom",
      corpId: "ww",
      agentId: "1",
      corpSecret: "s",
      redirectUri: "https://studio.example/cb"
    });
    assert.equal(provider.id, "corp");
    assert.equal(provider.type, PROVIDER_TYPES.WECOM);
    assert.equal(provider.tenant, "ww");
    assert.equal(provider.externalIdType, "userid");
    assert.equal(typeof provider.authenticate, "function");
    assert.equal(typeof provider.fetchGroups, "function");
    assert.equal(typeof provider.isActive, "function");
  });

  test("no provider declares identity or role defaults", () => {
    for (const type of Object.values(PROVIDER_TYPES)) {
      const described = describeProvider(type);
      assert.equal(described.defaultRoles.length, 0);
      assert.equal(described.simulated, true);
      assert.equal(described.liveVerification, "pending");
      assert.equal(typeof described.protocolEvidence, "object");
    }
  });
});

describe("error model", () => {
  test("errors are stable, classified and retryability is explicit", () => {
    const error = new AuthProviderError(ERROR_CODES.UNAVAILABLE, "provider unreachable", {
      providerId: "feishu",
      providerType: "feishu",
      category: "network",
      retryable: true
    });
    assert.equal(error.code, "AUTH_PROVIDER_UNAVAILABLE");
    assert.equal(error.category, "network");
    assert.equal(error.retryable, true);
    assert.equal(error.providerId, "feishu");
    assert.deepEqual(Object.keys(ERROR_CODES).length > 10, true);
  });

  test("free-form details are dropped; only whitelisted primitives survive", () => {
    const error = new AuthProviderError(ERROR_CODES.PROTOCOL_ERROR, "upstream rejected the request", {
      providerId: "wecom",
      category: "protocol",
      details: {
        upstreamHint: "RAW_SECRET_SENTINEL corpsecret=corp-secret-value&code=xyz",
        note: "RAW_SECRET_SENTINEL",
        upstreamCode: 40029,
        httpStatus: 400
      }
    });
    assert.deepEqual(error.details, { upstreamCode: 40029, httpStatus: 400 });
    const serialized = JSON.stringify(error) + error.message;
    for (const secret of ["RAW_SECRET_SENTINEL", "corp-secret-value", "code=xyz"]) {
      assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
    }
  });

  test("toProviderError never carries the upstream message at all", () => {
    const error = toProviderError(new Error('RAW_SECRET_SENTINEL {"nested":{"deep":"RAW_SECRET_SENTINEL"}} password=hunter2'), {
      providerId: "ldap",
      providerType: "ldap"
    });
    const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
    assert.equal(serialized.includes("RAW_SECRET_SENTINEL"), false);
    assert.equal(serialized.includes("hunter2"), false);
    assert.deepEqual(error.details, {});
  });

  test("redaction also covers URLs with embedded credentials and bearer headers", () => {
    const { redactSecrets } = require("../../src/server/auth/providers");
    const text = redactSecrets(
      "bind ldap://svc:hunter2@ldap.corp.example:389 failed; Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload"
    );
    assert.equal(text.includes("hunter2"), false);
    assert.equal(text.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  });
});

describe("bounded HTTP calls", () => {
  test("a response whose body never completes hits the deadline", async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"code":0,');
      // Deliberately never end the response.
    });
    try {
      await assert.rejects(httpJson(globalThis.fetch, serverUrl(server), { timeoutMs: 150 }), (error) => {
        assert.equal(error.timeout, true);
        return true;
      });
    } finally {
      await closeServer(server);
    }
  });

  test("an oversized response body is refused instead of buffered", async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, padding: "x".repeat(5000) }));
    });
    try {
      await assert.rejects(httpJson(globalThis.fetch, serverUrl(server), { timeoutMs: 2000, maxBytes: 1000 }), (error) => {
        assert.equal(error.code, ERROR_CODES.PROTOCOL_ERROR);
        return true;
      });
    } finally {
      await closeServer(server);
    }
  });

  test("a connection destroyed mid-body fails instead of hanging", async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"code":0,"data":');
      setTimeout(() => res.socket.destroy(), 20);
    });
    try {
      await assert.rejects(httpJson(globalThis.fetch, serverUrl(server), { timeoutMs: 2000 }));
    } finally {
      await closeServer(server);
    }
  });

  test("a normal JSON response still parses", async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, ok: true }));
    });
    try {
      const result = await httpJson(globalThis.fetch, serverUrl(server), { timeoutMs: 2000 });
      assert.equal(result.ok, true);
      assert.deepEqual(result.json, { code: 0, ok: true });
    } finally {
      await closeServer(server);
    }
  });

  test("the deadline also covers a slow body read from an injected fetch", async () => {
    const slowFetch = async () => ({
      status: 200,
      ok: true,
      text: () => new Promise((resolve) => setTimeout(() => resolve('{"code":0}'), 120))
    });
    await assert.rejects(httpJson(slowFetch, "https://example.invalid/", { timeoutMs: 20 }), (error) => {
      assert.equal(error.timeout, true);
      return true;
    });
  });
});

describe("identity key", () => {
  test("identityKey is provider + tenant + immutable external id only", () => {
    const a = identityKey({ providerId: "p1", tenant: "t1", externalId: "id-1" });
    const b = identityKey({ providerId: "p1", tenant: "t1", externalId: "id-1", displayName: "other" });
    const c = identityKey({ providerId: "p1", tenant: "t2", externalId: "id-1" });
    const d = identityKey({ providerId: "p2", tenant: "t1", externalId: "id-1" });
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.notEqual(a, d);
  });

  test("identityKey refuses an identity without a stable id", () => {
    assert.throws(() => identityKey({ providerId: "p", tenant: "t" }), assertCode(ERROR_CODES.IDENTITY_ATTRIBUTE_MISSING));
  });
});
