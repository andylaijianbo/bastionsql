"use strict";

/**
 * Session manager contract tests (review-50 items 1-2, review-53 items 5-7).
 *
 * The manager only sees injected collaborators: a session repository, an
 * atomic work unit (session row + audit together), a current-account reader, a
 * clock and a key. The in-memory fixtures model one atomic statement per call.
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { AuthSessionError, SESSION_ERROR_CODES, createSessionManager } = require("../../src/server/auth/session");
const { createInMemorySessionRepository, createInMemoryUnitOfWork } = require("../fixtures/auth/session/in-memory-store");

const KEY = Buffer.alloc(32, 7);
const NOW = Date.parse("2026-10-04T10:00:00.000Z");

function assertCode(code) {
  return (error) => {
    assert.ok(error instanceof AuthSessionError, `expected AuthSessionError, got ${error && error.name}`);
    assert.equal(error.code, code);
    return true;
  };
}

function createHarness(overrides = {}) {
  const repository = overrides.repository || createInMemorySessionRepository();
  const accounts = new Map(
    overrides.accounts || [["alice", { id: "alice", status: "active", roles: ["reviewer"], team: "platform" }]]
  );
  const clock = overrides.clock || { now: () => NOW };
  const unitOfWork = overrides.unitOfWork || createInMemoryUnitOfWork({ repository, audit: overrides.audit });
  const manager = createSessionManager({
    repository,
    accounts: {
      async get(id) {
        return accounts.get(id) || null;
      }
    },
    clock,
    unitOfWork,
    key: overrides.key || KEY,
    config: overrides.config || { idleTtlMs: 8 * 60 * 60 * 1000, absoluteTtlMs: 24 * 60 * 60 * 1000 }
  });
  return { manager, repository, accounts, clock, unitOfWork };
}

describe("session configuration", () => {
  test("an incomplete repository or work unit contract is refused at construction", () => {
    const repository = createInMemorySessionRepository();
    delete repository.consumeOnce;
    assert.throws(() => createHarness({ repository }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));

    const other = createInMemorySessionRepository();
    const broken = createInMemoryUnitOfWork({ repository: other });
    delete broken.run;
    assert.throws(() => createHarness({ repository: other, unitOfWork: broken }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
  });

  test("deadlines, key, clock and unknown fields are validated", async () => {
    assert.throws(
      () => createHarness({ config: { idleTtlMs: 1000, absoluteTtlMs: 500 } }),
      assertCode(SESSION_ERROR_CODES.CONFIG_INVALID)
    );
    assert.throws(() => createHarness({ config: { idleTtlMs: 0 } }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createHarness({ config: { idleTtlMs: 1.5, absoluteTtlMs: 10 } }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createHarness({ config: { idleTtlMs: 1000, absoluteTtlMs: 5000, unknown: 1 } }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.throws(() => createHarness({ key: Buffer.alloc(16, 1) }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    // A non-finite clock is refused when it is used, not silently accepted.
    const { manager: brokenClockManager } = createHarness({ clock: { now: () => Number.NaN } });
    await assert.rejects(brokenClockManager.issue({ accountId: "alice" }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
  });

  test("accessors are refused without being executed and unknown input fields are rejected", async () => {
    let executed = 0;
    const options = Object.create(null);
    options.repository = createInMemorySessionRepository();
    options.accounts = { get: async () => null };
    options.clock = { now: () => NOW };
    options.unitOfWork = createInMemoryUnitOfWork({ repository: options.repository });
    options.key = KEY;
    options.config = { idleTtlMs: 1000, absoluteTtlMs: 2000 };
    Object.defineProperty(options, "sealer", {
      enumerable: true,
      get() {
        executed += 1;
        return {};
      }
    });
    assert.throws(() => createSessionManager(options), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    assert.equal(executed, 0);

    const { manager } = createHarness();
    await assert.rejects(manager.issue({ accountId: "alice", roles: ["platform-admin"] }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
    await assert.rejects(manager.cleanup({ limit: 1, force: true }), assertCode(SESSION_ERROR_CODES.CONFIG_INVALID));
  });
});

describe("session issue and authenticate", () => {
  test("a session that expires during the final session read is refused", async () => {
    let value = 100_000;
    const clock = { now: () => value };
    const repository = createInMemorySessionRepository({ clock });
    const { manager } = createHarness({
      repository,
      clock,
      unitOfWork: createInMemoryUnitOfWork({ repository }),
      config: { idleTtlMs: 1000, absoluteTtlMs: 2000 }
    });
    const issued = await manager.issue({ accountId: "alice" });
    const original = repository.getById.bind(repository);
    // The repository's final read advances the clock past the deadline.
    repository.getById = async (id) => {
      value += 5000;
      return original(id);
    };
    await assert.rejects(manager.authenticate({ token: issued.token }), assertCode(SESSION_ERROR_CODES.EXPIRED));
    await assert.rejects(manager.renew({ token: issued.token }), assertCode(SESSION_ERROR_CODES.EXPIRED));
  });

  test("only issuance returns the raw secret; storage keeps digests only", async () => {
    const { manager, repository } = createHarness();
    const issued = await manager.issue({ accountId: "alice" });
    assert.equal(Buffer.from(issued.token, "base64url").length, 32);
    assert.equal(Buffer.from(issued.csrfToken, "base64url").length >= 32, true);

    const stored = await repository.getById(issued.sessionId);
    assert.equal(stored.accountId, "alice");
    assert.notEqual(stored.tokenHash, issued.token);
    assert.notEqual(stored.csrfTokenHash, issued.csrfToken);
    assert.equal(JSON.stringify(stored).includes(issued.token), false);
    assert.equal(JSON.stringify(stored).includes(issued.csrfToken), false);

    const inspected = await manager.inspect({ sessionId: issued.sessionId });
    assert.equal(inspected.token, undefined);
    assert.equal(inspected.csrfToken, undefined);
    assert.equal(JSON.stringify(inspected).includes(issued.token), false);
  });

  test("authentication reads the current account roles, team and status", async () => {
    const { manager, accounts } = createHarness();
    const issued = await manager.issue({ accountId: "alice" });
    let actor = await manager.authenticate({ token: issued.token });
    assert.deepEqual(actor.roles, ["reviewer"]);
    assert.equal(actor.team, "platform");

    accounts.set("alice", { id: "alice", status: "active", roles: ["api-admin"], team: "data-platform" });
    actor = await manager.authenticate({ token: issued.token });
    assert.deepEqual(actor.roles, ["api-admin"]);
    assert.equal(actor.team, "data-platform");
  });

  test("a zero-role account authenticates without gaining permissions", async () => {
    const { manager } = createHarness({ accounts: [["jit", { id: "jit", status: "active", roles: [], team: null }]] });
    const issued = await manager.issue({ accountId: "jit" });
    const actor = await manager.authenticate({ token: issued.token });
    assert.deepEqual(actor.roles, []);
    assert.equal(actor.team, null);
  });

  test("a disabled account is refused and its session revoked", async () => {
    const repository = createInMemorySessionRepository();
    const { manager } = createHarness({ repository });
    const issued = await manager.issue({ accountId: "alice" });
    const disabled = createHarness({ repository });
    disabled.accounts.set("alice", { id: "alice", status: "disabled", roles: ["reviewer"], team: "platform" });
    assert.equal(await disabled.manager.authenticate({ token: issued.token }), null);
    const stored = await repository.getById(issued.sessionId);
    assert.notEqual(stored.revokedAt, null);
  });

  test("unknown, malformed and foreign credentials never become a session", async () => {
    const { manager } = createHarness();
    assert.equal(await manager.authenticate({ token: "not-a-session" }), null);
    assert.equal(await manager.authenticate({ token: "" }), null);
    await assert.rejects(manager.authenticate({ token: "dapi_" + "a".repeat(48) }), assertCode(SESSION_ERROR_CODES.WRONG_CREDENTIAL_KIND));
    await assert.rejects(manager.authenticate({ token: "dpat_" + "a".repeat(48) }), assertCode(SESSION_ERROR_CODES.WRONG_CREDENTIAL_KIND));
  });

  test("idle, absolute, revoked and consumed states are all refused consistently", async () => {
    let now = NOW;
    const clock = { now: () => now };
    const { manager, repository } = createHarness({ clock, config: { idleTtlMs: 1000, absoluteTtlMs: 3000 } });
    const issued = await manager.issue({ accountId: "alice" });

    now = NOW + 1001;
    await assert.rejects(manager.authenticate({ token: issued.token }), assertCode(SESSION_ERROR_CODES.EXPIRED));
    assert.equal(await manager.verifyCsrf({ sessionId: issued.sessionId, token: issued.csrfToken }), false);

    now = NOW;
    const second = await manager.issue({ accountId: "alice" });
    now = NOW + 4000;
    await assert.rejects(manager.authenticate({ token: second.token }), assertCode(SESSION_ERROR_CODES.EXPIRED));

    now = NOW;
    const third = await manager.issue({ accountId: "alice" });
    await manager.revoke({ token: third.token });
    await assert.rejects(manager.authenticate({ token: third.token }), assertCode(SESSION_ERROR_CODES.REVOKED));
    assert.equal(await manager.verifyCsrf({ sessionId: third.sessionId, token: third.csrfToken }), false);

    const fourth = await manager.issue({ accountId: "alice" });
    await repository.consumeOnce({ id: fourth.sessionId, now: NOW });
    await assert.rejects(manager.authenticate({ token: fourth.token }), assertCode(SESSION_ERROR_CODES.CONSUMED));
  });

  test("a malformed stored deadline is rejected instead of trusted", async () => {
    const { manager, repository } = createHarness();
    const issued = await manager.issue({ accountId: "alice" });
    repository.__patch(issued.sessionId, { idleExpiresAt: "not-a-time" });
    await assert.rejects(manager.authenticate({ token: issued.token }), assertCode(SESSION_ERROR_CODES.RECORD_INVALID));
  });

  test("an expiry during the asynchronous account read is still refused", async () => {
    let calls = 0;
    const clock = {
      now: () => {
        calls += 1;
        return calls === 1 ? NOW : NOW + 1001;
      }
    };
    const { manager } = createHarness({ clock, config: { idleTtlMs: 1000, absoluteTtlMs: 3000 } });
    const issued = await manager.issue({ accountId: "alice" });
    calls = 0;
    await assert.rejects(manager.authenticate({ token: issued.token }), assertCode(SESSION_ERROR_CODES.EXPIRED));
  });
});

describe("session renew and revoke", () => {
  test("a queued transaction cannot renew a session that expired while waiting", async () => {
    let value = NOW;
    const clock = { now: () => value };
    const repository = createInMemorySessionRepository({ clock });
    let armed = false;
    const unitOfWork = createInMemoryUnitOfWork({
      repository,
      onRun: async () => {
        if (armed) value = NOW + 5000;
      }
    });
    const { manager } = createHarness({ repository, clock, unitOfWork, config: { idleTtlMs: 1000, absoluteTtlMs: 2000 } });
    const issued = await manager.issue({ accountId: "alice" });
    armed = true;
    await assert.rejects(manager.renew({ token: issued.token }), assertCode(SESSION_ERROR_CODES.EXPIRED));
    const stored = await repository.getById(issued.sessionId);
    assert.equal(stored.idleExpiresAt, issued.idleExpiresAt);
  });

  test("renew extends the idle window but never past the absolute deadline", async () => {
    let now = NOW;
    const clock = { now: () => now };
    const { manager } = createHarness({ clock, config: { idleTtlMs: 1000, absoluteTtlMs: 2500 } });
    const issued = await manager.issue({ accountId: "alice" });
    now = NOW + 900;
    const renewed = await manager.renew({ token: issued.token });
    assert.equal(Date.parse(renewed.idleExpiresAt), NOW + 1900);

    now = NOW + 1800;
    const capped = await manager.renew({ token: issued.token });
    assert.equal(capped.idleExpiresAt, new Date(NOW + 2500).toISOString());
  });

  test("renew refuses revoked, consumed and expired sessions", async () => {
    let now = NOW;
    const clock = { now: () => now };
    const { manager, repository } = createHarness({ clock, config: { idleTtlMs: 1000, absoluteTtlMs: 2000 } });
    const issued = await manager.issue({ accountId: "alice" });
    await manager.revoke({ token: issued.token });
    await assert.rejects(manager.renew({ token: issued.token }), assertCode(SESSION_ERROR_CODES.REVOKED));

    const second = await manager.issue({ accountId: "alice" });
    await repository.consumeOnce({ id: second.sessionId, now: NOW });
    await assert.rejects(manager.renew({ token: second.token }), assertCode(SESSION_ERROR_CODES.CONSUMED));

    const third = await manager.issue({ accountId: "alice" });
    now = NOW + 1500;
    await assert.rejects(manager.renew({ token: third.token }), assertCode(SESSION_ERROR_CODES.EXPIRED));
  });

  test("two managers sharing one repository see each other's renew and revoke", async () => {
    const repository = createInMemorySessionRepository();
    const first = createHarness({ repository }).manager;
    const second = createHarness({ repository }).manager;

    const issued = await first.issue({ accountId: "alice" });
    const renewed = await first.renew({ token: issued.token });
    const actor = await second.authenticate({ token: issued.token });
    assert.equal(actor.idleExpiresAt, renewed.idleExpiresAt);

    await second.revoke({ token: issued.token });
    await assert.rejects(first.authenticate({ token: issued.token }), assertCode(SESSION_ERROR_CODES.REVOKED));
  });

  test("concurrent renewal of one revision has exactly one winner", async () => {
    const repository = createInMemorySessionRepository();
    const first = createHarness({ repository }).manager;
    const second = createHarness({ repository }).manager;
    const issued = await first.issue({ accountId: "alice" });

    const results = await Promise.allSettled([first.renew({ token: issued.token }), second.renew({ token: issued.token })]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assertCode(SESSION_ERROR_CODES.RENEW_CONFLICT)(rejected[0].reason);
  });

  test("revokeByAccount and bounded cleanup are reported", async () => {
    let now = NOW;
    const clock = { now: () => now };
    const { manager, accounts } = createHarness({ clock, config: { idleTtlMs: 1000, absoluteTtlMs: 2000 } });
    await manager.issue({ accountId: "alice" });
    await manager.issue({ accountId: "alice" });
    accounts.set("bob", { id: "bob", status: "active", roles: ["reviewer"], team: "platform" });
    await manager.issue({ accountId: "bob" });

    assert.equal(await manager.revokeByAccount({ accountId: "alice" }), 2);
    assert.equal(await manager.cleanup({ limit: 1 }), 0);
    now = NOW + 5000;
    assert.equal(await manager.cleanup({ limit: 1 }), 1);
    assert.equal(await manager.cleanup({ limit: 10 }), 2);
  });
});

describe("session csrf and transactional writes", () => {
  test("csrf verification binds to one live session and compares constant-time", async () => {
    const { manager } = createHarness();
    const first = await manager.issue({ accountId: "alice" });
    const second = await manager.issue({ accountId: "alice" });
    assert.equal(await manager.verifyCsrf({ sessionId: first.sessionId, token: first.csrfToken }), true);
    assert.equal(await manager.verifyCsrf({ sessionId: first.sessionId, token: second.csrfToken }), false);
    assert.equal(await manager.verifyCsrf({ sessionId: first.sessionId, token: "x" }), false);
    assert.equal(await manager.verifyCsrf({ sessionId: "missing", token: first.csrfToken }), false);
  });

  test("a failing work unit leaves neither a session nor an audit event", async () => {
    const repository = createInMemorySessionRepository();
    const { manager } = createHarness({
      repository,
      audit: {
        async record() {
          throw new Error("audit backend down");
        }
      }
    });
    await assert.rejects(manager.issue({ accountId: "alice" }), assertCode(SESSION_ERROR_CODES.AUDIT_FAILURE));
    assert.equal(repository.snapshot().length, 0);

    const recovered = createHarness({ repository });
    const issued = await recovered.manager.issue({ accountId: "alice" });
    assert.equal((await recovered.manager.authenticate({ token: issued.token })).accountId, "alice");
    assert.equal(recovered.unitOfWork.events.length, 1);
    assert.equal(recovered.unitOfWork.events[0].action, "session.issue");
    assert.equal(JSON.stringify(recovered.unitOfWork.events).includes(issued.token), false);
  });

  test("a failing create leaves no audit event and no session", async () => {
    const repository = createInMemorySessionRepository();
    const { manager, unitOfWork } = createHarness({ repository });
    repository.failNext("create");
    await assert.rejects(manager.issue({ accountId: "alice" }), assertCode(SESSION_ERROR_CODES.STORE_FAILURE));
    assert.equal(repository.snapshot().length, 0);
    assert.equal(unitOfWork.events.length, 0);
  });

  test("renew and revoke audit events are recorded in the same work unit", async () => {
    const { manager, unitOfWork } = createHarness();
    const issued = await manager.issue({ accountId: "alice" });
    await manager.renew({ token: issued.token });
    await manager.revoke({ sessionId: issued.sessionId });
    assert.deepEqual(
      unitOfWork.events.map((event) => event.action),
      ["session.issue", "session.renew", "session.revoke"]
    );
    assert.equal(JSON.stringify(unitOfWork.events).includes(issued.token), false);
    assert.equal(JSON.stringify(unitOfWork.events).includes(issued.csrfToken), false);
  });

  test("the digest key is the injected key, not process.env", async () => {
    const repository = createInMemorySessionRepository();
    const first = createHarness({ repository, key: KEY }).manager;
    const sameKey = createHarness({ repository, key: KEY }).manager;
    const otherKey = createHarness({ repository, key: Buffer.alloc(32, 9) }).manager;

    const issued = await first.issue({ accountId: "alice" });
    const before = process.env.AUTH_SESSION_KEY;
    process.env.AUTH_SESSION_KEY = "some-other-key";
    const actor = await sameKey.authenticate({ token: issued.token });
    const rejected = await otherKey.authenticate({ token: issued.token });
    if (before === undefined) delete process.env.AUTH_SESSION_KEY;
    else process.env.AUTH_SESSION_KEY = before;

    assert.equal(actor.accountId, "alice");
    assert.equal(rejected, null);
  });
});
