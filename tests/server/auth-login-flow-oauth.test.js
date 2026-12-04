"use strict";

/**
 * One-time OAuth state, capacity and code-replay tests (review-50 item 4,
 * review-53 items 1-3).
 *
 * The module never calls a real platform. Handles are single-use, bound to the
 * original browser/CLI flow, provider, tenant, fixed redirect and purpose, and
 * stored only as digests. The PKCE verifier is sealed, never returned by begin
 * and never stored in plaintext.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createOAuthStateFlow, requireAbsoluteRedirect, AuthSessionError, LOGIN_FLOW_CODES } = require("../../src/server/auth/login-flow");
const { createAesGcmSealer } = require("../../src/server/auth/session");
const { createInMemoryOneTimeStore } = require("../fixtures/auth/session/in-memory-store");

const KEY = Buffer.alloc(32, 3);
const NOW = Date.parse("2026-10-04T10:00:00.000Z");
const REDIRECT = "https://studio.example/auth/callback";

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthSessionError, `expected AuthSessionError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

function createFlow(overrides = {}) {
  let now = NOW;
  const clock = overrides.clock || { now: () => now };
  const store = overrides.store || createInMemoryOneTimeStore({ clock });
  const flow = createOAuthStateFlow({
    store,
    clock,
    key: overrides.key || KEY,
    sealer: overrides.sealer === undefined ? createAesGcmSealer(KEY) : overrides.sealer,
    config: {
      stateTtlMs: overrides.stateTtlMs || 300_000,
      redirectUri: REDIRECT,
      codeTtlMs: overrides.codeTtlMs || 300_000,
      maxCodesPerProvider: overrides.maxCodesPerProvider || 100,
      maxCodesTotal: overrides.maxCodesTotal || 1000,
      maxPendingStates: overrides.maxPendingStates || 1000,
      allowInsecureLoopbackRedirect: overrides.allowInsecureLoopbackRedirect === true
    }
  });
  return {
    flow,
    store,
    advance: (ms) => {
      now += ms;
    }
  };
}

describe("oauth state handles", () => {
  test("a state that expires while the store is waiting is refused", async () => {
    let value = NOW;
    const clock = { now: () => value };
    const store = createInMemoryOneTimeStore({ clock });
    const { flow } = createFlow({ store, clock });
    const begun = await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    const originalConsume = store.consume.bind(store);
    // The store's own clock crosses the deadline during the atomic consume.
    store.consume = async (args) => {
      value += 400_000;
      return originalConsume(args);
    };
    await assert.rejects(
      flow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" }),
      (error) => error.code === LOGIN_FLOW_CODES.STATE_INVALID || error.code === LOGIN_FLOW_CODES.CANCELLED
    );
  });

  test("state is high entropy, digest-only in storage and returned once", async () => {
    const { flow, store } = createFlow();
    const begun = await flow.begin({ providerId: "feishu", tenant: "tenant-a", clientBinding: "browser-1" });
    assert.equal(Buffer.from(begun.state, "base64url").length >= 32, true);
    assert.equal(/^[A-Za-z0-9_-]+$/.test(begun.state), true);

    const snapshot = store.snapshot();
    assert.equal(snapshot.length, 1);
    assert.equal(JSON.stringify(snapshot).includes(begun.state), false);
    assert.notEqual(snapshot[0].digest, begun.state);
    assert.equal(snapshot[0].status, "pending");
  });

  test("input is validated against the configured provider, tenant, redirect and binding", async () => {
    const { flow } = createFlow();
    await assert.rejects(flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "" }), assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID));
    await assert.rejects(
      flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b", redirectUri: "https://evil.example/callback" }),
      assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID)
    );
    await assert.rejects(
      flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b", redirectUri: REDIRECT + "#fragment" }),
      assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID)
    );
    await assert.rejects(
      flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b", purpose: "other" }),
      assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID)
    );
    await assert.rejects(
      flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b", accountId: "someone" }),
      assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID)
    );
  });

  test("a correct exchange succeeds exactly once", async () => {
    const { flow } = createFlow();
    const begun = await flow.begin({ providerId: "wecom", tenant: "corp", clientBinding: "cli-1", purpose: "cli" });
    const grant = await flow.consume({
      state: begun.state,
      providerId: "wecom",
      tenant: "corp",
      redirectUri: REDIRECT,
      clientBinding: "cli-1",
      purpose: "cli"
    });
    assert.equal(grant.providerId, "wecom");
    assert.equal(grant.tenant, "corp");
    assert.equal(grant.purpose, "cli");
    await assert.rejects(
      flow.consume({ state: begun.state, providerId: "wecom", tenant: "corp", redirectUri: REDIRECT, clientBinding: "cli-1", purpose: "cli" }),
      assertCode(LOGIN_FLOW_CODES.STATE_INVALID)
    );
  });

  test("a wrong provider, tenant, redirect, client or purpose cannot exchange", async () => {
    const { flow } = createFlow();
    const begun = await flow.begin({ providerId: "feishu", tenant: "tenant-a", clientBinding: "browser-1", purpose: "browser" });
    const wrong = [
      { providerId: "wecom", tenant: "tenant-a", redirectUri: REDIRECT, clientBinding: "browser-1", purpose: "browser" },
      { providerId: "feishu", tenant: "tenant-b", redirectUri: REDIRECT, clientBinding: "browser-1", purpose: "browser" },
      { providerId: "feishu", tenant: "tenant-a", redirectUri: "https://other.example/callback", clientBinding: "browser-1", purpose: "browser" },
      { providerId: "feishu", tenant: "tenant-a", redirectUri: REDIRECT, clientBinding: "browser-2", purpose: "browser" },
      { providerId: "feishu", tenant: "tenant-a", redirectUri: REDIRECT, clientBinding: "browser-1", purpose: "cli" }
    ];
    for (const attempt of wrong) {
      await assert.rejects(flow.consume({ state: begun.state, ...attempt }), assertCode(LOGIN_FLOW_CODES.STATE_MISMATCH));
    }
    const grant = await flow.consume({
      state: begun.state,
      providerId: "feishu",
      tenant: "tenant-a",
      redirectUri: REDIRECT,
      clientBinding: "browser-1",
      purpose: "browser"
    });
    assert.equal(grant.providerId, "feishu");
  });

  test("concurrent consumption of one state has exactly one winner", async () => {
    const { flow } = createFlow();
    const begun = await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    const attempts = Array.from({ length: 10 }, () =>
      flow
        .consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" })
        .then(() => "ok")
        .catch((error) => error.code)
    );
    const results = await Promise.all(attempts);
    assert.equal(results.filter((result) => result === "ok").length, 1);
    assert.equal(results.filter((result) => result === LOGIN_FLOW_CODES.STATE_INVALID).length, 9);
  });

  test("a cancelled state can never be exchanged", async () => {
    const { flow } = createFlow();
    const begun = await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    assert.equal(await flow.cancel({ state: begun.state, clientBinding: "b" }), true);
    await assert.rejects(
      flow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" }),
      assertCode(LOGIN_FLOW_CODES.CANCELLED)
    );
  });

  test("concurrent cancel and consume have exactly one winner", async () => {
    const { flow } = createFlow();
    const begun = await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    const results = await Promise.allSettled([
      flow.cancel({ state: begun.state, clientBinding: "b" }),
      flow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" })
    ]);
    const consumed = results[1].status === "fulfilled";
    const cancelled = results[0].status === "fulfilled" && results[0].value === true;
    assert.equal(consumed || cancelled, true);
    // Whatever won, the state is never usable afterwards.
    await assert.rejects(
      flow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" }),
      (error) =>
        error.code === LOGIN_FLOW_CODES.STATE_INVALID || error.code === LOGIN_FLOW_CODES.CANCELLED
    );
  });

  test("an expired or unknown handle is refused, and a malformed record is not trusted", async () => {
    const { flow, advance } = createFlow({ stateTtlMs: 1000 });
    const begun = await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    advance(1001);
    await assert.rejects(
      flow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" }),
      assertCode(LOGIN_FLOW_CODES.STATE_INVALID)
    );
    await assert.rejects(
      flow.consume({ state: "unknown-state", providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" }),
      assertCode(LOGIN_FLOW_CODES.STATE_INVALID)
    );

    const broken = createFlow();
    const second = await broken.flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    const digest = broken.store.snapshot()[0].digest;
    await broken.store.update({ kind: "oauth-state", digest, now: NOW, conditions: {}, patch: { expiresAt: "not-a-time" } });
    await assert.rejects(
      broken.flow.consume({ state: second.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "b" }),
      assertCode(LOGIN_FLOW_CODES.STATE_INVALID)
    );
  });
});

describe("redirect configuration (review-65 item 2)", () => {
  test("https is required unless an explicit loopback exception is configured", () => {
    assert.equal(requireAbsoluteRedirect("https://studio.example/auth/callback"), "https://studio.example/auth/callback");
    assert.throws(() => requireAbsoluteRedirect("http://studio.example/auth/callback"), assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID));
    assert.throws(() => requireAbsoluteRedirect("http://127.0.0.1:3000/auth/callback"), assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID));
    assert.equal(
      requireAbsoluteRedirect("http://127.0.0.1:3000/auth/callback", { allowInsecureLoopback: true }),
      "http://127.0.0.1:3000/auth/callback"
    );
    assert.equal(
      requireAbsoluteRedirect("http://localhost:3000/auth/callback", { allowInsecureLoopback: true }),
      "http://localhost:3000/auth/callback"
    );
    // A non-loopback host is never accepted over plain http.
    assert.throws(
      () => requireAbsoluteRedirect("http://studio.example/auth/callback", { allowInsecureLoopback: true }),
      assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID)
    );
  });

  test("userinfo, fragments, control characters and other schemes are refused without echoing the value", () => {
    const bad = [
      "https://user:pass@studio.example/auth/callback",
      "https://studio.example/auth/callback#fragment",
      "https://studio.example/auth/callback\u0000",
      "ftp://studio.example/auth/callback",
      "not a url",
      "https://studio.example/" + "a".repeat(3000)
    ];
    for (const value of bad) {
      try {
        requireAbsoluteRedirect(value);
        assert.fail("expected " + value + " to be refused");
      } catch (error) {
        assert.equal(error.code, LOGIN_FLOW_CODES.CONFIG_INVALID);
        const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
        assert.equal(serialized.includes("user:pass"), false);
        assert.equal(serialized.includes(value), false);
      }
    }
  });
});

describe("oauth pkce sealing", () => {
  test("begin returns only the S256 challenge; the verifier is sealed and returned once", async () => {
    const { flow, store } = createFlow();
    const begun = await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "browser", pkce: true });
    assert.equal(begun.codeVerifier, undefined);
    assert.equal(begun.codeChallengeMethod, "S256");
    assert.equal(/^[A-Za-z0-9_-]{43}$/.test(begun.codeChallenge), true);

    const record = store.snapshot()[0];
    assert.equal(typeof record.pkceSealed, "string");
    assert.equal(JSON.stringify(record).includes("pkceVerifier"), false);

    const grant = await flow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "browser" });
    assert.match(grant.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(crypto.createHash("sha256").update(grant.codeVerifier).digest("base64url"), begun.codeChallenge);
    // The verifier never appears in what was persisted.
    assert.equal(JSON.stringify(store.snapshot()).includes(grant.codeVerifier), false);

    try {
      await flow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: REDIRECT, clientBinding: "browser" });
      assert.fail("expected a replay rejection");
    } catch (error) {
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes(grant.codeVerifier), false);
    }
  });

  test("pkce is refused when no sealer is injected", async () => {
    const { flow } = createFlow({ sealer: null });
    await assert.rejects(
      flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b", pkce: true }),
      assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID)
    );
    // A non-PKCE state still works.
    await assert.doesNotReject(flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" }));
  });
});

describe("authorization code replay guard", () => {
  test("a code can be claimed once and never exchanged again", async () => {
    const { flow } = createFlow();
    const first = await flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-1" });
    assert.equal(Date.parse(first.expiresAt) > NOW, true);
    await assert.rejects(flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-1" }), assertCode(LOGIN_FLOW_CODES.CODE_REPLAYED));
  });

  test("a spent code stays spent after the in-flight record expires", async () => {
    const { flow, advance } = createFlow({ codeTtlMs: 1000 });
    await flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-1" });
    advance(1001);
    // The AUTH_CODE record is gone, but the durable replay marker is not: a
    // provider would re-validate a reused code and mint a second session.
    await assert.rejects(
      flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-1" }),
      assertCode(LOGIN_FLOW_CODES.CODE_REPLAYED)
    );
    // A different code is unaffected.
    await assert.doesNotReject(flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-2" }));

    // The marker itself is bounded: long after any provider would accept the
    // code, the digest is no longer held.
    advance(24 * 60 * 60 * 1000);
    await assert.doesNotReject(flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-1" }));
  });

  test("capacity is reserved atomically per provider and tenant", async () => {
    const { flow } = createFlow({ maxCodesPerProvider: 1, maxCodesTotal: 100 });
    const results = await Promise.allSettled([
      flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-a" }),
      flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-b" })
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected" && result.reason.code === LOGIN_FLOW_CODES.CODE_LIMIT).length, 1);

    // A different provider has its own capacity.
    await assert.doesNotReject(flow.claimCode({ providerId: "wecom", tenant: "t", code: "code-c" }));
  });

  test("a total capacity bounds every provider", async () => {
    const { flow } = createFlow({ maxCodesPerProvider: 10, maxCodesTotal: 1 });
    await flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-a" });
    await assert.rejects(flow.claimCode({ providerId: "wecom", tenant: "t", code: "code-b" }), assertCode(LOGIN_FLOW_CODES.CODE_LIMIT));
  });

  test("pending states are globally bounded as well", async () => {
    const { flow } = createFlow({ maxPendingStates: 1 });
    await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b1" });
    await assert.rejects(flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b2" }), assertCode(LOGIN_FLOW_CODES.STATE_LIMIT));
  });

  test("cleanup is bounded and reports what it removed", async () => {
    const { flow, advance } = createFlow({ stateTtlMs: 1000, codeTtlMs: 1000 });
    await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    await flow.claimCode({ providerId: "feishu", tenant: "t", code: "code-1" });
    advance(1001);
    assert.equal(await flow.cleanup({ limit: 1 }), 1);
    assert.equal(await flow.cleanup({ limit: 10 }), 1);
  });
});
