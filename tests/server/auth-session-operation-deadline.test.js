"use strict";

/**
 * One public call = one total deadline (review-71).
 *
 * Each dependency step below is shorter than the configured operation timeout,
 * but the sequence is longer. The operation must fail at the original deadline
 * instead of resetting the budget per call, and the TIMEOUT must stay a TIMEOUT
 * rather than being swallowed into a store failure.
 *
 * The cumulative cases drive node:test's controlled clock (review-99): the
 * steps and the deadline are advanced explicitly, so "the budget is not reset"
 * is proven by the observed sequence instead of a 40-75 ms wall-clock window.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const {
  SESSION_ERROR_CODES,
  createSessionManager
} = require("../../src/server/auth/session");
const { createOAuthStateFlow, createCliConfirmationFlow, LOGIN_FLOW_CODES } = require("../../src/server/auth/login-flow");
const {
  createInMemoryOneTimeStore,
  createInMemorySessionRepository,
  createInMemoryUnitOfWork
} = require("../fixtures/auth/session/in-memory-store");

const KEY = Buffer.alloc(32, 7);
const OPERATION_TIMEOUT_MS = 40;
const STEP_MS = 25;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// setImmediate is never part of the mocked timer set, so it drains the pending
// microtasks between two explicit clock ticks.
const flushMicrotasks = async () => {
  for (let i = 0; i < 25; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function assertCode(code) {
  return (error) => {
    assert.equal(error.code, code);
    return true;
  };
}

// Record settlement as soon as it happens so a controlled-clock assertion can
// check "already over" without waiting on a promise that a buggy implementation
// would leave pending past the shared budget.
function captureOutcome(promise) {
  const outcome = { settled: null, promise: null };
  outcome.promise = promise.then(
    (value) => {
      outcome.settled = { settled: "resolved", value };
      return outcome.settled;
    },
    (error) => {
      outcome.settled = { settled: "rejected", code: error.code, phase: error.details && error.details.phase };
      return outcome.settled;
    }
  );
  return outcome;
}

function settledCode(outcome, label) {
  assert.ok(outcome.settled, label + ": the public call must already have settled");
  return outcome.settled.code;
}

describe("session manager total deadline", () => {
  test("three steps shorter than the deadline but longer together fail at the deadline", async (t) => {
    const base = createInMemorySessionRepository();
    const accounts = { async get() { return { id: "alice", status: "active", roles: ["reviewer"], team: "platform" }; } };
    const unitOfWork = createInMemoryUnitOfWork({ repository: base });
    const clock = { now: () => Date.now() };
    const fast = createSessionManager({
      repository: base,
      accounts,
      clock,
      unitOfWork,
      key: KEY,
      config: { idleTtlMs: 60_000, absoluteTtlMs: 120_000 }
    });
    const issued = await fast.issue({ accountId: "alice" });

    // Each dependency step lasts STEP_MS on the controlled clock and the whole
    // public call shares one OPERATION_TIMEOUT_MS budget. A per-step budget
    // would let every 25 ms step finish inside a fresh 40 ms allowance and the
    // ~75 ms sequence would succeed; a single absolute budget must already be a
    // TIMEOUT once the clock reaches 40 ms.
    const entered = [];
    const stepped = (name, fn) => async (...args) => {
      entered.push(name);
      await delay(STEP_MS);
      return fn(...args);
    };
    const slowRepository = {
      ...base,
      getByTokenHash: stepped("getByTokenHash", (hash) => base.getByTokenHash(hash)),
      getById: stepped("getById", (id) => base.getById(id))
    };
    const slowAccounts = { get: stepped("accounts.get", (id) => accounts.get(id)) };

    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const manager = createSessionManager({
      repository: slowRepository,
      accounts: slowAccounts,
      clock,
      unitOfWork,
      key: KEY,
      config: { idleTtlMs: 60_000, absoluteTtlMs: 120_000, operationTimeoutMs: OPERATION_TIMEOUT_MS }
    });

    const outcome = captureOutcome(manager.authenticate({ token: issued.token }));
    await flushMicrotasks();
    assert.deepEqual(entered, ["getByTokenHash"], "the first step must be the only one in flight");

    // t = 25 ms: the first step resolves inside the budget and the second starts.
    t.mock.timers.tick(STEP_MS);
    await flushMicrotasks();
    assert.deepEqual(entered, ["getByTokenHash", "accounts.get"]);

    // t = 40 ms: the one budget is spent while the second step is still in
    // flight. A budget reset per step would leave ~25 ms of a fresh allowance
    // and this call would still be pending here.
    t.mock.timers.tick(OPERATION_TIMEOUT_MS - STEP_MS);
    await flushMicrotasks();
    assert.equal(settledCode(outcome, "at the single budget"), SESSION_ERROR_CODES.TIMEOUT);
    assert.equal(outcome.settled.settled, "rejected");
    assert.equal(outcome.settled.phase, "deadline");

    // The final step never starts, so the deadline cut the sequence instead of
    // letting all steps run and only then reporting the operation as late.
    assert.deepEqual(entered, ["getByTokenHash", "accounts.get"]);

    // Late success must not be used: let the pending step (and any step that a
    // buggy implementation might start) resolve well after its own 25 ms, then
    // confirm the public result is still the original TIMEOUT.
    t.mock.timers.tick(50 * STEP_MS);
    await flushMicrotasks();
    assert.deepEqual(entered, ["getByTokenHash", "accounts.get"], "no step may start after the deadline");
    const late = await outcome.promise;
    assert.equal(late.settled, "rejected");
    assert.equal(late.code, SESSION_ERROR_CODES.TIMEOUT);
  });

  test("a TIMEOUT inside an account read stays a TIMEOUT", async () => {
    const base = createInMemorySessionRepository();
    const unitOfWork = createInMemoryUnitOfWork({ repository: base });
    const clock = { now: () => Date.now() };
    const fast = createSessionManager({
      repository: base,
      accounts: { async get() { return { id: "alice", status: "active", roles: [], team: null }; } },
      clock,
      unitOfWork,
      key: KEY,
      config: { idleTtlMs: 60_000, absoluteTtlMs: 120_000 }
    });
    const issued = await fast.issue({ accountId: "alice" });

    const manager = createSessionManager({
      repository: base,
      accounts: {
        async get() {
          await delay(5 * OPERATION_TIMEOUT_MS);
          return { id: "alice", status: "active", roles: [], team: null };
        }
      },
      clock,
      unitOfWork,
      key: KEY,
      config: { idleTtlMs: 60_000, absoluteTtlMs: 120_000, operationTimeoutMs: OPERATION_TIMEOUT_MS }
    });
    await assert.rejects(manager.authenticate({ token: issued.token }), assertCode(SESSION_ERROR_CODES.TIMEOUT));
  });

  test("a legitimate short operation still succeeds", async () => {
    const base = createInMemorySessionRepository();
    const unitOfWork = createInMemoryUnitOfWork({ repository: base });
    const manager = createSessionManager({
      repository: base,
      accounts: { async get() { return { id: "alice", status: "active", roles: ["reviewer"], team: "platform" }; } },
      clock: { now: () => Date.now() },
      unitOfWork,
      key: KEY,
      config: { idleTtlMs: 60_000, absoluteTtlMs: 120_000, operationTimeoutMs: OPERATION_TIMEOUT_MS }
    });
    const issued = await manager.issue({ accountId: "alice" });
    const actor = await manager.authenticate({ token: issued.token });
    assert.equal(actor.accountId, "alice");
  });
});

describe("flow total deadline", () => {
  test("cli start retries cannot multiply the operation budget", async (t) => {
    const store = createInMemoryOneTimeStore();
    let calls = 0;
    const slowStore = {
      ...store,
      async putBatch() {
        calls += 1;
        await delay(STEP_MS);
        return { created: false, reason: "exists", index: 1 };
      }
    };
    const flow = createCliConfirmationFlow({
      store: slowStore,
      clock: { now: () => Date.now() },
      key: KEY,
      sessions: { async resolve() { return null; }, async getActive() { return null; } },
      accounts: { async get() { return null; } },
      config: {
        requestTtlMs: 600_000,
        userCodeLength: 8,
        maxAttempts: 5,
        attemptWindowMs: 300_000,
        pollIntervalMs: 1000,
        maxPolls: 10,
        operationTimeoutMs: OPERATION_TIMEOUT_MS,
        userCodeRetries: 5
      }
    });

    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const outcome = captureOutcome(flow.start({ clientBinding: "cli-1" }));
    await flushMicrotasks();
    assert.equal(calls, 1);

    // t = 25 ms: the first attempt returns "exists" inside the shared budget.
    t.mock.timers.tick(STEP_MS);
    await flushMicrotasks();
    assert.equal(calls, 2, "the retry must consume the same budget instead of receiving a fresh one");

    // t = 40 ms: the shared budget ends mid-retry. A fresh budget per attempt
    // would keep looping through all five retries here.
    t.mock.timers.tick(OPERATION_TIMEOUT_MS - STEP_MS);
    await flushMicrotasks();
    assert.equal(settledCode(outcome, "at the shared budget"), LOGIN_FLOW_CODES.TIMEOUT);
    assert.equal(outcome.settled.settled, "rejected");

    t.mock.timers.tick(50 * STEP_MS);
    await flushMicrotasks();
    assert.equal(calls, 2, "no further attempt may start after the shared deadline");
    assert.equal((await outcome.promise).code, LOGIN_FLOW_CODES.TIMEOUT);
  });

  test("a permanently hanging dependency exits with a TIMEOUT", async () => {
    const store = createInMemoryOneTimeStore();
    const flow = createCliConfirmationFlow({
      store: {
        ...store,
        async get() {
          return new Promise(() => {});
        }
      },
      clock: { now: () => Date.now() },
      key: KEY,
      sessions: { async resolve() { return null; }, async getActive() { return null; } },
      accounts: { async get() { return null; } },
      config: {
        requestTtlMs: 600_000,
        userCodeLength: 8,
        maxAttempts: 5,
        attemptWindowMs: 300_000,
        pollIntervalMs: 1000,
        maxPolls: 10,
        operationTimeoutMs: OPERATION_TIMEOUT_MS
      }
    });
    const started = Date.now();
    await assert.rejects(
      flow.poll({ requestSecret: "unknown-secret", clientBinding: "cli-1" }),
      assertCode(LOGIN_FLOW_CODES.TIMEOUT)
    );
    assert.equal(Date.now() - started < 1_000, true);
  });

  test("oauth multi-step exchange cannot multiply the operation budget", async (t) => {
    const store = createInMemoryOneTimeStore();
    const flow = createOAuthStateFlow({
      store,
      clock: { now: () => Date.now() },
      key: KEY,
      sealer: null,
      config: {
        stateTtlMs: 300_000,
        codeTtlMs: 300_000,
        maxCodesPerProvider: 10,
        maxCodesTotal: 100,
        maxPendingStates: 100,
        redirectUri: "https://studio.example/callback",
        operationTimeoutMs: OPERATION_TIMEOUT_MS
      }
    });
    const begun = await flow.begin({ providerId: "feishu", tenant: "t", clientBinding: "b" });
    const entered = [];
    const slowStore = {
      ...store,
      async get(args) {
        entered.push("get");
        await delay(STEP_MS);
        return store.get(args);
      },
      async consume(args) {
        entered.push("consume");
        await delay(STEP_MS);
        return store.consume(args);
      }
    };
    const slowFlow = createOAuthStateFlow({
      store: slowStore,
      clock: { now: () => Date.now() },
      key: KEY,
      config: {
        stateTtlMs: 300_000,
        codeTtlMs: 300_000,
        maxCodesPerProvider: 10,
        maxCodesTotal: 100,
        maxPendingStates: 100,
        redirectUri: "https://studio.example/callback",
        operationTimeoutMs: OPERATION_TIMEOUT_MS
      }
    });

    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const outcome = captureOutcome(
      slowFlow.consume({ state: begun.state, providerId: "feishu", tenant: "t", redirectUri: "https://studio.example/callback", clientBinding: "b" })
    );
    await flushMicrotasks();
    assert.deepEqual(entered, ["get"]);

    // t = 25 ms: the state read resolves and the atomic consume starts.
    t.mock.timers.tick(STEP_MS);
    await flushMicrotasks();
    assert.deepEqual(entered, ["get", "consume"]);

    // t = 40 ms: the shared budget ends while the consume is in flight. A fresh
    // budget per store call would let this two-step exchange succeed here.
    t.mock.timers.tick(OPERATION_TIMEOUT_MS - STEP_MS);
    await flushMicrotasks();
    assert.equal(settledCode(outcome, "at the shared budget"), LOGIN_FLOW_CODES.TIMEOUT);
    assert.equal(outcome.settled.settled, "rejected");

    t.mock.timers.tick(50 * STEP_MS);
    await flushMicrotasks();
    assert.deepEqual(entered, ["get", "consume"], "no late read may start after the deadline");
    assert.equal((await outcome.promise).settled, "rejected");
    assert.equal((await outcome.promise).code, LOGIN_FLOW_CODES.TIMEOUT);
  });
});
