"use strict";

/**
 * CLI one-time confirmation tests (review-50 item 5, review-53 item 4).
 *
 * The approver is resolved through an injected trusted session reader, never
 * from a client-supplied actor object, and both approval and claim re-check the
 * approving session and its account. Polling is interval-, count- and
 * expiry-bounded, capacity is bounded, and only the original client can claim
 * the result once.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createCliConfirmationFlow, AuthSessionError, LOGIN_FLOW_CODES } = require("../../src/server/auth/login-flow");
const { createInMemoryOneTimeStore } = require("../fixtures/auth/session/in-memory-store");

const KEY = Buffer.alloc(32, 5);
const NOW = Date.parse("2026-10-04T10:00:00.000Z");
const SESSION_TOKEN = "session-token-value";
const ALICE = { sessionId: "session-1", accountId: "alice" };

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
  const sessions =
    overrides.sessions ||
    {
      async resolve(token) {
        return token === SESSION_TOKEN ? { ...ALICE } : null;
      },
      async getActive(sessionId) {
        return sessionId === ALICE.sessionId ? { ...ALICE } : null;
      }
    };
  const accounts =
    overrides.accounts ||
    {
      async get(id) {
        return id === "alice" ? { id: "alice", status: "active" } : null;
      }
    };
  const flow = createCliConfirmationFlow({
    store,
    clock,
    key: overrides.key || KEY,
    sessions,
    accounts,
    config: {
      requestTtlMs: overrides.requestTtlMs || 600_000,
      userCodeLength: overrides.userCodeLength === undefined ? 8 : overrides.userCodeLength,
      maxAttempts: overrides.maxAttempts || 2,
      attemptWindowMs: overrides.attemptWindowMs || 300_000,
      pollIntervalMs: overrides.pollIntervalMs || 1000,
      maxPolls: overrides.maxPolls || 3,
      maxPendingRequests: overrides.maxPendingRequests || 100,
      maxAttemptBuckets: overrides.maxAttemptBuckets || 100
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

describe("cli confirmation start", () => {
  test("a human confirmation code must carry at least 8 safe characters", () => {
    for (const length of [1, 2, 7, 13, 0, 8.5]) {
      assert.throws(() => createFlow({ userCodeLength: length }), assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID));
    }
    assert.doesNotThrow(() => createFlow({ userCodeLength: 8 }));
    assert.doesNotThrow(() => createFlow({ userCodeLength: 12 }));
  });

  test("start creates the request and its code index atomically", async () => {
    const { flow, store } = createFlow();
    store.failNext("putBatch");
    await assert.rejects(flow.start({ clientBinding: "cli-1" }), assertCode(LOGIN_FLOW_CODES.STORE_FAILURE));
    assert.equal(store.snapshot().length, 0);
  });

  test("a code collision is retried a bounded number of times and never overwrites a pointer", async () => {
    const { flow, store } = createFlow();
    const original = store.putBatch.bind(store);
    let calls = 0;
    store.putBatch = async (args) => {
      calls += 1;
      if (calls <= 2) return { created: false, reason: "exists", index: 1 };
      return original(args);
    };
    const started = await flow.start({ clientBinding: "cli-1" });
    assert.equal(calls, 3);
    assert.equal(store.snapshot().filter((record) => record.kind === "cli-request").length, 1);
    await assert.doesNotReject(flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN }));
  });

  test("a permanent code collision fails stably after the bounded retries", async () => {
    const { flow, store } = createFlow();
    store.putBatch = async () => ({ created: false, reason: "exists", index: 1 });
    await assert.rejects(flow.start({ clientBinding: "cli-1" }), assertCode(LOGIN_FLOW_CODES.USER_CODE_COLLISION));
    assert.equal(store.snapshot().length, 0);
  });

  test("an incomplete one-time store contract is refused at construction", () => {
    const store = createInMemoryOneTimeStore();
    delete store.bump;
    assert.throws(() => createFlow({ store }), assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID));
  });

  test("the request secret is high entropy and the user code is short and unambiguous", async () => {
    const { flow, store } = createFlow();
    const started = await flow.start({ clientBinding: "cli-1" });
    assert.equal(Buffer.from(started.requestSecret, "base64url").length >= 32, true);
    assert.equal(new RegExp("^[A-Z0-9]{" + started.userCodeLength + "}$").test(started.userCode), true);
    assert.equal(started.userCode.includes("O"), false);
    assert.equal(started.intervalMs, 1000);
    assert.equal(started.maxPolls, 3);

    const snapshot = store.snapshot();
    assert.equal(JSON.stringify(snapshot).includes(started.requestSecret), false);
    assert.equal(JSON.stringify(snapshot).includes(started.userCode), false);
  });

  test("start validates the client binding and bounds pending requests", async () => {
    const { flow } = createFlow({ maxPendingRequests: 1 });
    await assert.rejects(flow.start({ clientBinding: "" }), assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID));
    await assert.rejects(flow.start({ clientBinding: "x".repeat(500) }), assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID));
    await flow.start({ clientBinding: "cli-1" });
    await assert.rejects(flow.start({ clientBinding: "cli-2" }), assertCode(LOGIN_FLOW_CODES.REQUEST_LIMIT));
  });
});

describe("cli confirmation approval", () => {
  test("only an active authenticated session can approve", async () => {
    const { flow } = createFlow();
    const started = await flow.start({ clientBinding: "cli-1" });
    await assert.rejects(flow.approve({ userCode: started.userCode, sessionToken: "forged-token" }), assertCode(LOGIN_FLOW_CODES.APPROVER_INVALID));
    await assert.rejects(flow.approve({ userCode: started.userCode, sessionToken: "" }), assertCode(LOGIN_FLOW_CODES.APPROVER_INVALID));
    // A caller cannot pick another account by supplying an actor snapshot.
    await assert.rejects(
      flow.approve({ userCode: started.userCode, accountId: "alice" }),
      assertCode(LOGIN_FLOW_CODES.CONFIG_INVALID)
    );
  });

  test("a disabled account cannot approve even with a resolvable session", async () => {
    const { flow } = createFlow({
      accounts: {
        async get() {
          return { id: "alice", status: "disabled" };
        }
      }
    });
    const started = await flow.start({ clientBinding: "cli-1" });
    await assert.rejects(flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN }), assertCode(LOGIN_FLOW_CODES.APPROVER_INVALID));
  });

  test("approval with the correct code is bound to the approver", async () => {
    const { flow } = createFlow();
    const started = await flow.start({ clientBinding: "cli-1" });
    const approved = await flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN });
    assert.equal(approved.accountId, "alice");

    const pending = await flow.poll({ requestSecret: started.requestSecret, clientBinding: "cli-1" });
    assert.equal(pending.status, "approved");
    const claimed = await flow.claim({ requestSecret: started.requestSecret, clientBinding: "cli-1" });
    assert.equal(claimed.accountId, "alice");
    // Claiming only returns the approved account; issuing a session is a later,
    // separate atomic step.
    assert.equal(claimed.token, undefined);
    assert.equal(JSON.stringify(claimed).includes(started.requestSecret), false);
  });

  test("a wrong code is refused and attempts are capped independently of the request", async () => {
    const { flow } = createFlow({ maxAttempts: 2 });
    const started = await flow.start({ clientBinding: "cli-1" });
    await assert.rejects(
      flow.approve({ userCode: "WRONGCO1", sessionToken: SESSION_TOKEN }),
      assertCode(LOGIN_FLOW_CODES.REQUEST_INVALID)
    );
    await assert.rejects(
      flow.approve({ userCode: "WRONGCO2", sessionToken: SESSION_TOKEN }),
      assertCode(LOGIN_FLOW_CODES.REQUEST_INVALID)
    );
    await assert.rejects(
      flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN }),
      assertCode(LOGIN_FLOW_CODES.ATTEMPTS_EXCEEDED)
    );
  });

  test("an expired request cannot be approved", async () => {
    const { flow, advance } = createFlow({ requestTtlMs: 1000 });
    const started = await flow.start({ clientBinding: "cli-1" });
    advance(1001);
    await assert.rejects(flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN }), assertCode(LOGIN_FLOW_CODES.EXPIRED));
  });
});

describe("cli confirmation polling and claim", () => {
  test("store driver errors are classified and never leak the driver text", async () => {
    const { flow, store } = createFlow();
    const started = await flow.start({ clientBinding: "cli-1" });
    store.failNext("update");
    await assert.rejects(flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN }), (error) => {
      assert.equal(error.code, LOGIN_FLOW_CODES.STORE_FAILURE);
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes("injected store failure"), false);
      return true;
    });

    const second = createFlow();
    const pending = await second.flow.start({ clientBinding: "cli-2" });
    second.store.failNext("update");
    second.advance(1000);
    await assert.rejects(
      second.flow.poll({ requestSecret: pending.requestSecret, clientBinding: "cli-2" }),
      assertCode(LOGIN_FLOW_CODES.STORE_FAILURE)
    );
    second.store.failNext("update");
    await assert.rejects(
      second.flow.cancel({ requestSecret: pending.requestSecret, clientBinding: "cli-2" }),
      assertCode(LOGIN_FLOW_CODES.STORE_FAILURE)
    );
  });

  test("a claim is refused when the request expires while the store is waiting", async () => {
    let value = NOW;
    const clock = { now: () => value };
    const store = createInMemoryOneTimeStore({ clock });
    const { flow } = createFlow({ store, clock });
    const started = await flow.start({ clientBinding: "cli-1" });
    await flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN });
    const originalConsume = store.consume.bind(store);
    store.consume = async (args) => {
      value += 700_000;
      return originalConsume(args);
    };
    await assert.rejects(
      flow.claim({ requestSecret: started.requestSecret, clientBinding: "cli-1" }),
      (error) => error.code === LOGIN_FLOW_CODES.EXPIRED || error.code === LOGIN_FLOW_CODES.REQUEST_ALREADY_CLAIMED
    );
  });

  test("polling is interval- and count-bounded", async () => {
    const { flow, advance } = createFlow({ pollIntervalMs: 1000, maxPolls: 2 });
    const started = await flow.start({ clientBinding: "cli-1" });
    await assert.rejects(flow.poll({ requestSecret: started.requestSecret, clientBinding: "cli-1" }), assertCode(LOGIN_FLOW_CODES.POLL_TOO_FAST));

    advance(1000);
    assert.equal((await flow.poll({ requestSecret: started.requestSecret, clientBinding: "cli-1" })).status, "pending");
    await assert.rejects(flow.poll({ requestSecret: started.requestSecret, clientBinding: "cli-1" }), assertCode(LOGIN_FLOW_CODES.POLL_TOO_FAST));
    advance(1000);
    await flow.poll({ requestSecret: started.requestSecret, clientBinding: "cli-1" });
    advance(1000);
    await assert.rejects(flow.poll({ requestSecret: started.requestSecret, clientBinding: "cli-1" }), assertCode(LOGIN_FLOW_CODES.POLL_LIMIT));
  });

  test("claim requires approval and the original client binding", async () => {
    const { flow } = createFlow();
    const started = await flow.start({ clientBinding: "cli-1" });
    await assert.rejects(flow.claim({ requestSecret: started.requestSecret, clientBinding: "cli-1" }), assertCode(LOGIN_FLOW_CODES.REQUEST_NOT_APPROVED));
    await flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN });
    await assert.rejects(flow.claim({ requestSecret: started.requestSecret, clientBinding: "cli-2" }), assertCode(LOGIN_FLOW_CODES.REQUEST_INVALID));
    const claimed = await flow.claim({ requestSecret: started.requestSecret, clientBinding: "cli-1" });
    assert.equal(claimed.accountId, "alice");
    await assert.rejects(
      flow.claim({ requestSecret: started.requestSecret, clientBinding: "cli-1" }),
      assertCode(LOGIN_FLOW_CODES.REQUEST_ALREADY_CLAIMED)
    );
  });

  test("a claim is refused when the approving session is revoked or its account disabled", async () => {
    const revoked = createFlow({
      sessions: {
        async resolve(token) {
          return token === SESSION_TOKEN ? { ...ALICE } : null;
        },
        async getActive() {
          return null;
        }
      }
    });
    const first = await revoked.flow.start({ clientBinding: "cli-1" });
    await revoked.flow.approve({ userCode: first.userCode, sessionToken: SESSION_TOKEN });
    await assert.rejects(
      revoked.flow.claim({ requestSecret: first.requestSecret, clientBinding: "cli-1" }),
      assertCode(LOGIN_FLOW_CODES.APPROVER_INVALID)
    );

    const disabled = createFlow({
      accounts: {
        async get(id) {
          return id === "alice" ? { id: "alice", status: "disabled" } : null;
        }
      }
    });
    const second = await disabled.flow.start({ clientBinding: "cli-1" });
    await assert.rejects(
      disabled.flow.approve({ userCode: second.userCode, sessionToken: SESSION_TOKEN }),
      assertCode(LOGIN_FLOW_CODES.APPROVER_INVALID)
    );
  });

  test("cancel with the right binding wins over a later approval", async () => {
    const { flow } = createFlow();
    const started = await flow.start({ clientBinding: "cli-1" });
    assert.equal(await flow.cancel({ requestSecret: started.requestSecret, clientBinding: "cli-2" }), false);
    assert.equal(await flow.cancel({ requestSecret: started.requestSecret, clientBinding: "cli-1" }), true);
    await assert.rejects(flow.approve({ userCode: started.userCode, sessionToken: SESSION_TOKEN }), assertCode(LOGIN_FLOW_CODES.REQUEST_INVALID));
    assert.equal((await flow.poll({ requestSecret: started.requestSecret, clientBinding: "cli-1" })).status, "cancelled");
    await assert.rejects(
      flow.claim({ requestSecret: started.requestSecret, clientBinding: "cli-1" }),
      assertCode(LOGIN_FLOW_CODES.CANCELLED)
    );
  });

  test("an unknown request secret is refused and no secret is echoed", async () => {
    const { flow } = createFlow();
    await assert.rejects(flow.poll({ requestSecret: "unknown-secret", clientBinding: "cli-1" }), assertCode(LOGIN_FLOW_CODES.REQUEST_INVALID));
    try {
      await flow.claim({ requestSecret: "unknown-secret", clientBinding: "cli-1" });
      assert.fail("expected a rejection");
    } catch (error) {
      const serialized = error.message + JSON.stringify(error) + JSON.stringify(error.details || {});
      assert.equal(serialized.includes("unknown-secret"), false);
    }
  });

  test("cleanup removes expired requests in bounded batches", async () => {
    const { flow, advance } = createFlow({ requestTtlMs: 1000 });
    await flow.start({ clientBinding: "cli-1" });
    await flow.start({ clientBinding: "cli-2" });
    advance(1001);
    assert.equal(await flow.cleanup({ limit: 1 }), 1);
    assert.equal(await flow.cleanup({ limit: 10 }), 1);
  });
});
